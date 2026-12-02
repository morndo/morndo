// The machine side of the throwaway-machine run (design §13, e2e/update.e2e.ts): this runs INSIDE the container
// as the worker user, under the unpacked A tree's own Node (e2e/update.e2e.ts names it on its command line). It
// serves the feed over HTTPS on the container's own 127.0.0.1 — the port is baked into the signed documents by
// e2e/update-vm/build.ts, and the two must agree — through a directory link it repoints at feed-0 … feed-6, so
// the machine's MORNDO_UPDATE_FEED never changes while the story moves on.
//
// The update drill (hub cockpit S10) opens it: with the released Version (v0.4.0, stamped 0.0.9) up, rows are seeded through
// its own interfaces (a device paired with a software passkey, a manager token, a board task carrying a made-up
// marker); feed-0 then offers 0.0.10 (this tree, whose hub dies 20 s after it serves), the hold is checked while it
// stands in probation, and the released updater's automatic rollback must restore the backup taken right before the
// update (phase 1's migration 40 is breaking), leaving 0.0.9 healthy with its rows and its own schema. After the update
// to A the seeded rows are migrated, the device is the owner's, and the record keyring and its sealing are there.
//
// The story: install the released updater, join, and let it update to A; A's first tick brings the session
// runtime up; the first update this machine's own updater sees is killed at `stopping`, for the recovery timer to
// finish on its own; two kills before the swap (draining, backing_up), each answered by `update recover`; B
// commits; a rollback to A; C breaks the hub and rolls back; 0.3.1's migration throws inside the hub and rolls
// back leaving the databases untouched; 0.3.2 dies in probation, its revocations typed while it stands there,
// and its rollback restores around them; a full disk under 0.4.0's Backup abandons before the swap; a kill
// after the swap at `starting`, recovered whole; and nothing left behind.
//
// The session story (ship slice S8) runs inside it: A is installed with the session runtime; a session starts through
// the daemon's socket with the scripted agent CLI (scripts/fixtures/fake-claude.mjs, no network); the update to B and
// the rollback to A must leave the session's keeper and the CLI behind it running as the same processes, the new daemon
// adopts them, the events continue at the next sequence number, and a message sent afterwards is answered; at the end
// the session is stopped and nothing of it is left running.
//
// Not here (§13): a hard power loss — docker kill is not one, that stays manual QA; the hub's `uncertain`
// answer to a Command retried across a restore (apps/hub/test/steering-store-stamp.test.ts holds it); a second
// machine (PR 6).
//
// Every check prints one JSON line on stdout — {"step": "...", "ok": true|false, "detail": ...} — and the host
// side reads exactly those. A failed check writes the units' journals into the evidence directory and the run
// goes on to cleanup: the machine is throwaway, but nothing of it is left running or half-applied.
//
// Constants that mirror product code (named here so this file stands alone in the container): the unit mark is
// apps/updater/src/adapters/services-systemd.ts's UNIT_MARK; the paths are design §5's.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { get as httpsGet } from "node:https";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { recoverUnitRan, saysDiskFull, seqsContinue, startsFromCurrent } from "./checks.ts";
import {
  SoftPasskey, commentCommand, commentsShow, filesHolding, healthOf, heldReadVerdict, heldWriteVerdict, hubCall, keyringVerdict, pairDevice, pairSecretOf, sealedCountSql, signIn, tokenIdOf, tokenSecretOf, topicBody, topicIdOf,
  type Outcome, type Reply,
} from "./drill.ts";
import {
  sendAndWatch as sendAndWatchAt, sessionFacts as sessionFactsAt, sessionsRpc as sessionsRpcAt, sessionsVersion as sessionsVersionAt,
  waitSession as waitSessionAt,
} from "./session-story.ts";

const HOME = homedir();
const E2E = join(HOME, "e2e");
const FEEDS = join(E2E, "feeds");
const FEED_LINK = join(E2E, "feed");
const EVIDENCE = join(E2E, "evidence");
const FEED_URL = "https://127.0.0.1:8443/";                   // build.ts's FEED_URL; the two must agree
const MORNDO = join(HOME, ".local/bin/morndo");
const MORNDO_FLEET = join(HOME, ".local/bin/morndo-fleet");
const MORNDO_NODE = join(HOME, ".local/bin/morndo-node");
const RELEASES = join(HOME, ".local/share/morndo-releases");
const UPDATE_STATE = join(HOME, ".local/state/morndo-update");
const UPDATE_DB = join(UPDATE_STATE, "update.db");
const HUB_DB = join(HOME, ".local/share/morndo/morndo.db");
const FLEET_DB = join(HOME, ".local/share/morndo-fleet/fleet.db");
const NODE_DB = join(HOME, ".local/state/morndo-node/agent.db");
const UNIT_DIR = join(HOME, ".config/systemd/user");
const SERVICE_UNITS = ["morndo-hub.service", "morndo-fleet.service", "morndo-node.service", "morndo-sessions.service"];
// The update drill's rows (hub cockpit S10): every name and marker is made up. The board task's marker is found again later; the
// other two are written after A, into text the record seals (an owner's comment to the Manager, a topic's intro).
const DRILL_DEVICE = "e2e-seed-phone";
const DRILL_TOKEN_NAME = "e2e-seed-manager";
const SEED_MARKER = "SEED-MARKER-7f3a9c41";
const SEAL_MARKER = "SEAL-MARKER-b41d02e8";
const TOPIC_MARKER = "SEAL-TOPIC-5c19e7a3";
const KEYRING_DIR = join(HOME, ".config/morndo");
const KEYRING = join(KEYRING_DIR, "record-keys.json");
// The session runtime's socket (crates/sessions/src/client.rs default_socket: XDG_RUNTIME_DIR, then morndo-sessions/),
// the scripted agent CLI's stand-in on the daemon's PATH, and the session story's working folder.
const SESSIONS_SOCKET = join(process.env.XDG_RUNTIME_DIR ?? "/run/user/1000", "morndo-sessions", "sessiond.sock");
const FAKE_BIN = join(E2E, "bin");
const SESSION_CWD = join(E2E, "work");
// services-systemd.ts's UNIT_MARK: the first line of every unit file a render writes.
const UNIT_MARK = "# Morndo's own unit: every update rewrites it. Put changes in a drop-in (<unit>.d/*.conf).";
const VERSION_BEFORE = "0.0.9";   // staged without the runtime; the update to A is what installs the sessions unit
const VERSION_P = "0.0.10";   // the drill's: this tree, between the released tag and A; its hub dies 20 s after it serves
const VERSION_A = "0.1.0";
const VERSION_B = "0.2.0";
const VERSION_C = "0.3.0";
const VERSION_D = "0.3.1";   // the failing migration: its hub's `up` throws, so the hub never starts
const VERSION_E = "0.3.2";   // dies in probation: healthy, then gone after 20 s — and it breaks the hub schema, so its rollback restores
const VERSION_F = "0.4.0";   // healthy: B's change plus one more additive hub migration
const NODE_NAME = "e2e-node";
const NODE2_NAME = "e2e-node-2";

const ENV = {
  ...process.env, HOME,
  PATH: `${join(HOME, ".local/bin")}:/usr/local/bin:/usr/bin:/bin`,
  MORNDO_UPDATE_FEED: FEED_URL,
  NODE_EXTRA_CA_CERTS: join(E2E, "tls/ca.pem"),
};

type Check = { step: string; ok: boolean; detail: string };
const checks: Check[] = [];
let failed = false;

function check(step: string, ok: boolean, detail: string): void {
  checks.push({ step, ok, detail });
  if (!ok) failed = true;
  process.stdout.write(`${JSON.stringify({ step, ok, detail })}\n`);
}

// One command, one argument list, no shell. `input` feeds stdin (the typed word a terminal would answer with);
// `env` replaces the scenario's own environment (a second HOME, for a node enrolled beside the first).
function run(file: string, args: string[], o: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv } = {}):
  { code: number; out: string; err: string } {
  const done = spawnSync(file, args, { encoding: "utf8", env: o.env ?? ENV, input: o.input, timeout: o.timeoutMs ?? 120_000, maxBuffer: 16 * 1024 * 1024 });
  return { code: done.status ?? -1, out: done.stdout ?? "", err: done.stderr ?? "" };
}

// A principal command of the story: run(), and keep its whole word in the evidence directory whatever happened —
// the host copies the evidence out, so a failure's full story (Node's stack and all) leaves the machine with it.
function command(label: string, file: string, args: string[], o: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv } = {}):
  { code: number; out: string; err: string } {
  const r = run(file, args, o);
  writeFileSync(join(EVIDENCE, `command-${label}.txt`),
    `$ ${file} ${args.join(" ")}${o.input === undefined ? "" : `  (stdin: ${JSON.stringify(o.input)})`}\nexit ${r.code}\n--- stdout ---\n${r.out}\n--- stderr ---\n${r.err}\n`);
  return r;
}

// The first lines of a command's word, for a check's detail line: enough to name the failure on the console —
// Node's own crash header is four lines before the Error and its stack begin.
const firstLines = (r: { out: string; err: string }, n = 14): string => (r.err || r.out).split("\n").slice(0, n).join(" | ");

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function waitUntil(what: string, deadlineMs: number, probe: () => Promise<string | null>, everyMs = 1000): Promise<string | null> {
  const end = Date.now() + deadlineMs;
  for (;;) {
    const answer = await probe();
    if (answer !== null) return answer;
    if (Date.now() >= end) return null;
    await sleep(everyMs);
  }
}

const unitActive = (name: string) => run("systemctl", ["--user", "is-active", name]).out.trim() === "active";

async function waitUnits(names: readonly string[], timeoutMs: number): Promise<string | null> {
  const missing = await waitUntil("units", timeoutMs, async () => {
    const not = names.filter(n => !unitActive(n));
    return not.length === 0 ? "" : null;
  });
  return missing;
}

// The three health doors exactly as the updater's own probes read them (§6.3): the hub on HTTP, the fleet on its
// socket, the agent from the status file it rewrites.
async function hubVersion(): Promise<string | null> {
  try {
    const answer = await fetch("http://127.0.0.1:8790/api/health", { signal: AbortSignal.timeout(3000) });
    if (!answer.ok) return null;
    const doc = await answer.json() as { version?: unknown };
    return typeof doc.version === "string" ? doc.version : null;
  } catch { return null; }
}

function fleetVersion(): Promise<string | null> {
  return new Promise(resolve => {
    const req = httpRequest({ socketPath: join(HOME, ".local/state/morndo-fleet/fleet.sock"), path: "/v1/health", method: "GET", timeout: 3000 },
      res => {
        const parts: Buffer[] = [];
        res.on("data", c => parts.push(c));
        res.on("end", () => {
          try {
            const doc = JSON.parse(Buffer.concat(parts).toString()) as { version?: unknown };
            resolve(typeof doc.version === "string" ? doc.version : null);
          } catch { resolve(null); }
        });
      });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    req.end();
  });
}

// The fleet's own list of joined nodes, as the updater's skew gate reads it (apps/updater/src/adapters/fleet-socket.ts):
// each node's name and the agent protocols it has said (none yet: an empty list), or null when the fleet does not answer.
function fleetNodes(): Promise<{ name: string; proto: number[] }[] | null> {
  return new Promise(resolve => {
    const req = httpRequest({ socketPath: join(HOME, ".local/state/morndo-fleet/fleet.sock"), path: "/v1/nodes", method: "GET", timeout: 3000 },
      res => {
        const parts: Buffer[] = [];
        res.on("data", c => parts.push(c));
        res.on("end", () => {
          try {
            const rows = JSON.parse(Buffer.concat(parts).toString()) as unknown;
            if (res.statusCode !== 200 || !Array.isArray(rows)) { resolve(null); return; }
            resolve(rows.flatMap((row: unknown) => {
              const { name, proto } = (typeof row === "object" && row !== null ? row : {}) as { name?: unknown; proto?: unknown };
              if (typeof name !== "string") return [];
              return [{ name, proto: Array.isArray(proto) ? proto.filter((p: unknown): p is number => typeof p === "number") : [] }];
            }));
          } catch { resolve(null); }
        });
      });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    req.end();
  });
}

