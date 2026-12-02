// The keyring (H36, ADR-0047): the keys that seal the record's text. A file of its own, `~/.config/morndo/record-keys.json`
// (MORNDO_RECORD_KEYS names another), mode 0600 in a folder of mode 0700, written atomically, never inside the data
// directory, so the updater's backups and any copy of the data carry no readable text. `{ current, keys: { id: base64 } }`:
// a rotation adds a key and old keys stay to open old values. A key is never put into a log line or an error.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fchmodSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { log } from "./log.ts";

export type KeyringFile = { current: string; keys: Record<string, string> };
const newId = () => `k${randomBytes(6).toString("hex")}`;       // no "." in it: a sealed value is split on dots

export class KeyNotFound extends Error {
  readonly keyId: string;
  constructor(keyId: string) { super(`no key ${keyId} in this keyring`); this.name = "KeyNotFound"; this.keyId = keyId; }
}

/** The keyring is not at the hub's path, and this process may not make one: only the hub does, at its first start. */
export class KeyringMissing extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`the record keyring ${path} is not there. Only the hub makes it, at its first start (morndo serve); start the hub once, or point MORNDO_RECORD_KEYS at the hub's keyring`);
    this.name = "KeyringMissing";
    this.path = path;
  }
}

export class Keyring {
  readonly path: string | null;
  /** True when this start made the keyring (it did not exist). */
  readonly created: boolean;
  #current: string;
  readonly #keys = new Map<string, Buffer>();

  private constructor(path: string | null, created: boolean, file: KeyringFile) {
    this.path = path;
    this.created = created;
    this.#current = file.current;
    for (const [id, b64] of Object.entries(file.keys)) this.#keys.set(id, Buffer.from(b64, "base64"));
  }

  static inMemory(): Keyring {
    const id = newId();
    return new Keyring(null, true, { current: id, keys: { [id]: randomBytes(32).toString("base64") } });
  }

  /** @internal use openKeyring */
  static from(path: string, created: boolean, file: KeyringFile): Keyring { return new Keyring(path, created, file); }

