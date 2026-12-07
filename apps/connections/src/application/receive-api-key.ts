// Receive one API key from the node agent (ADR-0052). The transport has already checked the
// transfer and its owner confirmations. This use case owns the catalog, directory, pool and vault
// transaction: every refusal is found before the first write, and a failed pool save undoes the row.
import {
  CONNECTION_NAME, acknowledge, acknowledgeKeyPoolTerms, addKey, createKeyPool, findConnection, isKey,
  joinKeyPool, placeNew, type Actor, type Directory, type Isolation, type KeyPool, type Policy,
} from "@morndo/domain";
import { findPreset } from "./catalog.ts";
import { offered } from "./connections-service.ts";
import { loginKeyRefused } from "./login-key.ts";
import type { Catalog, Clock, ConnectionStore, KeyPoolStore } from "./ports.ts";

const ACTOR: Actor = { kind: "principal", command: "morndo-node keys" };
const KEPT = "The key could not be stored. Nothing was kept.";
const NAME_TAIL = /^[a-z0-9]{4}$/;
const LAST_FOUR = /^[!-~]{4}$/;

export type ApiKeyFields = {
  provider: string;
  pool: string;
  termsRevision: string;
  termsBy: string;
  cap: number;
};

export type ReceiveApiKeyAnswer =
  | { ok: true; name: string; lastFour: string }
  | { ok: false; words: string };

export type ApiKeyIds = {
  ref(): string;
  pooledName(): string;
};

export type ApiKeySink = {
  fingerprint(key: Uint8Array): string;
  seal(ref: string, key: Uint8Array): Promise<void>;
  discard(ref: string): void;
};

export type ReceiveApiKeyPorts = {
  clock: Clock;
  catalog: Catalog;
  store: ConnectionStore;
  pools: KeyPoolStore;
  ids: ApiKeyIds;
  keys: ApiKeySink;
};

type Opened = ApiKeyFields & { key: Uint8Array; ref: string; lastFour: string };
type Prepared = {
  directory: Directory;
  policy: Policy;
  version: number;
  addedName: string;
  pool: KeyPool | null;
  poolVersion: number;
};
type Refused = { ok: false; words: string };

const refuse = (words: string): Refused => ({ ok: false, words });

export async function receiveApiKey(
  ports: ReceiveApiKeyPorts,
  fields: ApiKeyFields,
  key: Uint8Array,
): Promise<ReceiveApiKeyAnswer> {
  if (typeof fields.cap !== "number" || !Number.isFinite(fields.cap) || fields.cap <= 0) {
    return refuse("The spending cap must be a positive amount.");
  }
  if (typeof fields.termsRevision !== "string" || fields.termsRevision.trim() === "" || fields.termsRevision === "unknown") {
    return refuse("The transfer did not name the terms you acknowledged.");
  }
  if (typeof fields.termsBy !== "string" || fields.termsBy.trim() === "") {
    return refuse("The transfer did not name who acknowledged the terms.");
  }
  if (key.length < 4 || key.includes(10)) return refuse("The transfer could not be read.");
  let lastFour: string;
  try { lastFour = new TextDecoder("utf8", { fatal: true }).decode(key.subarray(key.length - 4)); }
  catch { return refuse("The transfer could not be read."); }
  if (!LAST_FOUR.test(lastFour)) return refuse("The transfer could not be read.");

  const opened: Opened = {
    ...fields, termsBy: fields.termsBy.trim(), key, ref: ports.ids.ref(), lastFour,
  };
  const prepared = prepareStore(ports, opened);
  if ("ok" in prepared) return prepared;
  const stored = await commitKey(ports, opened, prepared);
  return stored.ok ? { ok: true, name: prepared.addedName, lastFour } : stored;
}

function pooledName(ports: ReceiveApiKeyPorts, taken: Set<string>, pool: string): string {
  let name = "";
  do { name = ports.ids.pooledName(); } while (taken.has(name) || name === pool);
  return name;
}

// A single key is listed under its provider and last four when those fit the connection-name rule.
function singleKeyName(
  ports: ReceiveApiKeyPorts,
  provider: string,
  lastFour: string,
  pool: string,
  taken: Set<string>,
): string {
  const stem = NAME_TAIL.test(lastFour) && CONNECTION_NAME.test(provider) ? `${provider}-${lastFour}` : "";
  if (stem !== "" && !taken.has(stem) && stem !== pool) return stem;
  const prefix = stem !== "" ? stem : provider;
  for (let n = 2; n < 1000; n++) {
    const name = `${prefix}-${n}`;
    if (CONNECTION_NAME.test(name) && !taken.has(name) && name !== pool) return name;
  }
  return pooledName(ports, taken, pool);
}

