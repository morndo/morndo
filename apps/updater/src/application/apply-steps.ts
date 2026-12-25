// The apply's shared steps (design §6.2–§6.6): the step record's moves (RL4), the safe-point and health waits, the
// backup round, and the rollback and the commit whole — everything the apply walks and a recovery walks again from
// whatever mark a crash left. This layer decides; the ports wait, stop and write, and every wait runs through the
// Sleeper and the Clock, so the machine's walls are the only walls there are.
import {
  DATABASES, HEALTH_DEADLINE_MS, PROBATION_MS, advance, beginStep, formatVersion, holdsWrites, judgeHealth,
  judgeProbation, mayRestore, parseVersion, rollbackRestores, safeToApply, servicesForVersion,
  type BackupRecord, type DatabaseName, type HealthReport, type MigrationStep, type SafePointReport, type SafeWait,
  type Update, type UpdateMark, type UpdateService, type UpdateState, type Version, type Window,
} from "@morndo/domain";
import type {
  AlertSink, ApplyingMarker, Backup, Clock, HoldWriter, Installer, Revocations, RoleProbe, ServiceManager,
  Sleeper, StoredUpdate, UpdateStateSink, UpdateStore,
} from "./ports.ts";

// What the tests kill with: an interruption, not a failure. Every catch below lets it through — a dead process
// finishes nothing and records nothing, and the lock goes with the process, exactly as a real crash's would.
export class ApplyInterrupted extends Error {
  constructor(op: string) {
    super(`${op}: interrupted mid-step`);
    this.name = "ApplyInterrupted";
  }
}

// The ports every shared step needs; the apply and the recovery services each hold their own view of these. The
// state sink carries PR 6's Rollout word out (§4.5, §7): every ending writes state.json — the commit with its soak,
// a rollback with the attempt id the fleet holds its halt against — and the fleet itself reads the file. There is
// no fleet port here: the updater has no write door into the fleet (§4.3), so nothing to call and nothing to
// retry; a word the fleet never took is a word it still owes itself, on its own next read.
export type ApplyDeps = {
  services: ServiceManager; probe: RoleProbe; backup: Backup; revocations: Revocations; hold: HoldWriter;
  applying: ApplyingMarker; installer: Installer; store: UpdateStore; clock: Clock; sleeper: Sleeper;
  alerts: AlertSink;
  state: UpdateStateSink;
  /** The soak this machine's settings name (§4.5); the composition root has already applied the default. */
  soakMinutes: number;
};

// §6.2's walls: the drain's patience, the polls, §6.4's health deadline and probation.
export type ApplyTiming = { drainMs: number; pollMs: number; healthMs: number; probationMs: number; holdAckMs: number };

// The services this Version runs on a machine that already has `installed`: sessions comes or goes with bin/morndo-sessiond.
export function servicesFor(installer: Installer, version: string, installed: readonly UpdateService[]): UpdateService[] {
  return [...servicesForVersion(installed, installer.shipsSessionRuntime(version))];
}

// What `version`'s tree ships. A tree that is gone counts hub, fleet and node as shipped (they always were) and
// sessions as not, unless the store recorded the set at commit time.
function versionShipped(installer: Installer, store: UpdateStore, version: string, service: UpdateService): boolean {
  const recorded = store.shippedServices(version);
  if (recorded !== null) return recorded.includes(service);
  const onTree = installer.shipsService(version, service);
  if (onTree === null) return service !== "sessions";
  return onTree;
}

/** The services `version`'s tree ships, for the record written beside a commit. */
export function treeServices(installer: Installer, version: string): UpdateService[] {
  const names: UpdateService[] = ["hub", "fleet", "node", "sessions"];
  return names.filter(service => {
    const onTree = installer.shipsService(version, service);
    if (onTree === null) return service !== "sessions";
    return onTree;
  });
}

// New on this machine: some earlier Version was committed, and none of them shipped this service. A machine
// with no earlier commit keeps the install's own choice, including a node that has not joined.
function serviceIsNew(installer: Installer, store: UpdateStore, current: string, service: UpdateService): boolean {
  const earlier = store.committedVersions().filter(version => version !== current);
  if (earlier.length === 0) return false;
  return !earlier.some(version => versionShipped(installer, store, version, service));
}

