// The keyring (H36, ADR-0047): the keys that seal the record's text. A file of its own, `~/.config/morndo/record-keys.json`
// (MORNDO_RECORD_KEYS names another), mode 0600 in a folder of mode 0700, written atomically, never inside the data
// directory, so the updater's backups and any copy of the data carry no readable text. `{ current, keys: { id: base64 } }`:
// a rotation adds a key and old keys stay to open old values. A key is never put into a log line or an error.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { log } from "./log.ts";

type KeyringFile = { current: string; keys: Record<string, string> };
const newId = () => `k${randomBytes(6).toString("hex")}`;       // no "." in it: a sealed value is split on dots

export class KeyNotFound extends Error {
  readonly keyId: string;
  constructor(keyId: string) { super(`no key ${keyId} in this keyring`); this.name = "KeyNotFound"; this.keyId = keyId; }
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
    if (this.path) writeAtomically(this.path, this.#file());
    return id;
  }

  /** The key the reply dedupe derives its HMAC key from: the first one, which is never removed. */
  root(): Buffer {
    const first = this.#keys.keys().next().value;
    return this.key(first as string);
  }

  #file(): KeyringFile {
    return { current: this.#current, keys: Object.fromEntries([...this.#keys].map(([id, key]) => [id, key.toString("base64")])) };
  }
}

export function keyringPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const named = env.MORNDO_RECORD_KEYS?.trim();
  return named ? resolve(named) : join(home, ".config", "morndo", "record-keys.json");
}

function writeAtomically(path: string, file: KeyringFile): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(file)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** Reads the keyring, or makes it at first start. A file others can read is narrowed to 0600 with one warning that names
 * the path; a file that cannot be read is an error that names the path and nothing else. */
export function openKeyring(o: { path?: string; env?: NodeJS.ProcessEnv; home?: string; warn?: (line: string) => void } = {}): Keyring {
  const path = o.path ?? keyringPath(o.env, o.home);
  const warn = o.warn ?? ((line: string) => log.warn(line));
  if (!existsSync(path)) {
    const folder = dirname(path);
    const madeFolder = !existsSync(folder);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (madeFolder) chmodSync(folder, 0o700);
    const id = newId();
    const file = { current: id, keys: { [id]: randomBytes(32).toString("base64") } };
    writeAtomically(path, file);
    return Keyring.from(path, true, file);
  }
  if ((statSync(path).mode & 0o077) !== 0) {
    chmodSync(path, 0o600);
    warn(`the keyring ${path} could be read by others; its mode is now 0600`);
  }
  let file: KeyringFile;
  try {
    file = JSON.parse(readFileSync(path, "utf8")) as KeyringFile;
    const ok = typeof file.current === "string" && file.keys && typeof file.keys === "object" && file.current in file.keys
      && Object.values(file.keys).every(k => typeof k === "string" && Buffer.from(k, "base64").length === 32);
    if (!ok) throw new Error("not a keyring");
  } catch {
    throw new Error(`the keyring ${path} cannot be read`);
  }
  return Keyring.from(path, false, file);
}
