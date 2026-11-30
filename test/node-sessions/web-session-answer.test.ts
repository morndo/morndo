// Asks answered through the real hub and the real session daemon (web slice W4). The client answers with the
// question text the relay showed it. A question that holds a made-up assignment is blanked on the way out, so the
// hub has to put the daemon's own text back before the runtime will take the answer. Two questions that blank to
// the same text are refused, not guessed. A cut permission is not allowed until session.action has been read and
// its inputSha256 is sent back.
import { chmod } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CoreRelay, Reply } from "./core-relay.ts";
import { startRig, type HubRig, type Lane, type Rig } from "./hub-relay-rig.ts";

const SCRIPT = fileURLToPath(new URL("./ask-claude.mjs", import.meta.url));
const SECRET = "Where should API_TOKEN=abc123literal be kept?";
const NOTE = "a short note";
const CUT = 80 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type ShownQuestion = { question: string; multiSelect: boolean; options: string[] };

function questionsOf(reply: Reply | null): { actionId: string; questions: ShownQuestion[]; truncated: boolean; content: string } | null {
  const result = isRecord(reply?.result) ? reply.result : null;
  const snapshot = result && isRecord(result.snapshot) ? result.snapshot : null;
  const actions = snapshot && Array.isArray(snapshot.pendingActions) ? snapshot.pendingActions.filter(isRecord) : [];
  const action = actions[0];
  if (!action || typeof action.actionId !== "string") return null;
  const questions = Array.isArray(action.questions) ? action.questions.filter(isRecord).flatMap(q => {
    if (typeof q.question !== "string") return [];
    const options = Array.isArray(q.options) ? q.options.filter(isRecord).flatMap(o => typeof o.label === "string" ? [o.label] : []) : [];
    return [{ question: q.question, multiSelect: q.multiSelect === true, options }];
  }) : [];
  const input = isRecord(action.input) ? action.input : {};
  return {
    actionId: action.actionId, questions, truncated: action.truncated === true,
    content: typeof input.content === "string" ? input.content : "",
  };
}

function answerMap(questions: ShownQuestion[]): Record<string, string | string[]> {
  const answers: Record<string, string | string[]> = {};
  for (const q of questions) {
    if (q.multiSelect) answers[q.question] = q.options;
    else if (q.options.length > 0) answers[q.question] = q.options[0] ?? "";
    else answers[q.question] = NOTE;
  }
  return answers;
}

describe("an ask answered through the hub's relay", () => {
  let rig: Rig;
  let hr: HubRig | null = null;
  beforeAll(async () => {
    await chmod(SCRIPT, 0o755);
    rig = await startRig({ claudeBin: SCRIPT });
  }, 120_000);
  afterEach(async () => {
    await hr?.close();
    hr = null;
    await rig?.sweep();
  });
  afterAll(async () => { await rig?.close(); });

  async function relayFor(lane: Lane): Promise<CoreRelay> {
    hr = await rig.hub();
    const relay = await hr.relay({ cookie: true });
    await relay.initialize();
    expect(await hr.live(relay, lane.sessionId)).toBe(true);
    return relay;
  }

  it("restores a redacted question, answers several in one go, and reads a cut approval whole before allowing it", async () => {
    const lane = await rig.session("sample", { prompt: "SCENARIO questions" });
    await rig.action(lane.sessionId);
    const relay = await relayFor(lane);
    const shown = await rig.until("the relay's questions", async () => {
      const pending = questionsOf(await relay.subscribe(lane.sessionId));
      return pending && pending.questions.length === 4 ? pending : null;
    });
    const wire = JSON.stringify(shown.questions);
    expect(wire, "the relay blanks the made-up assignment before the client sees the question").not.toContain("abc123literal");
    expect(wire).toContain("API_TOKEN=[redacted]");
    const reply = await relay.call("session.answer", {
      sessionId: lane.sessionId, actionId: shown.actionId, answer: { kind: "answers", answers: answerMap(shown.questions) },
    }, { ms: 20_000 });
    expect(reply?.error ?? null, "the hub forwards the redacted question, which the runtime does not know").toBeNull();
    const told = await rig.until("the runtime accepted the original question", async () => {
      const text = (await rig.history(lane.sessionId)).map(item => JSON.stringify(item)).join("\n");
      return text.includes(SECRET) ? text : null;
    });
    expect(told).toContain("alpha.txt");
    expect(told).toContain(NOTE);

    const cutLane = await rig.session("cut", { prompt: "SCENARIO cut" });
    const cutAction = await rig.action(cutLane.sessionId);
    await hr?.close();
    hr = null;
    const cutRelay = await relayFor(cutLane);
    const pending = await rig.until("the cut permission on the relay", async () => {
      const next = questionsOf(await cutRelay.subscribe(cutLane.sessionId));
      return next?.truncated ? next : null;
    });
    expect(pending.content.length).toBeLessThan(CUT);
    const bare = await cutRelay.call("session.answer", {
      sessionId: cutLane.sessionId, actionId: String(cutAction.actionId), answer: { kind: "allow" },
    }, { ms: 20_000 });
    expect(bare?.error?.code ?? null).toBe(-32012);
    const whole = await cutRelay.call("session.action", {
      sessionId: cutLane.sessionId, actionId: String(cutAction.actionId),
    }, { ms: 20_000 });
    const action = isRecord(whole?.result) && isRecord(whole.result.action) ? whole.result.action : null;
    const input = action && isRecord(action.input) ? action.input : null;
    const sha = action && typeof action.inputSha256 === "string" ? action.inputSha256 : "";
    expect(typeof input?.content === "string" ? input.content.length : 0).toBe(CUT);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const allowed = await cutRelay.call("session.answer", {
      sessionId: cutLane.sessionId, actionId: String(cutAction.actionId), answer: { kind: "allow", inputSha256: sha },
    }, { ms: 20_000 });
    expect(allowed?.error ?? null).toBeNull();
    const wrote = await rig.until("the runtime took the fingerprint", async () => {
      const text = (await rig.history(cutLane.sessionId)).map(item => JSON.stringify(item)).join("\n");
      return text.includes("content intact: true") ? text : null;
    });
    expect(wrote).toContain("content intact: true");
  }, 120_000);

  it("refuses an answer when two questions blank to the same text", async () => {
    const lane = await rig.session("collide", { prompt: "SCENARIO collide" });
    await rig.action(lane.sessionId);
    const relay = await relayFor(lane);
    const shown = await rig.until("the two questions the relay cannot tell apart", async () => {
      const pending = questionsOf(await relay.subscribe(lane.sessionId));
      return pending && pending.questions.length === 2 ? pending : null;
    });
    expect(shown.questions.map(q => q.question)).toEqual(["Keep API_TOKEN=[redacted]", "Keep API_TOKEN=[redacted]"]);
    const reply = await relay.call("session.answer", {
      sessionId: lane.sessionId,
      actionId: shown.actionId,
      answer: { kind: "answers", answers: { "Keep API_TOKEN=[redacted]": "the sample vault" } },
    }, { ms: 20_000 });
    expect(reply?.error?.message ?? "", "a collision is refused, never guessed").toMatch(/look the same once hidden text is removed/);
    expect(JSON.stringify(reply?.error ?? null)).not.toContain("abc123literal");
    const info = await rig.info(lane.sessionId);
    expect(info?.pendingActions ?? 0).toBeGreaterThan(0);
  }, 120_000);
});
