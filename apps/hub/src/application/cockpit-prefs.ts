// A reader's own view state (ADR-0050, H39 to H43): their theme, chat mode, briefs per day and interrupt rule, their layout
// (and a device's own), the module they are in, the pins they chose in each module and the pages they last opened there.
// Every row is keyed by the person the pipeline gives the command; nothing is shared between people. What a person may
// pin or open is the pages and topics they can open: the owner's are all of them; a member's are Brief, Decide, their settings
// and the topics they read, and the lanes of the topics they hold all of (S9, H22).
import type { ChatMode, Command, ErrorCode, Layout, ModuleId, Pin, RecentView, Target, TargetKind, Theme, ThemeId } from "@morndo/cockpit-api";
import { PrefsTables } from "../adapters/prefs-tables.ts";
import type { Store } from "../adapters/store.ts";
import { WorkTables } from "../adapters/work-tables.ts";
import type { NewEvent } from "./cockpit-feed.ts";
import type { CockpitRights } from "./cockpit-rights.ts";
import { stamp } from "./cockpit-views/common.ts";

export type Preferences = { theme: Theme; chatMode: ChatMode; layout: Layout; briefsPerDay: number; interruptOnlyUrgent: boolean };
export type PrefsCommand = Extract<Command, { type: "prefs.set" | "pin.add" | "pin.remove" | "pin.move" | "recent.visit" | "module.switch" }>;
/** The commands this service carries out. */
export const PREFS_COMMANDS: ReadonlySet<string> = new Set(["prefs.set", "pin.add", "pin.remove", "pin.move", "recent.visit", "module.switch"]);
export type PrefsResult = { ok: true; events: NewEvent[] } | { ok: false; status: 400 | 404 | 409; code: ErrorCode; detail: string };

/** The sidebar holds up to this many pins (the contract's pin limit). */
export const PIN_LIMIT = 12;
const DEFAULT_MODULE: ModuleId = "dev";
const THEMES: readonly ThemeId[] = ["ink", "ember", "sand", "moss", "tide", "sky", "iris", "rose"];
const WIDTHS = { sidebarWidth: [224, 380, 280], chatWidth: [320, 640, 400] } as const;
const PIN_ID_MAX = 200;
/** A person keeps this many device layouts (the device cap of AC2 in docs/domain.md); one more replaces the one written longest ago. */
export const DEVICE_LAYOUTS_KEPT = 6;
const DEVICE_ID_MAX = 200;

/** A deviceId is 1 to 200 characters, counted as the contract's maxLength counts them (code points, not UTF-16 units). Commands and reads use this one check. */
export function validDeviceId(id: string): boolean {
  let length = 0;
  for (const _ of id) { if (++length > DEVICE_ID_MAX) return false; }
  return length >= 1;
}

