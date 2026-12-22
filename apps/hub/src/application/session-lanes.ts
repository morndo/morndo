// The hub's session lanes over the fleet (ADR-0046; hub relay R1..R10 and round 05's R1a..R8a). One principal, owner.
// - The roster is each node's inventory sessions on a node whose session daemon is installed (offersStructuredLanes):
//   live sessions and the recently ended ones the node still lists, so a stopped lane stays a lane until it is removed
//   (R5a). A lane leaves when its node stops listing it, when the fleet says the session was removed, or when its
//   node no longer offers session lanes; the relay is told once (R3).
// - Each live lane is followed on one long-lived fleet stream (session-follow.ts, R6a). An ended lane is followed only
//   while a relay client reads it.
// - Every op goes to the fleet as the principal. The roster is the events socket's replay of each node's inventory:
//   an inventory.get would be a fleet op of its own.
// - A lane this hub filed is a lane at once (round 07): a starting row from the create's answer, followed, until its
//   node's inventory lists it (that row takes over), the follow says the session is gone, or the inventory has gone
//   on without it for a while. For that while the lane's page is served from here (filedRow), before the
//   observation's next poll puts it on the roster; any other lane's page is the roster's.
// - A session host is a node the fleet has online now whose session daemon answers (R4, round 07): lane.file starts
//   lanes only there, and the relay's initialize needs one.
import { basename } from "node:path";
import type { Message } from "@morndo/domain";
import { FleetUnavailable, type FleetClient, type FleetEvent } from "@morndo/fleet-client";
import { parseSessionLaneId, parseWorkerId, sessionTitle, type ClaudeReadiness } from "@morndo/protocol";
import { cockpitLaneId } from "./cockpit.ts";
import type { SessionLaneListing } from "./ports.ts";
import { sessionAskOf, type SessionAnswer, type SessionAsk } from "./session-asks.ts";
import { SessionFollow, type Attached, type FollowSink, type SpokenLine } from "./session-follow.ts";
import { offersStructuredLanes } from "./session-offer.ts";

export const PRINCIPAL = "owner";
// How long the hub's start waits for the fleet's first inventory, and a poll for a new lane's first snapshot.
const FIRST_LOOK_MS = 1000;
// A lane that ended is followed this long after its last relay client left, in case the client comes straight back.
const ENDED_FOLLOW_MS = 30_000;
const OP_TIMEOUT_MS = 10_000;
// How long a lane filed here stays without its node's inventory listing it, and is served before the roster has it.
const FILED_KEEP_MS = 30_000;

type Life = SessionLaneListing["state"];
const LIVES = new Set<string>(["starting", "idle", "running", "waiting", "exited", "failed"]);
const ENDED = new Set<string>(["exited", "failed"]);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A session lane as its node's inventory lists it. */
export type SessionLane = {
  node: string; sessionId: string; laneId: string; title: string; engine: "claude" | "pty"; state: string; pending: number; cwd: string;
};

/** A session lane as the roster lists it, beside the tmux panes (R5). */
export type SessionRow = {
  id: string; name: string; location: string; node: string; offline: boolean; conflict: boolean; session: SessionLaneListing;
};

/** The fleet's answer to an op. `executed: "maybe"`: it may have run. */
export type OpOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: string; executed: "no" | "maybe"; message: string; rpcCode: number | null };

/** One of the six states the cockpit's lane view carries. Any other reads idle; an open action reads waiting. */
export function lifeOf(state: string, pending: number): Life {
  if (LIVES.has(state) && !(state === "idle" && pending > 0)) return state as Life;
  return pending > 0 ? "waiting" : "idle";
}

function rowOf(node: string, raw: unknown): SessionLane | null {
  if (!isRecord(raw)) return null;
  const sessionId = text(raw.sessionId);
  const laneId = text(raw.laneId);
  const parsed = laneId === null ? null : parseSessionLaneId(laneId);
  if (sessionId === null || laneId === null || parsed === null || parsed.node !== node || parsed.sessionId !== sessionId) return null;
  return {
    node, sessionId, laneId, title: text(raw.title) ?? "session", engine: raw.engine === "pty" ? "pty" : "claude",
    state: text(raw.state) ?? "", pending: typeof raw.pendingActions === "number" ? raw.pendingActions : 0, cwd: text(raw.cwd) ?? "",
  };
}

