// A client of the hub's /api/cockpit/sessions that speaks it as the Mac core does (crates/morndo-core/src/session_relay.rs
// and session_relay/wire.rs): `initialize` as id 0 with the client name "Morndo", then ids from 1 on each connection,
// one JSON-RPC request per text frame in the core's field order, 32 MiB frames, one cursor per subscription. Every
// frame it gets goes through the checks the core and the app make (LaneRelay.swift decodes each session.event as the
// protocol's EventEnvelope). A frame the core would drop, ignore or answer with a fresh snapshot is written to
// `problems` with the reason, and the client goes on, so a test can read what the app would have been left with.
import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { WebSocket, type RawData } from "ws";
import { ROOT } from "../fleet-harness.ts";

export type RpcError = { code: number; message: string; data?: unknown };
export type Reply = { id: number | string | null; result?: unknown; error?: RpcError };
export type Envelope = { sessionId: string; seq: number; at: string; event: Record<string, unknown> };
export type Refusal = { status: number; headers: IncomingHttpHeaders; body: string };

export type CoreRelay = {
  readonly status: number;
  readonly opened: boolean;
  readonly refusal: Refusal | null;
  readonly closeCode: number | null;
  readonly pings: number;
  frames: unknown[];
  problems: string[];
  /** session.event params the core handed on for this session, in the order it took them. */
  envelopes(sessionId: string): Envelope[];
  /** Events of this session the core skipped because it already had that seq. */
  repeats(sessionId: string): number[];
  notices(method: string): Record<string, unknown>[];
  initialize(ms?: number): Promise<Reply | null>;
  call(method: string, params: Record<string, unknown>, o?: { id?: number; key?: string; ms?: number }): Promise<Reply | null>;
  subscribe(sessionId: string, fromSeq?: number, ms?: number): Promise<Reply | null>;
  raw(frame: unknown): void;
  waitFor<T>(f: () => T | null | undefined | false, ms?: number): Promise<T | null>;
  closed(ms: number): Promise<number | null>;
  stop(): void;
};

type Sub = { state: "pending" | "active" | "restore"; next: number; fromSeq: number | null };
type Waiting = { resolve: (reply: Reply) => void; subscribe: { sessionId: string; fromSeq: number | null } | null };

const MAX_BYTES = 32 * 1024 * 1024;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function utf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data).toString("utf8");
}

// The session protocol's schema, the one the app's types are generated from (packages/session-api).
type Check = { (value: unknown): boolean; errors?: { instancePath?: string; message?: string }[] | null };
type Ajv = { addKeyword(name: string): void; addFormat(name: string, f: { type: "number"; validate: (n: number) => boolean }): void; addSchema(s: unknown, key: string): void; getSchema(key: string): Check | undefined };
const require = createRequire(import.meta.url);
const loaded = require("ajv/dist/2020.js") as (new (o: { allErrors: boolean; strict: boolean }) => Ajv) | { default: new (o: { allErrors: boolean; strict: boolean }) => Ajv };
const AjvCtor = typeof loaded === "function" ? loaded : loaded.default;
const addFormats = require("ajv-formats") as (ajv: Ajv, formats: string[]) => void;
const ajv = new AjvCtor({ allErrors: false, strict: true });
addFormats(ajv, ["date-time"]);
const ints: [string, (n: number) => boolean][] = [
  ["int32", n => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647],
  ["uint32", n => Number.isInteger(n) && n >= 0 && n <= 4294967295],
  ["uint16", n => Number.isInteger(n) && n >= 0 && n <= 65535],
  ["int64", n => Number.isSafeInteger(n)],
  ["uint64", n => Number.isSafeInteger(n) && n >= 0],
  ["double", n => Number.isFinite(n)],
];
for (const [name, validate] of ints) ajv.addFormat(name, { type: "number", validate });
ajv.addKeyword("x-protocol-version");
ajv.addSchema(JSON.parse(readFileSync(`${ROOT}/crates/session-api/schema/session.schema.json`, "utf8")) as unknown, "session");

/** Errors for `value` against one `$defs` entry of the session protocol; empty when it fits. */
export function sessionSchemaErrors(def: string, value: unknown): string[] {
  const check = ajv.getSchema(`session#/$defs/${def}`);
  if (!check) return [`no definition ${def}`];
  if (check(value)) return [];
  return (check.errors ?? []).map(e => `${e.instancePath ?? ""} ${e.message ?? "invalid"}`.trim());
}

