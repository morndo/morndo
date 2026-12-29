import type { Event, ModuleId } from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import { WorkTables, type Topic } from "../adapters/work-tables.ts";
import { LaneRecords, type LaneIdentity, type LaneLead } from "./lane-records.ts";
import { RecordStore, type HistoryQuery, type HistoryResult, type RecordInput } from "./record-store.ts";

type Actor = RecordInput["actor"];
const MODULE_NAMES: Record<ModuleId, string> = { gtm: "Go to market", dev: "Development" };
type TopicPatch = Partial<Pick<Topic, "name" | "icon" | "intro" | "open">>;
type Refusal = { ok: false; status: 400 | 404; detail: string };
type Placement = { ok: true; previous: string | null; changed: boolean } | Refusal;
type Result = { ok: true; id: string } | Refusal;

// The names available in docs/design/cockpit/icons. The SVG sprite is a container for the icons.
const ICONS = new Set([
  "api", "arrow-right", "arrow-up", "billing", "brief", "chat-floating", "chat-sidebar", "chat", "check",
  "chevron-down", "chevron-left", "chevron-right", "close", "connections", "content", "decide", "done",
  "drafts", "file", "guardrails", "image", "infra", "mobile", "night", "outbound", "paid", "parked",
  "person", "pin", "plus", "pull-request", "research", "run", "seo", "settings", "sidebar", "skills",
  "stuck", "subagent", "usage", "web-app",
]);

export function isModule(value: unknown): value is ModuleId {
  return value === "gtm" || value === "dev";
}

export function placementEvents(laneId: string, topicId: string, placement: Extract<Placement, { ok: true }>): Event[] {
  if (!placement.changed) return [];
  const events: Event[] = [{ type: "lane.changed", laneId }, { type: "topic.changed", topicId }];
  if (placement.previous !== null) events.push({ type: "topic.changed", topicId: placement.previous });
  return events;
}

/** A line that names another topic keeps which topic, not its name: the reader's own rights decide the name when the line is read. */
const MARK = String.fromCharCode(31);
const topicRef = (id: string) => `${MARK}topic:${id}${MARK}`;
export const TOPIC_UNSEEN = "a topic you do not see";
/** The words of a line for one reader: the name of each topic it refers to that they may read, and TOPIC_UNSEEN for the others. */
export function renderTopicRefs(text: string, nameOf: (topic: string) => string | null): string {
  if (!text.includes(MARK)) return text;
  // Odd parts sit between two marks: `topic:<id>`.
  return text.split(MARK).map((part, i) => {
    if (i % 2 === 0) return part;
    return part.startsWith("topic:") ? nameOf(part.slice("topic:".length)) ?? TOPIC_UNSEEN : part;
  }).join("");
}

const bad = (detail: string): Refusal => ({ ok: false, status: 400, detail });
const missing = (): Refusal => ({ ok: false, status: 404, detail: "No topic with that id." });

function topicPatch(input: Record<string, unknown>, creating: boolean): TopicPatch | Refusal {
  const { name, icon, intro, open } = input;
  if (Object.keys(input).some(key => !["name", "icon", "intro", "open"].includes(key))) return bad("Unknown topic field.");
  if (creating || name !== undefined) {
    if (typeof name !== "string" || !name.isWellFormed() || /\p{Cc}/u.test(name)
      || !/^.{1,200}$/su.test(name.trim())) return bad("A topic name must have 1 to 200 characters.");
  }
  if (icon !== undefined && (typeof icon !== "string" || !ICONS.has(icon))) return bad("Choose an icon from the cockpit's icons.");
  if (intro !== undefined && (typeof intro !== "string" || !intro.isWellFormed() || !/^.{0,4000}$/su.test(intro))) {
    return bad("A topic introduction can have up to 4000 characters.");
  }
  if (open !== undefined && typeof open !== "boolean") return bad("The open field must be true or false.");
  return {
    ...(typeof name === "string" ? { name: name.trim() } : {}),
    ...(typeof icon === "string" ? { icon } : {}),
    ...(typeof intro === "string" ? { intro } : {}),
    ...(typeof open === "boolean" ? { open } : {}),
  };
}

export class WorkModel {
  readonly #topics: WorkTables;
  readonly lanes: LaneRecords;
  readonly #records: RecordStore;
  readonly #store: Store;
  readonly #now: () => number;

  constructor(store: Store, now: () => number, timeZone: () => string) {
    this.#store = store;
    this.#now = now;
    this.#topics = new WorkTables(store);
    this.lanes = new LaneRecords(store);
    this.#records = new RecordStore({ store, now, timeZone });
  }

