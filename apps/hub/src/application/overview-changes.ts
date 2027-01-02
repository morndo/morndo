import { isDeepStrictEqual } from "node:util";
import { overviewForTopics, type OverviewSheet, type OverviewView } from "@morndo/cockpit-api";
import { OWNER_ID } from "@morndo/domain";
import type { Store } from "../adapters/store.ts";
import type { Audience } from "./cockpit-feed.ts";
import type { CockpitRights } from "./cockpit-rights.ts";

type TopicChange = readonly string[];

// Each visible row belongs to one topic. After comparing those views individually,
// only interleaving can still differ. Any change in order swaps at least one pair.
function rowTopics(sheet: OverviewSheet | null) {
  const topics = new Map(sheet?.projects.map(project => [project.id, project.topicId]));
  return [
    sheet?.projects.map(project => project.topicId) ?? [],
    sheet?.burns.map(row => topics.get(row.project)) ?? [],
    sheet?.shipped.map(row => topics.get(row.project)) ?? [],
  ] as const;
}

/** Keep only the topic ids needed for the feed's rights check, even after history pruning. */
function overviewChanges(previous: OverviewView, next: OverviewSheet): TopicChange[] {
  const before = rowTopics(previous.sheet);
  const after = rowTopics(next);
  const topics = new Set([...before[0], ...after[0]]);
  const changes: TopicChange[] = [];
  const unchanged: string[] = [];
  for (const topic of topics) {
    if (topic == null) continue;
    const matches = (id: string) => id === topic;
    if (!isDeepStrictEqual(overviewForTopics(previous, matches), overviewForTopics({ sheet: next }, matches))) {
      changes.push([topic]);
      continue;
    }
    for (const other of unchanged) {
      const either = (id: string | null | undefined) => id === topic || id === other;
      if (before.some((rows, index) => !isDeepStrictEqual(rows.filter(either), after[index]!.filter(either)))) {
        changes.push([topic, other]);
      }
    }
    unchanged.push(topic);
  }
  return changes;
}

export function overviewAudience(
  previous: OverviewView | null, next: OverviewSheet, store: Store, rights: CockpitRights, exists: (id: string) => boolean,
): Audience {
  const changes = previous && overviewChanges(previous, next);
  const recipients = new Map<string, TopicChange[]>();
  for (const person of store.people()) {
    if (person.state === "removed") continue;
    const topics = rights.readable(person.id);
    if (topics === null) continue;
    // Any readable topic could have lost a project when the old view is unknown.
    const visible = changes === null
      ? [...topics.keys()].filter(exists).map(id => [id])
      : changes.filter(group => group.every(id => topics.has(id) && exists(id)));
    if (visible.length) recipients.set(person.id, visible);
  }
  // A later grant cannot unlock hidden edits. Revoking a topic also hides changes
  // that depended on seeing it alongside another topic.
  return {
    actor: OWNER_ID, audience: [OWNER_ID, ...recipients.keys()],
    recheck(person) {
      const topics = rights.readable(person);
      return topics === null || recipients.get(person)?.some(group => group.every(id => topics.has(id) && exists(id))) === true;
    },
  };
}