// Every check that can refuse, against the directory as it is, before any of it is written.
function prepareStore(ports: ReceiveApiKeyPorts, opened: Opened): Refused | Prepared {
  const preset = findPreset(ports.catalog, opened.provider);
  const runtime = preset?.runtimes[0]?.runtime;
  if (!preset || !runtime || preset.terms.revision === "unknown" || preset.terms.revision.trim() === "") {
    return refuse("This provider is not in the catalog.");
  }
  // What `add` refuses too: a key that no lane could start with would be listed as ready.
  if (offered(preset, "api-key", "morndo", runtime) || loginKeyRefused(ports.catalog.presets(), runtime, "api-key", "morndo")) {
    return refuse(`Morndo does not keep keys for ${preset.label}. Nothing was stored.`);
  }
  const revision = ports.catalog.keyPool(opened.provider)?.termsRevision ?? preset.terms.revision;
  if (opened.termsRevision !== revision) return refuse("The terms changed. Open the sheet on the Mac again.");
  if (opened.pool !== "" && !CONNECTION_NAME.test(opened.pool)) {
    return refuse("The pool name is not one this node can record.");
  }
  const isolation: Isolation = preset.isolation ?? "none";
  const loaded = ports.store.load();
  const names = ports.pools.names();
  if (opened.pool !== "" && (loaded.directory.connections.some(connection => connection.name === opened.pool)
    || names.deleted.includes(opened.pool))) {
    return refuse("That name is already a connection on this node. Nothing was stored.");
  }
  const fingerprint = ports.keys.fingerprint(opened.key);
  if (loaded.directory.connections.some(connection => isKey(connection) && connection.fingerprint === fingerprint)) {
    return refuse(`This key is already on this node (…${opened.lastFour}). Nothing was changed.`);
  }
  // A lane names a pool and a connection by the same word, so a pool's name is taken too, also after the pool is gone.
  const taken = new Set([...loaded.directory.connections.map(connection => connection.name), ...names.live, ...names.deleted]);
  const name = opened.pool === ""
    ? singleKeyName(ports, opened.provider, opened.lastFour, opened.pool, taken)
    : pooledName(ports, taken, opened.pool);
  const now = ports.clock.now();
  const added = addKey(loaded.directory, {
    name, vendor: opened.provider, runtime, isolation, floor: isolation,
    ref: opened.ref, fingerprint, billing: "metered",
    budget: { kind: "capped", amount: opened.cap }, expiry: null,
  }, ACTOR, now);
  if (!added.ok) return refuse(KEPT);
  const acked = acknowledge(added.value, name, preset.terms.revision, opened.termsBy, ACTOR, now);
  if (!acked.ok) return refuse(KEPT);
  const directory: Directory = {
    ...acked.value,
    connections: acked.value.connections.map(connection => connection.name === name
      ? Object.assign({}, connection, { ownAccount: true })
      : connection),
  };
  let pool: KeyPool | null = null;
  let poolVersion = 0;
  if (opened.pool !== "") {
    const existing = ports.pools.load(opened.pool);
    if (!existing.pool) {
      const created = createKeyPool(
        { name: opened.pool, runtime, vendor: opened.provider },
        { connections: directory.connections.map(connection => connection.name), pools: [...names.live], deleted: [...names.deleted] },
        ACTOR, now,
      );
      if (!created.ok) return refuse(KEPT);
      const termed = acknowledgeKeyPoolTerms(created.value, revision, opened.termsBy, ACTOR, now);
      if (!termed.ok) return refuse(KEPT);
      pool = termed.value;
    } else {
      pool = existing.pool;
      poolVersion = existing.version;
      if (pool.terms && pool.terms.revision !== revision) {
        return refuse("The terms changed. Open the sheet on the Mac again.");
      }
      if (!pool.terms) {
        const termed = acknowledgeKeyPoolTerms(pool, revision, opened.termsBy, ACTOR, now);
        if (!termed.ok) return refuse(KEPT);
        pool = termed.value;
      }
    }
    const member = findConnection(directory, name);
    if (!member || !isKey(member)) return refuse(KEPT);
    const joined = joinKeyPool(pool, member, { elsewhere: [] }, null, true, ACTOR, now);
    if (!joined.ok) return refuse(KEPT);
    pool = joined.value;
  }
  return {
    directory, policy: placeNew(loaded.policy, name, now), version: loaded.version,
    addedName: name, pool, poolVersion,
  };
}

// Remove only this key's row, priority and events. A concurrent connection written after the key
// save remains, and the version check retries against it instead of replacing it.
function dropAddedKey(store: ConnectionStore, name: string): boolean {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = store.load();
    const directory: Directory = {
      ...current.directory,
      connections: current.directory.connections.filter(connection => connection.name !== name),
      events: current.directory.events.filter(event => event.name !== name),
    };
    const order = current.policy.priority.order.filter(item => item !== name);
    const unchanged = directory.connections.length === current.directory.connections.length
      && directory.events.length === current.directory.events.length
      && order.length === current.policy.priority.order.length;
    if (unchanged) return true;
    const policy: Policy = { ...current.policy, priority: { ...current.policy.priority, order } };
    if (store.save(directory, policy, current.version)) return true;
  }
  return !store.load().directory.connections.some(connection => connection.name === name);
}

// The sealed file goes only once the row is gone. If the undo fails, both stay usable and the
// answer names the key that is not in the pool.
function giveUp(ports: ReceiveApiKeyPorts, opened: Opened, name: string): Refused {
  let removed = false;
  try { removed = dropAddedKey(ports.store, name); }
  catch { removed = false; }
  if (!removed) return refuse(`The key is on this node as ${name}, but it is not in the pool.`);
  ports.keys.discard(opened.ref);
  return refuse(KEPT);
}

async function commitKey(
  ports: ReceiveApiKeyPorts,
  opened: Opened,
  prepared: Prepared,
): Promise<Refused | { ok: true }> {
  try { await ports.keys.seal(opened.ref, opened.key); }
  catch { return refuse(KEPT); }
  let directorySaved = false;
  try { directorySaved = ports.store.save(prepared.directory, prepared.policy, prepared.version); }
  catch {
    ports.keys.discard(opened.ref);
    return refuse(KEPT);
  }
  if (!directorySaved) {
    ports.keys.discard(opened.ref);
    return refuse(KEPT);
  }
  if (!prepared.pool) return { ok: true };
  let poolSaved = false;
  try { poolSaved = ports.pools.save(prepared.pool, prepared.poolVersion); }
  catch { poolSaved = false; }
  if (!poolSaved) return giveUp(ports, opened, prepared.addedName);
  return { ok: true };
}