// Makes what runs match what the current Version ships for this machine. A shipped unit that is missing is
// rendered. A service that is new here is enabled and started once, and the store records that, so a later
// disable stays. A service already recorded is left as the person set it.
export async function reconcileShipped(p: {
  services: ServiceManager; installer: Installer; store: UpdateStore; clock: Clock;
}): Promise<void> {
  const current = p.installer.layout().current;
  if (current === null) return;
  // An older updater's swap links only the names it knew. The unit starts %h/.local/bin/<name>.
  p.installer.linkLaunchers(current);
  const installed = p.services.services();
  const shipped = servicesFor(p.installer, current, installed);
  const active = await p.services.active();
  const brought = new Set(p.store.broughtServices());
  for (const service of shipped) {
    if (brought.has(service)) continue;
    if (!installed.includes(service)) await p.services.renderUnits(current, { services: [service] });
    if (!serviceIsNew(p.installer, p.store, current, service)) continue;
    if (active.includes(service)) {
      p.store.recordBrought(service, p.clock.now());
      continue;
    }
    await p.services.enable([`morndo-${service}.service`], { now: false });
    await p.services.start(service);
    p.store.recordBrought(service, p.clock.now());
  }
}

function noteBrought(deps: ApplyDeps, started: readonly UpdateService[]): void {
  const current = deps.installer.layout().current;
  if (current === null) return;
  const brought = new Set(deps.store.broughtServices());
  for (const service of started) {
    if (brought.has(service)) continue;
    if (!serviceIsNew(deps.installer, deps.store, current, service)) continue;
    deps.store.recordBrought(service, deps.clock.now());
  }
}

// Render `wanted`, retire a unit this Version does not run, and enable a unit that is new without starting it.
// Retiring the session runtime first asks the daemon to stop every session.
export async function placeUnits(deps: ApplyDeps, version: string, installed: readonly UpdateService[], wanted: readonly UpdateService[]): Promise<void> {
  await deps.services.renderUnits(version, { services: wanted });
  for (const s of installed) {
    if (wanted.includes(s)) continue;
    if (s === "sessions") {
      const ended = await deps.services.endSessions();
      // systemd stops leftover keeper units itself. launchd cannot, so a keeper still running is named.
      if (!ended.answered && ended.keepers.length > 0) {
        console.error(`the session daemon did not answer; still running: ${ended.keepers.join(", ")}`);
      }
      deps.store.clearBrought("sessions");
    }
    await deps.services.retire(s);
  }
  const added = wanted.filter(s => !installed.includes(s));
  if (added.length > 0) await deps.services.enable(added.map(s => `morndo-${s}.service`), { now: false });
}

export const timingOf = (t?: Partial<ApplyTiming>): ApplyTiming => ({
  drainMs: t?.drainMs ?? 30_000,            // §6.2 step 3's patience with work in flight
  pollMs: t?.pollMs ?? 1_000,
  // How long each service gets to say it has seen the hold (its health's `held`; service-kit HoldWatch re-reads
  // hold.json every second). A service that does not say so in time defers the apply (review of 2026-10-21).
  holdAckMs: t?.holdAckMs ?? 5_000,
  healthMs: t?.healthMs ?? HEALTH_DEADLINE_MS,
  probationMs: t?.probationMs ?? PROBATION_MS,
});

// ---- the step record (RL4)

// The record of the moment as the walking code holds it. Every move is one of the three below — a mark before the
// step runs, a done-mark after it, a state move between them — and each writes the store before it returns.
export type StepCtx = { deps: ApplyDeps; timing: ApplyTiming; u: StoredUpdate };

const withKept = (u: StoredUpdate, next: Update): StoredUpdate =>
  ({ ...next, format: u.format, startedAt: u.startedAt, doneMarks: u.doneMarks, judgeBaseline: u.judgeBaseline,
    backupOf: u.backupOf, attempt: u.attempt, wasRunning: u.wasRunning ?? null });

// Records the mark before the step it names runs. No-op when the record already stands there: a recovery picking
// up at exactly this mark is in order, not out of it.
export function mark(ctx: StepCtx, step: UpdateMark): void {
  if (ctx.u.mark === step) return;
  const stepped = beginStep(ctx.u, step, { lockHeld: true });
  if (!stepped.ok) throw new Error(`step ${step} cannot begin at ${ctx.u.state}`);   // a wiring bug, never an outcome
  ctx.u = withKept(ctx.u, stepped.value);
  ctx.deps.store.saveUpdate(ctx.u);
}

// The step ran: its mark goes on the done list, saved.
export function done(ctx: StepCtx, step: UpdateMark): void {
  if (ctx.u.doneMarks.includes(step)) return;
  ctx.u = { ...ctx.u, doneMarks: [...ctx.u.doneMarks, step] };
  ctx.deps.store.saveUpdate(ctx.u);
}

// A move the diagram allows (§4.4), saved; no-op when the record is already there.
export function moveTo(ctx: StepCtx, state: UpdateState): void {
  if (ctx.u.state === state) return;
  const moved = advance(ctx.u, state);
  if (!moved.ok) throw new Error(`cannot move ${ctx.u.state} to ${state}`);
  ctx.u = withKept(ctx.u, moved.value);
  ctx.deps.store.saveUpdate(ctx.u);
}

