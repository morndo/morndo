// The relay puts a redacted question or choice back to the text the runtime asked, and refuses when two of them
// blank to one string (web slice W4). The follow holds the original; the client only has what the relay showed.
// The assignment is made up.
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { redactKeyMaterial } from "@morndo/protocol";
import { relayCockpitSessions } from "../src/adapters/session-relay.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { sessionAskOf, type SessionAsk } from "../src/application/session-asks.ts";
import type { SessionLanes } from "../src/application/session-lanes.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AT = "2026-11-29T06:00:00.000Z";
const QUESTION = "Where should API_TOKEN=abc123literal be kept?";
const LABEL = "vault API_TOKEN=zzz999literal";
const SAME = "Keep API_TOKEN=abc123literal";
const OTHER = "Keep API_TOKEN=zzz999literal";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

class StubSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: unknown[] = [];
  send(text: string): void { this.sent.push(JSON.parse(text) as unknown); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.close(); }
  ping(): void {}
}

function askOf(questions: { question: string; label: string }[]): SessionAsk {
  const ask = sessionAskOf({
    actionId: "a1", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "toolu_a1",
    input: {}, requestedAt: AT,
    questions: questions.map(q => ({ question: q.question, options: [{ label: q.label }], multiSelect: false })),
  });
  if (!ask) throw new Error("the ask did not parse");
  return ask;
}

async function answer(ask: SessionAsk, answers: Record<string, string>): Promise<{ forwarded: unknown; error: string | null }> {
  const forwarded: unknown[] = [];
  const lane = { node: "pc", sessionId: SID, laneId: `pc.session.${SID}`, title: "notes", engine: "claude", state: "waiting", pending: 1, cwd: "/work/notes" };
  const lanes = {
    onGone: () => () => {},
    onHostDown: () => () => {},
    lane: (sessionId: string) => (sessionId === SID ? lane : null),
    openAsk: () => ask,
    subscribe: () => ({ detach() {} }),
    op: async (_node: string, _op: string, params: Record<string, unknown>) => { forwarded.push(params); return { ok: true as const, result: { ok: true } }; },
    hostUp: async () => true,
  };
  const ws = new StubSocket();
  relayCockpitSessions(ws as unknown as WebSocket, {
    lanes: lanes as unknown as SessionLanes, pingMs: 60_000, version: "0.0.0-test",
    caller: { check: () => ({}) as Authenticated, mayAct: () => true },
  });
  const message = (frame: unknown) => ws.emit("message", Buffer.from(JSON.stringify(frame)), false);
  const wait = () => new Promise(resolve => setTimeout(resolve, 30));
  message({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } } });
  await wait();
  message({ jsonrpc: "2.0", id: 1, method: "session.answer", params: { sessionId: SID, actionId: "a1", answer: { kind: "answers", answers } } });
  await wait();
  const reply = ws.sent.filter(isRecord).find(frame => frame.id === 1);
  const error = isRecord(reply?.error) && typeof reply.error.message === "string" ? reply.error.message : null;
  return { forwarded: forwarded[0] ?? null, error };
}

describe("a relay answer the client built from redacted text", () => {
  it("sends the runtime the original question and the original choice", async () => {
    const shownQuestion = redactKeyMaterial(QUESTION);
    const shownLabel = redactKeyMaterial(LABEL);
    expect(shownQuestion).not.toBe(QUESTION);
    const { forwarded, error } = await answer(askOf([{ question: QUESTION, label: LABEL }]), { [shownQuestion]: shownLabel });
    expect({ error, forwarded }).toEqual({
      error: null,
      forwarded: { sessionId: SID, actionId: "a1", answer: { kind: "answers", answers: { [QUESTION]: LABEL } } },
    });
  });

  it("refuses when two questions blank to the same text, and does not guess", async () => {
    expect(redactKeyMaterial(SAME)).toBe(redactKeyMaterial(OTHER));
    const { forwarded, error } = await answer(
      askOf([{ question: SAME, label: "the sample vault" }, { question: OTHER, label: "the sample vault" }]),
      { [redactKeyMaterial(SAME)]: "the sample vault" },
    );
    expect(forwarded).toBeNull();
    expect(error ?? "").toMatch(/look the same once hidden text is removed/);
    expect(error ?? "").not.toContain("abc123literal");
  });

  it("refuses when two choices blank to the same text", async () => {
    const ask = sessionAskOf({
      actionId: "a1", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "toolu_a1",
      input: {}, requestedAt: AT,
      questions: [{ question: "Which copy should I keep?", options: [{ label: SAME }, { label: OTHER }], multiSelect: false }],
    });
    if (!ask) throw new Error("the ask did not parse");
    const { forwarded, error } = await answer(ask, { "Which copy should I keep?": redactKeyMaterial(SAME) });
    expect(forwarded).toBeNull();
    expect(error ?? "").toMatch(/look the same once hidden text is removed/);
  });
});