function nodeVersion(): string | null {
  try {
    const doc = JSON.parse(readFileSync(join(HOME, ".local/state/morndo-node/status.json"), "utf8")) as { version?: unknown; state?: unknown };
    return typeof doc.version === "string" && doc.state === "online" ? doc.version : null;
  } catch { return null; }
}

// The session runtime as the updater's probe reads it (S6): `initialize` on the socket (session-story.ts).
const sessionsVersion = (): Promise<string | null> => sessionsVersionAt(SESSIONS_SOCKET);
const sessionsRpc = (method: string | null, params: Record<string, unknown> = {}, timeoutMs = 10_000) => sessionsRpcAt(SESSIONS_SOCKET, method, params, timeoutMs);

async function waitHealthy(which: "hub" | "fleet" | "node" | "sessions", atVersion: string, timeoutMs: number): Promise<boolean> {
  const probe = which === "hub" ? hubVersion : which === "fleet" ? fleetVersion : which === "sessions" ? sessionsVersion : async () => nodeVersion();
  const answer = await waitUntil(which, timeoutMs, probe);
  return answer === atVersion;
}

// A whole story of services at a version: all four units active, all four answering with that version (the session
// runtime over its socket, S6).
async function servicesAt(step: string, version: string): Promise<void> {
  const units = await waitUnits(SERVICE_UNITS, 90_000);
  const healthy = units === null ? false
    : (await waitHealthy("hub", version, 90_000)) && (await waitHealthy("fleet", version, 90_000)) && (await waitHealthy("node", version, 90_000))
      && (await waitHealthy("sessions", version, 90_000));
  check(step, healthy, units === null ? "units not active" : healthy ? `all four services healthy at ${version}` : `a service is not healthy at ${version}`);
}

// ---- the session story's own doors (S8): one short connection per call, the scripted agent CLI behind the session.
const alive = (pid: number | null): boolean => {
  if (pid === null) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};
const keeperUnits = (): string[] =>
  run("systemctl", ["--user", "list-units", "morndo-keeper-*", "--all", "--no-legend", "--plain"]).out.split("\n")
    .filter(l => l.trim() !== "" && /\bactive\b/.test(l)).map(l => l.trim().split(/\s+/)[0]!);
const mainPidOf = (unit: string): number | null => {
  const n = Number(run("systemctl", ["--user", "show", "-p", "MainPID", "--value", unit]).out.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
};
const procText = (pid: number, file: string): string => { try { return readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch { return ""; } };
const fakeCliRunning = (): number[] => {
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (/^\d+$/.test(name) && procText(Number(name), "cmdline").includes("fake-claude.mjs")) pids.push(Number(name));
  }
  return pids;
};

const sessionFacts = (sid: string) => sessionFactsAt(SESSIONS_SOCKET, sid);
const waitSession = (sid: string, state: string, timeoutMs: number) => waitSessionAt(SESSIONS_SOCKET, sid, state, timeoutMs);
const sendAndWatch = (sid: string, text: string, fromSeq: number) => sendAndWatchAt(SESSIONS_SOCKET, sid, text, fromSeq);
const linkName = (name: "current" | "previous" | "good"): string | null => {
  try { return basename(readlinkSync(join(RELEASES, name))); } catch { return null; }
};

function sqlite(db: string, sql: string): string {
  return run("sqlite3", [db, sql]).out.trim();
}

// The update drill's readings of the hub (hub cockpit S10): its health document as a caller on this machine sees it, whether
// phase 1's people table is in the hub's database, and how many board tasks in a database carry the seeded marker.
const hubHealthNow = async () => healthOf(await hubCall({ path: "/api/health", timeoutMs: 3000 }));
const hasPeopleTable = (): boolean => sqlite(HUB_DB, "SELECT count(*) FROM sqlite_master WHERE name = 'people'") === "1";
const boardMarkerRows = (db: string): string => sqlite(db, `SELECT count(*) FROM board_tasks WHERE title LIKE '%${SEED_MARKER}%'`);

// A database's own health word, asked the way the product asks it (§11.3): quick_check must answer ok.
const quickCheck = (db: string) => sqlite(db, "PRAGMA quick_check");

function journals(title: string): void {
  const dump = run("journalctl", ["--user", "-u", "morndo-*", "--no-pager", "-n", "200"]);
  const status = run("systemctl", ["--user", "--no-pager", "--full", "list-units", "morndo-*", "--all"]);
  const units = run("systemctl", ["--user", "--no-pager", "--full", "--failed"]);
  writeFileSync(join(EVIDENCE, `journal-${title}.txt`), [
    `$ systemctl --user list-units 'morndo-*' --all\n${status.out}\n${status.err}\n`,
    `$ systemctl --user --failed\n${units.out}\n${units.err}\n`,
    `$ journalctl --user -u 'morndo-*' -n 200\n${dump.out}\n${dump.err}\n`,
  ].join("\n"));
}

function pointFeedAt(which: "feed-0" | "feed-1" | "feed-2" | "feed-3" | "feed-4" | "feed-5" | "feed-6"): void {
  rmSync(FEED_LINK, { force: true });
  symlinkSync(join(FEEDS, which), FEED_LINK);
}

// The record's own word, read out of update.db the way a watcher may: read-only, never a writer. The record is
// the apply's running story (RL4) — the kill helper below times itself on it, and the after-crash checks read
// what the recovery left it saying.
const versionText = (v: unknown): string | null => {
  if (v === null || typeof v !== "object") return null;
  const { major, minor, patch } = v as Record<string, unknown>;
  return typeof major === "number" && typeof minor === "number" && typeof patch === "number"
    ? `${major}.${minor}.${patch}` : null;
};

function recordOf(sql: string): { target: string | null; state: string; mark: string | null; hubBackupDone: boolean } | null {
  const row = run("sqlite3", ["-readonly", UPDATE_DB, sql]).out.trim();
  if (row === "") return null;
  try {
    const doc = JSON.parse(row) as { target?: unknown; state?: unknown; mark?: unknown; backups?: unknown };
    const backups = Array.isArray(doc.backups) ? doc.backups as { database?: unknown; done?: unknown }[] : [];
    return {
      target: versionText(doc.target),
      state: typeof doc.state === "string" ? doc.state : "?",
      mark: typeof doc.mark === "string" ? doc.mark : null,
      hubBackupDone: backups.some(b => b.database === "hub" && b.done === true),
    };
  } catch { return null; }
}
const openRecord = () => recordOf("SELECT record FROM updates WHERE finished_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1");
const lastRecord = () => recordOf("SELECT record FROM updates ORDER BY started_at DESC, rowid DESC LIMIT 1");

// The apply's own step order, packages/domain's UPDATE_MARKS: what the kill helper counts "at or after" with.
const UPDATE_MARKS = ["draining", "stopping", "backing_up", "swapping", "starting", "committing", "rolling_back"] as const;
const markAt = (mark: string | null): number => (mark === null ? -1 : (UPDATE_MARKS as readonly string[]).indexOf(mark));

// An unattended `morndo update --yes`: spawn, not the spawnSync every other principal command uses, because the
// story has to move while it runs — a kill to time, a revocation to type in a probation. Its whole word goes to
// the evidence like any principal command's, whenever it ends.
type Running = { exited: () => boolean; wait: (note?: string) => Promise<{ code: number; out: string; err: string }> };
function startUpdate(label: string): Running {
  const child = spawn(MORNDO, ["update", "--yes"], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "", gone = false;
  child.stdout!.on("data", (c: Buffer) => { out += c; });
  child.stderr!.on("data", (c: Buffer) => { err += c; });
  const word = new Promise<{ code: number; out: string; err: string }>(resolve => {
    child.once("exit", code => { gone = true; resolve({ code: code ?? -1, out, err }); });
    child.once("error", () => { gone = true; resolve({ code: -1, out, err }); });
  });
  return {
    exited: () => gone,
    wait: async note => {
      const r = await word;
      writeFileSync(join(EVIDENCE, `command-${label}.txt`),
        `$ ${MORNDO} update --yes\nexit ${r.code}\n--- stdout ---\n${r.out}\n--- stderr ---\n${r.err}\n${note ?? ""}`);
      return r;
    },
  };
}

// §13's crash: the update runs unattended, the open record is polled every 50 ms, and the apply UNIT — the
// process the updater really runs in — is SIGKILLed the moment the record shows the wanted mark. A fast step may
// already be passed when the poll first sees it; the observed mark is what the evidence names, and the step's
// check counts "killed at or after" where the recovery table draws its line before the swap.
async function killAtMark(o: { label: string; version: string; at: (typeof UPDATE_MARKS)[number]; budgetMs?: number }):
  Promise<{ observed: string | null; update: { code: number; out: string; err: string } }> {
  const running = startUpdate(o.label);
  const end = Date.now() + (o.budgetMs ?? 5 * 60_000);
  let observed: string | null = null;
  for (;;) {
    const open = openRecord();
    if (open !== null && open.target === o.version && markAt(open.mark) >= UPDATE_MARKS.indexOf(o.at)) { observed = open.mark; break; }
    if (running.exited() || Date.now() >= end) break;
    await sleep(50);
  }
  let killWord = "the record never showed the mark before the update ended on its own";
  if (observed !== null) {
    const killed = run("systemctl", ["--user", "kill", "--signal=SIGKILL", `morndo-update-apply@${o.version}.service`]);
    killWord = `the record stood at ${JSON.stringify(observed)} when the apply unit was killed (wanted: ${o.at})`;
    writeFileSync(join(EVIDENCE, `kill-${o.label}.txt`),
      `${killWord}\n$ systemctl --user kill --signal=SIGKILL morndo-update-apply@${o.version}.service\nexit ${killed.code}\n${killed.out}${killed.err}\n`);
  }
  const update = await running.wait(`${killWord}\n`);
  return { observed, update };
}

// What every crash must end in (§6.6): the machine whole on ONE Version — the old one still current and all
// three services healthy at it, or the target committed — never a mix, every database sound, no applying marker.
async function machineWhole(o: { versionA: string; versionV: string }): Promise<{ ok: boolean; where: string | null; detail: string }> {
  const current = linkName("current");
  if (current !== o.versionA && current !== o.versionV)
    return { ok: false, where: current, detail: `current=${current} (neither ${o.versionA} nor ${o.versionV})` };
  const parts: string[] = [];
  const units = await waitUnits(SERVICE_UNITS, 120_000);
  let healthy = units !== null;
  if (units === null) parts.push("units not active");
  for (const which of ["hub", "fleet", "node", "sessions"] as const) {
    if (!healthy) break;
    if (await waitHealthy(which, current!, 120_000)) parts.push(`${which} healthy at ${current}`);
    else { healthy = false; parts.push(`${which} NOT healthy at ${current}`); }
  }
  const quicks = [HUB_DB, FLEET_DB, NODE_DB, UPDATE_DB].map(quickCheck);
  const applying = existsSync(join(UPDATE_STATE, "applying"));
  const open = openRecord();                // a whole machine has no attempt standing open (§6.6: recovery ended it)
  const ok = healthy && quicks.every(q => q === "ok") && !applying && open === null;
  return { ok, where: current, detail: `${parts.join(", ")}; quick_check ${quicks.join(", ")}; the applying marker ${applying ? "is still there" : "is gone"}; ${open === null ? "no record open" : `a record still open at ${open.mark}`}` };
}

// The feed host runs as its own process (feed-server.ts beside this file): every command below is a spawnSync,
// which holds this process's event loop, so a server in here would never answer the updater it waits on.
type FeedHost = { close(): void };
function serveFeed(): Promise<FeedHost> {
  const child = spawn(process.execPath, [join(E2E, "feed-server.ts"), FEED_LINK, join(E2E, "tls/server.key"),
    join(E2E, "tls/server.pem"), join(EVIDENCE, "feed-requests.txt"), "8443"], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`the feed server exited ${code} before it listened`)));
    child.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening")) resolve({ close: () => { child.kill("SIGTERM"); } });
    });
  });
}