// The attempt's one ending: the record closes, then the `applying` mark comes off (§5) — the recovery unit runs
// only while the mark exists, so every terminal state takes it along. What keeps the mark is what keeps the record
// open: a rollback waiting on tmux, and an attempt a dead process left mid-step. The record closes first: a crash
// in between leaves nothing open under a mark, which the next recovery clears with nothing left to do.
export function finish(ctx: StepCtx, state: "committed" | "abandoned" | "rolled_back" | "rollback_failed"): void {
  ctx.deps.store.finishUpdate(ctx.u.id, state, ctx.deps.clock.now());
  ctx.deps.applying.clear();
}

// A record that predates its plan (or a hand-made one) plans nothing: no database migrates, nothing is held or
// restored. The apply always stores the plan with the record, so this is the never-taken branch that still has to
// say something.
const EMPTY_PLAN: Record<DatabaseName, MigrationStep> = {
  hub: { willMigrate: false, backupRequired: false, expectedSchema: 0, restoreOnRollback: false },
  fleet: { willMigrate: false, backupRequired: false, expectedSchema: 0, restoreOnRollback: false },
  node: { willMigrate: false, backupRequired: false, expectedSchema: 0, restoreOnRollback: false },
  connections: { willMigrate: false, backupRequired: false, expectedSchema: 0, restoreOnRollback: false },
};
export const planOf = (migrations: Record<DatabaseName, MigrationStep> | null): Record<DatabaseName, MigrationStep> =>
  migrations ?? EMPTY_PLAN;

// ---- the services, in the one order each way (§6.2 steps 4 and 7)

// The hub stops first and starts last: nothing that depends on it half-shuts-down twice.
// The session runtime stops after the node agent that talks to it and starts before it (S4); its keepers stay up.
const STOP_ORDER: readonly UpdateService[] = ["hub", "node", "sessions", "fleet"];
const START_ORDER: readonly UpdateService[] = ["fleet", "sessions", "node", "hub"];
const ordered = (running: readonly UpdateService[], order: readonly UpdateService[]): UpdateService[] =>
  order.filter(s => running.includes(s));

export async function stopServices(deps: ApplyDeps, running: readonly UpdateService[]): Promise<void> {
  for (const s of ordered(running, STOP_ORDER)) await deps.services.stop(s);
}

export async function startServices(deps: ApplyDeps, running: readonly UpdateService[]): Promise<void> {
  for (const s of ordered(running, START_ORDER)) await deps.services.start(s);
}

// ---- the safe point (§6.3)

// One round: every running service answers, and a service that does not answer is a blocker of its own — silence
// is not quiet, it is unknown work.
async function safePointRound(deps: ApplyDeps, running: readonly UpdateService[]): Promise<SafePointReport[]> {
  const reports: SafePointReport[] = [];
  for (const s of running) {
    const report = await deps.probe.safePoint(s);
    reports.push(report ?? { service: s, blockers: ["no_answer"] });
  }
  return reports;
}

const blockerNames = (waits: readonly SafeWait[]): string[] =>
  waits.map(w => (w.kind === "in_flight" ? `${w.service}: ${w.blocker}` : w.kind));

// §8.3's window is local hours of the day; the clock answers epoch milliseconds, and the local day's minutes are
// the Date's own local getters — the one conversion there is, kept where the wait lives.
const localMinutes = (now: number): number => {
  const t = new Date(now);
  return t.getHours() * 60 + t.getMinutes();
};

// Polls until no service reports work in flight, or the drain's wall passes. Null is the safe point; otherwise the
// blockers, one line each, for the deferred outcome's own list. Work in flight is never skipped, however urgent the
// ask: `now` lifts only the attending and window waits. The automatic walk (§8.3's tick) is the only one that waits
// for its window; attending is always "nobody is" for now — the hub reports no attending signal yet, and the
// settings step (PR 6) is where that answer comes from.
export async function waitSafePoint(
  ctx: StepCtx, running: readonly UpdateService[], o: { now: boolean; automatic?: boolean; window?: Window | null },
): Promise<string[] | null> {
  const deadline = ctx.deps.clock.now() + ctx.timing.drainMs;
  for (;;) {
    const reports = await safePointRound(ctx.deps, running);
    const judged = safeToApply({
      reports, automatic: o.automatic ?? false, machineRunsHub: running.includes("hub"),
      attending: false, window: o.window ?? null, localMinutes: localMinutes(ctx.deps.clock.now()), now: o.now,
    });
    if (judged.ok) return null;
    if (ctx.deps.clock.now() >= deadline) return blockerNames(judged.error);
    await ctx.deps.sleeper.sleep(ctx.timing.pollMs);
  }
}