/** The fleet's op envelope, read. A body of another shape came from a fleet that took the op: it may have run. */
export function opOutcome(value: unknown): OpOutcome {
  if (isRecord(value) && value.ok === true && "result" in value) return { ok: true, result: value.result };
  const error = isRecord(value) && value.ok === false && isRecord(value.error) ? value.error : null;
  if (!error) return { ok: false, code: "internal", executed: "maybe", message: "The fleet's answer did not read.", rpcCode: null };
  const detail = isRecord(error.detail) ? error.detail : {};
  return {
    ok: false, code: text(error.code) ?? "internal", executed: error.executed === "no" ? "no" : "maybe",
    message: text(error.message) ?? "The session host refused.",
    rpcCode: typeof detail.rpcCode === "number" && Number.isInteger(detail.rpcCode) ? detail.rpcCode : null,
  };
}

function safely(f: () => void): void {
  try { f(); } catch { /* one listener's failure stops no other */ }
}

export class SessionLanes {
  #client: FleetClient;
  #now: () => number;
  #lanes = new Map<string, SessionLane>();          // session id → the latest inventory row
  #visible = new Set<string>();                       // session ids the roster shows now
  #removed = new Map<string, string>();               // session id → node: the fleet said removed; its node may still list it
  #filed = new Map<string, number>();                 // session id → when this hub filed it, for FILED_KEEP_MS
  #sessiond = new Map<string, { state: string; claude: ClaudeReadiness }>();
  #status = new Map<string, string>();                // node → online, stale or offline
  #conflicted = new Set<string>();                    // lane names the registry has in conflict
  #follows = new Map<string, SessionFollow>();
  #idle = new Map<string, ReturnType<typeof setTimeout>>();
  #gone = new Set<(sessionId: string) => void>();
  #hostDown = new Set<(node: string) => void>();
  #stopEvents: () => void = () => {};
  #firstLook: (() => void) | null = null;
  #listed = new Set<string>();                        // nodes whose inventory came
  #nodesRead = false;                                 // the node list was read once, with each node's health in it
  #stopped = false;
  #manager: string;
  #onLine: (lane: SessionLane, line: SpokenLine) => void;

  constructor(o: { client: FleetClient; now?: () => number; managerWindow?: string; onLine?: (lane: SessionLane, line: SpokenLine) => void }) {
    this.#client = o.client;
    this.#now = o.now ?? Date.now;
    this.#manager = o.managerWindow ?? "manager";
    this.#onLine = o.onLine ?? (() => {});
  }

