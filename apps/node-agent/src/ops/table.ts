// Every op of the protocol (plan Contracts: OpName), wired to this node's tmux, Claude Code files, disk and database.
// Fleet clients:
// - lane.deliver and delivery.cancel go to the deliverer;
// - pane.capture and pane.keys by name use the policy's tmux server;
// - lane.start and lane.stop use the policy's launcher and protected names; they type /exit through the executor, and
//   queue a first prompt with the deliverer.
// Memory (ADR-0031): memory.sync writes into the node's state directory and the policy's memory.skillDirs.
// The deliverer and the executor are made from this table, so it reaches them late (runtime.ts), by the time an op runs.
import { homedir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { paneLock, stampServer, terminalAdapter, type PaneLock, type SessionSource, type Tmux } from "@morndo/node-ops";
import type { AgentConfig } from "../config.ts";
import type { Deliverer, PaneView } from "../deliveries/deliverer.ts";
import type { AgentPaths } from "../paths.ts";
import { deliveryOps } from "./delivery-ops.ts";
import type { DoneKeys } from "./done-keys.ts";
import { ok, read, type OpTable, type Reply, type Request } from "./executor.ts";
import { fileOps } from "./file-ops.ts";
import type { Inventory } from "./inventory.ts";
import { laneOps, type LaneWaits } from "./lane-ops.ts";
import { memoryOps, skillDirsOf } from "./memory-ops.ts";
import { nodeOpener, relayRef } from "./node-files.ts";
import { paneOps, type GuardInput } from "./pane-ops.ts";
import { transcriptOps } from "./transcript-ops.ts";
import type { UploadInbox } from "./upload-inbox.ts";
import { updateOps, type CommandRunner } from "./update-ops.ts";
import { worktreeOps } from "./worktree-ops.ts";
import type { SessionDaemon } from "../sessions/daemon.ts";
import { AccountHomes } from "../signin/homes.ts";
import { reconcileSignInLeftovers, recordSignInCreatedHome } from "../signin/leftover-homes.ts";
import { onPath } from "../signin/path.ts";
import { SignInRunner } from "../signin/runner.ts";
import { tmuxTerminal } from "../signin/terminal.ts";
import { keysOps } from "./keys-ops.ts";
import { signinOps } from "./signin-ops.ts";

export type OpsDeps = {
  config: AgentConfig;
  paths: AgentPaths;
  db: Database.Database;
  doneKeys: DoneKeys;
  inventory: Inventory;
  inbox: UploadInbox;
  registry: SessionSource;
  now: () => number;
  guard?: (g: GuardInput) => boolean;
  lock?: (path: string, waitS: number) => PaneLock;
  tmux: Tmux;                                              // the policy's tmux server
  panes: PaneView;                                         // the deliverer's view (lane.deliver reads it first)
  deliverer: () => Deliverer;                              // late: made from the executor this table goes into
  send: (req: Request) => Promise<Reply>;                  // late: that executor (lane.stop's /exit and its answer)
  laneWaits?: Partial<LaneWaits>;
  runCommand?: CommandRunner;                              // update.apply's start, faked in tests (update-ops.ts)
  sessiond: SessionDaemon;
  onClaudeMainSignedIn: () => void;
};

export function claudeDir(home: string): string { return join(home, ".claude"); }
// Where the engine layer's lanes record themselves: its own variable (lane.py ENGINES_SESSIONS), else its default.
export function enginesSessionsDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.ENGINES_SESSIONS || join(home, ".local", "share", "engines", "sessions");
}
// And their transcripts (lane.py ENGINES_TRANSCRIPTS): the only place a lane's transcript is served from.
export function enginesTranscriptsDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.ENGINES_TRANSCRIPTS || join(home, ".local", "share", "engines", "transcripts");
}

const binOnPath = (name: string): string => onPath(name) ?? name;
const claudePoolPath = (): string | null => onPath("claude-pool");