// The services' own word that they have seen the hold (§6.2 step 3): each running service's health says `held` once
// its HoldWatch has read hold.json. Null when they all have; otherwise the ones that did not, by the ack's wall.
export async function waitHoldSeen(ctx: StepCtx, running: readonly UpdateService[]): Promise<string[] | null> {
  const deadline = ctx.deps.clock.now() + ctx.timing.holdAckMs;
  for (;;) {
    const missing: string[] = [];
    for (const s of running) if ((await ctx.deps.probe.seesHold(s)) !== true) missing.push(`${s}: has not seen the hold`);
    if (missing.length === 0) return null;
    if (ctx.deps.clock.now() >= deadline) return missing;
    await ctx.deps.sleeper.sleep(ctx.timing.pollMs);
  }
}

// ---- the baselines (§6.4), twice over

// An owner-path check that was already false. It is reported and left out of `passed`, so the target is not held to it.
export type FailingOwnerCheck = { service: string; check: string };

// Before the update: what passed is what must pass after — what already failed is not held against the target.
// `alreadyFailing` lists the owner_ checks that were false, one entry per check, for the single alert the apply
// raises. `originNotJudged` is true when the hub's report names `owner_app_served` and does not name
// `owner_origin_ready`: the owner path is configured, and no origin was, so the https address is not judged.
// A recovery has no before, so its baseline (baselineNow) is every check each service names right now
// except the owner path: a service sick at the Version being judged stays a failure instead of forgiving itself.
// A service that answers nothing gets its entry either way — silence after the swap is no_report, never a pass
// by omission.
export async function baselineBefore(deps: ApplyDeps, running: readonly UpdateService[]): Promise<{
  passed: Record<string, string[]>;
  alreadyFailing: FailingOwnerCheck[];
  originNotJudged: boolean;
}> {
  const passed: Record<string, string[]> = {};
  const alreadyFailing: FailingOwnerCheck[] = [];
  let originNotJudged = false;
  for (const s of running) {
    const report = await deps.probe.health(s);
    if (report === null) { passed[s] = []; continue; }
    const reported = Object.keys(report.checks);
    if (s === "hub" && reported.includes("owner_app_served") && !reported.includes("owner_origin_ready")) {
      originNotJudged = true;
    }
    const names: string[] = [];
    for (const [name, passedCheck] of Object.entries(report.checks)) {
      if (passedCheck === true) names.push(name);
      else if (name.startsWith("owner_")) alreadyFailing.push({ service: s, check: name });
    }
    passed[s] = names;
  }
  return { passed, alreadyFailing, originNotJudged };
}

// The baseline a commit writes and a record carries. A boot apply and a recovery judge this, and an owner-path
// check must not be in it: a proxy that is not up yet would roll a good update back. The live apply still judges
// the full list in its own health and probation waits.
export function withoutOwnerPath(baseline: Record<string, string[]>): Record<string, string[]> {
  const kept: Record<string, string[]> = {};
  for (const [service, names] of Object.entries(baseline)) {
    kept[service] = names.filter(name => !name.startsWith("owner_"));
  }
  return kept;
}

export async function baselineNow(deps: ApplyDeps, running: readonly UpdateService[]): Promise<Record<string, string[]>> {
  const baseline: Record<string, string[]> = {};
  for (const s of running) {
    const report = await deps.probe.health(s);
    // No before-baseline: a network or a reverse proxy that is not up yet at boot would roll a good update back.
    baseline[s] = report === null ? [] : Object.keys(report.checks);
  }
  return withoutOwnerPath(baseline);
}

// ---- health and probation (§6.4, RL7)

const healthLine = (failure: { service: string; check: string }): string => `${failure.service}: ${failure.check}`;

// The baseline a rollback judges: only the services it is about to start. Null stays null, so the caller reads a fresh one.
function baselineFor(
  baseline: Record<string, string[]> | null,
  started: readonly UpdateService[],
): Record<string, string[]> | null {
  if (baseline === null) return null;
  const out: Record<string, string[]> = {};
  for (const service of started) {
    const checks = baseline[service];
    if (checks !== undefined) out[service] = checks;
  }
  return out;
}

