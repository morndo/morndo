// Session lanes on the fleet's agent channel (ADR-0046, slice mac-foundation-node). The shapes pinned here are the
// ones the node, the fleet and an older peer have to share: the session ops, the subscription and part frames, the
// caps that gate them, and a session lane id that can never be read as a tmux worker id.
import { describe, expect, it } from "vitest";
import {
  AgentFrames, ERROR_EXECUTED, FleetFrames, KEYED_OPS, LIMITS, OP_ARGS, OP_NAMES, OP_RESULTS, decodeValue, parseWorkerId, readOpError,
} from "../src/index.ts";
import * as proto from "../src/index.ts";
import * as z from "../src/z.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const LANE = `pc.session.${SID}`;
const STORE = "6b4e1a20-7c3d-4f5a-9b8e-1d2c3b4a5960";
const AS = { personId: "ada-lane" };

// Side effects carry a key, except session.input and session.resize: a retry would write twice, so they are never
// retried. session.action is a read, so it sits with the reads and a retry asks for the action again.
const SESSION_OPS = [
  "session.create", "session.list", "session.get", "session.send", "session.answer", "session.interrupt",
  "session.stop", "session.restart", "session.remove", "session.setModel", "session.setPermissionMode",
  "session.history", "session.item", "session.action", "session.input", "session.resize",
] as const;
const KEYED_SESSION_OPS = [
  "session.create", "session.send", "session.answer", "session.interrupt", "session.stop", "session.restart",
  "session.remove", "session.setModel", "session.setPermissionMode",
] as const;
const UNKEYED_SESSION_OPS = ["session.list", "session.get", "session.history", "session.item", "session.action", "session.input", "session.resize"] as const;

const summary = {
  sessionId: SID, laneId: LANE, title: "notes", engine: "claude", cwd: "/work/notes", state: "idle",
  pendingActions: 0, createdAt: "2026-11-28T12:00:00.000Z",
};
const createArgs = {
  as: AS, title: "notes", cwd: "/work/notes", engine: "claude", account: "ada", model: "sonnet-test",
  effort: "low", permissionMode: "default", prompt: "remember the note",
};

type SchemaMap = Record<string, z.ZodMiniType | undefined>;
const argsOf = OP_ARGS as SchemaMap;
const resultsOf = OP_RESULTS as SchemaMap;
const keyed = KEYED_OPS as ReadonlySet<string>;
const names = OP_NAMES as readonly string[];

const healthBase = {
  memTotal: 1, memAvailable: 1, psiSome10: null, psiFull10: 0.5, diskFreeHome: 1, load1: 0.1, tmuxOk: true,
  wallClock: 1, spoolDepth: 0, drops: 0,
};

function kind(schemas: Record<string, z.ZodMiniType>, message: unknown): string {
  return decodeValue(schemas, message).kind;
}

