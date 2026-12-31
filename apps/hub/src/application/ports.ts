// The hub's ports onto the machines its workers run on (fleet core §3.1, ADR-0012). Each has a local implementation,
// this machine as the one node "local" (adapters/local-node.ts), and a fleet one (Task 14), chosen in main.ts by
// MORNDO_FLEET_SOCKET. Worker IDs are opaque here: "%N" locally, "<node>.<server>.<pane>" in a fleet.
import type { CheckRunFacts, PrFacts, Upload } from "@morndo/domain";
import type { Frame, SendProblem, SessionInfo, Terminal as PaneTerminal } from "@morndo/node-ops";
import type { Delivery, ErrorCode, PaneRun, RunView } from "@morndo/protocol";

// `typedAt`: when the node typed it, on the node's own clock, which that node's transcript times are on (echo matching).
// "node_offline": the fleet refused it before anything was typed (fleet core §5.3, §7; never from this machine's tmux).
// `store` (fleet, Task 14): the store of the node that answered, the agent database its keys are kept in (fleet core §3.1).
// `storeSeq`: that database's store sequence as it answered (final review I2; null when unknown), kept beside the store.
// A SendRefused problem is a definite refusal from the node or the fleet (below).
export type SendOutcome = { problem: SendProblem | "session_changed" | "node_offline" | SendRefused | null; typedAt: number; store?: string | null; storeSeq?: number | null };
// A send the node or the fleet refused saying nothing ran (executed "no", its key released; fleet core §5.3; ADR-0012
// decision 7: "Refusals that happened before any side effect release the key"): a policy without pane.send ("denied"),
// arguments the protocol or the fleet's schema check refuses ("bad_args": a window name holding a control character, plan
// Review Focus 1), a message over the size limit ("too_large"), an agent that doesn't know the op ("unknown_op"), an
// agent's own failure before the side effect ("internal" with executed "no": a full disk before keys.start), or a route
// by a name ("name_taken", "lane_conflict"). Every error code but the ones the fleet adapters map to a SendProblem, and
// "uncertain", which is in doubt whatever its executed says. The caller releases its row and the owner sees the refusal,
// so a retry types once the cause is fixed (final review M1, widened by ruling; never from this machine's tmux).
export type SendRefused = Exclude<ErrorCode, "no_pane" | "menu_open" | "no_input_box" | "draft_present" | "busy" | "node_offline" | "timeout" | "uncertain">;
export const SEND_REFUSALS = ["denied", "bad_args", "too_large", "unknown_op", "internal", "name_taken", "lane_conflict"] as const satisfies readonly SendRefused[];
export type SessionExit = { at: string; code: number | null; signal: string | null };
// A session lane beside the tmux panes (ADR-0046). `asks` are its open actions and `pending` how many, from the
// lane's follow (application/session-follow.ts), or the inventory's count before the follow's first snapshot. `state`
// is one of the six the cockpit lane view can carry.
export type SessionLaneListing = {
  engine: "claude" | "pty";
  host: string;
  sessionId: string;
  state: "starting" | "idle" | "running" | "waiting" | "exited" | "failed";
  exit?: SessionExit;
  pending: number;
  asks: { actionId: string; title: string; at: number }[];
};

export type Tmux = {            // replaces the port of the same name; the adapters implement it
  // `offline`: its node is not online now; it stays listed with its last screen (fleet core §3.1, §7). Legacy: false.
  // `conflict` (fleet, Task 14): the lane registry has this name in conflict (two windows claim it); legacy never says.
  // `session`: set for a session lane the node's daemon still offers. A tmux pane leaves it off.
  listWorkers(): Promise<{ id: string; name: string; location: string; node: string; offline: boolean; conflict?: boolean; session?: SessionLaneListing; run?: PaneRun }[]>;
  capture(id: string): Promise<string | null>;
  captureMany(ids: string[]): Promise<Map<string, string | null>>;
  // `key`: the caller's idempotency key. A node that already typed it answers the stored outcome instead of typing again.
  // A pinned paste must fail before typing if the live pane cannot prove this session.
  // An unpinned send may refresh inventory and follow the window across a clear.
  send(id: string, text: string, key: string, expectedName?: string, expectedSession?: string): Promise<SendOutcome>;
};
// What the worker's node knows of a key (op.status, Task 14): "done" with the node's own typedAt, or not (yet), or the
// node can't be asked. "unknown" names the store that answered: only the store that took the send can say it never
// started (a new or restored agent database has lost its keys, fleet core §3.1). And its store sequence now (null from an
// agent that sends none): lower than the one kept with the send, that store's database went backwards (final review I2).
export type SendStatus = (id: string, key: string) =>
  Promise<{ state: "unknown"; store: string; storeSeq: number | null } | { state: "started" | "offline" } | { state: "done"; typedAt: number }>;