// The services get the whole deadline to answer for their health. What the baseline names must pass, at the target
// Version — a wrong binary is a wrong answer however healthy it looks.
export async function waitHealthy(ctx: StepCtx, running: readonly UpdateService[], o: {
  baseline: Record<string, string[]>; target: Version;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const deadline = ctx.deps.clock.now() + ctx.timing.healthMs;
  for (;;) {
    const after: HealthReport[] = [];
    for (const s of running) {
      const report = await ctx.deps.probe.health(s);
      if (report !== null) after.push(report);
    }
    // A service this update added has no baseline. It must answer, and `ready` must pass, at the target's version.
    const baseline = { ...o.baseline };
    for (const s of running) if (baseline[s] === undefined) baseline[s] = ["ready"];
    const judged = judgeHealth({ baseline, after, target: o.target });
    if (judged.ok) return { ok: true };
    if (ctx.deps.clock.now() >= deadline) return { ok: false, reason: healthLine(judged.error) };
    await ctx.deps.sleeper.sleep(ctx.timing.pollMs);
  }
}

// The probation wall (§6.4: healthy, then up "for 60 more"): it runs from the moment health passed, without a
// restart, and at its end the services are asked again — a service that went down inside the minute fails here
// even when the service manager has not restarted it yet (review of 2026-10-21). The clock measures it; sleeping is
// the only way time passes; the restarts are the manager's own count since the starts.
export async function waitProbation(
  ctx: StepCtx, running: readonly UpdateService[], o: { healthyAt: number; baseline: Record<string, string[]> },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  while (ctx.deps.clock.now() - o.healthyAt < ctx.timing.probationMs) {
    await ctx.deps.sleeper.sleep(ctx.timing.probationMs - (ctx.deps.clock.now() - o.healthyAt));
  }
  let restarts = 0;
  for (const s of running) restarts += await ctx.deps.services.restarts(s);
  const judged = judgeProbation({ upMs: ctx.deps.clock.now() - o.healthyAt, restarts });
  if (!judged.ok) return { ok: false, reason: judged.error };
  // The last read. An owner_ check that fails here is retried for the health window: the proxy may still be
  // coming up. Any other check fails at once — a service that went down inside the minute is not given that window.
  const began = ctx.deps.clock.now();
  for (;;) {
    const after: HealthReport[] = [];
    for (const s of running) {
      const report = await ctx.deps.probe.health(s);
      if (report !== null) after.push(report);
    }
    const still = judgeHealth({ baseline: o.baseline, after, target: ctx.u.target });
    if (still.ok) return { ok: true };
    const owner = still.error.check.startsWith("owner_");
    if (!owner || ctx.deps.clock.now() - began >= ctx.timing.healthMs) {
      return { ok: false, reason: `at the end of probation, ${healthLine(still.error)}` };
    }
    await ctx.deps.sleeper.sleep(ctx.timing.pollMs);
  }
}

// ---- the backups (§6.2 step 5, RL5)

// A Backup for every database the plan migrates, each recorded as it lands — taken or failed — so the record says
// what there is before anything swaps. The first failure stops the round: nothing has moved yet.
export async function takeBackups(
  ctx: StepCtx, plan: Record<DatabaseName, MigrationStep>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const db of DATABASES) {
    if (!plan[db].backupRequired) continue;
    const taken = await ctx.deps.backup.take(ctx.u.id, db);
    const record: BackupRecord = taken.ok
      ? { database: db, done: true, passedCheck: true, schema: taken.schema }
      : { database: db, done: false, passedCheck: false, schema: null };
    ctx.u = { ...ctx.u, backups: [...ctx.u.backups, record] };
    ctx.deps.store.saveUpdate(ctx.u);
    if (!taken.ok) return { ok: false, reason: `${db}: the backup did not pass its check (${taken.reason})` };
  }
  return { ok: true };
}

// §6.2 step 7's first act (RL9): from start until commit, when a rollback would restore a database, every write
// but a revocation is held — the hold says so. Otherwise the drain's hold simply comes off.
export function holdForProbation(
  deps: ApplyDeps, running: readonly UpdateService[], o: { plan: Record<DatabaseName, MigrationStep>; version: string },
): void {
  if (holdsWrites(o.plan)) {
    deps.hold.write({ services: [...running], reason: "probation", version: o.version, since: deps.clock.now() });
  } else {
    deps.hold.clear();
  }
}

// ---- the rollback (§6.5), whole

export type RollbackOutcome =
  | { kind: "rolled_back"; version: string; reason: string }
  | { kind: "rollback_failed"; reason: string }
  | { kind: "rollback_waiting"; reason: string };

// The machine goes back to the pair it came from. Every step is one the record can stand on again — a recovery
// re-runs this from rolling_back — and the one thing it never does is stop the node agent's tmux: when the server
// sits inside the agent's unit, stopping it is not ours to do, and the rollback waits — the record stays open at
// rolling_back for the recovery unit to pick up again, with the critical Alert (RL13). A rollback that cannot put
// the old Version back healthy is the loudest outcome there is, and it stops there: no loop, and the services are
// left to the service manager (§4.4).
//
// One walk, two records. An update's own rollback goes back to preUpdate.current and blames its target; the
// principal's rollback (§8.1, kind "rollback") is its own Update, whose target IS where it goes and whose blame
// is the Version it leaves behind — preUpdate.current. Its Backups and its plan are the commit's own, named by
// the record's backupOf: the update that put the running Version here planned the migrations and took what a
// restore gives back (§6.5), so its record owns both.
const revocationsDropped = (db: string, dropped: readonly string[], target: string, cause: string): string =>
  `${db}: restoring its backup would drop the revocation of ${dropped.join(", ")}, made since the backup; ${target} keeps running (${cause})`;