  list(module?: ModuleId): Topic[] { return this.#topics.list(module); }

  topic(id: string): Topic | null { return this.#topics.get(id); }

  history(query: HistoryQuery): HistoryResult | { ok: false; status: 404; code: "notFound"; detail: string } {
    if (!this.#topics.has(query.topic)) return { ...missing(), status: 404, code: "notFound" };
    return this.#records.history(query);
  }

  overnightLaneLines(topic: string, since: number, allEvents = false) { return this.#records.overnightLaneLines(topic, since, allEvents); }

  /** A line in a topic's record, for a change the topic's own commands made (access, S9). */
  record(input: RecordInput): { id: string; seq: number } { return this.#records.append(input); }

  seen(topic: string, person: string): boolean {
    if (!this.#topics.has(topic)) return false;
    this.#records.markSeen({ topic, person, at: this.#now() });
    return true;
  }

  open(input: Record<string, unknown>, actor: Actor): Result {
    const { module = "dev", ...fields } = input;
    if (!isModule(module)) return bad("Choose module dev or gtm.");
    const patch = topicPatch(fields, true);
    if ("ok" in patch) return patch;
    const name = patch.name!;
    const base = name.normalize("NFKD").toLowerCase().replace(/\p{Mark}+/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "topic";
    return this.#store.db.transaction((): Result => {
      let id = base.slice(0, 200).replace(/-+$/, "");
      for (let n = 2; this.#topics.has(id); n += 1) {
        const suffix = `-${n}`;
        id = base.slice(0, 200 - suffix.length).replace(/-+$/, "") + suffix;
      }
      const at = this.#now();
      this.#topics.insert({ id, module, kind: module === "dev" ? "project" : "topic", name,
        icon: patch.icon ?? "file", intro: patch.intro ?? "", open: patch.open ?? false }, at, actor);
      this.#records.append({ at, topic: id, actor, kind: "topic.opened", text: `Opened ${name}.` });
      return { ok: true, id };
    }).immediate();
  }

  rename(id: string, input: Record<string, unknown>, actor: Actor): Result {
    const patch = topicPatch(input, false);
    if ("ok" in patch) return patch;
    return this.#store.db.transaction((): Result => {
      const current = this.#topics.get(id);
      if (!current) return missing();
      const at = this.#now();
      const renamed = patch.name !== undefined && patch.name !== current.name;
      this.#topics.update(id, patch, renamed ? at : null);
      if (renamed) this.#records.append({ at, topic: id, actor, kind: "topic.renamed", text: `Renamed ${current.name} to ${patch.name}.` });
      return { ok: true, id };
    }).immediate();
  }

  filingTopic(id: string, module: ModuleId, retry = false): { ok: true; topic: Topic } | Refusal {
    const topic = this.#topics.get(id);
    if (!topic) return missing();
    if (!retry && topic.module !== module) return bad(`Choose a topic in ${MODULE_NAMES[module]}.`);
    return { ok: true, topic };
  }

  file(lane: LaneIdentity, input: { topic: string | null; module: ModuleId; lead: LaneLead; asked: string; actor: Actor }): string | null {
    const previous = this.lanes.get(lane);
    if (previous?.filed_at != null) return previous.topic;
    const topic = input.topic ?? previous?.topic ?? null;
    const at = this.#now();
    this.lanes.file(lane, { ...input, topic, module: input.topic !== null ? input.module : previous?.module ?? input.module, at, filedBy: input.actor.id });
    if (topic !== null) {
      this.#records.append({ topic, lane: this.lanes.noteHistory(lane), at, actor: input.actor,
        kind: "lane.filed", text: `Filed ${lane.name}.` });
    }
    return topic;
  }

  place(lane: LaneIdentity, id: string, actor: Actor, lead: LaneLead): Placement {
    return this.#store.db.transaction((): Placement => {
      const topic = this.#topics.get(id);
      if (!topic) return missing();
      const record = this.lanes.get(lane);
      const module = record?.module ?? "dev";
      if (topic.module !== module) return bad(`${lane.name} belongs to ${MODULE_NAMES[module]}, and ${id} to ${MODULE_NAMES[topic.module]}.`);
      const previous = record?.topic ?? null;
      if (previous === id) return { ok: true, previous, changed: false };
      const at = this.#now();
      this.lanes.place(lane, id, module, lead);
      const line = { lane: this.lanes.noteHistory(lane), at, actor, kind: "lane.moved" as const, text: `Moved ${lane.name} to ${topicRef(id)}.` };
      if (previous !== null) this.#records.append({ ...line, topic: previous });
      this.#records.append({ ...line, topic: id });
      return { ok: true, previous, changed: true };
    }).immediate();
  }

  closeLane(lane: LaneIdentity, placeable: boolean, actor: Actor): string | null {
    const at = this.#now();
    const topic = this.lanes.close(lane, at, placeable);
    if (topic !== null) {
      this.#records.append({ topic, lane: this.lanes.noteHistory(lane), at, actor, kind: "lane.removed", text: `Closed ${lane.name}.` });
    }
    return topic;
  }

  laneAct(lane: LaneIdentity, act: "stop" | "restart" | "remove", actor: Actor): string | null {
    const topic = this.lanes.get(lane)?.topic ?? null;
    const at = this.#now();
    this.lanes.setClosed(lane, act === "restart" ? null : at);
    if (topic !== null) {
      const [kind, verb] = act === "stop" ? ["lane.stopped", "Stopped"] as const
        : act === "restart" ? ["lane.restarted", "Restarted"] as const : ["lane.removed", "Removed"] as const;
      this.#records.append({ topic, lane: this.lanes.noteHistory(lane), at, actor, kind, text: `${verb} ${lane.name}.` });
    }
    return topic;
  }

  /** The line for a board move. It is written in a savepoint inside the move's own transaction: a throw takes back only
   * the line (and is thrown on), so the caller can keep the move and say that the line is missed. */
  taskMoved(lane: LaneIdentity, input: Pick<RecordInput, "at" | "actor" | "text">): string | null {
    return this.#store.db.transaction((): string | null => {
      const topic = this.lanes.get(lane)?.topic ?? null;
      if (topic !== null) this.#records.append({ ...input, topic, lane: this.lanes.noteHistory(lane), kind: "task.moved" });
      return topic;
    })();
  }
}