// A send whose node may have typed it (executed "maybe": the connection dropped, or the fleet took it and never
// answered). `store`: the store it went to, null when no answer came; `storeSeq`: that store's sequence as the answer
// gave it, null when unknown. The caller keeps both with its row in doubt (Task 14; final review I2).
export class SendInDoubt extends Error {
  readonly store: string | null;
  readonly storeSeq: number | null;
  constructor(store: string | null, message: string, options?: ErrorOptions & { storeSeq?: number | null }) {
    super(message, options);
    this.name = "SendInDoubt";
    this.store = store;
    this.storeSeq = options?.storeSeq ?? null;
  }
}
export type Sessions = { byPane(): Promise<Map<string, SessionInfo>> };   // pane = worker ID
export type TranscriptSource = {
  size(sessionId: string): Promise<number | null>;
  read(sessionId: string, offset: number, max: number): Promise<{ bytes: Uint8Array; eof: boolean } | null>;
  locate(sessionId: string, needle: string): Promise<number | null>;
};
// A transcript source that can't answer now (its node offline, the fleet down or slow: Task 14's fleet source) throws
// this; null from size or read means the transcript is gone. Observation keeps a follow's place through it and reads on
// from there on the next poll; it starts a follow over only on null (fleet core §3.1).
export class SourceUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "SourceUnavailable"; }
}
export type RemoteFiles = { register(workerId: string, path: string): Promise<{ id: string | null; size: number | null }> };
export type UploadSink = { stage(upload: Upload, workerId: string): Promise<{ ok: true; path: string } | { ok: false; problem: "no_pane" | "too_large" | "node_offline" | "not_allowed" }> };
// Which nodes answer now (fleet core §3.1: a node that is not online is skipped at once). A node missing from the map is
// not online. Unset (legacy single-host mode), every node counts as online.
export type NodeState = "online" | "stale" | "offline";
export type NodeStates = () => Promise<ReadonlyMap<string, NodeState>>;

// One engine lane from this machine's registry. `status` is busy or idle. `engine` is set for an engine lane;
// a report without one does not govern the worker. The registry's `name` is the tmux window name.
export const LANE_STATUSES = ["busy", "idle"] as const;
export type LaneStatus = (typeof LANE_STATUSES)[number];
export type LaneReport = { name: string; status: LaneStatus; engine: string | null };
export type LaneStatuses = () => Promise<readonly LaneReport[]>;

// The terminal view's port: node-ops' Terminal, except that
// - keys may answer "uncertain": the node may have typed them (the connection dropped while they were out), so the app
//   says "may have been typed", never "refused" (Task 14);
// - a frame may be "unavailable": its node can't give one now (a timeout, the node offline, the fleet unreachable), so
//   the view stays open and asks again on its next tick. null is the pane gone, which closes it (final review M5).
export type Terminal = Omit<PaneTerminal, "keys" | "frame"> & {
  frame(id: string): Promise<Frame | null | "unavailable">;
  keys(id: string, data: string): Promise<boolean | "uncertain">;
};

// Every port the hub's services take, as one set: the legacy local adapters (local-ports.ts) or the fleet's
// (fleet-adapters.ts), chosen by MORNDO_FLEET_SOCKET (spec §10). `sendStatus` and `nodeStates` are the fleet's alone.
export type HubPorts = {
  tmux: Tmux; terminal: Terminal; sessions: Sessions | null; transcripts: TranscriptSource | null;
  files: RemoteFiles; uploads: UploadSink; sendStatus: SendStatus | null; nodeStates: NodeStates | null;
};