// state.json's own word cap (the wire's label, 200): a cause longer than that is clipped, never refused.
const clip = (text: string): string => (text.length <= 200 ? text : `${text.slice(0, 199)}…`);
// A health failure's cause is "service: check" (§6.4); the check's own name is what failedCheck wants.
const failedCheckOf = (cause: string): string | undefined => /^[\w-]+: ([\w.-]+)$/.exec(cause)?.[1];
// The record's attempt id (§5.4), when it has one — null is the records written before the field was, and absent
// is what state.json says of those.
const attemptOf = (u: StoredUpdate): { attempt: string } | {} => (u.attempt === null ? {} : { attempt: u.attempt });

export async function runRollback(ctx: StepCtx, o: {
  running: readonly UpdateService[];
  cause: string;
  baseline: Record<string, string[]> | null;    // the apply's own, when it has one; a recovery reads fresh
}): Promise<RollbackOutcome> {
  const { deps } = ctx;
  // A failed rollback is the target failing here all the same: bad on this machine (RL7) and its Rollout halted
  // (RL12) go on record before the alert, so nothing auto-installs it again and the fleet stops it elsewhere.
  const blameText = ctx.u.kind === "rollback" ? formatVersion(ctx.u.preUpdate.current) : formatVersion(ctx.u.target);
  const backText = ctx.u.kind === "rollback" ? formatVersion(ctx.u.target) : formatVersion(ctx.u.preUpdate.current);
  // §6.5's Backups belong to the update that took them; a rollback-kind record points at their owner.
  const backupOf = ctx.u.backupOf ?? ctx.u.id;
  const failed = async (reason: string): Promise<RollbackOutcome> => {
    deps.store.recordBad(blameText, deps.clock.now());
    deps.store.recordHalt(blameText, reason, deps.clock.now());
    deps.alerts.raise("update_rollback_failed", reason);
    // The blamed Version still runs (§6.4: the services are left to the manager); the state says what it is, under
    // the attempt id this Update began with (§5.4) — the fleet reads the halt here, not from a call.
    deps.state.write({ state: "rollback_failed", version: blameText, reason: clip(reason), ...attemptOf(ctx.u), at: deps.clock.now() });
    done(ctx, "rolling_back");
    finish(ctx, "rollback_failed");
    return { kind: "rollback_failed", reason };
  };
  mark(ctx, "rolling_back");
  try {
    if (await deps.services.tmuxInAgentUnit()) {
      // §6.5 step 1 (RL13): the tmux server sits inside the agent's unit, so the agent is not stopped and nothing
      // else moves either. The record stays open at rolling_back, never finished: the recovery unit (every
      // 5 minutes) walks this again once tmux no longer sits there.
      const reason = `tmux inside the node agent's unit; the rollback from ${blameText} waits (${o.cause})`;
      // The hold is taken again on every visit while the rollback waits: a hold older than 10 minutes is ignored (§5),
      // and the writes a later restore would drop must stay held for as long as that restore may still come (RL9).
      holdForProbation(deps, o.running, { plan: planOf(ctx.u.migrations), version: blameText });
      deps.alerts.raise("update_rollback_waiting", reason);
      return { kind: "rollback_waiting", reason };
    }
    // RL8 and RL10, settled before anything moves: what a migration changed goes back only when the old Version truly
    // cannot open it; a restore with the Backup gone is refused, never forced; and a restore that would bring back a
    // device, agent token or node revoked since the Backup was taken is refused too — the services kept taking
    // revocations during probation (RL9), and what their journals do not hold lives only in the database a restore
    // would replace (the journal's own ids the adapter already leaves out; §11.5). The target keeps running; the
    // principal decides.
    const plan = planOf(ctx.u.migrations);
    const restores = rollbackRestores(plan);
    for (const db of restores) {
      const allowed = mayRestore({
        database: db, restoreOnRollback: plan[db].restoreOnRollback, backupPresent: deps.backup.has(backupOf, db),
      });
      if (!allowed.ok) return await failed(`${db}: ${allowed.error} (${o.cause})`);
      const dropped = deps.revocations.droppedBy(backupOf, db, backText);
      if (dropped.length > 0) return await failed(revocationsDropped(db, dropped, blameText, o.cause));
    }
    const installed = [...deps.services.services()];
    const backSet = servicesFor(deps.installer, backText, installed);
    // A principal's rollback leaves a Version whose services ran; what the old one adds to them is judged below.
    const remembered = ctx.u.kind === "rollback" ? null : ctx.u.wasRunning ?? null;
    // The services the old Version had running. A record that did not keep them starts what the caller says is
    // running, plus a service the old Version ships whose unit is gone (the update retired it).
    const backStart = remembered !== null
      ? backSet.filter(s => remembered.includes(s))
      : backSet.filter(s => o.running.includes(s) || !installed.includes(s));
    const stopping = [...new Set([...o.running, ...installed, ...backStart])];
    await stopServices(deps, stopping);
    // Again now that nothing runs: a revoke that landed between the check above and the stop lives only in the
    // database the restore would replace. Then the target's services start again and the rollback fails loudly.
    for (const db of restores) {
      const dropped = deps.revocations.droppedBy(backupOf, db, backText);
      if (dropped.length > 0) {
        await startServices(deps, o.running);
        return await failed(revocationsDropped(db, dropped, blameText, o.cause));
      }
    }
    // The pair goes back as it was recorded (§6.5 step 2): the units, then the links — current first, then
    // previous, so a crash in between leaves both links on the known-good Version.
    await placeUnits(deps, backText, installed, backSet);
    deps.installer.swapBack({
      current: backText,
      // The pair as it stood before the attempt being undone: for an update, what preUpdate recorded (no
      // previous then means no link now); for a rollback, the Version it left — so another rollback can return.
      previous: ctx.u.kind === "rollback"
        ? formatVersion(ctx.u.preUpdate.current)
        : ctx.u.preUpdate.previous === null ? null : formatVersion(ctx.u.preUpdate.previous),
    });
    for (const db of restores) deps.backup.restore(backupOf, db);
    // A unit the old Version was not running (it was installed and left stopped) stays stopped.
    await startServices(deps, backStart);
    const baseline = baselineFor(o.baseline, backStart) ?? await baselineNow(deps, backStart);
    const healthy = await waitHealthy(ctx, backStart, { baseline, target: parseVersion(backText)! });
    if (!healthy.ok) return await failed(`${backText} did not come back healthy: ${healthy.reason}`);
    // Whole again: the hold comes off, the Version is bad here forever (RL7), the Alert says what happened.
    deps.hold.clear();
    deps.store.recordBad(blameText, deps.clock.now());
    deps.store.recordHalt(blameText, o.cause, deps.clock.now());      // RL12: the local halt record, read by the gates
    deps.alerts.raise("update_rolled_back", `${blameText} rolled back to ${backText}: ${o.cause}`);
    // The machine is back on the old Version; the state says which, what it left, and why (§6.3) — under the
    // attempt id this Update began with, which is the fleet's whole word of the halt (§5.4, RL12): it reads the
    // file here on the control plane, and on a node the agent carries the same record in its health.
    deps.state.write({
      state: "rolled_back", version: backText, target: blameText, reason: clip(o.cause),
      ...(failedCheckOf(o.cause) ? { failedCheck: failedCheckOf(o.cause)! } : {}),
      ...attemptOf(ctx.u),
      at: deps.clock.now(),
    });
    done(ctx, "rolling_back");
    finish(ctx, "rolled_back");
    return { kind: "rolled_back", version: backText, reason: o.cause };
  } catch (error) {
    if (error instanceof ApplyInterrupted) throw error;
    return await failed(error instanceof Error ? error.message : String(error));
  }
}

