// A one-question ask writes invisible characters out the way an ask of several already does (web slice W5). The
// board's choice is still the original question and the original label. Made-up text only.
import { afterEach, describe, expect, it } from "vitest";
import { sessionAskOf, sessionAnswerOf, sessionAskView } from "../src/application/session-asks.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const LANE = `pc.session.${SID}`;
const AT = "2026-11-29T06:00:00.000Z";
const QUESTION = "Name the file?\u202E\nnext\u200B";
const LABEL = "alpha\u202E.txt\n\u200B";
const SHOWN_QUESTION = "Name the file?\\u{202E} next\\u{200B}";
const SHOWN_LABEL = "alpha\\u{202E}.txt \\u{200B}";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

let hub: InProcessHub | null = null;
afterEach(async () => { await hub?.close(); hub = null; });

describe("a one-question ask", () => {
  it("writes a direction override, a zero-width character and a line break out, and answers with the original text", async () => {
    const raw = {
      actionId: "a1", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "toolu_a1",
      input: {}, requestedAt: AT,
      questions: [{ question: QUESTION, options: [{ label: LABEL, description: "A sample\u202E file" }], multiSelect: false }],
    };
    const ask = sessionAskOf(raw);
    if (!ask) throw new Error("the ask did not parse");
    const opened = await startInProcessHub({ watch: { workers: () => [{ id: LANE, name: "notes" }], history: () => [], openQuestions: () => [], screen: () => undefined } });
    hub = opened;
    const sent: unknown[] = [];
    opened.escalations.bindSessions({
      asks: laneId => (laneId === LANE ? [ask] : []),
      answerAsk: async (_laneId, _actionId, answer) => { sent.push(answer); return { ok: true }; },
    });
    opened.escalations.poll();
    const cookie = await opened.cookie();
    const listed = await fetch(`${opened.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } });
    const body = await listed.json() as unknown;
    const item = isRecord(body) && Array.isArray(body.items) ? body.items.filter(isRecord).find(row => row.messageId === "a1") : null;
    const options = item && Array.isArray(item.options) ? item.options.filter(isRecord) : [];
    const key = options[0] && typeof options[0].key === "string" ? options[0].key : "";
    const answered = await opened.post(`/api/escalations/${encodeURIComponent(String(item?.id))}/answer`, { key, requestId: crypto.randomUUID() }, { cookie: `__Host-morndo=${cookie}` });
    expect({
      status: answered.status,
      title: item?.title ?? null,
      label: typeof options[0]?.label === "string" ? options[0].label : null,
      raw: JSON.stringify(item ?? null),
      sent,
      direct: sessionAnswerOf(ask, { kind: "option", key: "1" }),
      view: sessionAskView(ask).title,
    }).toEqual({
      status: 200,
      title: SHOWN_QUESTION,
      label: SHOWN_LABEL,
      raw: expect.not.stringContaining("\u202E"),
      sent: [{ kind: "answers", answers: { [QUESTION]: LABEL } }],
      direct: { kind: "answers", answers: { [QUESTION]: LABEL } },
      view: SHOWN_QUESTION,
    });
    expect(JSON.stringify(item ?? null)).not.toContain("\u200B");
  });
});