  get current(): string { return this.#current; }
  has(id: string): boolean { return this.#keys.has(id); }
  key(id: string): Buffer {
    const key = this.#keys.get(id);
    if (!key) throw new KeyNotFound(id);
    return key;
  }

  /** Adds a key and makes it the current one; the old keys stay. */
  rotate(): string {
    const id = newId();
    this.#keys.set(id, randomBytes(32));
    this.#current = id;
    if (this.path) writeKeyringAtomically(this.path, this.#file(), fileMode(this.path));
    return id;
  }

  /** The id of the key the HMAC key is derived from: the first one, which is never removed. */
  rootId(): string {
    return this.#keys.keys().next().value as string;
  }

  /** The key the reply dedupe derives its HMAC key from: the first one, which is never removed. */
  root(): Buffer {
    return this.key(this.rootId());
  }

  #file(): KeyringFile {
    return { current: this.#current, keys: Object.fromEntries([...this.#keys].map(([id, key]) => [id, key.toString("base64")])) };
  }
}

export function keyringPath(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME?.trim() || homedir()): string {
  const named = env.MORNDO_RECORD_KEYS?.trim();
  return named ? resolve(named) : join(home, ".config", "morndo", "record-keys.json");
}

/** The account's home folder from the system's user database, whatever HOME says. */
function accountHome(): string {
  try { return userInfo().homedir; } catch { return homedir(); }
}

/** Writes the keyring whole to a file of its own and renames it into place, with `mode` (the file's own when it is replaced). */
export function writeKeyringAtomically(path: string, file: KeyringFile, mode: number = 0o600): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", mode);
  try {
    fchmodSync(fd, mode);
    writeSync(fd, `${JSON.stringify(file)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

/** The mode a keyring file has now (0600 when it is not there). */
export function fileMode(path: string): number {
  try { return statSync(path).mode & 0o777; } catch { return 0o600; }
}

/** Reads and checks a keyring file: an error that names the path and nothing else when it is not one. */
export function readKeyringFile(path: string): KeyringFile {
  try {
    const file = JSON.parse(readFileSync(path, "utf8")) as KeyringFile;
    const ok = typeof file.current === "string" && file.keys && typeof file.keys === "object" && file.current in file.keys
      && Object.values(file.keys).every(k => typeof k === "string" && Buffer.from(k, "base64").length === 32);
    if (!ok) throw new Error("not a keyring");
    return file;
  } catch {
    throw new Error(`the keyring ${path} cannot be read`);
  }
}

/** Makes the file only if there is none, with its content whole from the first moment a reader can see it: written to a
 * file of its own and linked into place, which fails when the path exists. False: someone else made it first. */
function createExclusively(path: string, file: KeyringFile): boolean {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(file)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    try { unlinkSync(tmp); } catch { /* gone */ }
  }
}

/** A test run never opens the real keyring. A run is told by the process's own environment as well as by the one passed in: an
 * in-process call with an environment of its own is still a test. */
export function refuseRealKeyringInTests(path: string, env: NodeJS.ProcessEnv, realHome?: string): void {
  if ((env.VITEST || process.env.VITEST) && path === join(realHome ?? accountHome(), ".config", "morndo", "record-keys.json")) {
    throw new Error("a test must not open the real keyring: set MORNDO_RECORD_KEYS to a file in the test's own temporary folder");
  }
}

/** The folder the hub keeps its own files in, `.config/morndo`: the only existing folder the hub narrows. Any other folder
 * (`MORNDO_RECORD_KEYS` may name a file in $HOME) is not the hub's to change. */
const hubsOwn = (folder: string): boolean => basename(folder) === "morndo" && basename(dirname(folder)) === ".config";

/** A folder others can read is narrowed to 0700, with one warning that names it, when it is the hub's own `.config/morndo` (a
 * folder this call makes is made 0700 at once). Any other folder, and any folder we do not own, keeps its mode: the folder
 * is warned about and left. */
function narrowFolder(folder: string, warn: (line: string) => void): void {
  let stat;
  try { stat = statSync(folder); } catch { return; }
  if ((stat.mode & 0o077) === 0) return;
  if (!hubsOwn(folder)) {
    warn(`the keyring's folder ${folder} can be read by others, and the hub did not make it, so its mode is left as it is; keep the keyring in a folder of its own, or narrow it yourself`);
    return;
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return;
  try {
    chmodSync(folder, 0o700);
    warn(`the keyring's folder ${folder} could be read by others; its mode is now 0700`);
  } catch {
    warn(`the keyring's folder ${folder} could be read by others, and its mode could not be narrowed`);
  }
}

/** Reads the keyring, or (unless `create` is false) makes it at first start. A file others can read is narrowed to 0600,
 * and so is its folder to 0700, each with one warning that names the path; a file that cannot be read is an error that
 * names the path and nothing else. Only the hub makes the keyring: every other entry point passes `create: false` and is
 * refused with the path named when it is not there. Two first starts at once end with one key: the keyring is made
 * exclusively and the one who lost reads the winner's file. `beforeCreate` is a seam for the test of that race. A test run
 * never opens the real keyring: under a test runner the default path in the account's own home is refused (a test with a HOME
 * of its own has a path of its own). `realHome` names that account home for the test of the guard. */
export function openKeyring(o: { path?: string; env?: NodeJS.ProcessEnv; home?: string; warn?: (line: string) => void; create?: boolean; beforeCreate?: () => void; realHome?: string } = {}): Keyring {
  const env = o.env ?? process.env;
  const path = o.path ?? keyringPath(env, o.home);
  const warn = o.warn ?? ((line: string) => log.warn(line));
  refuseRealKeyringInTests(path, env, o.realHome);
  const folder = dirname(path);
  if (!existsSync(path)) {
    if (o.create === false) throw new KeyringMissing(path);
    const madeFolder = !existsSync(folder);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (madeFolder) chmodSync(folder, 0o700);
    o.beforeCreate?.();
    const id = newId();
    const file = { current: id, keys: { [id]: randomBytes(32).toString("base64") } };
    if (createExclusively(path, file)) {
      if (!madeFolder) narrowFolder(folder, warn);
      return Keyring.from(path, true, file);
    }
  }
  narrowFolder(folder, warn);
  if ((statSync(path).mode & 0o077) !== 0) {
    chmodSync(path, 0o600);
    warn(`the keyring ${path} could be read by others; its mode is now 0600`);
  }
  const file = readKeyringFile(path);
  return Keyring.from(path, false, file);
}