  /**
   * Subscribes to the fleet's events. Resolves once a node's lanes can be listed, which takes its inventory and its
   * health (the fleet replays them in that order, as two frames), or after a moment when the fleet is late.
   */
  start(firstLookMs = FIRST_LOOK_MS): Promise<void> {
    const first = new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.#firstLook = null; resolve(); }, firstLookMs);
      timer.unref?.();
      this.#firstLook = () => { clearTimeout(timer); this.#firstLook = null; resolve(); };
    });
    // Each open of the events socket, the first and every reconnect, reads the nodes again: their health and status
    // replay on the socket too, but a node the fleet no longer has only shows in the list.
    this.#stopEvents = this.#client.events(e => this.#onEvent(e), { onOpen: () => this.#readNodes() });
    return first;
  }

  stop(): void {
    this.#stopped = true;
    this.#stopEvents();
    for (const timer of this.#idle.values()) clearTimeout(timer);
    this.#idle.clear();
    for (const follow of this.#follows.values()) follow.close();
    this.#follows.clear();
    this.#firstLook?.();
  }

  onGone(listener: (sessionId: string) => void): () => void { this.#gone.add(listener); return () => { this.#gone.delete(listener); }; }
  onHostDown(listener: (node: string) => void): () => void { this.#hostDown.add(listener); return () => { this.#hostDown.delete(listener); }; }

  /** The lane of this session while the roster shows it, else null. */
  lane(sessionId: string): SessionLane | null {
    return this.#visible.has(sessionId) ? this.#lanes.get(sessionId) ?? null : null;
  }

  byCockpitId(id: string): SessionLane | null {
    for (const sessionId of this.#visible) {
      const row = this.#lanes.get(sessionId);
      if (row && cockpitLaneId(row.laneId) === id) return row;
    }
    return null;
  }

  /** A lane this hub filed a moment ago, as rows() makes its row, without waiting for its follow; null for any other. */
  filedRow(id: string): SessionRow | null {
    const row = this.byCockpitId(id);
    return row && this.#filedNow(row.sessionId) ? this.#rowOf(row) : null;
  }

  #filedNow(sessionId: string): boolean {
    const at = this.#filed.get(sessionId);
    return at !== undefined && this.#now() - at < FILED_KEEP_MS;
  }

  /**
   * A lane this hub filed on `node` a moment ago, from session.create's answer: a lane at once, before the node's
   * inventory lists it (round 07). Returns its lane id, or null for an answer that does not name a session there.
   */
  noteCreated(node: string, result: unknown, o: { title: string; engine: "claude" | "pty" }): string | null {
    const sessionId = isRecord(result) ? text(result.sessionId) : null;
    const laneId = isRecord(result) ? text(result.laneId) : null;
    const parsed = laneId === null ? null : parseSessionLaneId(laneId);
    if (sessionId === null || laneId === null || parsed === null || parsed.node !== node || parsed.sessionId !== sessionId) return null;
    const now = this.#now();
    for (const [id, at] of [...this.#filed]) if (now - at >= FILED_KEEP_MS) this.#filed.delete(id);
    this.#filed.set(sessionId, now);
    if (!this.#lanes.has(sessionId)) {
      this.#lanes.set(sessionId, { node, sessionId, laneId, title: o.title, engine: o.engine, state: "starting", pending: 0, cwd: "" });
      this.#sync();
    }
    return laneId;
  }

  /** The titles the roster shows now. */
  titles(): string[] {
    return [...this.#visible].flatMap(id => { const row = this.#lanes.get(id); return row ? [row.title] : []; });
  }

  /** The protected manager title. A cockpit lane is never given it. */
  protectedTitle(): string { return this.#manager; }

  /** The session's conversation, from the text this hub already relays. */
  conversation(laneId: string): Message[] {
    const row = [...this.#lanes.values()].find(lane => lane.laneId === laneId);
    const follow = row ? this.#follows.get(row.sessionId) : undefined;
    if (!row || !follow) return [];
    return follow.lines().map(line => ({
      id: line.id, at: line.at, kind: "text" as const, text: line.text,
      author: line.role === "agent" ? { kind: "agent" as const, name: row.title || "manager" } : { kind: "principal" as const, name: "You" },
    }));
  }

  /** The state a lane is in now, as its follow or its inventory row says. */
  stateOf(sessionId: string): string | null {
    const row = this.lane(sessionId);
    if (!row) return null;
    const follow = this.#follows.get(sessionId);
    return (follow?.ready ? follow.state : null) ?? row.state;
  }

  /** A node to start a session lane on: one the fleet has online now, whose session daemon answers. */
  nodeForCreate(): string | null {
    for (const node of this.#sessiond.keys()) if (this.#hostNow(node)) return node;
    return null;
  }

  claudeReadiness(node: string): ClaudeReadiness {
    return this.#sessiond.get(node)?.claude ?? "unknown";
  }

  /** Whether some node is a session host now (R4). Asks the fleet when nothing is known of any node yet. */
  async hostUp(): Promise<boolean> {
    if (this.#sessiond.size === 0) await this.#readNodes();
    for (const node of this.#sessiond.keys()) if (this.#hostNow(node)) return true;
    return false;
  }

  /** Whether this node is a session host now: the fleet has it online, and its daemon answers. */
  isHost(node: string): boolean { return this.#hostNow(node); }

  /**
   * The session lane named `title` on `node`, by its lane id, as the node's inventory lists it or the fleet's registry
   * holds it; null when it has none. A retry of a create in doubt asks it for the lane its first try made (round 08).
   */
  async laneNamed(node: string, title: string): Promise<string | null> {
    const name = sessionTitle(title);
    for (const row of this.#lanes.values()) if (row.node === node && row.title === name && !this.#removed.has(row.sessionId)) return row.laneId;
    try {
      const lane = (await this.#client.lanes()).find(l => l.name === name && l.node === node);
      const ref = lane?.workerId ? parseSessionLaneId(lane.workerId) : null;
      return ref && ref.node === node && lane?.workerId ? lane.workerId : null;
    } catch { return null; }
  }

  // Connected to the fleet now, and its daemon answers: an offline node's last health still says up.
  #hostNow(node: string): boolean {
    return this.#status.get(node) === "online" && this.#sessiond.get(node)?.state === "up";
  }

  /** The roster's session lanes. A lane followed only a moment ago gets that moment for its first snapshot. */
  async rows(waitMs = FIRST_LOOK_MS): Promise<SessionRow[]> {
    await Promise.all([...this.#visible].map(id => this.#follows.get(id)?.whenReady(waitMs) ?? Promise.resolve()));
    return [...this.#visible].flatMap(id => {
      const row = this.#lanes.get(id);
      return row ? [this.#rowOf(row)] : [];
    });
  }

  #rowOf(row: SessionLane): SessionRow {
    const status = this.#status.get(row.node);
    return {
      id: row.laneId, name: row.title, location: basename(row.cwd) || "session", node: row.node,
      offline: status !== undefined && status !== "online", conflict: this.#conflicted.has(row.title), session: this.#listing(row),
    };
  }

  /** The open action the follow holds, unredacted, so a relay answer can be put back to the runtime's text. */
  openAsk(sessionId: string, actionId: string): SessionAsk | null {
    const row = this.lane(sessionId);
    if (!row) return null;
    return this.asks(row.laneId).find(ask => ask.actionId === actionId) ?? null;
  }

  /** The agent the hub names as this lane's lead. A terminal lane has none. */
  lead(laneId: string): string | null {
    const ref = parseSessionLaneId(laneId);
    const row = ref ? this.lane(ref.sessionId) : null;
    return row?.engine === "claude" ? "Claude" : null;
  }

  /** The open actions of a lane the roster shows, as the board puts them (R6a). */
  asks(laneId: string): SessionAsk[] {
    const ref = parseSessionLaneId(laneId);
    const row = ref ? this.lane(ref.sessionId) : null;
    const follow = row ? this.#follows.get(row.sessionId) : undefined;
    if (!row || !follow?.ready) return [];
    return follow.pending().flatMap(action => { const ask = sessionAskOf(action); return ask ? [ask] : []; });
  }

  /** The board's answer to an open action, as the principal (R6). The key is the board's, one per choice per asking. */
  async answerAsk(laneId: string, actionId: string, answer: SessionAnswer, key: string): Promise<OpOutcome> {
    const ref = parseSessionLaneId(laneId);
    const row = ref ? this.lane(ref.sessionId) : null;
    if (!row) return { ok: false, code: "rejected", executed: "no", message: "The lane has left.", rpcCode: -32010 };
    return this.op(row.node, "session.answer", { sessionId: row.sessionId, actionId, answer }, { key });
  }

  /** A relay client's subscription, served from the lane's follow (R1b). */
  subscribe(sessionId: string, fromSeq: number | null, sink: FollowSink): Attached {
    const row = this.lane(sessionId);
    if (!row) {
      sink.fail(-32050, "This person cannot use that session.");
      return { detach() {} };
    }
    const timer = this.#idle.get(sessionId);
    if (timer) { clearTimeout(timer); this.#idle.delete(sessionId); }
    return this.#follow(row).attach(fromSeq, sink);
  }

  /** One session op, as the principal, or as `o.person` when a member's command or relay call is the one asking (A6). A session
   * titled with the manager's window is refused while that window is listed. */
  async op(node: string, op: string, args: Record<string, unknown>, o: { key?: string; timeoutMs?: number; person?: string } = {}): Promise<OpOutcome> {
    if (op === "session.create" && await this.#managerWindowListed(args)) {
      return {
        ok: false, code: "lane_conflict", executed: "no",
        message: `A window named ${this.#manager} is listed.`, rpcCode: null,
      };
    }
    try {
      return opOutcome(await this.#client.sessionOp({ node }, op, args, {
        personId: o.person ?? PRINCIPAL, timeoutMs: o.timeoutMs ?? OP_TIMEOUT_MS, ...(o.key === undefined ? {} : { key: o.key }),
      }));
    } catch (e) {
      const reached = !(e instanceof FleetUnavailable) || e.reached;
      return { ok: false, code: "unavailable", executed: reached ? "maybe" : "no", message: "The fleet did not answer.", rpcCode: null };
    }
  }

  /** Closes the window of this lane, by its worker ID: a newer window that has its name by now stays open. */
  async stopWindow(node: string, lane: { id: string; name: string }, key: string): Promise<OpOutcome> {
    try {
      return opOutcome(await this.#client.op({ node }, "lane.stop", { name: lane.name, ...(parseWorkerId(lane.id) ? { workerId: lane.id } : {}), mode: "kill" }, { key }));
    } catch (e) {
      const reached = !(e instanceof FleetUnavailable) || e.reached;
      return { ok: false, code: "unavailable", executed: reached ? "maybe" : "no", message: "The fleet did not answer.", rpcCode: null };
    }
  }

  // A tmux window of the manager's name, or that name in conflict. A session lane of the name is not this window.
  async #managerWindowListed(args: Record<string, unknown>): Promise<boolean> {
    if (typeof args.title !== "string" || sessionTitle(args.title) !== this.#manager) return false;
    let lanes: { name: string; workerId: string | null; conflict: boolean }[];
    try { lanes = await this.#client.lanes(); }
    catch { return false; }
    const named = lanes.filter(lane => lane.name === this.#manager);
    if (named.length === 0) return false;
    if (named.length > 1 || named.some(lane => lane.conflict)) return true;
    const id = named[0]?.workerId;
    return id !== null && id !== undefined && parseSessionLaneId(id) === null;
  }

  /** The fleet's lane registry names, for a new lane's title; null when the fleet cannot be asked. */
  async registeredNames(): Promise<string[] | null> {
    try { return (await this.#client.lanes()).map(lane => lane.name); } catch { return null; }
  }

  #listing(row: SessionLane): SessionLaneListing {
    const follow = this.#follows.get(row.sessionId);
    const actions = follow?.ready ? this.asks(row.laneId) : [];
    const pending = follow?.ready ? follow.pending().length : row.pending;
    const state = lifeOf((follow?.ready ? follow.state : null) ?? row.state, pending);
    const exit = state === "exited" ? follow?.exit : null;
    return {
      engine: row.engine, host: row.node, sessionId: row.sessionId, state, pending, ...(exit ? { exit } : {}),
      asks: actions.map(ask => ({ actionId: ask.actionId, title: ask.title, at: ask.requestedAt })),
    };
  }

  #onEvent(e: FleetEvent): void {
    if (this.#stopped) return;
    if (e.t === "inventory" && isRecord(e.body)) {
      // A frame without sessions has none: the node lists no session lane now.
      this.#setRows(e.node, e.body.sessions);
      this.#listed.add(e.node);
      if (this.#nodesRead || this.#sessiond.has(e.node)) this.#firstLook?.();
    } else if (e.t === "health") {
      this.#noteHealth(e.node, e.body);
      if (this.#listed.has(e.node)) this.#firstLook?.();
    } else if (e.t === "status" && isRecord(e.body) && typeof e.body.status === "string") this.#status.set(e.node, e.body.status);
    else if (e.t === "conflict" && isRecord(e.body) && typeof e.body.name === "string" && Array.isArray(e.body.nodes)) {
      if (e.body.nodes.length > 0) this.#conflicted.add(e.body.name); else this.#conflicted.delete(e.body.name);
    }
  }

  async #readNodes(): Promise<void> {
    try {
      const before = new Map(this.#sessiond);
      const nodes = await this.#client.nodes();
      const names = new Set(nodes.map(n => n.name));
      for (const n of nodes) {
        this.#status.set(n.name, n.status);
        // A health event that arrived during the snapshot read takes precedence.
        if (this.#sessiond.get(n.name) === before.get(n.name)) this.#noteHealth(n.name, n.health);
      }
      // A node the fleet no longer has (revoked) lists nothing, and keeps no lane filed there either.
      for (const row of [...this.#lanes.values()]) if (!names.has(row.node)) this.#setRows(row.node, [], false);
      this.#nodesRead = true;
      if (nodes.length === 0 || this.#listed.size > 0) this.#firstLook?.();
    } catch { /* the events socket keeps trying, and every reconnect reads the nodes again */ }
    try {
      const lanes = await this.#client.lanes();
      this.#conflicted = new Set(lanes.filter(l => l.conflict).map(l => l.name));
    } catch { /* conflict events keep it current meanwhile */ }
  }

  // `keepFiled`: a lane filed here a moment ago that this inventory does not list yet keeps its starting row.
  #setRows(node: string, raw: unknown, keepFiled = true): void {
    const next = new Map<string, SessionLane>();
    if (Array.isArray(raw)) for (const item of raw) {
      const row = rowOf(node, item);
      if (row) next.set(row.sessionId, row);
    }
    const now = this.#now();
    for (const [id, at] of [...this.#filed]) if (now - at >= FILED_KEEP_MS) this.#filed.delete(id);
    for (const [id, row] of [...this.#lanes]) {
      if (row.node !== node || next.has(id)) continue;
      if (keepFiled && this.#filed.has(id)) continue;
      this.#filed.delete(id);
      this.#lanes.delete(id);
    }
    for (const [id, row] of next) this.#lanes.set(id, row);   // its node lists it: the inventory's row takes over
    // Once its node stops listing a removed session, nothing more is kept of it.
    for (const [id, at] of [...this.#removed]) if (at === node && !next.has(id)) this.#removed.delete(id);
    this.#sync();
  }

  #noteHealth(node: string, health: unknown): void {
    const sessiond = isRecord(health) && isRecord(health.sessiond) ? health.sessiond : null;
    const prev = this.#sessiond.get(node);
    const state = sessiond?.state;
    if (typeof state !== "string") {
      if (prev) this.#sessiond.set(node, { state: prev.state, claude: "unknown" });
      return;
    }
    const claude = state === "up" ? sessiond?.claude : undefined;
    this.#sessiond.set(node, { state, claude: claude === "ok" || claude === "missing" ? claude : "unknown" });
    // R4: the relay closes 1012 when the node's daemon leaves up, so the app takes a fresh snapshot.
    if (prev?.state === "up" && (state === "down" || state === "stuck")) for (const listener of [...this.#hostDown]) safely(() => listener(node));
    this.#sync();
  }

  #offered(node: string): boolean {
    const sessiond = this.#sessiond.get(node);
    return sessiond !== undefined && offersStructuredLanes({ sessiond });
  }

  // The roster as the inventory, the health and the fleet's word on removals make it now: a lane that left is told to
  // every listener once and is no longer followed; a live lane is followed.
  #sync(): void {
    const shown = new Set<string>();
    for (const [id, row] of this.#lanes) if (!this.#removed.has(id) && this.#offered(row.node)) shown.add(id);
    for (const id of [...this.#visible]) {
      if (shown.has(id)) continue;
      this.#visible.delete(id);
      this.#unfollow(id);
      for (const listener of [...this.#gone]) safely(() => listener(id));
    }
    for (const id of shown) {
      this.#visible.add(id);
      const row = this.#lanes.get(id);
      if (!row) continue;
      if (!ENDED.has(row.state)) {
        const timer = this.#idle.get(id);
        if (timer) { clearTimeout(timer); this.#idle.delete(id); }
        this.#follow(row);
      } else this.#idleLater(id);
    }
  }

  #follow(row: SessionLane): SessionFollow {
    const had = this.#follows.get(row.sessionId);
    if (had && !had.closed) return had;
    const follow = new SessionFollow({
      node: row.node, sessionId: row.sessionId, now: this.#now,
      open: h => this.#client.sessions({
        node: row.node, sessionId: row.sessionId,
        onSnapshot: snapshot => h.onSnapshot(snapshot), onEvent: ev => h.onEvent(ev), onEnd: end => h.onEnd(end),
      }),
      onRemoved: () => {
        if (this.#follows.get(row.sessionId) === follow) this.#follows.delete(row.sessionId);
        this.#removed.set(row.sessionId, row.node);
        // A lane filed here that its node never listed goes with it.
        if (this.#filed.delete(row.sessionId)) this.#lanes.delete(row.sessionId);
        this.#sync();
      },
      onIdle: () => this.#idleLater(row.sessionId),
      onLine: line => {
        const current = this.#lanes.get(row.sessionId);
        if (current && !this.#removed.has(row.sessionId) && !this.#conflicted.has(current.title)) this.#onLine(current, line);
      },
    });
    this.#follows.set(row.sessionId, follow);
    return follow;
  }

  // A lane that ended, with nobody reading it, stops being followed a little later.
  #idleLater(sessionId: string): void {
    const follow = this.#follows.get(sessionId);
    if (!follow || follow.sinks > 0 || this.#idle.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.#idle.delete(sessionId);
      const now = this.#follows.get(sessionId);
      const row = this.#lanes.get(sessionId);
      if (!now || now.sinks > 0) return;
      const state = (now.ready ? now.state : null) ?? row?.state ?? "";
      if (row && !ENDED.has(state)) return;
      this.#unfollow(sessionId);
    }, ENDED_FOLLOW_MS);
    timer.unref?.();
    this.#idle.set(sessionId, timer);
  }

  #unfollow(sessionId: string): void {
    const timer = this.#idle.get(sessionId);
    if (timer) { clearTimeout(timer); this.#idle.delete(sessionId); }
    this.#follows.get(sessionId)?.close();
    this.#follows.delete(sessionId);
  }
}