// ---- what a recovery starts (§6.6)

// The services a dead attempt owes this machine: those the record says ran before it, and once the target is
// current, one the target adds. A unit file alone is no reason to start a service: a node that was a control plane
// once keeps the hub's and the fleet's, and starting them would make it one again (RL11). A record without that
// word (a boot apply, or one written before it was kept) goes by what the machine is set up to run; with no answer
// to that either, by every unit installed, because a machine left with nothing running is the worse end.
export async function servicesToRecover(deps: ApplyDeps, u: StoredUpdate): Promise<UpdateService[]> {
  const before = u.wasRunning ?? null;
  if (before === null) return await deps.services.serving().catch(() => deps.services.services());
  const target = formatVersion(u.target);
  if (deps.installer.layout().current !== target) return [...before];
  const old = servicesFor(deps.installer, formatVersion(u.preUpdate.current), before);
  return servicesFor(deps.installer, target, before).filter(s => before.includes(s) || !old.includes(s));
}

// ---- an abandon (§4.4: nothing swapped; the old Version runs again)

// The units are rendered for the target before the links move (§6.2 step 6), so an attempt that stood at swapping
// may have the target's unit files on disk while current is still the old Version: those go back before anything
// starts (review of 2026-10-21). Then the hold comes off, the services start on the old Version, and the attempt ends.
// Only what ran starts: a unit that was installed and left stopped stays so. Without the record's word for that, a
// unit the target's render removed starts too.
export async function abandonAttempt(ctx: StepCtx, running: readonly UpdateService[]): Promise<void> {
  const { deps } = ctx;
  let start = [...running];
  if (ctx.u.mark === "swapping") {
    const old = formatVersion(ctx.u.preUpdate.current);
    const installed = [...new Set([...deps.services.services(), ...running])];
    const back = servicesFor(deps.installer, old, installed);
    const kept = (ctx.u.wasRunning ?? null) !== null;
    start = back.filter(s => running.includes(s) || (!kept && !installed.includes(s)));
    await placeUnits(deps, old, installed, back);
  }
  deps.hold.clear();
  await startServices(deps, start);
  finish(ctx, "abandoned");
}

