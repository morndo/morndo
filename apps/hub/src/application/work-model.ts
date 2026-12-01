import type { ModuleId } from "@morndo/cockpit-api";
import { parseSessionLaneId } from "@morndo/protocol";
import type { RosterEntry } from "@morndo/domain";
import type { Store } from "../adapters/store.ts";
import { WorkTables, type Topic } from "../adapters/work-tables.ts";
import { OWNER_ID } from "./cockpit-views/actors.ts";
import { RecordStore, type RecordInput } from "./record-store.ts";

type Actor = RecordInput["actor"];
const MODULE_NAMES: Record<ModuleId, string> = { gtm: "Go to market", dev: "Development" };
type TopicPatch = Partial<Pick<Topic, "name" | "icon" | "intro" | "open">>;
type Refusal = { ok: false; status: 400 | 404; detail: string };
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

// A session keeps its worker id. A tmux window keeps its fleet-wide name through a server restart.
function placementKey(lane: Pick<RosterEntry, "id" | "name">): string {
  return parseSessionLaneId(lane.id) ? `cockpit:placement:session:${lane.id}` : `cockpit:placement:window:${lane.name}`;
}

export class WorkModel {
  readonly #topics: WorkTables;
  readonly #records: RecordStore;
  readonly #store: Store;
  readonly #now: () => number;

  constructor(store: Store, now: () => number, timeZone: () => string) {
    this.#store = store;
    this.#now = now;
    this.#topics = new WorkTables(store);
    this.#records = new RecordStore({ store, now, timeZone });
  }

  activeModule(): ModuleId {
    const module = this.#store.setting<unknown>(`cockpit:module:${OWNER_ID}`);
    return isModule(module) ? module : "dev";
  }

  list(module?: ModuleId): Topic[] { return this.#topics.list(module); }

  topic(id: string): Topic | null { return this.#topics.get(id); }

  history(id: string) {
    const result = this.#records.history({ topic: id, viewer: { id: OWNER_ID, access: "owner" } });
    return result.ok ? result.page : null;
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

  // Placement is kept here until the lane-record migration takes over. The settings key carries only the topic id.
  placement(lane: Pick<RosterEntry, "id" | "name">): string | null {
    return this.#store.setting<string>(placementKey(lane)) ?? null;
  }

  // Every roster lane is a Development lane until lane records carry a module (S6, which also gives the placement its
  // history line), so a lane is placed only into a topic of that module.
  place(lane: Pick<RosterEntry, "id" | "name">, id: string, laneModule: ModuleId = "dev"): Result {
    return this.#store.db.transaction((): Result => {
      const topic = this.#topics.get(id);
      if (!topic) return missing();
      if (topic.module !== laneModule) return { ok: false, status: 400, detail: `${lane.name} belongs to ${MODULE_NAMES[laneModule]}, and ${id} to ${MODULE_NAMES[topic.module]}.` };
      this.#store.saveSetting(placementKey(lane), id);
      return { ok: true, id };
    }).immediate();
  }
}
