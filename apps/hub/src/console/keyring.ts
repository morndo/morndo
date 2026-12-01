// `morndo keyring add <old keyring file>` (ADR-0047, H36): the way to mend a lost record keyring. When the hub's keyring file
// was lost it started on a new key, and text sealed since is sealed under that key; putting the old file back over the new
// one would lose it. This adds the entries of an old keyring file to the current one instead: it never replaces or drops a
// current key, never changes which key is current, refuses an id that exists with different bytes, writes the file whole and
// atomically with the mode it has, and names what it added (ids, never keys). It runs before the hub's settings and database
// are read: it needs neither. Exit codes: 0 done (or nothing to add), 1 refused, 2 usage, 78 the current keyring is not there.
import { statSync } from "node:fs";
import { fileMode, keyringPath, readKeyringFile, refuseRealKeyringInTests, writeKeyringAtomically, type KeyringFile } from "../adapters/record-keys.ts";

export type KeyringIo = { out: (text: string) => void; err: (text: string) => void };

const SYNOPSIS = "usage: morndo keyring add <old keyring file>";
const USAGE = `${SYNOPSIS}
  Adds the keys of an old keyring file to the hub's keyring (at MORNDO_RECORD_KEYS, or ~/.config/morndo/record-keys.json),
  so text sealed under them reads again. It never replaces the keyring, never drops a key, and never changes the current
  key. Restart the hub afterwards.`;

export class KeyringConflict extends Error {
  readonly keyId: string;
  constructor(keyId: string) {
    super(`key ${keyId} is in both files with different contents`);
    this.name = "KeyringConflict";
    this.keyId = keyId;
  }
}

/** Adds the entries of `from` to the keyring at `current`. Throws KeyringConflict (nothing written) for an id that exists with
 * other bytes. Returns the ids it added. */
export function addKeyringEntries(current: string, from: string): { added: string[] } {
  const ring = readKeyringFile(current);
  const old = readKeyringFile(from);
  const added: string[] = [];
  const keys: Record<string, string> = { ...ring.keys };
  for (const [id, key] of Object.entries(old.keys)) {
    const have = keys[id];
    if (have === undefined) { keys[id] = key; added.push(id); continue; }
    if (Buffer.from(have, "base64").compare(Buffer.from(key, "base64")) !== 0) throw new KeyringConflict(id);
  }
  if (added.length === 0) return { added };
  const next: KeyringFile = { current: ring.current, keys };
  writeKeyringAtomically(current, next, fileMode(current));
  return { added };
}

export function runKeyring(args: readonly string[], io: KeyringIo, env: NodeJS.ProcessEnv = process.env): number {
  const [sub, ...rest] = args;
  if (sub === "--help" || sub === "-h") { io.out(`${USAGE}\n`); return 0; }
  if (sub !== "add") { io.err(`morndo keyring: ${sub === undefined ? "needs a command." : `unknown command "${sub}".`} ${SYNOPSIS}\n`); return 2; }
  if (rest.includes("--help") || rest.includes("-h")) { io.out(`${USAGE}\n`); return 0; }
  const [from, ...extra] = rest;
  if (from === undefined || from.startsWith("-") || extra.length > 0) {
    io.err(`morndo keyring add: ${from === undefined ? "needs the old keyring file." : from.startsWith("-") ? `unknown option "${from}".` : `expected one file, got ${rest.length} arguments.`} ${SYNOPSIS}\n`);
    return 2;
  }
  const current = keyringPath(env);
  try {
    refuseRealKeyringInTests(current, env);
    try { statSync(current); } catch {
      io.err(`morndo keyring add: the hub's keyring ${current} is not there. Only the hub makes it, at its first start (morndo serve); start the hub once, or point MORNDO_RECORD_KEYS at the hub's keyring.\n`);
      return 78;
    }
    const { added } = addKeyringEntries(current, from);
    if (added.length === 0) io.out(`Nothing to add: every key in ${from} is already in ${current}.\n`);
    else io.out(`Added ${added.length === 1 ? "1 key" : `${added.length} keys`} to ${current}: ${added.join(", ")}. The current key is unchanged. Restart the hub so it reads them.\n`);
    return 0;
  } catch (e) {
    if (e instanceof KeyringConflict) io.err(`morndo keyring add: ${e.message}, so nothing was added. Both files are as they were.\n`);
    else io.err(`morndo keyring add: ${(e as Error).message}\n`);
    return 1;
  }
}