// The sign-in runner's own tmux server (ADR-0039): "morndo-signin", or MORNDO_SIGNIN_SOCKET (a test node's own, so a test
// never touches a real node's sign-ins on the same machine).
const signinSocket = (env: NodeJS.ProcessEnv = process.env): string => env.MORNDO_SIGNIN_SOCKET || "morndo-signin";

function productionSignInRunner(now: () => number, stateDir: string, onClaudeMainSignedIn: () => void): SignInRunner {
  const home = homedir();
  const socket = signinSocket();
  reconcileSignInLeftovers({ stateDir, agentHome: home, tmuxSocket: socket });
  const bins = {
    claude: binOnPath("claude"), cursor: binOnPath("agent"),
    codex: process.env.MORNDO_CODEX_BIN || onPath("codex"), vibe: onPath("vibe-app-server"),
  };
  const runner = new SignInRunner({
    terminal: tmuxTerminal(socket),
    homes: new AccountHomes({ home, bins, claudePool: claudePoolPath() }),
    bins,
    now,
    recordCreatedHome: row => recordSignInCreatedHome(stateDir, row),
    onClaudeMainSignedIn,
  });
  const timer = setInterval(() => { void runner.reap(); }, 60_000);
  timer.unref();
  return runner;
}

// Built on the first sign-in op, not with the op table: its start-up cleanup (kill the leftover sign-in tmux server, drop
// homes an earlier run created and never signed in) runs once, before that first sign-in, and never in code that only
// builds the table.
function lazySignInRunner(make: () => SignInRunner): SignInRunner {
  let runner: SignInRunner | null = null;
  const get = (): SignInRunner => (runner ??= make());
  return new Proxy({} as SignInRunner, {
    get: (_target, prop) => {
      const r = get();
      const v = Reflect.get(r, prop, r) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(r) : v;
    },
  });
}

export function buildOps(d: OpsDeps): OpTable {
  const { config, paths } = d;
  const policy = config.policy;
  return {
    "inventory.get": read(async () => {
      const s = await d.inventory.refresh();
      return ok<"inventory.get">({ panes: s.panes, invVersion: s.invVersion });
    }),
    "op.status": read(async a => ok<"op.status">(d.doneKeys.status(a.key))),
    ...paneOps({
      node: config.node, policy, inventory: d.inventory, tmux: d.tmux,
      terminal: terminalAdapter({ socket: policy.tmuxSocket }),
      sessions: () => d.registry.byPane(),
      lock: d.lock ?? ((path, waitS) => paneLock(path, waitS)),
      now: d.now,
      ...(d.guard ? { guard: d.guard } : {}),
    }),
    ...transcriptOps({ transcriptPath: sid => d.registry.transcriptPath(sid) }),
    ...fileOps({
      open: nodeOpener({ home: config.home, stateDir: paths.stateDir, configDir: paths.configDir, inboxDir: paths.inboxDir, ...(policy.fileRoots ? { fileRoots: policy.fileRoots } : {}) }),
      relayRef: relayRef(d.db),
      inbox: d.inbox,
    }),
    ...laneOps({
      node: config.node, policy, inventory: d.inventory, home: config.home, stateDir: paths.stateDir, stamp: stampServer,
      tmux: d.tmux, send: d.send, deliver: a => d.deliverer().enqueue(a), sessions: panes => d.registry.byPane(panes),
      ...(d.laneWaits ? { waits: d.laneWaits } : {}),
    }),
    ...worktreeOps({ repoRoots: policy.repoRoots, home: config.home, stateDir: paths.stateDir }),
    ...deliveryOps({ deliverer: d.deliverer, panes: d.panes, policy }),
    ...memoryOps({ root: paths.memoryDir, skillDirs: skillDirsOf(policy.memory.skillDirs, config.home) }),
    ...updateOps({ home: config.home, ...(d.runCommand ? { run: d.runCommand } : {}) }),
    ...signinOps(lazySignInRunner(() => productionSignInRunner(d.now, paths.stateDir, d.onClaudeMainSignedIn))),
    ...keysOps({ home: config.home, now: d.now }),
    ...d.sessiond.ops(),
  };
}
