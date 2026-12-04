import type { BriefView } from "@morndo/cockpit-api";
import type { EscalationView } from "../escalation-service.ts";
import { stamp } from "./common.ts";
import { briefDecisions } from "./decisions.ts";

export function lede(openAsks: number): string {
  if (!Number.isInteger(openAsks) || openAsks <= 0) return "Nothing waits for you.";
  if (openAsks === 1) return "1 question waits for you.";
  return `${openAsks} questions wait for you.`;
}

const NO_ARTWORK = { src: "", glass: "", position: "", index: 0, total: 0, title: "", manner: "", alt: "", credit: "" };

// The hub has no brief clock, so the three timestamps are this moment.
export function briefView(asks: readonly EscalationView[], now: number): BriefView {
  const at = stamp(now);
  const decisions = briefDecisions(asks);
  return {
    lede: lede(decisions.length),
    decisions,
    openCount: decisions.length,
    minutes: decisions.reduce((sum, decision) => sum + decision.minutes, 0),
    topics: [],
    overnight: [],
    burns: [],
    settledBurns: [],
    sharedTopics: [],
    spend: null,
    edition: null,
    inWorks: null,
    burnsSub: null,
    drafts: { count: 0, text: "", detail: "" },
    title: "",
    cadence: "",
    artwork: NO_ARTWORK,
    at,
    nextBriefAt: at,
    overnightSinceAt: at,
  };
}