describe("session lanes on the agent channel", () => {
  it("names unavailable and rejected as refusals that were not executed, and keeps a daemon code on the error", () => {
    const executed = ERROR_EXECUTED as Record<string, string>;
    expect({ unavailable: executed.unavailable, rejected: executed.rejected }).toEqual({ unavailable: "no", rejected: "no" });
    // readOpError is what every peer uses. A code it does not know becomes internal/maybe and drops everything but
    // the message, so a daemon refusal would lose its code until rejected is one of the known codes.
    const throughReader = readOpError("rejected", "no", "cwd is not a path");
    expect(throughReader).toMatchObject({ code: "rejected", executed: "no", message: "cwd is not a path" });
    const decoded = decodeValue(AgentFrames, {
      v: 1, t: "res", id: "r1", invVersion: 0, store: STORE, ok: false,
      error: { code: "rejected", executed: "no", message: "cwd is not a path", detail: { rpcCode: -32602 } },
    });
    expect(decoded.kind).toBe("ok");
    if (decoded.kind !== "ok" || decoded.frame.t !== "res" || decoded.frame.ok) return;
    expect(decoded.frame.error).toMatchObject({
      code: "rejected", executed: "no", message: "cwd is not a path", detail: { rpcCode: -32602 },
    });
    const down = decodeValue(AgentFrames, {
      v: 1, t: "res", id: "r2", invVersion: 0, store: STORE, ok: false,
      error: { code: "unavailable", executed: "no", message: "the session daemon is not answering" },
    });
    expect(down.kind).toBe("ok");
    if (down.kind !== "ok" || down.frame.t !== "res" || down.frame.ok) return;
    expect(down.frame.error).toMatchObject({ code: "unavailable", executed: "no" });
  });

  it("declares every session op, keys the side effects, and leaves input and resize unkeyed", () => {
    expect(SESSION_OPS.filter(op => !names.includes(op))).toEqual([]);
    expect(KEYED_SESSION_OPS.filter(op => !keyed.has(op))).toEqual([]);
    expect(UNKEYED_SESSION_OPS.filter(op => keyed.has(op))).toEqual([]);
  });

  it("accepts session.create arguments and a result that names the session and its lane", () => {
    expect(SESSION_OPS.filter(op => argsOf[op] === undefined)).toEqual([]);
    expect(SESSION_OPS.filter(op => resultsOf[op] === undefined)).toEqual([]);
    const args = argsOf["session.create"];
    const result = resultsOf["session.create"];
    if (!args || !result) return;
    const parsed = z.safeParse(args, createArgs);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    // A hub cannot pass an environment. An unknown field is dropped, the same way the other op schemas work.
    const extra = z.safeParse(args, { ...createArgs, env: { PATH: "/hub/bin" } });
    expect(extra.success).toBe(true);
    if (extra.success) expect("env" in (extra.data as object)).toBe(false);
    expect(z.safeParse(args, { ...createArgs, title: "a\u0001b" }).success).toBe(false);
    expect(z.safeParse(args, { ...createArgs, title: "n".repeat(201) }).success).toBe(false);
    expect(z.safeParse(args, { ...createArgs, title: "" }).success).toBe(false);
    const { cwd: _cwd, ...withoutFolder } = createArgs;
    const omitted = z.safeParse(args, withoutFolder);
    expect(omitted.success, "session.create may omit cwd; the node makes the lane folder").toBe(true);
    if (omitted.success) expect("cwd" in (omitted.data as object)).toBe(false);
    expect(z.safeParse(args, { ...createArgs, cwd: "work/notes" }).success).toBe(false);
    expect(z.safeParse(result, { sessionId: SID, laneId: LANE }).success).toBe(true);
    // A send of 600 KiB still fits the op schema. The frame budget, not the schema, refuses it as too_large.
    const send = argsOf["session.send"];
    if (!send) return;
    expect(z.safeParse(send, { as: AS, sessionId: SID, text: "x".repeat(600_000) }).success).toBe(true);
  });

  it("accepts the other session ops' arguments and the results a client reads back", () => {
    expect(SESSION_OPS.filter(op => argsOf[op] === undefined)).toEqual([]);
    const samples: Record<string, { args: unknown; result: unknown }> = {
      "session.list": { args: { as: AS }, result: { sessions: [summary] } },
      "session.get": { args: { as: AS, sessionId: SID }, result: summary },
      "session.send": { args: { as: AS, sessionId: SID, text: "hello" }, result: { ok: true } },
      "session.answer": {
        args: { as: AS, sessionId: SID, actionId: "act-1", answer: { kind: "allow" } },
        result: { ok: true },
      },
      "session.interrupt": { args: { as: AS, sessionId: SID }, result: { ok: true } },
      "session.stop": { args: { as: AS, sessionId: SID, force: false }, result: { ok: true } },
      "session.restart": { args: { as: AS, sessionId: SID }, result: { ok: true } },
      "session.remove": { args: { as: AS, sessionId: SID }, result: { ok: true } },
      "session.setModel": { args: { as: AS, sessionId: SID, model: "sonnet-test" }, result: { ok: true } },
      "session.setPermissionMode": { args: { as: AS, sessionId: SID, mode: "default" }, result: { ok: true } },
      "session.history": { args: { as: AS, sessionId: SID }, result: { items: [], more: false } },
      "session.item": {
        args: { as: AS, sessionId: SID, itemId: "item-1" },
        result: { item: { itemId: "item-1", kind: "user", text: "hello" } },
      },
      "session.action": {
        args: { as: AS, sessionId: SID, actionId: "act-1" },
        result: { action: { actionId: "act-1", kind: "permission", input: { file_path: "notes.txt" } } },
      },
      "session.input": { args: { as: AS, sessionId: SID, data: "aGk=" }, result: { ok: true } },
      "session.resize": { args: { as: AS, sessionId: SID, cols: 80, rows: 24 }, result: { ok: true } },
    };
    const bad: string[] = [];
    for (const [op, sample] of Object.entries(samples)) {
      const args = argsOf[op];
      const result = resultsOf[op];
      if (!args || !result || !z.safeParse(args, sample.args).success || !z.safeParse(result, sample.result).success) bad.push(op);
    }
    expect(bad).toEqual([]);
  });

  it("accepts session.sub, session.credit and session.unsub from the fleet", () => {
    const sub = { v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 2 };
    const credit = { v: 1, t: "session.credit", subId: "sub-1", n: 2 };
    const unsub = { v: 1, t: "session.unsub", subId: "sub-1" };
    expect([sub, credit, unsub].map(m => kind(FleetFrames, m))).toEqual(["ok", "ok", "ok"]);
    const from = { ...sub, fromSeq: 4 };
    expect(kind(FleetFrames, from)).toBe("ok");
    const parsed = decodeValue(FleetFrames, from);
    if (parsed.kind === "ok") expect(parsed.frame).toMatchObject({ t: "session.sub", fromSeq: 4, credit: 2 });
    // n is a count of events still to send. Zero grants nothing and is not a credit frame.
    expect(kind(FleetFrames, { ...credit, n: 0 })).toBe("malformed");
  });

  it("accepts ev.session.snapshot, ev.session, ev.session.end and part from the node", () => {
    const snapshot = { v: 1, t: "ev.session.snapshot", subId: "sub-1", snapshot: { session: summary, items: [], pendingActions: [] } };
    const event = { v: 1, t: "ev.session", subId: "sub-1", seq: 1, event: { type: "state", state: "running" } };
    const end = { v: 1, t: "ev.session.end", subId: "sub-1", reason: "resync" };
    // n is the 0-based index of this slice and of is how many slices the message was cut into, the same numbering
    // memory.sync uses. data is the next slice of the message's JSON text.
    const part = { v: 1, t: "part", id: "r1", n: 0, of: 2, data: "{\"v\":1" };
    expect([snapshot, event, end, part].map(m => kind(AgentFrames, m))).toEqual(["ok", "ok", "ok", "ok"]);
    for (const reason of ["resync", "removed", "daemon_restart", "unsubscribed"]) {
      expect(kind(AgentFrames, { ...end, reason })).toBe("ok");
    }
    expect(kind(AgentFrames, { ...end, reason: "later" })).toBe("malformed");
    expect(kind(AgentFrames, { ...part, n: 2 })).toBe("malformed");
    expect(kind(AgentFrames, { ...part, of: 0 })).toBe("malformed");
  });

  // Hub relay round 05's ruling: the daemon's event time travels with the event. A node from before it sends none.
  it("carries the daemon's event time on ev.session, and still takes an event without one", () => {
    const at = "2026-11-29T06:12:30.123Z";
    const timed = decodeValue(AgentFrames, { v: 1, t: "ev.session", subId: "sub-1", seq: 3, event: { type: "state", state: "idle" }, at });
    expect(timed.kind).toBe("ok");
    if (timed.kind === "ok") expect(timed.frame).toMatchObject({ t: "ev.session", seq: 3, at });
    const plain = decodeValue(AgentFrames, { v: 1, t: "ev.session", subId: "sub-1", seq: 3, event: { type: "state", state: "idle" } });
    expect(plain.kind).toBe("ok");
    if (plain.kind === "ok") expect("at" in plain.frame).toBe(false);
    expect(kind(AgentFrames, { v: 1, t: "ev.session", subId: "sub-1", seq: 3, event: {}, at: "2026-11-29T06:12:30+01:00" })).toBe("ok");
    for (const bad of ["yesterday", "2026-11-29 06:12:30Z", 1764396750123]) {
      expect(kind(AgentFrames, { v: 1, t: "ev.session", subId: "sub-1", seq: 3, event: {}, at: bad }), String(bad)).toBe("malformed");
    }
  });

  it("keeps sessions, caps and sessiond on the messages that carry them", () => {
    const caps = proto as typeof proto & { CAP_SESSIONS?: string; CAP_PARTS?: string };
    expect({ sessions: caps.CAP_SESSIONS, parts: caps.CAP_PARTS }).toEqual({ sessions: "sessions", parts: "parts" });
    const inventory = decodeValue(AgentFrames, {
      v: 1, t: "ev.inventory", invVersion: 1,
      panes: [{ workerId: "pc.3fa2c1d0.1", window: "notes", cwd: "/work/notes", status: "idle", pid: 4 }],
      sessions: [summary],
    });
    expect(inventory.kind).toBe("ok");
    if (inventory.kind === "ok" && inventory.frame.t === "ev.inventory") {
      expect((inventory.frame as { sessions?: unknown }).sessions).toEqual([summary]);
      expect(inventory.frame.panes).toHaveLength(1);
    }
    const welcome = decodeValue(FleetFrames, {
      v: 1, t: "welcome", connEpoch: 1, ackSeq: 0, streamKnown: false, caps: ["parts", "sessions"],
    });
    expect(welcome.kind).toBe("ok");
    if (welcome.kind === "ok" && welcome.frame.t === "welcome") {
      expect((welcome.frame as { caps?: string[] }).caps).toEqual(["parts", "sessions"]);
    }
    const cases = [
      { state: "up", version: "9.9.9-test" },
      { state: "down", reason: "the session daemon is not answering" },
      { state: "absent" },
    ];
    const got = cases.map(sessiond => {
      const decoded = decodeValue(AgentFrames, { v: 1, t: "ev.health", health: { ...healthBase, sessiond } });
      if (decoded.kind !== "ok" || decoded.frame.t !== "ev.health") return decoded.kind;
      return (decoded.frame.health as { sessiond?: unknown }).sessiond;
    });
    expect(got).toEqual(cases);
  });

  it("gives a session lane an id a worker-id parser rejects, and parses it back", () => {
    const helpers = proto as typeof proto & {
      formatSessionLaneId?: (node: string, sessionId: string) => string;
      parseSessionLaneId?: (id: string) => { node: string; sessionId: string } | null;
      isSessionLaneId?: (id: string) => boolean;
    };
    expect({
      format: typeof helpers.formatSessionLaneId,
      parse: typeof helpers.parseSessionLaneId,
      is: typeof helpers.isSessionLaneId,
    }).toEqual({ format: "function", parse: "function", is: "function" });
    const format = helpers.formatSessionLaneId;
    const parse = helpers.parseSessionLaneId;
    const is = helpers.isSessionLaneId;
    if (!format || !parse || !is) return;
    expect(format("pc", SID)).toBe(LANE);
    expect(parse(LANE)).toEqual({ node: "pc", sessionId: SID });
    expect(is(LANE)).toBe(true);
    expect(parse("pc.3fa2c1d0.12")).toBeNull();
    expect(is("pc.3fa2c1d0.12")).toBe(false);
    expect(parse("pc.session.not.a-session")).toBeNull();
    expect(parseWorkerId(LANE)).toBeNull();
    expect(parseWorkerId("pc.3fa2c1d0.12")).toEqual({ node: "pc", server: "3fa2c1d0", pane: 12 });
    expect(() => format("PC", SID)).toThrow();
    expect(() => format("pc", "not a session")).toThrow();
  });

  it("bounds a reassembled part message at 32 MiB, pending parts at 64 MiB, and assembly at 30s", () => {
    const limits = LIMITS as typeof LIMITS & { partMessageBytes?: number; partPendingBytes?: number; partAssembleMs?: number };
    expect({
      partMessageBytes: limits.partMessageBytes,
      partPendingBytes: limits.partPendingBytes,
      partAssembleMs: limits.partAssembleMs,
    }).toEqual({ partMessageBytes: 32 << 20, partPendingBytes: 64 << 20, partAssembleMs: 30_000 });
  });

  it("lets an older peer keep the panes, the welcome and the health when sessions, caps and sessiond are added", () => {
    // The peer from before this slice has its own copy of the schemas, without the new fields. zod drops unknown
    // keys, so those messages still parse and the fields it does know stay.
    const oldInventory = z.object({
      v: z.literal(1), t: z.literal("ev.inventory"), invVersion: z.number(),
      panes: z.array(z.object({ workerId: z.string(), window: z.string(), cwd: z.string() })),
    });
    const oldWelcome = z.object({
      v: z.literal(1), t: z.literal("welcome"), connEpoch: z.number(), ackSeq: z.number(), streamKnown: z.boolean(),
    });
    const oldHealth = z.object({
      v: z.literal(1), t: z.literal("ev.health"),
      health: z.object({ tmuxOk: z.boolean(), wallClock: z.number() }),
    });
    const inventory = z.safeParse(oldInventory, {
      v: 1, t: "ev.inventory", invVersion: 3,
      panes: [{ workerId: "pc.3fa2c1d0.1", window: "notes", cwd: "/work/notes", status: "idle", pid: 4 }],
      sessions: [summary],
    });
    const welcome = z.safeParse(oldWelcome, {
      v: 1, t: "welcome", connEpoch: 4, ackSeq: 0, streamKnown: false, caps: ["parts"],
    });
    const health = z.safeParse(oldHealth, {
      v: 1, t: "ev.health", health: { ...healthBase, sessiond: { state: "up", version: "9.9.9-test" } },
    });
    expect(inventory.success && welcome.success && health.success).toBe(true);
    if (!inventory.success || !welcome.success || !health.success) return;
    expect(inventory.data.panes[0]?.window).toBe("notes");
    expect("sessions" in inventory.data).toBe(false);
    expect(welcome.data.connEpoch).toBe(4);
    expect("caps" in welcome.data).toBe(false);
    expect(health.data.health.tmuxOk).toBe(true);
    expect("sessiond" in health.data.health).toBe(false);
  });
});
