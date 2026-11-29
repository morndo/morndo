// A session lane's asks on the board (hub relay R6a, round 07 F2 and F3), with a stub in place of the session: the
// scripted CLI of the real-fleet rig asks only two-question AskUserQuestions and fixed tool inputs, so a one-question
// ask, an input that holds a key, an input past the board's limit and a session that refuses once are scripted here.
// The hub, its board and its answer route are the real ones. Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { sessionAskOf, type SessionAnswer } from "../src/application/session-asks.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const LANE = `pc.session.${SID}`;
const AT = "2026-11-29T06:00:00.000Z";
// An API-key shape, built here so no key-like literal sits in the tree.
const SECRET = `sk-ant-api03-${"q".repeat(24)}`;

type Outcome = { ok: true } | { ok: false; executed: "no" | "maybe"; rpcCode: number | null };
type Stub = { calls: { actionId: string; answer: SessionAnswer }[] };
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

let hub: InProcessHub | null = null;
afterEach(async () => { await hub?.close(); hub = null; });

// A hub whose roster has one session lane, and a stub session behind it: `actions` are its open actions, `outcomes`
// what it answers, in turn (then ok). An answer it takes resolves its action.
async function boardWith(actions: Record<string, unknown>[], outcomes: Outcome[] = []): Promise<{ hub: InProcessHub; cookie: string; stub: Stub }> {
  const opened = await startInProcessHub({ watch: { workers: () => [{ id: LANE, name: "notes" }], history: () => [], openQuestions: () => [], screen: () => undefined } });
  hub = opened;
  let open = [...actions];
  const stub: Stub = { calls: [] };
  opened.escalations.bindSessions({
    asks: laneId => (laneId === LANE ? open.flatMap(a => { const ask = sessionAskOf(a); return ask ? [ask] : []; }) : []),
    answerAsk: async (_laneId, actionId, answer) => {
      stub.calls.push({ actionId, answer });
      const next = outcomes.shift() ?? { ok: true as const };
      if (next.ok) open = open.filter(a => a.actionId !== actionId);
      return next;
    },
  });
  opened.escalations.poll();
  return { hub: opened, cookie: await opened.cookie(), stub };
}