// The fleet's delivery queue (fleet-clients §4, §8; ADR-0014), as the hub uses it for the manager (§9.1). Fleet only.
// `refused`: nothing was queued (the fleet's or the node's code, executed "no"; "node_offline" when the request never
// reached the fleet, §10). `inDoubt`: the fleet took the request and never answered, so it may have been queued.
export type DeliverAnswer = { ok: true; delivery: Delivery } | { ok: false; refused: ErrorCode } | { ok: false; inDoubt: true };
// A cancel's answer, or `unknown`: the fleet has no delivery of that id (404 no_such_delivery; ruling 56).
export type CancelAnswer = DeliverAnswer | { ok: false; unknown: true };
export type Deliveries = {
  // ttlMs: how long it may wait to be typed (the fleet's own 24 hours when absent, LIMITS.deliveryTtlMs).
  deliver(d: {
    id: string; lane: string; text: string; ttlMs?: number;
    commentRoute?: { target: string; bind: (target: string) => void; release: (target: string) => void };
  }): Promise<DeliverAnswer>;
  // True when the last deliver of this id stored nothing (the queue was held, the session was not running, or the
  // name was not one claimant). A true maybe is in doubt and is not unstored: it may have been sent.
  unstored?(id: string): boolean;
  // "session" when the last deliver of this id went by session.send and the session took it.
  routed?(id: string): "session" | null;
  cancel(id: string): Promise<CancelAnswer>;
  // null: the fleet knows no such delivery; "unreadable": its answer about this one doesn't read (a mismatch: the other
  // deliveries may still be asked about); "unavailable": the fleet can't be asked now.
  get(id: string): Promise<Delivery | null | "unreadable" | "unavailable">;
  subscribe(on: (d: Delivery) => void, onOpen: () => void): () => void;
  stickyLanes(): Promise<string[] | null>;                              // null: the fleet can't be asked now
  // True when `lane`'s node is online (its replay after the welcome would have mirrored a delivery it stored).
  // False when that node is not online. null when the fleet can't be asked, or the lane isn't listed.
  laneNodeOnline(lane: string): Promise<boolean | null>;
};

// The Fleet's Runs (ADR-0032, docs/design/agent-board/README.md §2, §6), as the Board reads them: the Fleet supplies, the
// Board never writes a run and the Fleet never reads the board. Fleet only (a hub without one has no runs).
// - runs(): every lane's Run now (GET /v1/runs), each decoded on its own: one this build can't read is left out. Throws
//   when the fleet can't be asked or its answer isn't a list of runs, so a caller never takes "no answer" for "no runs".
// - subscribe(): each Run as it changes (the `run` event on /v1/events). `onOpen` after every (re)subscription, the first
//   included: a `run` sent while the hub was away is not replayed, so the caller reads runs() again then.
export type RunsSource = {
  runs(): Promise<RunView[]>;
  subscribe(on: (r: RunView) => void, onOpen: () => void): () => void;
};

// The forge the hub reads a brief's references from (ADR-0035 step 3, B14): a pull request as it stands, and one
// commit's check runs. The adapter (adapters/github-checks.ts) speaks the forge's own web api and holds the credential;
// this port is all the proof service takes, so the application layer holds no address and no token. A failure is a
// reason and a detail, never a thrown error, and the detail never carries the credential.
export type ForgeFailure = { reason: "not_found" | "denied" | "bad_sha" | "rate_limited" | "timeout" | "network" | "unexpected" | "too_many"; detail: string };
export type ForgeAnswer<T> = { ok: true; value: T } | { ok: false; failure: ForgeFailure };
export interface ForgeChecks {
  pullRequest(repo: string, number: number): Promise<ForgeAnswer<PrFacts>>;
  checkRuns(repo: string, sha: string): Promise<ForgeAnswer<CheckRunFacts[]>>;
  requiredChecks(repo: string, branch: string): Promise<ForgeAnswer<string[]>>;
}
// An unfetchable result whose detail starts so is one the proof timer tries again later; the rest (not found, denied,
// an unknown commit, an answer of no shape) stay as they are until a person looks at the card.
export const RETRYABLE_DETAIL = /^(rate limit|timeout|network)/;
