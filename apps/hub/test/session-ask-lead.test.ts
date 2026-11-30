// A session lane's ask on the board names the agent the hub names as lead, and the lane's title as where
// (web slice round 06). The roster still calls the lane by its title; that title is not the one asking.
import { afterEach, expect, it } from "vitest";
import { sessionAskOf } from "../src/application/session-asks.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const SID = "9c0b1a28-4e5f-4a6b-8c7d-1e2f3a4b5c6d";
const LANE = `harbor.session.${SID}`;
const AT = "2026-11-30T06:00:00.000Z";
const TITLE = "Before the draft is filed, ask which harbour colour the notes should keep";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

let hub: InProcessHub | null = null;
afterEach(async () => { await hub?.close(); hub = null; });

it("names the lead as the one asking and the lane title as where", async () => {
  const opened = await startInProcessHub({
    watch: { workers: () => [{ id: LANE, name: TITLE }], history: () => [], openQuestions: () => [], screen: () => undefined },
  });
  hub = opened;
  const questions = [
    { question: "Which colour?", header: "Colour", options: [{ label: "Blue", description: "Blue title" }], multiSelect: false },
    { question: "Which sections?", header: "Sections", options: [{ label: "Intro", description: "Intro section" }], multiSelect: true },
  ];
  opened.escalations.bindSessions({
    asks: laneId => (laneId === LANE ? [sessionAskOf({
      actionId: "a1", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", toolUseId: "tool-ask",
      input: { questions }, questions, requestedAt: AT,
    })].flatMap(ask => (ask ? [ask] : [])) : []),
    answerAsk: async () => ({ ok: true }),
    lead: () => "Claude",
  });
  opened.escalations.poll();
  const cookie = await opened.cookie();
  const res = await fetch(`${opened.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } });
  const body = await res.json() as unknown;
  const items = isRecord(body) && Array.isArray(body.items) ? body.items.filter(isRecord) : [];
  const item = items.find(row => row.messageId === "a1") ?? null;
  const asker = item && isRecord(item.asker) ? item.asker : null;
  expect({ name: asker?.name ?? null, project: item?.project ?? null }).toEqual({ name: "Claude", project: TITLE });
});