async function itemOf(h: InProcessHub, cookie: string, actionId: string): Promise<Record<string, unknown> | null> {
  h.escalations.poll();
  const res = await fetch(`${h.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } });
  const body = await res.json() as unknown;
  const items = isRecord(body) && Array.isArray(body.items) ? body.items.filter(isRecord) : [];
  return items.find(item => item.messageId === actionId) ?? null;
}

async function answer(h: InProcessHub, cookie: string, id: string, body: { key: string } | { text: string }): Promise<{ status: number; body: unknown }> {
  const res = await h.post(`/api/escalations/${encodeURIComponent(id)}/answer`, { ...body, requestId: crypto.randomUUID() }, { cookie: `__Host-morndo=${cookie}` });
  return { status: res.status, body: await res.json() as unknown };
}

const question = (actionId: string, questions: Record<string, unknown>[]) => ({
  actionId, kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: `toolu_${actionId}`,
  input: { questions }, requestedAt: AT, questions,
});
const bash = (actionId: string, command: string) => ({
  actionId, kind: "permission", title: "Bash", toolName: "Bash", toolUseId: `toolu_${actionId}`,
  description: "Check the service", input: { command, description: "Check the service" }, requestedAt: AT,
});
const labels = (item: Record<string, unknown> | null) =>
  (item && Array.isArray(item.options) ? item.options.flatMap(o => (isRecord(o) ? [String(o.label)] : [])) : []);

describe("a session lane's ask of one question", () => {
  // F3: a one-question ask is unchanged by the ruling for asks of several.
  it("is answered on the board, keyed by its question", async () => {
    const q = { question: "Which name should the file have?", options: [{ label: "alpha.txt" }, { label: "beta.txt" }], multiSelect: false };
    const { hub: h, cookie, stub } = await boardWith([question("a1", [q])]);
    const item = await itemOf(h, cookie, "a1");
    const pick = item && Array.isArray(item.options) ? item.options.find(o => isRecord(o) && o.label === "beta.txt") : null;
    const answered = item && isRecord(pick) ? await answer(h, cookie, String(item.id), { key: String(pick.key) }) : null;
    expect({ title: item?.title ?? null, labels: labels(item), status: answered?.status ?? null, sent: stub.calls.map(c => c.answer) }).toEqual({
      title: q.question, labels: ["alpha.txt", "beta.txt"], status: 200,
      sent: [{ kind: "answers", answers: { [q.question]: "beta.txt" } }],
    });
  });

  // F3: what the rewritten locked test guarded before. The session refuses an answer once: the ask stays open, and the
  // next answer is the session's to judge again.
  it("stays open when the session refuses an answer, and the next answer reaches the session again", async () => {
    const q = { question: "Which name should the file have?", options: [{ label: "alpha.txt" }, { label: "beta.txt" }], multiSelect: false };
    const { hub: h, cookie, stub } = await boardWith([question("a2", [q])], [{ ok: false, executed: "no", rpcCode: -32602 }]);
    const item = await itemOf(h, cookie, "a2");
    const id = String(item?.id);
    const refused = await answer(h, cookie, id, { key: "1" });
    const between = await itemOf(h, cookie, "a2");
    const taken = await answer(h, cookie, id, { key: "1" });
    expect({ refused: refused.status, open: between?.status ?? null, taken: taken.status, sent: stub.calls.length }).toEqual({
      refused: 409, open: "open", taken: 200, sent: 2,
    });
  });
});

describe("a session lane's ask of several questions", () => {
  // F3: answered in the lane. The board refuses an answer itself, sends nothing, and keeps the ask open.
  it("refuses a board answer with the lane's words, sends nothing to the session, and stays open", async () => {
    const qs = [
      { question: "Which name should the file have?", options: [{ label: "alpha.txt" }], multiSelect: false },
      { question: "Which sections should it have?", options: [{ label: "Intro" }], multiSelect: true },
    ];
    const { hub: h, cookie, stub } = await boardWith([question("a3", qs)]);
    const item = await itemOf(h, cookie, "a3");
    const answered = await answer(h, cookie, String(item?.id), { text: "alpha.txt" });
    const after = await itemOf(h, cookie, "a3");
    expect({
      labels: labels(item), answerBy: item?.answerBy ?? null, laneId: item?.laneId ?? null,
      status: answered.status, message: isRecord(answered.body) ? answered.body.message ?? null : null,
      sent: stub.calls.length, open: after?.status ?? null,
    }).toEqual({
      labels: [], answerBy: "screen", laneId: cockpitLaneId(LANE),
      status: 409, message: "Answer this in the lane: it asks 2 questions.", sent: 0, open: "open",
    });
  });
});

describe("a session lane's permission on the board", () => {
  // F2: what will run is on the board, through the hub's redaction: a key in it is blanked and said to be hidden.
  it("shows the command with a key in it blanked and marked as hidden", async () => {
    const command = `curl -H "x-api-key: ${SECRET}" https://status.example.test/health`;
    const { hub: h, cookie } = await boardWith([bash("a4", command)]);
    const item = await itemOf(h, cookie, "a4");
    const shown = item ? `${String(item.title)}\n${typeof item.context === "string" ? item.context : ""}` : "";
    expect({
      key: shown.includes(SECRET),
      command: shown.includes("curl -H") && shown.includes("https://status.example.test/health"),
      blanked: shown.includes("[redacted]"),
      hidden: /hidden/i.test(shown),
      allow: labels(item).includes("Allow"),
    }).toEqual({ key: false, command: true, blanked: true, hidden: true, allow: true });
  });

  // F2: an input past the board's limit is shown cut, with Deny and the lane only. An Allow sent anyway is refused.
  it("offers no Allow for an input past the board's limit, and refuses an Allow sent anyway", async () => {
    const command = Array.from({ length: 60 }, (_, i) => `echo step ${i + 1}`).join("\n");
    const { hub: h, cookie, stub } = await boardWith([bash("a5", command)]);
    const item = await itemOf(h, cookie, "a5");
    const context = item && typeof item.context === "string" ? item.context : "";
    const allow = await answer(h, cookie, String(item?.id), { key: "allow" });
    expect({
      labels: labels(item), laneId: item?.laneId ?? null,
      first: context.includes("echo step 1\n"), last: context.includes("echo step 60"), more: /\d+ more lines?\b/.test(context),
      allow: allow.status, sent: stub.calls.length,
    }).toEqual({
      labels: ["Deny"], laneId: cockpitLaneId(LANE), first: true, last: false, more: true, allow: 409, sent: 0,
    });
  });
});