const refuse = (status: 400 | 404 | 409, code: ErrorCode, detail: string): PrefsResult => ({ ok: false, status, code, detail });
const done = (...events: NewEvent[]): PrefsResult => ({ ok: true, events });
const isModule = (value: unknown): value is ModuleId => value === "gtm" || value === "dev";
const int = (value: unknown, min: number, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;

// A theme id without a strength takes this one; glass unset is this one (H40).
const defaultStrength = (id: ThemeId) => (id === "ink" ? 0 : 55);
const defaultGlass = (id: ThemeId) => (id === "ink" ? 25 : 50);
const named = (id: ThemeId) => id.charAt(0).toUpperCase() + id.slice(1);

// The pages a module can pin (H41), in the order a new person starts with them. Skill pins come with the skills slice.
const PAGES: readonly { id: string; label: string; name: string | null; icon: string; target: Target; modules: readonly ModuleId[] }[] = [
  { id: "t-brief", label: "Brief", name: null, icon: "brief", target: { kind: "brief", id: null }, modules: ["dev", "gtm"] },
  { id: "t-decide", label: "Decide", name: null, icon: "decide", target: { kind: "decision", id: null }, modules: ["dev", "gtm"] },
  { id: "t-pulls", label: "PRs", name: "Pull requests", icon: "pull-request", target: { kind: "pull", id: null }, modules: ["dev"] },
  { id: "t-drafts", label: "Drafts", name: null, icon: "drafts", target: { kind: "drafts", id: null }, modules: ["gtm"] },
  { id: "t-skills", label: "Skills", name: null, icon: "skills", target: { kind: "skills", id: null }, modules: ["dev", "gtm"] },
];
// The pages with no record behind them: the title is the page's name.
const MEMBER_PAGES: ReadonlySet<string> = new Set(["t-brief", "t-decide"]);
const MEMBER_SURFACES: ReadonlySet<TargetKind> = new Set(["brief", "decision", "settings"]);
const SURFACES: Partial<Record<TargetKind, string>> = {
  brief: "Brief", decision: "Decide", manager: "Manager", drafts: "Drafts", skills: "Skills", settings: "Settings", pull: "Pull requests",
};

export type CockpitPrefsOptions = {
  store: Store;
  now: () => number;
  /** The title of a lane by its cockpit id, or null when the roster has none (a lane page can then not be opened). */
  laneTitle?: (id: string) => string | null;
  /** The open decisions visible to this person, for the Decide pin's badge. */
  decisionsOpen?: (person: string) => number;
  /** Who may open what. Without it every person is taken for the owner, as before members had rights. */
  rights?: CockpitRights;
};

export class CockpitPrefs {
  readonly #store: Store;
  readonly #tables: PrefsTables;
  readonly #topics: WorkTables;
  readonly #now: () => number;
  readonly #laneTitle: (id: string) => string | null;
  readonly #decisionsOpen: (person: string) => number;
  readonly #rights: CockpitRights | null;

  constructor(o: CockpitPrefsOptions) {
    this.#store = o.store;
    this.#tables = new PrefsTables(o.store);
    this.#topics = new WorkTables(o.store);
    this.#now = o.now;
    this.#laneTitle = o.laneTitle ?? (() => null);
    this.#decisionsOpen = o.decisionsOpen ?? (() => 0);
    this.#rights = o.rights ?? null;
  }

  // What the person may open: null for the owner (and for a hub with no rights), else the topics they read. A member's pages are the
  // ones that are theirs: Brief and Decide.
  #opens(person: string): ReadonlyMap<string, unknown> | null { return this.#rights?.readable(person) ?? null; }
  #pagesOf(person: string, module: ModuleId) {
    const own = this.#opens(person) === null;
    return PAGES.filter(page => page.modules.includes(module) && (own || MEMBER_PAGES.has(page.id)));
  }

  /** The module the person is in: Development until they choose. */
  moduleOf(person: string): ModuleId {
    const stored = this.#tables.read(person, "").module;
    return isModule(stored) ? stored : DEFAULT_MODULE;
  }

  /** What the person has stored, or the defaults (H40): the device's layout when it has one, else the person's. */
  preferences(person: string, deviceId: string | null = null): Preferences {
    const own = this.#tables.read(person, "");
    const stored = typeof own["theme.id"] === "string" && THEMES.includes(own["theme.id"] as ThemeId) ? own["theme.id"] as ThemeId : "ink";
    const glass = int(own["theme.glass"], 0, 100);
    const device = deviceId === null ? {} : this.#tables.read(person, `device:${deviceId}`);
    const width = (name: keyof typeof WIDTHS): number => {
      const [min, max, fallback] = WIDTHS[name];
      return int(device[name], min, max) ?? int(own[name], min, max) ?? fallback;
    };
    return {
      theme: {
        id: stored, name: named(stored), strength: int(own["theme.strength"], 0, 100) ?? defaultStrength(stored), glass, effectiveGlass: glass ?? defaultGlass(stored),
      },
      chatMode: own.chatMode === "sidebar" ? "sidebar" : "floating",
      layout: { sidebarWidth: width("sidebarWidth"), chatWidth: width("chatWidth") },
      briefsPerDay: int(own.briefsPerDay, 1, 3) ?? 3,
      interruptOnlyUrgent: typeof own.interruptOnlyUrgent === "boolean" ? own.interruptOnlyUrgent : true,
    };
  }

  /** Every page and topic of the module the person can pin, with whether they have it pinned (H41). */
  pinnable(person: string, module: ModuleId = this.moduleOf(person)): Pin[] {
    const chosen = new Set(this.#pinIds(person, module));
    const open = this.#decisionsOpen(person);
    const pages = this.#pagesOf(person, module).map((page): Pin => ({
      id: page.id, kind: "page", label: page.label, name: page.name, note: null, icon: page.icon, run: null, target: page.target,
      badge: page.id === "t-decide" && open > 0, badgeCount: page.id === "t-decide" ? open : null, pinned: false,
    }));
    const prefix = module === "dev" ? "p" : "a";
    const opens = this.#opens(person);
    const topics = this.#topics.list(module).filter(topic => opens === null || opens.has(topic.id)).flatMap((topic): Pin[] => {
      const id = `${prefix}-${topic.id}`;
      // A topic id of 199 or 200 characters has no pin id of its own (the contract's pin ids stop at 200): it is not offered.
      return id.length > PIN_ID_MAX ? [] : [{
        id, kind: topic.kind, label: topic.name, name: null, note: null, icon: topic.icon, run: null, target: { kind: "topic", id: topic.id },
        badge: false, badgeCount: null, pinned: false,
      }];
    });
    return [...pages, ...topics].map(pin => ({ ...pin, pinned: chosen.has(pin.id) }));
  }

  /** The pins in the order chosen: a person who has not chosen starts with the module's page pins. */
  pins(person: string, module: ModuleId = this.moduleOf(person)): Pin[] {
    const all = this.pinnable(person, module);
    return this.#pinIds(person, module).flatMap(id => all.filter(pin => pin.id === id));
  }

  // The ids of the pins that still exist, in order. A pin whose topic is gone is dropped here, and stays dropped once the list is saved.
  #pinIds(person: string, module: ModuleId): string[] {
    const stored = this.#tables.pins(person, module);
    if (stored === null) return this.#pagesOf(person, module).map(page => page.id);
    const known = new Set(this.#offeredIds(person, module));
    return stored.filter(id => known.has(id));
  }

  #offeredIds(person: string, module: ModuleId): string[] {
    const prefix = module === "dev" ? "p" : "a";
    const opens = this.#opens(person);
    return [...this.#pagesOf(person, module).map(page => page.id), ...this.#topics.list(module).filter(topic => opens === null || opens.has(topic.id)).map(topic => `${prefix}-${topic.id}`)]
      .filter(id => id.length <= PIN_ID_MAX);
  }

  /** The last six distinct pages in the person's module, newest first. A page they can no longer open is left out (H42). */
  recent(person: string): RecentView {
    const items = this.#tables.recent(person, this.moduleOf(person)).flatMap(page => {
      const target = { kind: page.kind as TargetKind, id: page.id };
      const title = this.#title(person, target);
      return title === null ? [] : [{ target, title, at: stamp(page.at) }];
    });
    return { items };
  }

  /** Carries out one of this service's commands for a person. Its events are the reader's own: the pipeline sends them to that person alone. */
  apply(person: string, command: PrefsCommand): PrefsResult {
    return this.#store.db.transaction((): PrefsResult => {
      switch (command.type) {
        case "prefs.set": return this.#set(person, command);
        case "module.switch": return this.#switch(person, command.moduleId);
        case "recent.visit": return this.#visit(person, command.target);
        case "pin.add":
        case "pin.remove":
        case "pin.move": return this.#pin(person, command);
      }
    }).immediate();
  }

  #set(person: string, command: Extract<PrefsCommand, { type: "prefs.set" }>): PrefsResult {
    const own: Record<string, unknown> = {};
    const drop: string[] = [];
    const current = this.preferences(person);
    if (command.theme) {
      const patch = command.theme;
      let { id, strength, glass } = current.theme;
      if (patch.id) { id = patch.id; if (patch.strength == null) strength = defaultStrength(id); }
      if (patch.strength != null) strength = patch.strength;
      if (patch.glass !== undefined) glass = patch.glass;
      own["theme.id"] = id;
      own["theme.strength"] = strength;
      if (glass === null) drop.push("theme.glass"); else own["theme.glass"] = glass;
    }
    if (command.chatMode) own.chatMode = command.chatMode;
    if (command.briefsPerDay != null) own.briefsPerDay = command.briefsPerDay;
    if (command.interruptOnlyUrgent != null) own.interruptOnlyUrgent = command.interruptOnlyUrgent;
    const device = command.deviceId ?? null;
    if (device !== null && !validDeviceId(device)) return refuse(400, "badRequest", "The deviceId has 1 to 200 characters.");
    if (command.layout) {
      // A device's layout is its own copy of both widths, taken from what it showed and changed by this command; no device is the person's default.
      const layout = { ...this.preferences(person, device).layout };
      if (command.layout.sidebarWidth != null) layout.sidebarWidth = command.layout.sidebarWidth;
      if (command.layout.chatWidth != null) layout.chatWidth = command.layout.chatWidth;
      if (device === null) Object.assign(own, layout);
      else this.#tables.writeDevice(person, device, layout, DEVICE_LAYOUTS_KEPT);
    }
    this.#tables.write(person, "", own, drop);
    return done({ type: "prefs.changed" }, ...(command.briefsPerDay != null ? [{ type: "brief.changed" } as const] : []));
  }

  #switch(person: string, module: ModuleId): PrefsResult {
    if (!isModule(module)) return refuse(400, "badRequest", "Choose module dev or gtm.");
    this.#tables.write(person, "", { module });
    return done({ type: "module.changed", moduleId: module });
  }

  #visit(person: string, target: Target): PrefsResult {
    if (this.#title(person, target) === null) return refuse(404, "notFound", "No such page to open.");
    this.#tables.visit(person, this.moduleOf(person), target.kind, target.id, this.#now());
    return done();
  }

  #pin(person: string, command: Extract<PrefsCommand, { type: "pin.add" | "pin.remove" | "pin.move" }>): PrefsResult {
    const module = this.moduleOf(person);
    if (!this.#offeredIds(person, module).includes(command.pinId)) return refuse(404, "notFound", "No such pin to pin.");
    const ids = this.#pinIds(person, module);
    const from = ids.indexOf(command.pinId);
    if (command.type === "pin.add") {
      if (from >= 0) return done();
      if (ids.length >= PIN_LIMIT) return refuse(409, "limitReached", `The sidebar holds up to ${PIN_LIMIT} pins.`);
      ids.push(command.pinId);
    } else if (command.type === "pin.remove") {
      if (from < 0) return done();
      ids.splice(from, 1);
    } else {
      if (from < 0 || command.to >= ids.length) return refuse(400, "badRequest", "The pin or its place is outside the pinned list.");
      ids.splice(from, 1);
      ids.splice(command.to, 0, command.pinId);
    }
    this.#tables.savePins(person, module, ids);
    return done({ type: "pins.changed", pinId: command.pinId });
  }

  // The title of a page the person can open, or null when there is none to open. A surface needs no record; a topic or a lane does.
  #title(person: string, target: Target): string | null {
    const { kind, id } = target;
    const opens = this.#opens(person);
    if (kind === "topic") return id === null || (opens !== null && !opens.has(id)) ? null : this.#topics.get(id)?.name ?? null;
    if (kind === "lane") return id === null || (opens !== null && !this.#rights?.mayWorkLane(person, id)) ? null : this.#laneTitle(id);
    return id === null && (opens === null || MEMBER_SURFACES.has(kind)) ? SURFACES[kind] ?? null : null;
  }
}
