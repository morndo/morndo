import { createPrivateKey, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "./store.ts";
import {
  Relay,
  rotateToken,
  initial,
  slot,
  type Talk,
  type Control,
  type Home,
  type Request,
  type RelayStore,
} from "../application/relay.ts";

export function relayKeys(dir: string, create = false) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  function load(name: string) {
    const file = join(dir, "relay-" + name);
    if (create && !existsSync(file)) {
      const key = generateKeyPairSync("ed25519").privateKey;
      writeFileSync(file, key.export({ type: "pkcs8", format: "der" }), { mode: 0o600, flag: "wx" });
    }
    const stat = lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error("Relay needs mode 600");
    const key = createPrivateKey({ key: readFileSync(file), format: "der", type: "pkcs8" });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid Relay key");
    return key;
  }
  const work = load("work"),
    stop = load("stop");
  if (work.equals(stop)) throw new Error("Relay needs two keys");
  return { work, stop };
}
export function relayUrl(input: string) {
  const u = new URL(input);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash ||
    !(u.protocol === "https:" || (local && u.protocol === "http:"))
  )
    throw new Error("Invalid Relay origin");
  return u.origin;
}
export function relayRequest(base: string, send = fetch): Request {
  return async (op, envelope) => {
    const response = await send(base + "/v1/" + op, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    const refused = op === "lease" && response.status >= 400 && response.status < 500;
    // A 409 can carry old_state. Other lease refusals need no body.
    if (!response.ok && !(refused && response.status === 409)) {
      await response.body?.cancel();
      if (refused) return { error: "refused" };
      throw new Error("Relay unavailable");
    }
    const reader = response.body?.getReader();
    if (!reader && refused) return { error: "refused" };
    if (!reader) throw new Error("Empty reply");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 256 * 1024) {
        await reader.cancel();
        throw new Error("Large reply");
      }
      chunks.push(value);
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch (error) {
      if (refused) return { error: "refused" };
      throw error;
    }
    if (response.ok) return body;
    if (body && typeof body === "object" && "error" in body && body.error === "old_state")
      return { error: "old_state" };
    return { error: "refused" };
  };
}

type RelayDatabase = Pick<Store, "db" | "seals">;
export function relayStore({ db, seals }: RelayDatabase): RelayStore {
  const context = (talk: string) => ({ table: "relay_questions", row: talk, column: "data" });
  function loadControl() {
    const saved = db.prepare("SELECT data FROM relay_control").pluck().get() as string | undefined;
    const control: Control = saved ? { ...initial(), ...JSON.parse(saved) } : initial();
    return { saved, control };
  }
  function saveControl(saved: string | undefined, control: Control) {
    const next = JSON.stringify(control);
    if (next !== saved) db.prepare("INSERT OR REPLACE INTO relay_control VALUES(1,?)").run(next);
  }
  // An update hold permits a stop receipt without touching history or counters.
  const update = db.transaction((fn: (c: Control) => void) => {
    const { saved, control } = loadControl();
    fn(control);
    saveControl(saved, control);
  });
  const put = db.prepare("INSERT OR REPLACE INTO relay_questions VALUES(?,?)");
  const charge = db.prepare(
    "INSERT OR IGNORE INTO relay_calls SELECT ?,? WHERE (SELECT count(*) FROM relay_calls WHERE day=?)<2",
  );
  const called = db.prepare("SELECT 1 FROM relay_calls WHERE talk=?").pluck();
  // Each decision and each read page sees the latest stop, including writes by the console.
  const change = db.transaction(<T>(now: number, fn: (h: Home) => T) => {
    const { saved, control } = loadControl();
    const talks = new Map<string, Talk>();
    const previous = new Map<string, string>();
    const damaged = new Set<string>();
    const all = db.prepare("SELECT talk,data FROM relay_questions ORDER BY talk").all() as {
      talk: string;
      data: string;
    }[];
    for (const { talk, data } of all) {
      let t: Talk;
      try {
        const plain = seals.open(data, context(talk));
        t = JSON.parse(plain);
        if (t.talk !== talk) throw new Error("Wrong talk");
        previous.set(talk, plain);
      } catch {
        // Preserve the damaged envelope for a key restore. Never sign from it.
        damaged.add(talk);
        t = { talk, closed: true, report: { time: slot(talk).opens, unreadable: true } };
      }
      const newest = Math.max(t.report?.time ?? 0, t.question?.time ?? 0, t.answer?.time ?? 0);
      if (newest < now - 90 * 86400) db.prepare("DELETE FROM relay_questions WHERE talk=?").run(talk);
      else talks.set(talk, t);
    }
    const result = fn({
      control,
      talks,
      called: (talk) => called.get(talk) === 1,
      charge: (talk) => charge.run(talk, talk.slice(0, 10), talk.slice(0, 10)).changes === 1,
    });
    db.prepare("DELETE FROM relay_calls WHERE day < ?").run(
      new Date((now - 90 * 86400) * 1000).toISOString().slice(0, 10),
    );
    saveControl(saved, control);
    for (const t of talks.values()) {
      const data = JSON.stringify(t);
      if (!damaged.has(t.talk) && previous.get(t.talk) !== data) put.run(t.talk, seals.seal(data, context(t.talk)));
    }
    return result;
  });
  return {
    control: () => loadControl().control,
    update: (fn) => update.immediate(fn),
    change: <T>(now: number, fn: (h: Home) => T) => change.immediate(now, fn) as T,
    rotate: (hash) => {
      db.prepare("INSERT OR REPLACE INTO relay_token VALUES(1,?)").run(hash);
    },
    accepts: (hash) => {
      const expected = db.prepare("SELECT hash FROM relay_token").pluck().get();
      return typeof expected === "string" && timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
    },
  };
}
export function rotateRelayToken(store: RelayDatabase, nonce: () => string) {
  return rotateToken(relayStore(store), nonce);
}

export function configuredRelay(store: RelayDatabase, dir: string, input: string, warn: (message: string) => void) {
  let url: string;
  try {
    url = relayUrl(input);
  } catch {
    warn("Relay setup failed: invalid URL");
    return null;
  }
  try {
    return openRelay(store, dir, url);
  } catch (error) {
    // All diagnoses are static because filesystem errors can echo paths and values.
    let reason = "invalid keys";
    if (error instanceof Error && "code" in error && error.code === "ENOENT") reason = "missing keys";
    if (error instanceof Error && error.message === "Relay needs mode 600") reason = "key permissions require mode 600";
    warn("Relay setup failed: " + reason);
    return null;
  }
}
function openRelay(store: RelayDatabase, dir: string, url: string) {
  return new Relay(
    relayStore(store),
    relayKeys(dir),
    relayRequest(url),
    () => Math.floor(Date.now() / 1000),
    () => randomBytes(16).toString("base64url"),
  );
}
export function runRelay(relay: Relay) {
  void relay.tick();
  const timer = setInterval(() => void relay.tick(), 10000);
  return async () => {
    clearInterval(timer);
    await relay.idle();
  };
}