// ---- the commit (§6.2 step 10)

// The hold comes off, the Version is good, the commit is on record, and the keeps go: the installs the pair and
// good do not point at, and every Backup but the last three attempts'. A crash inside stands at committing; the
// recovery's finish_commit walks it again, idempotently.
export async function runCommit(ctx: StepCtx): Promise<{ kind: "committed"; version: string }> {
  const { deps } = ctx;
  mark(ctx, "committing");
  const targetText = formatVersion(ctx.u.target);
  const oldText = formatVersion(ctx.u.preUpdate.current);
  deps.hold.clear();
  deps.installer.setGood(targetText);
  deps.store.recordShipped(targetText, treeServices(deps.installer, targetText));
  // §6.7: the baseline this attempt was judged against goes down with the commit, so the next boot apply judges
  // the services against what passed here — a machine that was already sick at this Version is not held to it.
  // judgeBaseline already has the owner path taken out, so that boot apply does not judge it.
  deps.store.recordCommitted(targetText, deps.clock.now(), ctx.u.judgeBaseline ?? null);
  done(ctx, "committing");
  finish(ctx, "committed");
  // The machine runs the target; the state says so, and that record is the commit itself (§4.5, §7): the fleet
  // reads it, takes the soak from it, and counts the soak from its own `at` — so a fleet that reads it twice,
  // after a restart among them, restarts nothing. On a control plane this is the Rollout's beginning; on a node
  // the agent carries the same record to the fleet in its health. No call follows: there is no door to call.
  deps.state.write({ state: "current", version: targetText, ...attemptOf(ctx.u), soakMinutes: deps.soakMinutes, at: deps.clock.now() });
  const layout = deps.installer.layout();
  deps.installer.prune([targetText, oldText, layout.good ?? targetText]);
  const committedIds = deps.store.recentUpdates(50)
    .filter(row => row.state === "committed")
    .slice(0, 3)
    .map(row => row.id);
  deps.backup.prune(committedIds);
  return { kind: "committed", version: targetText };
}

// ---- steps 7 through 10, from wherever the starts stand

// The apply just swapped (§6.2); a recovery picks the same walk up at starting or probation (§6.6). The baseline
// is the apply's own when it has one; a recovery reads fresh. From here every failure is a rollback (§4.4): the
// machine is standing on the target, and the only other place it can stop is where it started.
export async function continueAfterSwap(ctx: StepCtx, o: {
  running: readonly UpdateService[];
  baseline: Record<string, string[]> | null;
}): Promise<RollbackOutcome | { kind: "committed"; version: string }> {
  const { deps } = ctx;
  try {
    mark(ctx, "starting");
    holdForProbation(deps, o.running, { plan: planOf(ctx.u.migrations), version: formatVersion(ctx.u.target) });
    await startServices(deps, o.running);
    noteBrought(deps, o.running);
    done(ctx, "starting");
    moveTo(ctx, "probation");
    const baseline = o.baseline ?? await baselineNow(deps, o.running);
    // What this attempt is judged against travels in the record (§6.7): the commit writes it down, and a recovery
    // that finishes the walk still knows it. The copy in the record never names an owner_ check; the waits below
    // keep the full baseline, so a live apply still fails when an owner check that passed before fails after.
    ctx.u = { ...ctx.u, judgeBaseline: withoutOwnerPath(baseline) };
    deps.store.saveUpdate(ctx.u);
    const healthy = await waitHealthy(ctx, o.running, { baseline, target: ctx.u.target });
    if (!healthy.ok) {
      return await runRollback(ctx, { running: o.running, cause: healthy.reason, baseline: o.baseline });
    }
    const probation = await waitProbation(ctx, o.running, { healthyAt: deps.clock.now(), baseline });
    if (!probation.ok) {
      return await runRollback(ctx, { running: o.running, cause: probation.reason, baseline: o.baseline });
    }
    return await runCommit(ctx);
  } catch (error) {
    if (error instanceof ApplyInterrupted) throw error;
    return await runRollback(ctx, {
      running: o.running,
      cause: error instanceof Error ? error.message : String(error),
      baseline: o.baseline,
    });
  }
}
