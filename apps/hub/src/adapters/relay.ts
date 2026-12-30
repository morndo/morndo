import { createPrivateKey, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import {
  Relay,
  initial,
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
    const reader = response.body?.getReader();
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
    const body: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (response.ok) return body;
    if (
      response.status === 409 &&
      op === "lease" &&
      body &&
      typeof body === "object" &&
      "error" in body &&
      body.error === "old_state"
    )
      return { error: "old_state" };
    throw new Error("Relay refused");
  };
}

export function relayStore(db: Database.Database): RelayStore {
  const put = db.prepare("INSERT OR REPLACE INTO relay_questions VALUES(?,?)");
  const charge = db.prepare(
    "INSERT OR IGNORE INTO relay_calls SELECT ?,? WHERE (SELECT count(*) FROM relay_calls WHERE day=?)<2",
  );
  const append = db.prepare("INSERT INTO relay_rows VALUES(?,?,?)");
  // Each decision and each read page sees the latest stop, including writes by the console.
  const change = db.transaction(<T>(now: number, fn: (h: Home) => T) => {
    const saved = db.prepare("SELECT data FROM relay_control").pluck().get() as string | undefined;
    const control: Control = saved ? JSON.parse(saved) : initial();
    const talks = new Map<string, Talk>();
    const all = db.prepare("SELECT data FROM relay_questions ORDER BY talk").pluck().all() as string[];
    for (const data of all) {
      const t: Talk = JSON.parse(data);
      const newest = Math.max(t.report?.time ?? 0, t.question?.time ?? 0, t.answer?.time ?? 0);
      if (newest < now - 90 * 86400) db.prepare("DELETE FROM relay_questions WHERE talk=?").run(t.talk);
      else talks.set(t.talk, t);
    }
    const result = fn({
      control,
      talks,
      append: (r) => {
        append.run(r.row, r.time, JSON.stringify(r));
      },
      charge: (talk) => charge.run(talk, talk.slice(0, 10), talk.slice(0, 10)).changes === 1,
    });
    db.prepare("DELETE FROM relay_calls WHERE day < ?").run(
      new Date((now - 90 * 86400) * 1000).toISOString().slice(0, 10),
    );
    const next = JSON.stringify(control);
    if (next !== saved) db.prepare("INSERT OR REPLACE INTO relay_control VALUES(1,?)").run(next);
    const previous = new Set(all);
    for (const t of talks.values()) {
      const data = JSON.stringify(t);
      if (!previous.has(data)) put.run(t.talk, data);
    }
    db.prepare("DELETE FROM relay_rows WHERE time<?").run(now - 90 * 86400);
    return result;
  });
  return {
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
export function openRelay(db: Database.Database, dir: string, url: string) {
  return new Relay(
    relayStore(db),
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