async function main(): Promise<number> {
  mkdirSync(EVIDENCE, { recursive: true });

  // ---- 0: the environment the services will inherit, and the feed host itself.
  mkdirSync(join(HOME, ".config/environment.d"), { recursive: true });
  writeFileSync(join(HOME, ".config/environment.d/morndo-e2e.conf"), [
    `MORNDO_UPDATE_FEED=${FEED_URL}\n`,
    `NODE_EXTRA_CA_CERTS=${join(E2E, "tls/ca.pem")}\n`,
  ].join(""));
  run("systemctl", ["--user", "daemon-reexec"]);
  run("systemctl", ["--user", "set-environment", `MORNDO_UPDATE_FEED=${FEED_URL}`, `NODE_EXTRA_CA_CERTS=${join(E2E, "tls/ca.pem")}`]);
  const managerEnv = run("systemctl", ["--user", "show-environment"]);
  check("0-environment", managerEnv.out.includes("MORNDO_UPDATE_FEED=") && managerEnv.out.includes("NODE_EXTRA_CA_CERTS="),
    "the user manager carries MORNDO_UPDATE_FEED and NODE_EXTRA_CA_CERTS");

  // The session runtime finds the agent CLI the way the person's own terminal does: on the PATH of their interactive
  // login shell (S4.1), never only on the user manager's. On a real node Claude Code's installer puts `claude` in a
  // folder many shells add in their rc file alone (a node's ~/.bashrc often does), and a unit of the user manager
  // does not find it there. So here the scripted CLI (scripts/fixtures/fake-claude.mjs: answers `echo: <text>`, no
  // network, under the bundle's own Node) is a shell stub in a folder only ~/.bashrc puts on the PATH, after the
  // skeleton's guard for interactive shells; the user manager's environment is left as it is.
  mkdirSync(FAKE_BIN, { recursive: true });
  mkdirSync(SESSION_CWD, { recursive: true });
  writeFileSync(join(FAKE_BIN, "claude"), `#!/bin/sh\nFAKE_CLAUDE_LOG=${join(E2E, "fake-claude-log")} exec ${join(E2E, "tree-a/node/bin/node")} ${join(E2E, "fake-claude.mjs")} "$@"\n`, { mode: 0o755 });
  for (const rc of [".profile", ".bashrc"]) {
    if (!existsSync(join(HOME, rc)) && existsSync(join("/etc/skel", rc))) copyFileSync(join("/etc/skel", rc), join(HOME, rc));
  }
  appendFileSync(join(HOME, ".bashrc"), `\n# e2e: the scripted agent CLI, on the interactive shell's PATH only\nexport PATH="${FAKE_BIN}:$PATH"\n`);
  const unitSees = run("systemd-run", ["--user", "--wait", "--pipe", "--quiet", "--collect", "--", "sh", "-c", "command -v claude || true"]).out.trim();
  const shellSees = run("bash", ["-l", "-i", "-c", "command -v claude"]).out.trim().split("\n").pop() ?? "";
  check("0-scripted-cli", existsSync(join(E2E, "fake-claude.mjs")) && shellSees === join(FAKE_BIN, "claude") && unitSees === ""
    && !run("systemctl", ["--user", "show-environment"]).out.includes(FAKE_BIN),
    `the scripted agent CLI is \`claude\` on the interactive login shell's PATH only (it finds ${JSON.stringify(shellSees)}); a unit of the user manager finds ${unitSees === "" ? "no claude" : JSON.stringify(unitSees)}`);

  pointFeedAt("feed-0");                                       // the drill's: it offers 0.0.10 alone; feed-1 offers A beside it
  const server = await serveFeed();
  const selfProbe = await httpsStatus(`${FEED_URL}keys/1.json`, readFileSync(join(E2E, "tls/ca.pem"), "utf8"));
  check("0-feed-server", selfProbe === 200, `the feed answers on ${FEED_URL}keys/1.json (HTTP ${selfProbe})`);
  if (failed) return finish(server);

  // ---- 0b, then 1: install the released updater (stamped VERSION_BEFORE; it does not ship the runtime), join
  // the node — that updater's safe point includes a rendered node unit — and let it apply the update to A.
  // It renders morndo-sessions.service and does not start it. A's updater, at the first tick, brings the unit
  // up. The session story starts only after that. The A tree stays unpacked for this scenario's own Node.
  const tree = join(E2E, "tree-a");
  if (!existsSync(join(tree, "bin", "morndo"))) {
    check("1-install", false, `the unpacked A tree is not at ${tree}`);
    return finish(server);
  }
  const before = join(E2E, "tree-before");
  if (!existsSync(join(before, "bin", "morndo"))) {
    check("0b-install", false, `the unpacked tree without the runtime is not at ${before}`);
    return finish(server);
  }
  for (const name of readdirSync(join(before, "bin"))) chmodSync(join(before, "bin", name), 0o555);
  const installedBefore = command("0b-install", join(before, "bin", "morndo"), ["install", "--role", "control-plane"], { timeoutMs: 300_000 });
  check("0b-install", installedBefore.code === 0 && installedBefore.out.includes(`Morndo ${VERSION_BEFORE} installed (control-plane, channel stable).`),
    `install of ${VERSION_BEFORE} exited ${installedBefore.code}: ${firstLines(installedBefore)}`);
  const sessionsUnit = join(UNIT_DIR, "morndo-sessions.service");
  check("0b-no-sessions-unit", !existsSync(sessionsUnit),
    `a Version without the runtime installs no sessions unit (the unit file is ${existsSync(sessionsUnit) ? "present" : "absent"})`);
  if (failed) { journals("0b-install"); return finish(server); }

  check("0b-fleet-up", await waitHealthy("fleet", VERSION_BEFORE, 90_000), `the fleet answers its health at ${VERSION_BEFORE} before the join`);
  if (failed) { journals("0b-fleet"); return finish(server); }
  const added = command("0b-node-add", MORNDO_FLEET, ["node", "add", NODE_NAME]);
  const joinLine = added.out.split("\n").find(l => l.startsWith("morndo-join:1:")) ?? "";
  const joined = joinLine === "" ? { code: 1, out: "", err: `no join string in: ${added.out}` }
    : command("0b-node-join", MORNDO_NODE, ["join", joinLine], { timeoutMs: 60_000 });
  check("0b-node-joined", joined.code === 0 && joined.out.includes("Joined the fleet"),
    `node add/join on ${VERSION_BEFORE}: ${firstLines(joined)}`);
  if (failed) { journals("0b-join"); return finish(server); }
  run("systemctl", ["--user", "start", "morndo-node.service"]);
  check("0b-node-up", await waitHealthy("node", VERSION_BEFORE, 90_000), `the node answers at ${VERSION_BEFORE} before the update`);
  if (failed) { journals("0b-node"); return finish(server); }

  // ---- 0c: the drill's rows (hub cockpit S10), seeded at 0.0.9 through that Version's own interfaces — its console
  // (`morndo pair`, `morndo agent-token new`), its pairing and sign-in routes (a software passkey, drill.ts) and its
  // agent API — never through SQL. Secrets (the pairing link, the token) stay out of the evidence files.
  const passkey = new SoftPasskey();
  const pairRun = run(MORNDO, ["pair"]);
  writeFileSync(join(EVIDENCE, "command-0c-pair.txt"), `$ morndo pair\nexit ${pairRun.code}\n(the QR and the link are not kept: the link carries a one-time secret)\n--- stderr ---\n${pairRun.err}\n`);
  const pairSecret = pairSecretOf(pairRun.out);
  const paired: Outcome<{ cookie: string; endpoint: { id?: unknown; name?: unknown } | null }> = pairSecret === null
    ? { ok: false, why: `no pairing link in the answer (exit ${pairRun.code}): ${firstLines(pairRun, 3)}` }
    : await pairDevice(passkey, pairSecret, DRILL_DEVICE);
  const listed0 = command("0c-devices", MORNDO, ["devices"]);
  const deviceListed0 = listed0.out.split("\n").some(l => l.includes(DRILL_DEVICE) && l.includes("active") && !l.includes("REVOKED"));
  const me0 = paired.ok ? await hubCall({ path: "/api/me", cookie: paired.value.cookie }) : null;
  const me0Name = (me0?.json as { endpoint?: { name?: unknown } } | null)?.endpoint?.name;
  check("0c-seed-owner-device", paired.ok && deviceListed0 && me0?.status === 200 && me0Name === DRILL_DEVICE,
    paired.ok ? `the console's pairing link paired the software passkey as ${JSON.stringify(DRILL_DEVICE)}: \`morndo devices\` lists it ${deviceListed0 ? "active" : "NOT active"}, /api/me answers ${me0?.status} for ${JSON.stringify(me0Name ?? null)}`
      : `pairing failed: ${paired.why}`);

  const tokenRun = run(MORNDO, ["agent-token", "new", DRILL_TOKEN_NAME, "--role", "manager"]);
  const seedToken = tokenSecretOf(tokenRun.out);
  const seedTokenId = tokenIdOf(tokenRun.out);
  writeFileSync(join(EVIDENCE, "command-0c-agent-token.txt"), `$ morndo agent-token new ${DRILL_TOKEN_NAME} --role manager\nexit ${tokenRun.code}\n(the secret on the first line is not kept)\n${tokenRun.out.split("\n").slice(1).join("\n")}\n${tokenRun.err}\n`);
  const bearer = seedToken ?? "";
  const filed0 = seedToken === null ? null
    : await hubCall({ path: "/api/agent/board/tasks", bearer, body: { title: `${SEED_MARKER} the seeded task`, description: "Made by the update drill while the released Version ran." } });
  const board0 = seedToken === null ? null : await hubCall({ path: "/api/agent/board", bearer });
  const rows0 = boardMarkerRows(HUB_DB);
  check("0c-seed-record", seedToken !== null && filed0 !== null && filed0.status >= 200 && filed0.status < 300 && board0?.status === 200 && board0.text.includes(SEED_MARKER) && rows0 === "1",
    seedToken === null ? `no token secret in \`agent-token new\`'s answer (exit ${tokenRun.code}): ${firstLines(tokenRun, 3)}`
      : `a manager token (${seedTokenId ?? "?"}) filed a board task carrying ${SEED_MARKER}: the create answered ${filed0?.status}, the board read ${board0?.status} ${board0?.text.includes(SEED_MARKER) ? "shows" : "does NOT show"} it, ${rows0} board_tasks row(s) hold it`);

  const seededSchema = sqlite(HUB_DB, "PRAGMA user_version");
  const seededFloor = sqlite(HUB_DB, "SELECT floor FROM _morndo_schema WHERE id = 1");
  const seededStore = sqlite(HUB_DB, "SELECT store FROM hub_store WHERE id = 1");
  const health0 = await hubHealthNow();
  check("0c-seed-state", /^\d+$/.test(seededSchema) && health0?.version === VERSION_BEFORE && health0.schema === Number(seededSchema) && seededFloor === "0" && seededStore !== "" && !hasPeopleTable(),
    `the hub at ${health0?.version ?? "?"} has schema ${seededSchema} (health says ${health0?.schema ?? "?"}), floor ${seededFloor}, a store row, ${hasPeopleTable() ? "a people table (it should not have one)" : "no people table"}`);
  if (failed) { journals("0c-seed"); return finish(server); }

  // ---- 0d: the update to this tree's Release P (0.0.10), which dies in probation. The released updater drains, backs up
  // the hub's database (the backup holds the seeded rows), swaps, and starts P: its hub runs phase 1's migrations — 40 is
  // breaking, the floor rises — serves, answers health, and exits 1 after 20 s. While it serves the hold is on: a
  // cockpit write must be refused with 503 `unavailable` and Retry-After 1, a read answered 200. Then the updater rolls
  // back by itself and restores the backup, because the old hub cannot open a database past the floor.
  const update0d = startUpdate("0d-update");
  const standing = await waitUntil("0.0.10 held", 8 * 60_000, async () => {
    if (update0d.exited()) return "exited";
    const h = healthOf(await hubCall({ path: "/api/health", timeoutMs: 3000 }));
    return h?.version === VERSION_P && h.held === true ? "held" : null;
  }, 250);
  let heldWrite: Reply | null = null, heldRead: Reply | null = null, heldHealth: ReturnType<typeof healthOf> = null;
  let signedIn: Outcome<{ cookie: string }> = { ok: false, why: "the 0.0.10 hub never answered healthy and held" };
  // The hub stands about 20 s at a time (it dies, systemd restarts it after 5 s, it dies again, until probation ends and the
  // updater rolls back): the four calls take milliseconds, but one that lands on a dying hub answers status 0 and the
  // round is made again at the next time the hub stands held. A real answer, whatever it is, is the verdict.
  const droppedRound = (): boolean => heldRead?.status === 0 || heldWrite?.status === 0 || heldHealth === null || (!signedIn.ok && signedIn.why.includes("answered 0"));
  for (let round = 0; standing === "held" && round < 4; round += 1) {
    if (round > 0) {
      const again = await waitUntil("0.0.10 held again", 90_000, async () => {
        if (update0d.exited()) return "exited";
        const h = healthOf(await hubCall({ path: "/api/health", timeoutMs: 3000 }));
        return h?.version === VERSION_P && h.held === true ? "held" : null;
      }, 250);
      if (again !== "held") break;
    }
    signedIn = await signIn(passkey);
    const cookie = signedIn.ok ? signedIn.value.cookie : undefined;
    heldRead = await hubCall({ path: "/api/cockpit/workspace", cookie });
    heldWrite = await hubCall({ path: "/api/cockpit/actions", cookie, body: {} });
    heldHealth = healthOf(await hubCall({ path: "/api/health", timeoutMs: 3000 }));
    if (!droppedRound()) break;
  }
  const done0d = await update0d.wait(standing === "held" ? "" : `the 0.0.10 hub was not seen healthy and held (${standing ?? "timed out"})\n`);
  const writeVerdict = heldWrite === null ? null : heldWriteVerdict(heldWrite);
  const readVerdict = heldRead === null ? null : heldReadVerdict(heldRead);
  check("0d-hold-write-refused", standing === "held" && writeVerdict?.ok === true && heldHealth?.held === true,
    standing !== "held" ? `the 0.0.10 hub never answered healthy and held (${standing ?? "timed out"}); update --yes exited ${done0d.code}: ${firstLines(done0d, 4)}`
      : `POST /api/cockpit/actions while 0.0.10 stood in probation: ${writeVerdict?.detail}; health says held=${heldHealth?.held}`);
  check("0d-hold-read-served", standing === "held" && readVerdict?.ok === true && signedIn.ok,
    standing !== "held" ? "no read was made: 0.0.10 was not seen held"
      : `the seeded device ${signedIn.ok ? "signed in" : `could NOT sign in (${signedIn.why})`} on 0.0.10's migrated database; GET /api/cockpit/workspace while held: ${readVerdict?.detail}`);

  check("0d-rolled-back-automatically", done0d.code === 1 && (done0d.out + done0d.err).includes(`Rolled back from ${VERSION_P}`),
    `update --yes exited ${done0d.code}: ${firstLines(done0d)}`);
  if (failed) { journals("0d-update"); return finish(server); }

  // What the rollback leaves: the restore (the schema is the seeded one, phase 1's tables are gone, the store row is a new
  // one, RL10), and the record's word that the hub's backup was taken. A kept backup copy must be the one from before the
  // update: the seeded schema, the seeded task.
  const last0d = lastRecord();
  const backupFiles = (() => {
    try { return readdirSync(join(UPDATE_STATE, "backups")).map(id => join(UPDATE_STATE, "backups", id, "hub.db")).filter(f => existsSync(f)); } catch { return []; }
  })();
  const backupHeld = backupFiles.map(f => ({ f, schema: sqlite(f, "PRAGMA user_version"), rows: boardMarkerRows(f), people: sqlite(f, "SELECT count(*) FROM sqlite_master WHERE name = 'people'") }));
  const backupsRight = backupHeld.every(b => b.schema === seededSchema && b.rows === "1" && b.people === "0");
  const restoredSchema = sqlite(HUB_DB, "PRAGMA user_version");
  const restoredStore = sqlite(HUB_DB, "SELECT store FROM hub_store WHERE id = 1");
  check("0d-backup-restored", last0d?.target === VERSION_P && last0d.state === "rolled_back" && last0d.hubBackupDone && backupsRight
    && restoredSchema === seededSchema && !hasPeopleTable() && restoredStore !== "" && restoredStore !== seededStore,
    `the record is ${last0d?.state} at ${last0d?.target ?? "?"} with its hub backup done=${last0d?.hubBackupDone}; the database is back at schema ${restoredSchema} (seeded ${seededSchema}), ${hasPeopleTable() ? "phase 1's people table STILL THERE" : "phase 1's people table gone"}, the store row ${restoredStore !== seededStore ? "renewed" : "NOT renewed"}; ${backupHeld.length === 0 ? "no backup copy kept on disk (the record's word stands)" : `${backupHeld.length} backup copy(ies) kept: ${backupHeld.map(b => `schema ${b.schema}, seeded task rows ${b.rows}, people ${b.people}`).join("; ")}`}`);
  check("0d-marked-bad", sqlite(UPDATE_DB, `SELECT count(*) FROM bad WHERE version = '${VERSION_P}'`) === "1",
    `${VERSION_P} is recorded bad on this machine, so the update to A that follows is not blocked by it`);

  // The released Version, whole again: its three services at its own version, its own schema, its sound databases — and
  // the seeded rows, asked through its own interfaces.
  const unitsBack = await waitUnits(["morndo-hub.service", "morndo-fleet.service", "morndo-node.service"], 120_000);
  const healthyBack = unitsBack !== null && (await waitHealthy("hub", VERSION_BEFORE, 120_000)) && (await waitHealthy("fleet", VERSION_BEFORE, 120_000)) && (await waitHealthy("node", VERSION_BEFORE, 120_000));
  const health0d = await hubHealthNow();
  const quicks0d = [HUB_DB, FLEET_DB, NODE_DB, UPDATE_DB].map(quickCheck);
  check("0d-old-version-healthy", linkName("current") === VERSION_BEFORE && healthyBack && health0d?.version === VERSION_BEFORE && health0d.schema === Number(seededSchema)
    && quicks0d.every(q => q === "ok") && !existsSync(join(UPDATE_STATE, "applying")),
    `current=${linkName("current")}; ${unitsBack === null ? "units not active" : healthyBack ? `hub, fleet and node healthy at ${VERSION_BEFORE}` : "a service is not healthy"}; the hub's health says schema ${health0d?.schema ?? "?"} (seeded ${seededSchema}); quick_check ${quicks0d.join(", ")}`);
  const listed0d = command("0d-devices", MORNDO, ["devices"]);
  const deviceBack = listed0d.out.split("\n").some(l => l.includes(DRILL_DEVICE) && l.includes("active") && !l.includes("REVOKED"));
  const again0d = await signIn(passkey);
  const meBack = again0d.ok ? await hubCall({ path: "/api/me", cookie: again0d.value.cookie }) : null;
  const whoBack = await hubCall({ path: "/api/agent/whoami", bearer });
  const boardBack = await hubCall({ path: "/api/agent/board", bearer });
  const rowsBack = boardMarkerRows(HUB_DB);
  check("0d-seeded-rows-back", deviceBack && again0d.ok && meBack?.status === 200 && whoBack.status === 200 && boardBack.text.includes(SEED_MARKER) && rowsBack === "1",
    `after the restore, at ${VERSION_BEFORE}: the device is ${deviceBack ? "listed active" : "NOT listed active"} and ${again0d.ok ? "signs in again" : `cannot sign in (${again0d.why})`} (/api/me ${meBack?.status ?? "-"}), the manager token's whoami answers ${whoBack.status}, the board read ${boardBack.text.includes(SEED_MARKER) ? "shows" : "does NOT show"} the seeded task, ${rowsBack} row(s) hold ${SEED_MARKER}`);
  if (failed) { journals("0d-end"); return finish(server); }

  pointFeedAt("feed-1");                                       // A, beside the drill's bad 0.0.10: the story goes on as before

  const toA = command("1-install", MORNDO, ["update", "--yes"], { timeoutMs: 15 * 60_000 });
  check("1-install", toA.code === 0 && toA.out.includes(`Committed ${VERSION_A}.`),
    `the update to ${VERSION_A} exited ${toA.code}: ${firstLines(toA)}`);
  const left = run("systemctl", ["--user", "is-enabled", "morndo-sessions.service"]);
  check("1-sessions-not-started", existsSync(sessionsUnit) && left.code !== 0 && !unitActive("morndo-sessions.service"),
    `the released updater left morndo-sessions.service unstarted: unit file ${existsSync(sessionsUnit)}, is-enabled exited ${left.code} (${(left.out || left.err).trim()}), active ${unitActive("morndo-sessions.service")}`);
  if (failed) { journals("1-install"); return finish(server); }

  const tick = command("1-first-tick", "systemctl", ["--user", "start", "morndo-update.service"], { timeoutMs: 180_000 });
  const enabled = run("systemctl", ["--user", "is-enabled", "morndo-sessions.service"]);
  check("1-sessions-brought", tick.code === 0 && existsSync(sessionsUnit) && enabled.code === 0 && unitActive("morndo-sessions.service") && (await sessionsVersion()) === VERSION_A,
    `A's first tick (exit ${tick.code}) brings morndo-sessions.service up: unit file ${existsSync(sessionsUnit)}, is-enabled exited ${enabled.code} (${(enabled.out || enabled.err).trim()}), active ${unitActive("morndo-sessions.service")}, socket ${await sessionsVersion()}; ${firstLines(tick)}`);
  if (failed) { journals("1-tick-sessions"); return finish(server); }

  check("1-fleet-up", await waitHealthy("fleet", VERSION_A, 90_000), "the fleet answers its health at 0.1.0");
  if (failed) { journals("1-fleet"); return finish(server); }
  const nodeConfig = join(HOME, ".config/morndo-node/config.json");
  check("1-node-joined", existsSync(nodeConfig) && await waitHealthy("node", VERSION_A, 90_000),
    `the node joined before the update is online at ${VERSION_A} (status ${nodeVersion() ?? "none"})`);
  if (failed) { journals("1-join"); return finish(server); }
  await servicesAt("1-services-healthy", VERSION_A);
  if (failed) { journals("1-services"); return finish(server); }

  // ---- 1m: what the update to A did to the drill's rows (hub cockpit S10): migrated, not lost; the seeded device is the
  // owner's; the record keyring is there, and what the record seals is not in the database file's bytes.
  const healthA = await hubHealthNow();
  const schemaDrillA = sqlite(HUB_DB, "PRAGMA user_version");
  const floorA = sqlite(HUB_DB, "SELECT floor FROM _morndo_schema WHERE id = 1");
  const whoA = await hubCall({ path: "/api/agent/whoami", bearer });
  const boardA = await hubCall({ path: "/api/agent/board", bearer });
  const rowsA = boardMarkerRows(HUB_DB);
  check("1-seeded-rows-migrated", Number(schemaDrillA) > Number(seededSchema) && healthA?.schema === Number(schemaDrillA) && Number(floorA) > Number(seededFloor) && hasPeopleTable()
    && whoA.status === 200 && boardA.text.includes(SEED_MARKER) && rowsA === "1",
    `schema ${seededSchema} -> ${schemaDrillA} (health ${healthA?.schema ?? "?"}), floor ${seededFloor} -> ${floorA}, people table ${hasPeopleTable() ? "there" : "MISSING"}; the seeded manager token's whoami answers ${whoA.status}; the board read ${boardA.text.includes(SEED_MARKER) ? "shows" : "does NOT show"} the seeded task, ${rowsA} row(s) hold ${SEED_MARKER}`);

  const ownerRows = sqlite(HUB_DB, `SELECT count(*) FROM endpoints WHERE name = '${DRILL_DEVICE}' AND person_id IS NULL AND revoked_at IS NULL`);
  const ownerAny = sqlite(HUB_DB, `SELECT count(*) FROM endpoints WHERE name = '${DRILL_DEVICE}'`);
  const signedA = await signIn(passkey);
  const workspaceA = signedA.ok ? await hubCall({ path: "/api/cockpit/workspace", cookie: signedA.value.cookie }) : null;
  const meA = (workspaceA?.json as { me?: { id?: unknown } } | null)?.me?.id;
  check("1-seeded-device-is-the-owners", ownerRows === "1" && ownerAny === "1" && signedA.ok && workspaceA?.status === 200 && meA === "owner",
    `the seeded device's row is the owner's (person_id null, active: ${ownerRows} of ${ownerAny}); it ${signedA.ok ? "signs in" : `could NOT sign in (${signedA.why})`}, and /api/cockpit/workspace (${workspaceA?.status ?? "-"}) names ${JSON.stringify(meA ?? null)} as the person`);

  const ring = keyringVerdict(KEYRING, KEYRING_DIR);
  check("1-record-keyring", ring.ok, ring.detail);

  // What phase 1 seals, and the two doors that store it. The owner's own comment to the Manager goes through the cockpit's command
  // route from the seeded device's fresh sign-in (cockpit-routes.ts runAction -> cockpit-commands.ts run: the hold, then the
  // passkey window (a comment is not VIEW_STATE), then #comment, which needs an Idempotency-Key and stores the thread in
  // cockpit_comments and cockpit_comment_messages, with its delivery in manager_deliveries). The Manager opens a topic with an
  // intro through POST /api/agent/topics (http.ts agentApi: a manager token only; work-model.ts open -> work-tables.ts seals
  // the intro into topics.intro). `POST /api/agent/comments` is not a door: it stores only a Manager reply to a waiting thread.
  // A comment's body is JSON whose text fields alone are sealed (comment-seal.ts): a message's `text`, a words comment's
  // `target.words.quote` (absent for a section comment). A delivery's body and a topic's intro are sealed whole.
  const SEALED_TABLES = [
    ["cockpit_comments", "json_extract(body, '$.target.words.quote')"],
    ["cockpit_comment_messages", "json_extract(body, '$.text')"],
    ["manager_deliveries", "body"],
    ["topics", "intro"],
  ] as const;
  const sealedRows = (sealed: boolean): number => Number(sqlite(HUB_DB, `SELECT ${sealedCountSql(SEALED_TABLES, sealed)}`));
  const sealedBefore = sealedRows(true);
  const plainBefore = sealedRows(false);

  const commenter = await signIn(passkey);                         // fresh: the comment command needs the passkey window
  const commentSent = commenter.ok
    ? await hubCall({ path: "/api/cockpit/actions", cookie: commenter.value.cookie, headers: { "Idempotency-Key": `e2e-drill-comment-${Date.now()}` }, body: commentCommand(`A drill note to the Manager, written after the update: ${SEAL_MARKER}`) })
    : null;
  const commentsRead = commenter.ok ? await hubCall({ path: "/api/cockpit/comments?kind=manager", cookie: commenter.value.cookie }) : null;
  const sealedAfterComment = sealedRows(true);
  // The comment's own rows, not a count across tables: other rows change meanwhile (a settled Manager delivery's text is
  // blanked), so a total can stand still while this comment's text is sealed. Ids reach SQL only when they look like ids.
  const rowId = (id: unknown): string | null => typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : null;
  const commentId = rowId((commentSent?.json as { comment?: { id?: unknown } } | null)?.comment?.id);
  const commentText = (sealed: boolean): number => commentId === null ? -1
    : Number(sqlite(HUB_DB, `SELECT count(*) FROM cockpit_comment_messages WHERE comment_id = '${commentId}' AND json_extract(body, '$.text') ${sealed ? "LIKE" : "NOT LIKE"} 's1.%'`));
  const commentSealed = commentText(true);
  const commentPlain = commentText(false);
  const commentHolders = filesHolding([HUB_DB, `${HUB_DB}-wal`], SEAL_MARKER);
  check("1-record-sealed-comment", commenter.ok && commentSent?.status === 200 && (commentSent.json as { ok?: unknown } | null)?.ok === true
    && commentsRead !== null && commentsShow(commentsRead, SEAL_MARKER) && commentSealed >= 1 && commentPlain === 0 && sealedRows(false) === plainBefore
    && commentHolders.every(h => !h.found) && commentHolders[0]!.bytes > 0,
    `the owner's comment to the Manager carrying ${SEAL_MARKER}: ${commenter.ok ? `the cockpit command answered ${commentSent?.status} ${(commentSent?.text ?? "").slice(0, 160)}` : `the device could NOT sign in (${commenter.why})`}; the comments view (${commentsRead?.status ?? "-"}) ${commentsRead !== null && commentsShow(commentsRead, SEAL_MARKER) ? "shows" : "does NOT show"} it; comment ${commentId ?? "with no id"}: ${commentSealed} message(s) sealed, ${commentPlain} in plain text; sealed text rows in all ${sealedBefore} -> ${sealedAfterComment}, plain text rows ${plainBefore} -> ${sealedRows(false)}; the marker is ${commentHolders.map(h => `${h.found ? "IN" : "absent from"} ${h.file.split("/").pop()} (${h.bytes} bytes)`).join(", ")}`);

  const topicOpened = await hubCall({ path: "/api/agent/topics", bearer, body: topicBody("Drill topic", `An intro the Manager wrote after the update: ${TOPIC_MARKER}`) });
  const topicId = topicIdOf(topicOpened);
  const topicRead = topicId !== null && commenter.ok ? await hubCall({ path: `/api/cockpit/topics/${topicId}`, cookie: commenter.value.cookie }) : null;
  const sealedAfterTopic = sealedRows(true);
  const topicRow = rowId(topicId);
  const topicSealed = topicRow === null ? -1 : Number(sqlite(HUB_DB, `SELECT count(*) FROM topics WHERE id = '${topicRow}' AND intro LIKE 's1.%'`));
  const topicHolders = filesHolding([HUB_DB, `${HUB_DB}-wal`], TOPIC_MARKER);
  check("1-record-sealed-topic", topicId !== null && topicRead?.status === 200 && topicRead.text.includes(TOPIC_MARKER) && topicSealed === 1
    && sealedRows(false) === plainBefore && topicHolders.every(h => !h.found) && topicHolders[0]!.bytes > 0,
    `the Manager's topic with an intro carrying ${TOPIC_MARKER}: the create answered ${topicOpened.status} (id ${topicId ?? "none"}); the topic view (${topicRead?.status ?? "-"}) ${topicRead?.text.includes(TOPIC_MARKER) ? "shows" : "does NOT show"} the intro; its row's intro is ${topicSealed === 1 ? "sealed" : "NOT sealed"}; sealed text rows in all ${sealedAfterComment} -> ${sealedAfterTopic}, plain text rows ${sealedRows(false)}; the marker is ${topicHolders.map(h => `${h.found ? "IN" : "absent from"} ${h.file.split("/").pop()} (${h.bytes} bytes)`).join(", ")}. The seeded task's marker ${SEED_MARKER} is a board title, which phase 1 does not seal, so it is not asked to be absent`);
  if (failed) { journals("1-seeded"); return finish(server); }

  // ---- 1s: the session story begins (S8). A session through the daemon's socket with the scripted CLI behind it: its
  // keeper is a transient user unit of its own, started through the `current` link (S7), not part of the service.
  check("1s-sessions-unit", unitActive("morndo-sessions.service") && (await sessionsVersion()) === VERSION_A,
    `morndo-sessions.service is active and its socket answers initialize with ${VERSION_A} (it says ${await sessionsVersion()})`);
  const created = await sessionsRpc("session.create", { engine: "claude", cwd: SESSION_CWD });
  const sid = (created.answer?.result?.session as { sessionId?: string } | undefined)?.sessionId ?? null;
  check("1s-session-created", sid !== null, `session.create answered ${JSON.stringify(created.answer?.error ?? created.answer?.result ?? "nothing").slice(0, 200)}`);
  if (failed || sid === null) { journals("1s-create"); return finish(server); }
  const hello = await sendAndWatch(sid, "hello", 1);
  const facts1 = await sessionFacts(sid);
  check("1s-session-answers", hello.answered && facts1?.state === "idle" && facts1.pid !== null,
    `the scripted CLI answered "hello" (${hello.answered}); the session is ${facts1?.state}, its CLI is pid ${facts1?.pid}, last seq ${facts1?.lastSeq}`);
  const keepers1 = keeperUnits();
  const keeperUnit = keepers1[0] ?? null;
  const keeperPid = keeperUnit === null ? null : mainPidOf(keeperUnit);
  const keeperCgroup = keeperPid === null ? "" : procText(keeperPid, "cgroup");
  check("1s-keeper-own-unit", keepers1.length === 1 && keeperPid !== null && keeperCgroup.includes(keeperUnit!)
    && !keeperCgroup.includes("morndo-sessions.service") && startsFromCurrent(procText(keeperPid, "cmdline"), RELEASES, "morndo-keeper"),
    `keeper units: ${keepers1.join(", ") || "none"}; its program ${JSON.stringify(keeperPid === null ? "" : procText(keeperPid, "cmdline").split("\0")[0])} (wanted ${RELEASES}/current/bin/morndo-keeper); its cgroup ${JSON.stringify(keeperCgroup.trim().slice(-120))}`);
  if (failed || facts1 === null || facts1.pid === null) { journals("1s-session"); return finish(server); }
  let session = { sid, cliPid: facts1.pid, keeperUnit: keeperUnit!, keeperPid: keeperPid!, lastSeq: facts1.lastSeq };
  // The same session, after a stop of the service or an update: its processes are the very ones it had, the daemon
  // (a new one, or the same restarted) knows the session, the events go on from the next number, a message is answered.
  const sessionStillMine = async (step: string, version: string, word: string): Promise<void> => {
    const facts = await sessionFacts(session.sid);
    check(`${step}-session-adopted`, facts !== null && facts.state === "idle" && facts.pid === session.cliPid
      && (await sessionsVersion()) === version && facts.lastSeq >= session.lastSeq,
      `the daemon at ${version} lists the session as ${facts?.state} with CLI pid ${facts?.pid} (was ${session.cliPid}), last seq ${facts?.lastSeq} (was ${session.lastSeq})`);
    check(`${step}-processes-stayed`, alive(session.cliPid) && alive(session.keeperPid) && keeperUnits().includes(session.keeperUnit)
      && mainPidOf(session.keeperUnit) === session.keeperPid,
      `the CLI (pid ${session.cliPid}) and the keeper unit ${session.keeperUnit} (pid ${session.keeperPid}) are the same processes and still run`);
    const before = facts?.lastSeq ?? session.lastSeq;
    const seen = await sendAndWatch(session.sid, word, before + 1);
    const verdict = seqsContinue(before, seen.seqs);
    check(`${step}-events-continue`, verdict.ok, verdict.detail);
    check(`${step}-message-answered`, seen.answered, `"${word}" sent after ${step === "11s" ? "everything" : "the change"} was answered by the scripted CLI: ${seen.answered}`);
    const after = await sessionFacts(session.sid);
    if (after !== null) session = { ...session, lastSeq: after.lastSeq };
  };
  const schemaA = Number(sqlite(HUB_DB, "PRAGMA user_version"));   // the hub at A has made its database; B's migration is the next

  const links1 = linkName("current") === VERSION_A && linkName("good") === VERSION_A;
  check("1-links", links1, `current=${linkName("current")} good=${linkName("good")}`);
  const unitFiles = readdirSync(UNIT_DIR).filter(n => n.startsWith("morndo-") && (n.endsWith(".service") || n.endsWith(".timer")));
  const marked = unitFiles.filter(n => readFileSync(join(UNIT_DIR, n), "utf8").startsWith(`${UNIT_MARK}\n`));
  check("1-unit-mark", unitFiles.length > 0 && marked.length === unitFiles.length,
    `${marked.length}/${unitFiles.length} unit files carry Morndo's mark`);
  const upToDate = command("1-update-check", MORNDO, ["update", "--check"], { timeoutMs: 120_000 });
  check("1-feed-up-to-date", upToDate.code === 0 && upToDate.out.includes(`Up to date: ${VERSION_A}.`),
    `update --check against feed-1 exited ${upToDate.code}: ${firstLines(upToDate)}`);
  if (failed) { journals("1-end"); return finish(server); }

  // The tick's timer goes off for this run: every apply here is typed by hand, and the story waits — with the
  // apply lock free — through the recovery timer's minutes, where a tick landing would begin its own apply (the
  // settings' default mode is apply) and race the very recovery this run tests. The unit stays installed; only
  // the machine's own operator switch keeps it out of the story.
  run("systemctl", ["--user", "disable", "--now", "morndo-update.timer"]);
  check("1-tick-timer-off", run("systemctl", ["--user", "is-enabled", "morndo-update.timer"]).code !== 0,
    "the tick's timer is off for this run; every apply below is typed by hand");
  if (failed) { journals("1-tick"); return finish(server); }

  // ---- 2: the first update this machine ever sees, killed at `stopping` — the services going down, nothing
  // moved, the record open. Nobody types recover here: the recovery timer (OnBootSec=2min, OnUnitActiveSec=5min,
  // and systemd's own AccuracySec a minute more) must notice the applying mark and put the machine back on A by
  // itself, inside the five minutes it promises plus one of slack (§6.6, §13).
  pointFeedAt("feed-2");
  check("2-recovery-timer", unitActive("morndo-update-recover.timer"), "the recovery watch's timer is active");
  const killed2 = await killAtMark({ label: "2-first-update", version: VERSION_B, at: "stopping", budgetMs: 5 * 60_000 });
  check("2-killed-at-stopping", killed2.observed !== null && markAt(killed2.observed) <= markAt("backing_up"),
    killed2.observed === null
      ? `the update ended on its own before the kill: ${firstLines(killed2.update)}`
      : `the record stood at ${killed2.observed} when the apply unit was killed (exit ${killed2.update.code}: ${firstLines(killed2.update, 3)})`);
  if (failed) { journals("2-kill"); return finish(server); }

  const timers2 = run("systemctl", ["--user", "list-timers", "--all", "morndo-update-recover.timer", "--no-pager"]);
  const recoverFrom = Date.now();
  const killedAtSec = Math.floor(recoverFrom / 1000) - 1;
  let recovered2 = false;
  for (;;) {
    const open = openRecord();
    const applying = existsSync(join(UPDATE_STATE, "applying"));
    const healthyA = SERVICE_UNITS.every(unitActive)
      && (await hubVersion()) === VERSION_A && (await fleetVersion()) === VERSION_A && nodeVersion() === VERSION_A;
    if (open === null && !applying && healthyA) { recovered2 = true; break; }
    if (Date.now() - recoverFrom > 8 * 60_000) break;
    await sleep(5000);
  }
  const elapsed2 = Math.round((Date.now() - recoverFrom) / 1000);
  const recoverUnit2 = run("systemctl", ["--user", "show", "morndo-update-recover.service", "--no-pager",
    "-p", "Result", "-p", "ExecMainStatus", "-p", "ExecMainExitTimestamp"]);
  writeFileSync(join(EVIDENCE, "2-recovery-timer.txt"), [
    `$ systemctl --user list-timers --all morndo-update-recover.timer\n${timers2.out}\n${timers2.err}\n`,
    `$ systemctl --user show morndo-update-recover.service -p Result -p ExecMainStatus -p ExecMainExitTimestamp\n${recoverUnit2.out}\n`,
  ].join("\n"));
  // The recovery unit's own runs since the kill, from the user journal (systemd unloads an inactive unit, so its
  // properties alone can read as defaults): it must have started and finished, and said so, by the timer's hand.
  const ran2 = run("journalctl", ["--user", "-u", "morndo-update-recover.service", "--since", `@${killedAtSec}`, "--no-pager", "-o", "cat"]);
  writeFileSync(join(EVIDENCE, "2-recover-journal.txt"), `${ran2.out}\n${ran2.err}\n`);
  const recoverRan2 = recoverUnitRan(ran2.out);
  const last2 = lastRecord();
  check("2-recover-unit-ran", recoverRan2,
    recoverRan2 ? "the recovery unit started and finished after the kill (user journal)" : `the recovery unit's journal since the kill: ${ran2.out.split("\n").slice(-6).join(" | ")}`);
  check("2-timer-recovered", recovered2 && recoverRan2 && elapsed2 <= 370 && last2?.target === VERSION_B && last2?.state === "abandoned",
    recovered2
      ? `the recovery timer put the machine back on ${VERSION_A} by itself in ${elapsed2}s; the record is ${last2?.state}; the recover unit: ${recoverUnit2.out.replace(/\n/g, "; ")}`
      : `the machine was not back on ${VERSION_A} after ${elapsed2}s with no recover typed by hand; the timer said: ${timers2.out.replace(/\n/g, " | ")}`);
  check("2-good-and-staged", linkName("good") === VERSION_A && linkName("current") === VERSION_A
    && sqlite(UPDATE_DB, `SELECT count(*) FROM versions WHERE version = '${VERSION_B}'`) === "1",
    `good=${linkName("good")} current=${linkName("current")}; ${VERSION_B} still staged`);
  if (failed) { journals("2-recovery"); return finish(server); }

  // ---- 3: two kills before the swap — `draining` (nothing has even stopped) and `backing_up` (stopped, the
  // databases being copied) — each answered this time by `update recover` typed by hand: the recovery unit's own
  // command, from good, exactly as the unit runs it (§6.6). Both must end as the recovery table says: the
  // attempt abandoned, the old Version running, the staged target untouched and applicable. A kill the poll
  // reached late (at `swapping` or beyond) has crossed the line the table draws differently, so there the only
  // honest check is the generic one — the machine whole on one Version, never a mix.
  for (const mark of ["draining", "backing_up"] as const) {
    const killed3 = await killAtMark({ label: `3-${mark}`, version: VERSION_B, at: mark, budgetMs: 5 * 60_000 });
    const atOrAfter = killed3.observed !== null && markAt(killed3.observed) > UPDATE_MARKS.indexOf(mark);
    check(`3-killed-at-${mark}`, killed3.observed !== null,
      killed3.observed === null
        ? `the update ended on its own before the kill: ${firstLines(killed3.update)}`
        : `the record stood at ${killed3.observed} when the apply unit was killed${atOrAfter ? " (the mark was already passed: killed at or after)" : ""} (exit ${killed3.update.code})`);
    if (failed) { journals(`3-${mark}`); return finish(server); }
    const recover3 = command(`3-recover-${mark}`, join(RELEASES, "good", "bin", "morndo-update"), ["update", "recover"], { timeoutMs: 10 * 60_000 });
    const whole3 = await machineWhole({ versionA: VERSION_A, versionV: VERSION_B });
    const last3 = lastRecord();
    const abandoned3 = last3?.target === VERSION_B && last3?.state === "abandoned";
    const staged3 = sqlite(UPDATE_DB, `SELECT count(*) FROM versions WHERE version = '${VERSION_B}'`) === "1";
    check(`3-recovered-${mark}`,
      whole3.ok && (atOrAfter || (whole3.where === VERSION_A && abandoned3 && staged3 && recover3.code === 0)),
      `recover: ${firstLines(recover3, 2)}; ${whole3.detail}; the record is ${last3?.state} at ${last3?.target ?? "?"}${staged3 ? "" : `; ${VERSION_B} no longer staged`}`);
    if (failed) { journals(`3-${mark}`); return finish(server); }
  }

  // ---- 4: the update to B, the additive release, through feed-2.
  pointFeedAt("feed-2");
  // Step 3's second kill is timed by a 50 ms poll of the record: with little to back up, `backing_up` can pass before the
  // poll sees it, and a kill at `swapping` or later is one `update recover` rightly finishes by committing B (step 3
  // counts it "killed at or after"). Then B is already the committed Version: `update --yes` still runs, and must say
  // it is up to date and change nothing; otherwise it is the update to B.
  const bAlready = linkName("current") === VERSION_B && lastRecord()?.target === VERSION_B && lastRecord()?.state === "committed";
  const toB = command("4-update", MORNDO, ["update", "--yes"], { timeoutMs: 15 * 60_000 });
  const toBWords = toB.out + toB.err;
  check("4-committed", toB.code === 0 && (bAlready
    ? toBWords.includes(`Up to date: ${VERSION_B}`) && linkName("current") === VERSION_B
    : toBWords.includes(`Committed ${VERSION_B}.`)),
    `${bAlready ? `${VERSION_B} was already committed by step 3's recovery; ` : ""}update --yes exited ${toB.code}: ${firstLines(toB)}`);
  if (failed) { journals("4-update"); return finish(server); }

  const links4 = linkName("current") === VERSION_B && linkName("previous") === VERSION_A && linkName("good") === VERSION_B;
  check("4-links", links4, `current=${linkName("current")} previous=${linkName("previous")} good=${linkName("good")}`);
  await servicesAt("4-services-healthy", VERSION_B);
  const marker = sqlite(HUB_DB, "SELECT count(*) FROM sqlite_master WHERE name = 'e2e_b_marker'");
  const schema = sqlite(HUB_DB, "PRAGMA user_version");
  check("4-migration-ran", marker === "1" && Number(schema) === schemaA + 1, `e2e_b_marker rows=${marker} user_version=${schema} (A's was ${schemaA})`);
  const status4 = command("4-status", MORNDO, ["update", "--status", "--json"]);
  const updates4 = JSON.parse(status4.out || "{}") as { updates?: { target?: string; state?: string }[] };
  const latest4 = updates4.updates?.[0];
  check("4-status-committed", latest4?.target === VERSION_B && latest4?.state === "committed",
    `--status --json's newest update: ${JSON.stringify(latest4)}`);
  check("4-clean", !existsSync(join(UPDATE_STATE, "applying")) && !existsSync(join(UPDATE_STATE, "hold.json")),
    "the applying marker and the hold are gone");
  // The update stopped the session service and started it again at B: the keeper (and the CLI) did not go with it.
  check("4s-runtime-linked", (() => { try { return realpathSync(join(HOME, ".local/bin/morndo-sessiond")) === realpathSync(join(RELEASES, VERSION_B, "bin/morndo-sessiond")); } catch { return false; } })(),
    "~/.local/bin/morndo-sessiond resolves to B's own binary through current");
  await sessionStillMine("4s", VERSION_B, "after the update");
  if (failed) { journals("4-end"); return finish(server); }

  // ---- 5: the rollback to A. The typed word on stdin meets the shipped binary's own guard first — a program
  // wired without a terminal cannot ask in — and the rollback then goes through with its explicit --yes.
  // A still ships the runtime, so a running session does not make this wait for --force, and the session
  // is still there afterwards.
  const typedWord = command("5-ask-guard", MORNDO, ["update", "--rollback"], { input: "rollback\n", timeoutMs: 60_000 });
  check("5-ask-guard", typedWord.code === 64 && (typedWord.err + typedWord.out).includes("needs --yes, or a terminal to ask in"),
    `without --yes the shipped binary refuses the ask (exit ${typedWord.code}), the typed word on stdin cannot reach it`);
  const back = command("5-rollback", MORNDO, ["update", "--rollback", "--yes"], { timeoutMs: 15 * 60_000 });
  check("5-rolled-back", back.code === 1 && (back.out + back.err).includes(`Rolled back to ${VERSION_A}.`),
    `update --rollback --yes exited ${back.code}: ${firstLines(back)}`);
  if (failed) { journals("5-rollback"); return finish(server); }

  check("5-links", linkName("current") === VERSION_A, `current=${linkName("current")}`);
  await servicesAt("5-services-healthy", VERSION_A);
  const markerStays = sqlite(HUB_DB, "SELECT count(*) FROM sqlite_master WHERE name = 'e2e_b_marker'");
  check("5-nothing-restored", markerStays === "1", `B's additive table is still there (rows=${markerStays}): nothing was restored`);
  await sessionStillMine("5s", VERSION_A, "after the rollback");
  if (failed) { journals("5-end"); return finish(server); }

  // ---- 6: the failed update to C, the breaking release whose hub will not come healthy, through feed-3. The
  // databases are dumped before, so the restore can be judged against the byte of what was there.
  pointFeedAt("feed-3");
  // What a restore must bring back (§11.4): the schema and the tables the hub had before C, without C's. Rows are not
  // compared: the restore renews the hub's store row (RL10), and A's services write again once they are back. The
  // dumps go into the evidence for a person to read.
  const tablesOf = (db: string) => sqlite(db, "SELECT group_concat(name, ',') FROM (SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name)");
  const hubBefore = { schema: sqlite(HUB_DB, "PRAGMA user_version"), tables: tablesOf(HUB_DB) };
  const fleetBefore = sqlite(FLEET_DB, "PRAGMA user_version");
  writeFileSync(join(EVIDENCE, "6-hub-before.sql"), sqlite(HUB_DB, ".dump"));
  const toC = command("6-update", MORNDO, ["update", "--yes"], { timeoutMs: 20 * 60_000 });
  check("6-rolled-back-from-c", toC.code === 1 && (toC.out + toC.err).includes(`Rolled back from ${VERSION_C}`),
    `update --yes exited ${toC.code}: ${firstLines(toC)}`);

  check("6-links", linkName("current") === VERSION_A, `current=${linkName("current")}`);
  await servicesAt("6-services-healthy", VERSION_A);
  writeFileSync(join(EVIDENCE, "6-hub-after.sql"), sqlite(HUB_DB, ".dump"));
  const hubAfter = { schema: sqlite(HUB_DB, "PRAGMA user_version"), tables: tablesOf(HUB_DB) };
  check("6-hub-restored", hubAfter.schema === hubBefore.schema && hubAfter.tables === hubBefore.tables && !hubAfter.tables.split(",").includes("e2e_c_marker"),
    `the hub is back at schema ${hubAfter.schema} (was ${hubBefore.schema}) with its tables as before C, e2e_c_marker gone`);
  const fleetAfter = sqlite(FLEET_DB, "PRAGMA user_version");
  const quicks6 = [quickCheck(HUB_DB), quickCheck(FLEET_DB), quickCheck(NODE_DB), quickCheck(UPDATE_DB)];
  check("6-quick-check", quicks6.every(q => q === "ok") && fleetAfter === fleetBefore,
    `quick_check on every database: ${quicks6.join(", ")}; the fleet's schema ${fleetAfter} (was ${fleetBefore}), not touched by C`);
  const bad6 = sqlite(UPDATE_DB, `SELECT count(*) FROM bad WHERE version = '${VERSION_C}'`);
  const halted6 = sqlite(UPDATE_DB, `SELECT count(*) FROM rollout_halts WHERE version = '${VERSION_C}'`);
  check("6-bad-and-halted", bad6 === "1" && halted6 === "1", `0.3.0 recorded bad (${bad6}) and its rollout halted (${halted6})`);
  const status6 = command("6-status", MORNDO, ["update", "--status", "--json"]);
  const updates6 = JSON.parse(status6.out || "{}") as { updates?: { target?: string; state?: string }[] };
  const latest6 = updates6.updates?.[0];
  check("6-status-rolled-back", latest6?.target === VERSION_C && latest6?.state === "rolled_back",
    `--status --json's newest update: ${JSON.stringify(latest6)}`);
  if (failed) { journals("6-end"); return finish(server); }

  // ---- 7: the failed migration (§13): 0.3.1 carries a hub migration whose `up` throws. The runner wraps every
  // migration in one transaction, so the database keeps exactly what it had; the hub leaves at once on the
  // refused start and keeps leaving (systemd restarts it every 5 s), the apply's health walk fails at its wall,
  // and the rollback needs no restore — the migration moved nothing. update --yes must answer 1, rolled back.
  pointFeedAt("feed-4");
  const hubDump7 = sqlite(HUB_DB, ".dump");
  writeFileSync(join(EVIDENCE, "7-hub-before.sql"), hubDump7);
  const hubShape = () => [
    sqlite(HUB_DB, "SELECT group_concat(type || ' ' || name || ': ' || coalesce(sql, ''), char(10)) FROM (SELECT * FROM sqlite_master ORDER BY type, name)"),
    `user_version ${sqlite(HUB_DB, "PRAGMA user_version")}`,
    `floor ${sqlite(HUB_DB, "SELECT floor FROM _morndo_schema WHERE id = 1")}`,
  ].join("\n");
  const hubShape7 = hubShape();
  const to31 = command("7-update", MORNDO, ["update", "--yes"], { timeoutMs: 20 * 60_000 });
  check("7-rolled-back-from-31", to31.code === 1 && (to31.out + to31.err).includes(`Rolled back from ${VERSION_D}`),
    `update --yes exited ${to31.code}: ${firstLines(to31)}`);
  const hubDump7After = sqlite(HUB_DB, ".dump");
  writeFileSync(join(EVIDENCE, "7-hub-after.sql"), hubDump7After);
  // What a migration could have moved: the schema (every object's own SQL), user_version and the floor. Rows the
  // services write while they run (the store row, presence) are not the migration's, and are not compared.
  const hubShape7After = hubShape();
  check("7-hub-unchanged", hubShape7After === hubShape7,
    `the hub's schema, user_version and floor are as before (${hubShape7After.split("\n").slice(-2).join("; ")}): the throwing migration ran inside its one transaction and moved nothing`);
  check("7-links", linkName("current") === VERSION_A && !existsSync(join(UPDATE_STATE, "applying")), `current=${linkName("current")}`);
  await servicesAt("7-services-healthy", VERSION_A);
  const quicks7 = [quickCheck(HUB_DB), quickCheck(FLEET_DB), quickCheck(NODE_DB), quickCheck(UPDATE_DB)];
  const bad7 = sqlite(UPDATE_DB, `SELECT count(*) FROM bad WHERE version = '${VERSION_D}'`);
  check("7-bad-and-sound", quicks7.every(q => q === "ok") && bad7 === "1",
    `quick_check: ${quicks7.join(", ")}; ${VERSION_D} recorded bad (${bad7})`);
  journals("7-failed-migration");   // the hub's own crash word under 0.3.1 — the run's evidence, kept also when the step passes
  if (failed) return finish(server);

  // ---- 8: revocations kept across a restore (§11.5, §13): 0.3.2 breaks the hub schema (C's breaking
  // migration), so its rollback restores the hub database — the exact case the revocation journals exist for.
  // Before the update: a second agent token and a second node, enrolled from a HOME of its own and never run.
  // While 0.3.2 stands in probation — its hub up and healthy, the hold on — both revocations are typed; the
  // restore must not bring either back.
  const made8 = command("8-agent-token-new", MORNDO, ["agent-token", "new", "the second token", "--role", "manager"]);
  const tokenId8 = made8.out.match(/Token ([0-9a-f-]{36}) \(/)?.[1] ?? "";
  check("8-token-made", made8.code === 0 && tokenId8 !== "", `agent-token new: ${firstLines(made8, 2)}`);
  const HOME2 = join(HOME, "e2e-home2");
  mkdirSync(HOME2, { recursive: true });
  const added8 = command("8-node-add", MORNDO_FLEET, ["node", "add", NODE2_NAME]);
  const joinLine8 = added8.out.split("\n").find(l => l.startsWith("morndo-join:1:")) ?? "";
  const joined8 = joinLine8 === "" ? { code: 1, out: "", err: `no join string in: ${added8.out}` }
    : command("8-node-join", MORNDO_NODE, ["join", joinLine8], { timeoutMs: 60_000, env: { ...ENV, HOME: HOME2 } });
  check("8-node-2-joined", joined8.code === 0 && joined8.out.includes("Joined the fleet"), `the second node joins from ${HOME2}: ${firstLines(joined8, 2)}`);
  if (failed) { journals("8-setup"); return finish(server); }
  // RL11 (packages/domain skew, fc9db2a9): a joined node whose agent protocol is unknown holds the control plane, so a
  // node that never ran would refuse this update before it starts. The second node's agent runs until the fleet knows
  // its protocol (the same `/v1/nodes` answer the updater's skew gate reads) and is stopped again: it stays offline, as
  // the story wants it, but no longer unknown. Its hook relay needs a port of its own: the first agent holds 8787 (the
  // agent says so and exits otherwise).
  const config2 = join(HOME2, ".config/morndo-node/config.json");
  try { writeFileSync(config2, `${JSON.stringify({ ...(JSON.parse(readFileSync(config2, "utf8")) as Record<string, unknown>), relayPort: 8788 })}\n`, { mode: 0o600 }); }
  catch { /* the check below says what the agent said */ }
  const agent2 = spawn(MORNDO_NODE, ["run"], { env: { ...ENV, HOME: HOME2 }, stdio: ["ignore", "pipe", "pipe"] });
  let agent2Word = "";
  agent2.stdout!.on("data", (c: Buffer) => { agent2Word += c; });
  agent2.stderr!.on("data", (c: Buffer) => { agent2Word += c; });
  const agent2Gone = new Promise<void>(resolve => { agent2.once("exit", () => resolve()); agent2.once("error", () => resolve()); });
  let proto2: number[] | null = null;
  const until2 = Date.now() + 60_000;
  while (proto2 === null && Date.now() < until2) {
    const said = (await fleetNodes())?.find(n => n.name === NODE2_NAME)?.proto ?? [];
    if (said.length > 0) proto2 = said;
    else await sleep(500);
  }
  agent2.kill("SIGTERM");
  await Promise.race([agent2Gone, sleep(20_000)]);
  agent2.kill("SIGKILL");
  writeFileSync(join(EVIDENCE, "8-agent-2.txt"), agent2Word);
  check("8-node-2-said-its-protocol", proto2 !== null,
    `the fleet's /v1/nodes names ${NODE2_NAME} with protocol ${JSON.stringify(proto2)} after its agent ran from ${HOME2}; it said: ${agent2Word.split("\n").slice(-4).join(" | ").slice(0, 300)}`);
  if (failed) { journals("8-setup"); return finish(server); }

  pointFeedAt("feed-5");
  const schema8 = sqlite(HUB_DB, "PRAGMA user_version");
  const store8 = sqlite(HUB_DB, "SELECT store FROM hub_store WHERE id = 1");
  const update8 = startUpdate("8-update");
  // The revocations land while 0.3.2 is in probation: its hub answers health at its own version, healthy, with
  // the hold on — a window of ~15 s before the planted exit takes the hub down.
  const inProbation = await waitUntil("0.3.2 healthy", 3 * 60_000, async () => (await hubVersion()) === VERSION_E ? "" : null);
  const tokenRevoked8 = command("8-agent-token-revoke", MORNDO, ["agent-token", "revoke", tokenId8]);
  const nodeRevoked8 = command("8-node-revoke", MORNDO_FLEET, ["node", "revoke", NODE2_NAME]);
  const done8 = await update8.wait(inProbation === null ? "the 0.3.2 hub never answered healthy in time\n" : "");
  check("8-rolled-back-from-32", inProbation !== null && done8.code === 1 && (done8.out + done8.err).includes(`Rolled back from ${VERSION_E}`),
    inProbation === null
      ? `the 0.3.2 hub never answered healthy, so the revocations were typed outside probation (token exit ${tokenRevoked8.code}, node exit ${nodeRevoked8.code})`
      : `update --yes exited ${done8.code}: ${firstLines(done8)}`);
  if (failed) { journals("8-update"); return finish(server); }

  await servicesAt("8-services-healthy", VERSION_A);
  const nodes8 = command("8-node-list", MORNDO_FLEET, ["node", "list"]);
  const tokens8 = command("8-token-list", MORNDO, ["agent-token", "list"]);
  const node2Revoked = nodes8.out.split("\n").some(l => l.includes(NODE2_NAME) && l.includes("REVOKED"));
  const tokenRevoked = tokens8.out.split("\n").some(l => l.startsWith(tokenId8) && l.includes("REVOKED"));
  check("8-revocations-kept", node2Revoked && tokenRevoked,
    `after the restore: node list says ${node2Revoked ? "revoked" : "NOT revoked"}, token list says ${tokenRevoked ? "revoked" : "NOT revoked"}`);
  // The restore really happened: the schema went back, the breaking marker is gone, and the hub's store row is a
  // new one (RL10) — and the record says the hub backup was taken.
  const restored8 = sqlite(HUB_DB, "PRAGMA user_version") === schema8
    && sqlite(HUB_DB, "SELECT count(*) FROM sqlite_master WHERE name = 'e2e_c_marker'") === "0"
    && sqlite(HUB_DB, "SELECT store FROM hub_store WHERE id = 1") !== store8;
  const last8 = lastRecord();
  check("8-hub-was-restored", restored8 && last8?.target === VERSION_E && last8?.state === "rolled_back" && last8.hubBackupDone,
    `schema back at ${sqlite(HUB_DB, "PRAGMA user_version")}, e2e_c_marker gone, the store row renewed; the record is ${last8?.state} at ${last8?.target ?? "?"}, its hub backup done=${last8?.hubBackupDone}`);
  if (failed) { journals("8-end"); return finish(server); }

  // ---- 9: a full disk under the Backup (§13): the container carries a 64k tmpfs at /mnt/tiny — its own memory,
  // not a host mount. The backups directory is moved aside and replaced by a link to it, so the hub's copy
  // cannot fit (a fresh hub database is a few hundred 4k pages, far past 64k). The apply must abandon before the
  // swap — nothing stopped stays stopped — and 0.4.0 stays staged for a later, roomier day. The real directory
  // goes back the moment the command has answered. `update --yes` speaks in the record's word (75, "did not
  // finish (abandoned)"); the apply unit's own reason — Not applied: hub: … — is its apply-result.json.
  pointFeedAt("feed-6");
  check("9-tiny-mounted", existsSync("/mnt/tiny"), "/mnt/tiny is the container's 64k tmpfs (docker run gave it)");
  const BACKUPS = join(UPDATE_STATE, "backups");
  const ASIDE = join(UPDATE_STATE, "backups.aside");
  renameSync(BACKUPS, ASIDE);
  symlinkSync("/mnt/tiny", BACKUPS);
  const to40 = command("9-update", MORNDO, ["update", "--yes"], { timeoutMs: 15 * 60_000 });
  rmSync(BACKUPS);                            // the link only; whatever the failed copy left stays in the tmpfs
  renameSync(ASIDE, BACKUPS);
  let unitLines9: string[] = ["(no apply-result.json: the unit never answered)"];
  try {
    const applyResult9 = readFileSync(join(UPDATE_STATE, "apply-result.json"), "utf8");
    writeFileSync(join(EVIDENCE, "9-apply-result.json"), applyResult9);
    unitLines9 = ((JSON.parse(applyResult9) as { lines?: unknown }).lines ?? []) as string[];
  } catch { /* the check below says it in its own words */ }
  const last9 = lastRecord();
  check("9-not-applied", to40.code === 75 && (to40.out + to40.err).includes("The apply did not finish (abandoned)")
    && unitLines9.some(saysDiskFull)
    && last9?.target === VERSION_F && last9.state === "abandoned"
    && linkName("current") === VERSION_A && !existsSync(join(UPDATE_STATE, "applying")),
    `update --yes exited ${to40.code}: ${firstLines(to40, 3)}; the apply unit said: ${unitLines9.join(" | ")}`);
  await servicesAt("9-services-healthy", VERSION_A);
  check("9-still-staged", sqlite(UPDATE_DB, `SELECT count(*) FROM versions WHERE version = '${VERSION_F}'`) === "1",
    `${VERSION_F} is still staged, applicable when the disk has room`);
  if (failed) { journals("9-full-disk"); return finish(server); }

  // ---- 10: the kill after the swap (§13): 0.4.0 still staged, killed at `starting` — the services coming up on
  // the target, the commit not made. `update recover` must land the machine whole on one side: 0.4.0 committed,
  // or back on A — never a mix.
  const killed10 = await killAtMark({ label: "10-starting", version: VERSION_F, at: "starting", budgetMs: 8 * 60_000 });
  check("10-killed-at-starting", killed10.observed === "starting",
    killed10.observed === null
      ? `the update ended on its own before the kill: ${firstLines(killed10.update)}`
      : `the record stood at ${killed10.observed} when the apply unit was killed (exit ${killed10.update.code})`);
  if (failed) { journals("10-kill"); return finish(server); }
  const recover10 = command("10-recover", join(RELEASES, "good", "bin", "morndo-update"), ["update", "recover"], { timeoutMs: 15 * 60_000 });
  const whole10 = await machineWhole({ versionA: VERSION_A, versionV: VERSION_F });
  const last10 = lastRecord();
  const committed10 = whole10.where === VERSION_F;
  check("10-machine-whole", whole10.ok && (!committed10 || (recover10.code === 0 && last10?.target === VERSION_F && last10?.state === "committed")),
    `recover: ${firstLines(recover10, 2)}; ${whole10.detail}; the record is ${last10?.state} at ${last10?.target ?? "?"}`);
  if (whole10.ok && committed10) {
    const markerF = sqlite(HUB_DB, "SELECT count(*) FROM sqlite_master WHERE name = 'e2e_d_marker'");
    check("10-migration-ran", markerF === "1", `0.4.0's second marker table is there (rows=${markerF})`);
  }
  if (failed) { journals("10-recover"); return finish(server); }

  // ---- 11: nothing left behind. The kills of steps 2, 3 and 10 leave their apply units in systemd's failed
  // state — the crash's own residue, an operator's reset-failed clears it — so that word is typed first, and
  // what the check then demands is the machine's own cleanliness: no apply unit active or failed, no applying
  // marker, no hold.
  // The session outlived every update, kill and rollback of the story; now it is stopped, and nothing of it is left.
  await sessionStillMine("11s", linkName("current") ?? VERSION_A, "after everything");
  const stopped = await sessionsRpc("session.stop", { sessionId: session.sid });
  const exited = stopped.answer?.error === undefined ? await waitSession(session.sid, "exited", 30_000) : null;
  await sessionsRpc("session.remove", { sessionId: session.sid });
  let gone = false;
  for (let tries = 0; tries < 30 && !gone; tries += 1) {
    gone = keeperUnits().length === 0 && !alive(session.cliPid) && !alive(session.keeperPid) && fakeCliRunning().length === 0;
    if (!gone) await sleep(1000);
  }
  check("11s-nothing-left-running", exited !== null && gone,
    `the session ${exited === null ? "did not stop" : "stopped"}; keeper units: ${keeperUnits().join(", ") || "none"}; the CLI (pid ${session.cliPid}) ${alive(session.cliPid) ? "still runs" : "is gone"}; the keeper (pid ${session.keeperPid}) ${alive(session.keeperPid) ? "still runs" : "is gone"}; scripted CLIs left: ${fakeCliRunning().join(",") || "none"}`);
  run("systemctl", ["--user", "reset-failed", "morndo-update-apply@*"]);
  const applyUnits = run("systemctl", ["--user", "list-units", "morndo-update-apply@*", "--all", "--no-legend", "--plain"]);
  const leftBehind = applyUnits.out.split("\n").filter(l => l !== "" && /\b(active|failed)\b/.test(l));
  check("11-no-apply-units", leftBehind.length === 0, leftBehind.length === 0 ? "no apply unit is active or failed" : leftBehind.join("; "));
  check("11-applying-gone", !existsSync(join(UPDATE_STATE, "applying")) && !existsSync(join(UPDATE_STATE, "hold.json")),
    "the applying marker and the hold are gone");
  if (failed) journals("11-end");

  return finish(server);
}

// One HTTPS status answer with Node's own certificate checks against the test CA — the same trust the updater
// itself will walk with (NODE_EXTRA_CA_CERTS joins the CA to Node's roots, it does not replace them).
function httpsStatus(url: string, ca: string): Promise<number> {
  return new Promise(resolve => {
    const req = httpsGet(url, { ca, timeout: 5000 }, res => {
      const code = res.statusCode ?? 0;
      res.resume();
      resolve(code);
    });
    req.on("timeout", () => { req.destroy(); resolve(0); });
    req.on("error", () => resolve(0));
  });
}

function finish(server: FeedHost): number {
  const status = command("final-status", MORNDO, ["update", "--status"]);
  writeFileSync(join(EVIDENCE, "status.txt"), `morndo update --status:\n${status.out}\n${status.err}\n`);
  server.close();
  const passed = checks.filter(c => c.ok).length;
  process.stdout.write(`${JSON.stringify({ step: "summary", ok: passed === checks.length, detail: `${passed}/${checks.length} checks passed` })}\n`);
  return passed === checks.length ? 0 : 1;
}

process.exit(await main());
