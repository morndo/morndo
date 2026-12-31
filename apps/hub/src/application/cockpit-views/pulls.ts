import type { Gate, PullRequest, PullsView } from "@morndo/cockpit-api";
import type { RosterEntry } from "@morndo/domain";
import { MAX_CHANGES, type Change } from "@morndo/protocol";
import { cockpitId, cockpitLaneId, stamp } from "./common.ts";

export type ChangesSource = {
  list(): readonly Change[];
  subscribe(listener: () => void): () => void;
};

// The Rust reader and parseResponse both support the Unknown fallback for a gate state.
type PullGate = Omit<Gate, "state"> & { state: Gate["state"] | "unknown" };
type Pull = Omit<PullRequest, "gates"> & { gates: PullGate[] };
export type PullsReadView = Omit<PullsView, "items"> & { items: Pull[] };

const INTRO = "Changes your agents made with keryx in the last 14 days. A change made without keryx is not listed.";
export const emptyPullsView: PullsView = { intro: "", summary: null, items: [] };

function gate(name: string, state: PullGate["state"], detail: string | null = null, round: number | null = null): PullGate {
  return { name, state, detail, round, reviewer: null, runId: null };
}

function reviewGate(review: Change["review"], serious: number, finished: boolean): PullGate {
  if (!review) return finished ? gate("Fresh review", "skipped", "No review noted") : gate("Fresh review", "todo");
  if (serious > 0) {
    const points = `${serious} serious point${serious === 1 ? "" : "s"}`;
    return finished
      ? gate("Fresh review", "unknown", `${points} in the last review, finished after it`, review.rounds)
      : gate("Fresh review", "fail", `${points} found`, review.rounds);
  }
  return gate("Fresh review", "pass", `${review.rounds} round${review.rounds === 1 ? "" : "s"}`, review.rounds);
}

function finishedVerdict(text: string): string {
  const words = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (!words) return "Finished";
  const line = Array.from(`Finished, ${words}`);
  return line.length <= 160 ? line.join("") : line.slice(0, 159).join("").trimEnd() + "…";
}

function pull(change: Change, lane: RosterEntry | undefined): Pull {
  const { repo, slug, number, review, finished, tests, qa } = change;
  const serious = (review?.p0 ?? 0) + (review?.p1 ?? 0);
  const state = finished ? "released" : serious > 0 ? "blocked" : "inReview";
  return {
    id: cockpitId(`pull-${repo}#${number}`), projectId: cockpitId(`project-${repo}`), projectName: repo, number,
    title: change.title || slug.replace(/[-_]+/g, " ").trim(),
    summary: `keryx run ${slug}`, openedAt: stamp(Date.parse(change.openedAt)), url: change.url ?? "", target: null,
    author: lane?.name ?? "an agent", laneId: lane ? cockpitLaneId(lane.id) : null,
    decisionId: null, held: false, autoMergeAt: null, state,
    verdict: finished ? finishedVerdict(finished.text) : state === "blocked" ? "Blocked by the review"
      : change.waiting > 0 ? "Waits for an answer" : "In work",
    gates: [
      gate("Tests", tests === "passed" ? "pass" : tests === "failed" ? "fail" : "unknown", tests === null ? "No result noted" : null),
      reviewGate(review, serious, finished !== null),
      gate("QA by hand", qa ? "pass" : finished ? "skipped" : "todo"),
    ],
  };
}

export function pullsView(changes: readonly Change[], lanes: readonly RosterEntry[]): PullsReadView {
  const latest = new Map<string, Change>();
  const newestFirst = (a: Change, b: Change) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  for (const change of changes) {
    const key = `${change.repo}#${change.number}`;
    const earlier = latest.get(key);
    if (!earlier || newestFirst(change, earlier) < 0) latest.set(key, change);
  }
  const picked = [...latest.values()].sort((a, b) =>
    Number(a.finished !== null) - Number(b.finished !== null) || newestFirst(a, b) ||
    a.repo.localeCompare(b.repo) || a.number - b.number,
  ).slice(0, MAX_CHANGES);
  const byId = new Map<string, RosterEntry>(lanes.map(lane => [lane.id, lane]));
  const items = picked.map(change => pull(change, change.workerId === null ? undefined : byId.get(change.workerId)));
  const finished = items.filter(item => item.state === "released").length;
  return { intro: INTRO, summary: items.length ? `${items.length - finished} in work · ${finished} finished` : null, items };
}
