import type { BriefView } from "@morndo/cockpit-api";
import { stamp } from "./common.ts";

export function lede(openAsks: number): string {
  if (!Number.isInteger(openAsks) || openAsks <= 0) return "Nothing waits for you in Morndo on the web.";
  if (openAsks === 1) return "1 question waits for you in Morndo on the web.";
  return `${openAsks} questions wait for you in Morndo on the web.`;
}

export function openAskCount(items: readonly { status: string }[]): number {
  let n = 0;
  for (const item of items) if (item.status === "open") n += 1;
  return n;
}

const NO_ARTWORK = { src: "", glass: "", position: "", index: 0, total: 0, title: "", manner: "", alt: "", credit: "" };

// Asks are counted in the lede. They are not decisions, so the decide list stays empty.
// The hub has no brief clock, so the three timestamps are this moment.
export function briefView(openAsks: number, now: number): BriefView {
  const at = stamp(now);
  return {
    lede: lede(openAsks),
    decisions: [],
    openCount: 0,
    minutes: 0,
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
