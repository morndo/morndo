import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { CONNECTION_NAME, isKey, type Directory, type KeyPool } from "@morndo/domain";
import { VALUE_MAX_BYTES } from "@morndo/node-ops";
import { parseVendorCatalog, SIGNIN_ACCOUNTS_MAX, type ApiKeyAccount, type VendorPreset } from "@morndo/protocol";
import { schemaFloor } from "@morndo/service-kit";
import { NodeKeys, ONLY_EXISTING_KEYS } from "../../../connections/src/adapters/node-keys.ts";
import { AgeVault } from "../../../connections/src/adapters/vault-age.ts";

const KEY_POOL_SCHEMA = 4;
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HINT = /^[!-~]{4}$/;
const VENDOR_CATALOG = join(import.meta.dirname, "../../../../packages/protocol/catalog/vendors.json");
const uid = process.getuid?.();
const decoder = new TextDecoder();
type Member = Pick<ApiKeyAccount, "provider" | "name" | "retired"> & { ref: string; vendor: string };

function privateMode(stat: Stats, mask: number): boolean {
  return stat.uid === uid && (stat.mode & 0o777 & ~mask) === 0;
}

function privateDirectory(path: string): string {
  const resolved = realpathSync(path);
  const stat = lstatSync(resolved);
  if (!stat.isDirectory() || !privateMode(stat, 0o700)) throw new Error("unreadable directory");
  return resolved;
}

function privateFile(path: string, maximum: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateMode(stat, 0o600) || stat.size > maximum) throw new Error("unreadable file");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

// Read the ADR-0037 pools and every API key from one snapshot. A provider with no pool is a single key
// (ADR-0052 decision 8) and is listed under its own connection name. Polling should never open a lease
// or migrate the store.
function listedKeys(path: string, catalog: readonly VendorPreset[]): Member[] {
  const stat = lstatSync(path);
  if (!stat.isFile() || !privateMode(stat, 0o600)) return [];
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 100 });
  try {
    db.pragma("trusted_schema = OFF");
    return db.transaction(() => {
      const version = db.pragma("user_version", { simple: true });
      if (typeof version !== "number" || version < KEY_POOL_SCHEMA || schemaFloor(db, version) > KEY_POOL_SCHEMA) return [];
      const directory = db.prepare("SELECT body FROM directory WHERE id = 1").pluck().get() as string | undefined;
      if (!directory) return [];
      const { connections } = JSON.parse(directory) as Directory;
      const keys = connections.filter(connection => connection && isKey(connection));
      const byName = new Map(keys.map(connection => [connection.name, connection]));
      const members: Member[] = [];
      const pooled = new Set<string>();
      for (const { body } of db.prepare("SELECT body FROM key_pool ORDER BY name").iterate() as Iterable<{ body: string }>) {
        try {
          const pool = JSON.parse(body) as KeyPool & { deleted?: boolean };
          if (pool.deleted || typeof pool.name !== "string" || !CONNECTION_NAME.test(pool.name) || !Array.isArray(pool.members)) continue;
          const provider = catalog.find(preset => preset.id === pool.vendor)?.label;
          if (!provider) continue;
          for (const member of pool.members) {
            if (typeof member?.credential === "string") pooled.add(member.credential);
            const key = byName.get(member?.credential);
            if (!key || key.status === "revoked" || key.vendor !== pool.vendor || key.runtime !== pool.runtime) continue;
            if (typeof key.ref === "string" && REF.test(key.ref)) {
              members.push({ vendor: pool.vendor, provider, name: pool.name, retired: key.status === "off", ref: key.ref });
            }
          }
        } catch { /* an unreadable pool does not hide others */ }
      }
      for (const key of keys) {
        if (pooled.has(key.name) || key.status === "revoked" || !CONNECTION_NAME.test(key.name)) continue;
        const preset = catalog.find(item => item.id === key.vendor);
        if (!preset || !preset.runtimes.some(row => row.runtime === key.runtime)) continue;
        if (typeof key.ref === "string" && REF.test(key.ref)) {
          members.push({ vendor: key.vendor, provider: preset.label, name: key.name, retired: key.status === "off", ref: key.ref });
        }
      }
      return members;
    })();
  } finally { db.close(); }
}

export async function keyPoolAccounts(home: string): Promise<ApiKeyAccount[]> {
  try {
    const dir = privateDirectory(process.env.MORNDO_CONNECTIONS_HOME ?? join(home, ".config", "morndo-connections"));
    const catalog = parseVendorCatalog(JSON.parse(readFileSync(process.env.MORNDO_CATALOG ?? VENDOR_CATALOG, "utf8")));
    if (!catalog) return [];
    const members = listedKeys(join(dir, "connections.db"), catalog);
    if (members.length === 0) return [];
    const vault = privateDirectory(join(dir, "vault"));
    // The vault opens a key with whichever of its two identities fits. API keys are sealed only to the hybrid one,
    // including on a node that has no X25519 identity yet.
    const age = process.env.MORNDO_VAULT === "file"
      ? null
      : new AgeVault(join(dir, "vault"), join(dir, "identity"), new NodeKeys(dir, ONLY_EXISTING_KEYS));
    const rows: ApiKeyAccount[] = [];
    for (const { ref, ...member } of members) {
      try {
        const key = age
          ? (await age.open(ref)).bytes()
          : privateFile(join(vault, ref), VALUE_MAX_BYTES);
        try {
          if (key.length === 0) continue;
          // A short value must never be shown in full. Only decode the suffix we can report.
          const suffix = key.length > 4 ? decoder.decode(key.subarray(-4)) : "";
          const hint = HINT.test(suffix) ? { hint: suffix } : {};
          rows.push({ ...member, kind: "apiKey", signedIn: "ok", plan: null, email: null, ...hint });
        } finally { key.fill(0); }
      } catch { /* the member vanished, cannot be opened, or is unreadable */ }
      if (rows.length === SIGNIN_ACCOUNTS_MAX) break;
    }
    return rows;
  } catch { return []; }
}