export function openCoreRelay(base: string, o: { path?: string; headers?: Record<string, string>; autoPong?: boolean } = {}): Promise<CoreRelay> {
  return new Promise(settle => {
    const frames: unknown[] = [];
    const problems: string[] = [];
    const subs = new Map<string, Sub>();
    const envelopes = new Map<string, Envelope[]>();
    const repeats = new Map<string, number[]>();
    const notices = new Map<string, Record<string, unknown>[]>();
    const waiting = new Map<number | string, Waiting>();
    let status = 0;
    let opened = false;
    let refusal: Refusal | null = null;
    let closeCode: number | null = null;
    let pings = 0;
    let nextId = 1;
    let done = false;
    const ws = new WebSocket(base.replace(/^http/, "ws") + (o.path ?? "/api/cockpit/sessions"), {
      headers: o.headers ?? {}, maxPayload: MAX_BYTES, autoPong: o.autoPong ?? true,
    });
    const finish = () => { if (done) return; done = true; clearTimeout(timer); settle(relay); };
    const timer = setTimeout(finish, 3000);
    const problem = (why: string) => { problems.push(why); };

    const onNotice = (method: string, params: unknown) => {
      if (method === "session.event") {
        if (!isRecord(params) || typeof params.sessionId !== "string") {
          problem(`session.event without a sessionId in params (keys: ${isRecord(params) ? Object.keys(params).join(",") : typeof params}): the core ignores it`);
          return;
        }
        const sessionId = params.sessionId;
        const sub = subs.get(sessionId);
        if (!sub || sub.state !== "active") {
          if (!sub || sub.state === "pending") problem(`session.event for ${sessionId} before the core had a subscription to it: ignored`);
          return;
        }
        if (typeof params.seq !== "number") {
          problem(`session.event for ${sessionId} without a seq: the core drops the subscription for a fresh snapshot`);
          sub.state = "restore";
          return;
        }
        if (params.seq < sub.next) { repeats.set(sessionId, [...(repeats.get(sessionId) ?? []), params.seq]); return; }
        if (params.seq > sub.next) {
          problem(`session.event for ${sessionId} with seq ${params.seq} where the core waited for ${sub.next}: the core drops the subscription for a fresh snapshot`);
          sub.state = "restore";
          return;
        }
        const errors = sessionSchemaErrors("EventEnvelope", params);
        if (errors.length > 0) problem(`session.event seq ${params.seq} the app cannot read as an EventEnvelope (${errors.join("; ")}): it subscribes again`);
        envelopes.set(sessionId, [...(envelopes.get(sessionId) ?? []), params as unknown as Envelope]);
        sub.next = params.seq + 1;
        return;
      }
      const record = isRecord(params) ? params : {};
      notices.set(method, [...(notices.get(method) ?? []), record]);
      if (method === "session.unsubscribed") {
        if (typeof record.sessionId !== "string" || typeof record.reason !== "string") problem("session.unsubscribed without a sessionId and a reason: the app cannot read it");
        else subs.delete(record.sessionId);
      } else if (method === "session.resync" && typeof record.sessionId === "string") {
        const sub = subs.get(record.sessionId);
        if (sub?.state === "active") sub.state = "restore";
      }
    };

    const onSubscribed = (sessionId: string, fromSeq: number | null, reply: Reply) => {
      if (reply.error) { subs.delete(sessionId); return; }
      const errors = sessionSchemaErrors("SubscribeResult", reply.result);
      const result = isRecord(reply.result) ? reply.result : {};
      const next = typeof result.nextSeq === "number" ? result.nextSeq : 0;
      if (result.mode === "snapshot" && next > 0 && isRecord(result.snapshot)) {
        if (errors.length > 0) problem(`subscribe result for ${sessionId} the app cannot read (${errors.join("; ")})`);
        subs.set(sessionId, { state: "active", next, fromSeq });
        return;
      }
      if (result.mode === "replay" && fromSeq !== null && next === fromSeq) {
        subs.set(sessionId, { state: "active", next, fromSeq });
        return;
      }
      problem(`subscribe result for ${sessionId} the core cannot use (mode ${String(result.mode)}, nextSeq ${String(result.nextSeq)}, asked fromSeq ${String(fromSeq)}): InvalidResponse`);
      subs.delete(sessionId);
    };

    ws.on("message", (data: RawData, binary: boolean) => {
      const text = utf8(data);
      let value: unknown = text;
      try { value = JSON.parse(text) as unknown; } catch { /* kept as text */ }
      frames.push(value);
      if (binary) { problem("a binary frame: the core drops the connection"); return; }
      if (!isRecord(value) || value.jsonrpc !== "2.0") {
        const shape = isRecord(value) ? `keys ${Object.keys(value).join(",")}` : "not a JSON object";
        problem(`a frame that is not JSON-RPC 2.0 (${shape}): the core drops the connection (InvalidResponse)`);
        return;
      }
      if (typeof value.method === "string") { onNotice(value.method, value.params); return; }
      const id = typeof value.id === "number" || typeof value.id === "string" ? value.id : null;
      const pending = id === null ? undefined : waiting.get(id);
      if (!pending) { problem(`a reply to id ${String(value.id)}, which the core is not waiting for: dropped`); return; }
      waiting.delete(id as number | string);
      let error: RpcError | undefined;
      if (value.error !== undefined && value.error !== null) {
        const e = isRecord(value.error) ? value.error : {};
        if (typeof e.code !== "number" || !Number.isInteger(e.code) || typeof e.message !== "string") {
          problem(`an error the core cannot read (${JSON.stringify(value.error).slice(0, 200)}): InvalidResponse`);
        }
        error = { code: typeof e.code === "number" ? e.code : 0, message: typeof e.message === "string" ? e.message : "", ...("data" in e ? { data: e.data } : {}) };
      } else if (!("result" in value)) {
        problem(`a reply to id ${String(id)} with neither a result nor an error: InvalidResponse`);
      }
      const reply: Reply = { id, ...(error ? { error } : { result: value.result }) };
      if (pending.subscribe) onSubscribed(pending.subscribe.sessionId, pending.subscribe.fromSeq, reply);
      pending.resolve(reply);
    });
    ws.on("ping", () => { pings += 1; });
    ws.on("close", code => {
      closeCode = code;
      for (const [id, w] of [...waiting]) { waiting.delete(id); w.resolve({ id, error: { code: 0, message: `the socket closed ${code} before the reply` } }); }
    });
    ws.on("error", () => {});
    ws.on("unexpected-response", (_req, res) => {
      status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => { refusal = { status, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }; finish(); });
      res.on("error", () => finish());
    });
    ws.on("open", () => { opened = true; status = 101; finish(); });

    const ask = (id: number | string, method: string, params: Record<string, unknown>, ms: number, subscribe: Waiting["subscribe"]): Promise<Reply | null> => {
      if (ws.readyState !== WebSocket.OPEN) return Promise.resolve(null);
      return new Promise(resolve => {
        const giveUp = setTimeout(() => { waiting.delete(id); resolve(null); }, ms);
        waiting.set(id, { resolve: reply => { clearTimeout(giveUp); resolve(reply); }, subscribe });
        ws.send(`{"jsonrpc":"2.0","method":${JSON.stringify(method)},"id":${JSON.stringify(id)},"params":${JSON.stringify(params)}}`);
      });
    };

    const relay: CoreRelay = {
      get status() { return status; },
      get opened() { return opened; },
      get refusal() { return refusal; },
      get closeCode() { return closeCode; },
      get pings() { return pings; },
      frames, problems,
      envelopes: sessionId => envelopes.get(sessionId) ?? [],
      repeats: sessionId => repeats.get(sessionId) ?? [],
      notices: method => notices.get(method) ?? [],
      async initialize(ms = 8000) {
        const reply = await ask(0, "initialize", { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } }, ms, null);
        if (reply && !reply.error) {
          const errors = sessionSchemaErrors("InitializeResult", reply.result);
          const version = isRecord(reply.result) && typeof reply.result.protocolVersion === "string" ? reply.result.protocolVersion : "";
          if (version.split(".")[0] !== "1") problem(`initialize answered protocol ${version || "none"}: the core wants major 1`);
          if (errors.length > 0) problem(`initialize result the app cannot read (${errors.join("; ")})`);
        }
        return reply;
      },
      call(method, params, c = {}) {
        const id = c.id ?? nextId++;
        const args = c.key === undefined ? params : { ...params, idempotencyKey: c.key };
        return ask(id, method, args, c.ms ?? 8000, null);
      },
      subscribe(sessionId, fromSeq, ms = 8000) {
        const id = nextId++;
        const from = fromSeq === undefined ? null : fromSeq;
        const known = subs.get(sessionId);
        subs.set(sessionId, { state: "pending", next: known?.next ?? 0, fromSeq: from });
        return ask(id, "session.subscribe", from === null ? { sessionId } : { sessionId, fromSeq: from }, ms, { sessionId, fromSeq: from });
      },
      raw(frame) { if (ws.readyState === WebSocket.OPEN) ws.send(typeof frame === "string" ? frame : JSON.stringify(frame)); },
      async waitFor(f, ms = 8000) {
        const end = Date.now() + ms;
        for (;;) {
          const v = f();
          if (v) return v;
          if (Date.now() >= end) return null;
          await new Promise(r => setTimeout(r, 20));
        }
      },
      closed(ms) {
        if (closeCode !== null || !opened) return Promise.resolve(closeCode);
        return new Promise(resolve => {
          const giveUp = setTimeout(() => resolve(closeCode), ms);
          ws.once("close", code => { clearTimeout(giveUp); resolve(code); });
        });
      },
      stop() { ws.terminate(); },
    };
  });
}
