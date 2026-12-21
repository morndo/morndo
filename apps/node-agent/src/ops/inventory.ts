// What this node reports (spec §4, §5.4): the panes of the tmux sessions the policy watches (its session first, then
// alsoWatch) that are alone in their window (a lane is one window with one pane), each under its worker ID
// `<node>.<server stamp>.<pane>`, with the Claude Code session
// running there. The stamp is read in the same tmux command as the panes, so a list never mixes two servers; a server
// without a stamp (new, or restarted) is stamped and read again. `invVersion` grows whenever what is reported changes,
// within this agent process. Refreshes run one at a time, so each sees every change made before it was asked for.
// Fleet clients (spec §5, "Session state"): each pane also carries its session's `status`, the session file's own value
// as Claude Code writes it (busy, idle, waiting, shell), and `pid`, the session's process; both null without a session
// (Task 2's session registry). A change of status alone changes what is reported, so the fleet hears of it within one
// poll; the deliverer and the lane state events read it from here too.
// RECONCILIATION.md ruling 13: each pane also carries its session's `topic` and `lastPrompt`, its transcript's latest
// ai-title and last-prompt entries (`titles`: transcript-titles.ts); each is absent when unknown (ruling 46).
import { formatWorkerId, type Pane, type SessionStatus } from "@morndo/protocol";
import type { PanePids, SessionInfo } from "@morndo/node-ops";
import type { Titles } from "./transcript-titles.ts";
import { listPanes, panePidsOf, type PaneRow } from "./tmux-panes.ts";

export type InventoryDeps = {
  node: string;
  watched: readonly string[];
  socket: string | null;
  sessions: (panes: PanePids) => Map<string, SessionInfo>;   // the panes' process ids too: an engine lane is found inside its pane
  stamp: (socket: string | null) => Promise<string | null>;
  titles?: (sessionId: string) => Promise<Titles>;        // topic and lastPrompt (ruling 13); without it, both null
};
export type Lane = { workerId: string; pane: string; windowId: string; window: string; sessionId: string | null; status: SessionStatus | null; pid: number | null;
  engine?: string };   // set when the pane runs a lane of the engine layer, not Claude Code: the engine's name (engine-sessions.ts)
export type Snapshot = { invVersion: number; stamp: string | null; panes: Pane[]; lanes: Lane[]; rows: PaneRow[] };

export class Inventory {
  #d: InventoryDeps;
  #snap: Snapshot = { invVersion: 0, stamp: null, panes: [], lanes: [], rows: [] };
  #reported = "[]";
  #chain: Promise<unknown> = Promise.resolve();
  #readAt = Number.NEGATIVE_INFINITY;                    // performance.now() when the snapshot was last read

  constructor(d: InventoryDeps) { this.#d = d; }

  get invVersion(): number { return this.#snap.invVersion; }
  last(): Snapshot { return this.#snap; }

  refresh(): Promise<Snapshot> {
    const next = this.#chain.then(() => this.#read());
    this.#chain = next.catch(() => undefined);
    return next;
  }

  // The snapshot, read again only when it is older than `maxAgeMs`: the agent reads it every inventoryPollMs anyway, so a
  // caller that asks often (the hub's capture of its panes every poll) needn't spawn tmux and scan the sessions each time.
  current(maxAgeMs: number): Promise<Snapshot> {
    return performance.now() - this.#readAt <= maxAgeMs ? Promise.resolve(this.#snap) : this.refresh();
  }

  windowOfPane(pane: string): string | null {
    return this.#snap.rows.find(r => r.pane === pane)?.window ?? null;
  }

  async #read(): Promise<Snapshot> {
    const d = this.#d;
    // Each watched session, in order. A window linked into two of them stays with the first. A throw from any read,
    // including a stall after an earlier session answered, leaves this snapshot untouched.
    let rows = await readWatched(d.socket, d.watched);
    if (rows.length && rows.some(r => !r.stamp)) {
      await d.stamp(d.socket);
      rows = await readWatched(d.socket, d.watched);
    }
    const stamp = rows[0]?.stamp || null;
    const sessions = d.sessions(panePidsOf(rows));
    const lanes: Lane[] = [];
    const panes: Pane[] = [];
    for (const r of rows) {
      if (r.windowPanes !== 1 || !r.stamp) continue;
      const s = sessions.get(r.pane);
      const workerId = formatWorkerId({ node: d.node, server: r.stamp, pane: r.paneNum });
      const state = { status: s?.status ?? null, pid: s?.pid ?? null };
      const titles = s && d.titles ? await d.titles(s.sessionId) : { topic: null, lastPrompt: null };
      lanes.push({ workerId, pane: r.pane, windowId: r.windowId, window: r.window, sessionId: s?.sessionId ?? null, ...state, ...(s?.engine !== undefined ? { engine: s.engine } : {}) });
      panes.push({
        workerId, window: r.window, cwd: r.cwd,
        ...(s ? { sessionId: s.sessionId } : {}),
        ...(s?.name ? { sessionName: s.name } : {}),
        ...(r.title !== null ? { title: r.title } : {}),
        ...(s?.version ? { claudeVersion: s.version } : {}),
        ...(s?.account ? { account: s.account } : {}),
        ...(s?.permissionMode ? { permissionMode: s.permissionMode } : {}),
        ...state,
        ...(titles.topic !== null ? { topic: titles.topic } : {}),
        ...(titles.lastPrompt !== null ? { lastPrompt: titles.lastPrompt } : {}),
      });
    }
    const reported = JSON.stringify(panes);
    const invVersion = reported === this.#reported ? this.#snap.invVersion : this.#snap.invVersion + 1;
    this.#reported = reported;
    this.#snap = { invVersion, stamp, panes, lanes, rows };
    this.#readAt = performance.now();
    return this.#snap;
  }
}

// One listPanes per watched session. Panes of a window already taken (a link into a later session) are left out.
async function readWatched(socket: string | null, watched: readonly string[]): Promise<PaneRow[]> {
  const rows: PaneRow[] = [];
  const seen = new Set<string>();
  for (const name of watched) {
    const got = await listPanes(socket, name);
    const now = new Set<string>();
    for (const row of got) {
      if (seen.has(row.windowId)) continue;
      rows.push(row);
      now.add(row.windowId);
    }
    for (const id of now) seen.add(id);
  }
  return rows;
}
