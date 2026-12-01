// A session ask keeps its lane on the board for a simple question and after it settles (web slice round 09).
// The lead is Claude and the lane title is the project. Synthetic data only.
import { afterEach, expect, it } from "vitest";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { sessionAskOf } from "../src/application/session-asks.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const LANE = `pc.session.${SID}`;
const TITLE = "Harbour notes";
const AT = "2026-11-29T06:00:00.000Z";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const question = {
  actionId: "q-colour", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "toolu_colour",
  input: { questions: [{ question: "Which colour?", options: [{ label: "Blue" }, { label: "Green" }], multiSelect: false }] },
  requestedAt: AT,
  questions: [{ question: "Which colour?", header: "Colour", options: [{ label: "Blue" }, { label: "Green" }], multiSelect: false }],
};

let hub: InProcessHub | null = null;
afterEach(async () => { await hub?.close(); hub = null; });

it("names the lane on a simple ask and still does after the ask settles", async () => {
  let open = true;
  const opened = await startInProcessHub({ watch: { workers: () => [{ id: LANE, name: TITLE }], history: () => [], openQuestions: () => [], screen: () => undefined } });
  hub = opened;
  opened.escalations.bindSessions({
    asks: laneId => {
      if (!open || laneId !== LANE) return [];
      const ask = sessionAskOf(question);
      return ask ? [ask] : [];
    },
    lead: () => "Claude",
    answerAsk: async () => ({ ok: true }),
  });
  opened.escalations.poll();
  const cookie = await opened.cookie();
  const read = async () => {
    const res = await fetch(`${opened.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } });
    const body = await res.json() as unknown;
    const items = isRecord(body) && Array.isArray(body.items) ? body.items.filter(isRecord) : [];
    return items.find(item => item.messageId === "q-colour") ?? null;
  };
  const asked = await read();
  expect({
    name: isRecord(asked?.asker) ? asked.asker.name : null,
    project: asked?.project ?? null,
    laneId: asked?.laneId ?? null,
    status: asked?.status ?? null,
  }).toEqual({ name: "Claude", project: TITLE, laneId: cockpitLaneId(LANE), status: "open" });
  open = false;
  opened.escalations.poll();
  const settled = await read();
  expect({ status: settled?.status ?? null, laneId: settled?.laneId ?? null }).toEqual({ status: "settled", laneId: cockpitLaneId(LANE) });
});
