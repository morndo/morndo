// Application service for the Usage context (ADR-0016): the status-line reports the agents' sessions post, kept per
// account (U1 to U3), the latest state of every account on disk, and the whole pushed to every live feed when a report
// changed what is shown. Usage decides nothing (U4): nothing here touches an Escalation, the engines or a Mandate.
// S2 (plan 4.2 to 4.5): the readings every other source posts and their health, the seat one limit hit marks whatever
// reported it, the watches that turn readings into notices told once, and the forgetting of what went quiet.
import { createHmac } from "node:crypto";
import {
  ACCOUNT_NAME, DEFAULT_ACCOUNT, FORGET_MS, NOTICE_KEEP, RECORD_FRESH_MS, SESSION_FRESH_MS, STATUS_STALE_MS,
  accountNow, applyLimit, applyReport, backNoticeText, cadenceInput, cadenceOf, changeSignature, cleanHint, cleanLength,
  cleanNote, clearSeat, failedRead, fixFor, fixForReason, forgottenNoticeText, limitKindOfError, markExpired, mergeWindow, noCycleBook, reportedBackAt,
  noHealth, noPlanWatch, noThresholdWatch, observeCycle, okRead, planFamilyOf, planNoticeText, pruneSessions, reasonOf, resolveAccount,
  seatClearedNoticeText, seatExpiredNoticeText, seatNoticeText,
  seatResetNoticeText, shownSeat, sourceState, shouldForget, takeNamed, takePercent, thresholdNoticeText, unavailableSince,
  usageLevel, watchPlan, watchThreshold, windowTitle,
  poolSeat as poolSeatOf,
  type AccountProfile, type AccountUsage, type BoardActor, type Candidate, type CycleBook, type DisagreeView,
  type FreshRead, type FreshSession, type LaneRecord, type LimitHit, type LimitKind, type NamedWindow, type PlanFact,
  type PlanWatch, type SeatRecord, type SeatState, type SeatView, type SeatWhy, type SourceView, type ThresholdWatch,
  type UsageNotice, type UsageReport, type UsageSource, type UsageWindow, type WindowReading, type NoticeKind,
} from "@morndo/domain";
import { UsageTapBody } from "@morndo/protocol";
import type { LaneUsage, UsageReadingsBody, UsageReportBody } from "@morndo/protocol";
import type { Store, StoredUsageAccount, UsageSourceBody, UsageSourceRow } from "../adapters/store.ts";
import { LeaseBook } from "./usage-leases.ts";

export type UsageView = { accounts: AccountUsage[]; at: number; notices: UsageNotice[] };
export type UsageResult = { ok: true; account: AccountUsage } | { ok: false; problem: "bad_account" };

// The adapter over the agent CLI's status-line JSON: epoch seconds to ms, absent or null windows to null, the lane
// from the worker token's name (a manager token: the manager's), the model's display name.
export function reportFrom(body: UsageReportBody, account: string, actor: BoardActor, at: number): UsageReport {
  const win = (w: { used_percentage?: number | null; resets_at?: number | null } | null | undefined) =>
    typeof w?.used_percentage === "number" && Number.isFinite(w.used_percentage)
      ? { usedPercentage: w.used_percentage, resetsAt: typeof w.resets_at === "number" && Number.isFinite(w.resets_at) ? w.resets_at * 1000 : null }
      : null;
  const rl = body.rate_limits ?? null;
  const spendRaw = rl?.spend_limit ?? null;
  const spendWin = win(spendRaw);
  const ctx = body.context_window?.used_percentage;
  const limits = namedLimits(body.limits);
  // U14: a window the status line carries but whose percentage is not readable (a timestamp, a null) is unknown, not absent.
  const unreadable = (w: { used_percentage?: number | null } | null | undefined) => w != null && !(typeof w.used_percentage === "number" && Number.isFinite(w.used_percentage));
  const unknown = ([["fiveHour", rl?.five_hour], ["sevenDay", rl?.seven_day], ["spend", spendRaw]] as const).filter(([, w]) => unreadable(w)).map(([k]) => k);
  return {
    account, sessionId: body.session_id, lane: actor.kind === "principal" ? null : actor.name, at,
    model: body.model?.display_name ?? body.model?.id ?? null,
    contextUsed: typeof ctx === "number" && Number.isFinite(ctx) ? ctx : null,
    fiveHour: win(rl?.five_hour), sevenDay: win(rl?.seven_day),
    spend: spendWin ? { ...spendWin, usedUsd: num(spendRaw?.used_usd), limitUsd: num(spendRaw?.limit_usd), period: spendRaw?.period ?? null } : null,
    limits, onDemand: limits ? (typeof body.on_demand === "string" ? body.on_demand : null) : null,
    ...(unknown.length > 0 ? { unknown } : {}),
  };
}
// Translate the wire rows and let the domain drop a bad one and cap what remains. No second label rule or cap here.
function namedLimits(raw: UsageReportBody["limits"]): NamedWindow[] | null {
  if (raw == null) return null;
  const rows: NamedWindow[] = [];
  for (const w of raw) {
    if (w == null) continue;
    rows.push({
      label: typeof w.label === "string" ? w.label : "",
      usedPercentage: typeof w.used_percentage === "number" ? w.used_percentage : Number.NaN,
      resetsAt: typeof w.resets_at === "number" && Number.isFinite(w.resets_at) ? w.resets_at * 1000 : null,
      resetsOn: typeof w.resets_on === "string" ? w.resets_on : null,
    });
  }
  return takeNamed(rows);
}
const num = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : null);
// How far ahead of the hub's clock a source's own stamp may run before the hub caps it (two machines' clocks differ).
export const CLOCK_SKEW_MS = 5 * 60_000;
// How much older than the hub's clock a fleet failure may be before it is a replay, not news (PR #127, finding 3a).
export const STALE_FAILURE_MS = 5 * 60_000;
// Fix round on PR #125. The hint the hub itself writes when a reading carried no readable window at all (finding 4a),
// how often the status line's health row may be rewritten (finding 5a) and what notice retention keeps (finding 5c).
const UNREADABLE_HINT = "the reading had no readable window";
const STATUS_LINE_HEALTH_MS = 60_000;
const NOTICE_KEEP_ROWS = 500;
const NOTICE_KEEP_MS = 30 * 24 * 3_600_000;
const EMPTY_PROFILES: ReadonlyMap<string, AccountProfile> = new Map();
// S5 (plan 4.4, AT-45): what a look wants — a reading older than this, a status line silent this long — and how long
// the demand a look raises lives.
const LOOK_STALE_MS = 15 * 60_000;
const LOOK_SILENT_MS = 10 * 60_000;
const DEMAND_MS = 10 * 60_000;
// A source row that carries a reading (the sameAsPrevious rule's memory of the one before lives in the same row).
type ReadRow = UsageSourceRow & { body: UsageSourceBody & { reading: NonNullable<UsageSourceBody["reading"]> } };
const hasReading = (r: UsageSourceRow): r is ReadRow => r.body.reading !== null;
// One window as the merge shows it, with the capture time of the candidate that showed it and the keys its threshold
// watch and cycle book sit under (fix round on PR #125, finding 4b): what a threshold counts, never a source's raw numbers.
type ShownWindow = { key: string; cycleKey: string; usedPercent: number; resetsAt: number | null; lengthMins: number | null; capturedAt: number; stale: boolean };
type MergedView = { fiveHour: UsageWindow | null; sevenDay: UsageWindow | null; limits: NamedWindow[] | null; disagree: DisagreeView[]; shown: readonly ShownWindow[] };

// The cockpit ranks aliases by their displayed windows' capture times. Keep it off the wire.
export const usageMeterMeasuredAt = Symbol("usageMeterMeasuredAt");
export type MeteredAccountUsage = AccountUsage & { [usageMeterMeasuredAt]?: number };

export class UsageService {
  #store: Store;
  #now: () => number;
  #accounts = new Map<string, StoredUsageAccount>();
  #listeners = new Set<(v: UsageView) => void>();
  #lastTold = "";
  #profiles: () => ReadonlyMap<string, AccountProfile>;
  #leaseBook: LeaseBook;
  #laneNode: (lane: string) => string | null;
  #onNotice: ((kind: NoticeKind) => void) | null;
  // S5 (AT-45): the accounts a look marked as wanted, each until its demand expires.
  #demand = new Map<string, number>();
  // Notices newly written inside a transaction that has not committed yet (S4): told only once the commit is a fact,
  // and dropped whole if the transaction rolls back.
  #told: NoticeKind[] = [];

  constructor(p: { store: Store; now?: () => number; profiles?: () => ReadonlyMap<string, AccountProfile>; leases?: LeaseBook; laneNode?: (lane: string) => string | null; onNotice?: (kind: NoticeKind) => void }) {
    this.#store = p.store;
    this.#now = p.now ?? Date.now;
    this.#profiles = p.profiles ?? (() => EMPTY_PROFILES);
    // S5 (plan 4.4, AT-45): the book it makes itself asks this service whether an account is wanted — the demand set
    // is the service's, the policy the book's, and the injection keeps the policy free of the service. The fix round
    // (2026-10-24, finding 2) also hands the book the service's own knowledge of which accounts are unknown, for the
    // per-token budget of new unknown names.
    this.#leaseBook = p.leases ?? new LeaseBook(this.#now, (account, at) => this.#wanted(account, at), account => this.#unknown(account));
    // S3 (plan 4.5 item 4): where a lane runs, for the lane records a report writes and a failure resolves through.
    // Without a fleet the hub knows no lane's node, so a record is kept under node "" and never serves a node's rule.
    this.#laneNode = p.laneNode ?? (() => null);
    // S4 (plan 4.4): who hears of a notice newly written (the NotificationService, through a late-bound closure).
    this.#onNotice = p.onNotice ?? null;
    for (const a of this.#store.usageAccounts()) this.#accounts.set(a.account, a);
  }

  // The seat leases (U13), for tests and the S5 route.
  get leases(): LeaseBook { return this.#leaseBook; }

  // S5 (plan 4.4, AT-45, U16): a viewer said somebody is looking — a feed hello (the principal opened Home) or the
  // look route. It only marks demand; the reads themselves stay leased and rationed (this.leases.grant).
  look(): void {
    const now = this.#now();
    const names = new Set([...this.#accounts.keys(), ...this.#store.usageSources().map(r => r.account)]);
    for (const account of names) {
      if (!this.#lookable(account, now)) continue;
      this.#demand.set(account, now + DEMAND_MS);
    }
  }

  // Whether a look wants this account read (AT-45): its best reading older than 15 minutes (or none, or only an
  // unavailable source) AND its status line silent for 10 minutes. A look marks only accounts that pass; the demand
  // it marks expires on its own after 10 minutes.
  #lookable(account: string, now: number): boolean {
    const base = this.#baseOf(account, now);
    if (!(base.reportedAt === 0 || now - base.reportedAt >= LOOK_SILENT_MS)) return false;
    let best: number | null = null;
    for (const r of this.#store.usageSourcesOf(account)) {
      if (r.source === "status-line") continue;               // the status line's own word is the silence above
      if (sourceState(r.body.health, now) === "unavailable") continue;   // an unavailable source reads nothing
      const at = r.body.reading?.capturedAt ?? null;
      if (at !== null && (best === null || at > best)) best = at;
    }
    return best === null || now - best >= LOOK_STALE_MS;
  }

  // Whether the hub has never heard of an account (fix round 2026-10-24, finding 2): no status line, no source, no
  // seat — the lease ask would be the first word of it the hub ever hears.
  #unknown(account: string): boolean {
    return !this.#accounts.has(account) && this.#store.usageSourcesOf(account).length === 0 && this.#store.usageSeat(account) === null;
  }

  // Whether an account is wanted for a read just now (AT-45): demand a look raised (the book asks only when it would
  // grant, so a yes consumes it), or a derived out mark past its back time — which wants a confirming read again at
  // each cooldown rhythm until one succeeds and clears it. An account the hub has never heard of is wanted too, once
  // per name (finding 2): it has no reading and no status line at all.
  #wanted(account: string, now: number): boolean {
    if (this.#unknown(account)) return true;
    const until = this.#demand.get(account);
    if (until !== undefined) {
      this.#demand.delete(account);
      if (now < until) return true;
    }
    const seat = this.#store.usageSeat(account)?.record ?? null;
    return seat !== null && seat.state === "out" && seat.backAt !== null && seat.backAt <= now;
  }

  subscribe(fn: (v: UsageView) => void) {
    // The view was not compared while nobody was listening.
    if (this.#listeners.size === 0) this.#lastTold = "";
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  statusLineUsage(account: string): Readonly<Pick<AccountUsage, "fiveHour" | "sevenDay" | "limits">> | undefined {
    return this.#accounts.get(account);
  }

  // The label parts (U5) are overlaid here, on what the principal sees, and nowhere else: a stored account never
  // carries them, and the agent door's reply (report, below) never does. Beside the status line's own accounts stand
  // the accounts only a source speaks of, with no sessions of their own.
  view(): UsageView {
    const now = this.#now();
    const profiles = this.#profiles();
    const rows = this.#store.usageSources();
    const derived = new Map(this.#store.usageSeats().map(s => [s.account, s.record]));
    // The pool's own seats (U15, U17) stand beside the derived ones; what the principal is shown is the worse of the two.
    const pooled = new Map(this.#store.usagePoolSeats().map(s => [s.account, s.record]));
    const byAccount = new Map<string, UsageSourceRow[]>();
    for (const r of rows) {
      const mine = byAccount.get(r.account) ?? [];
      mine.push(r);
      byAccount.set(r.account, mine);
    }
    const names = [...new Set([...this.#accounts.keys(), ...byAccount.keys(), ...derived.keys(), ...pooled.keys()])].sort((a, b) => a.localeCompare(b));
    const accounts = names.map(account => {
      const mine = byAccount.get(account) ?? [];
      const base = this.#accounts.has(account) ? accountNow(this.#accounts.get(account)!, now) : this.#skeleton(account, mine);
      return { ...this.#accountView(base, mine, shownSeat(pooled.get(account) ?? null, derived.get(account) ?? null), now), profile: profiles.get(account) ?? base.profile ?? null };
    });
    return { accounts, at: now, notices: this.#store.usageNotices(NOTICE_KEEP) };
  }

  mine(lane: string, accountHeader: string | null, sessionId: string | null, bearer: string): LaneUsage {
    const now = this.#now();
    const node = this.#laneNode(lane) ?? "";
    const unknown = (reason: "no_account" | "ambiguous"): LaneUsage =>
      ({ known: false, reason, windows: [] });
    const records = this.#store.laneAccounts();
    const laneRecords = records.filter(r => r.lane === lane && (r.node === node || r.node === ""));
    if (laneRecords.some(r => (r.conflictUntil ?? 0) > now)) return unknown("ambiguous");
    const sessions = this.#freshSessions(now);
    const matching = sessions.filter(s => s.lane === lane && s.sessionId === sessionId);
    if (!laneRecords.some(r => now - r.at <= RECORD_FRESH_MS) && matching.length > 1) return unknown("ambiguous");
    // The failure resolver takes a validated hint first. Refuse an unrecognized hint before node-wide fallback.
    const hookAccount = laneRecords.length === 0 && matching.length === 0 ? accountHeader?.trim() || null : null;
    if (hookAccount !== null) {
      const eligible = records.filter(r => now - r.at <= RECORD_FRESH_MS && (r.conflictUntil ?? 0) <= now);
      if (node === "" || !this.#seenOnNode(hookAccount, node, eligible, sessions)) return unknown("no_account");
    }
    const { account } = resolveAccount({
      hookAccount, node, lane, sessionId,
      records, sessions: sessions.filter(s => s.sessionId !== sessionId || s.lane === lane), now, laneNode: this.#laneNode,
    });
    if (account === null) return unknown("no_account");

    // Namespace the two values and delimit their inputs independently of provider identifiers.
    const opaque = (kind: "seat" | "window", ...keys: string[]) =>
      createHmac("sha256", bearer).update(JSON.stringify([`morndo-lane-usage-${kind}`, account, ...keys])).digest("hex").slice(0, 16);
    const rows = this.#store.usageSourcesOf(account);
    const raw = this.#accounts.get(account);
    const base = accountNow(raw ?? this.#skeleton(account, rows), now);
    const { shown, limits } = this.#mergedWindows(base, rows, now, raw?.statusTimes);
    const byKey = new Map(shown.map(w => [w.key, w]));
    const namedKeys = new Set((raw?.limits ?? []).map(w => `named:${w.label}`));
    for (const row of rows) for (const w of row.body.reading?.windows ?? []) {
      if (w.id !== "five_hour" && w.id !== "seven_day") namedKeys.add(`named:${w.id}`);
    }
    const project = (key: string, title: string, w?: Pick<ShownWindow, "usedPercent" | "resetsAt" | "capturedAt" | "stale">): LaneUsage["windows"][number] => {
      const id = opaque("window", key);
      if (w === undefined) return { id, title, leftPercent: null, renewsAt: null, level: null, measuredAt: null, stale: false };
      return { id, title, leftPercent: 100 - w.usedPercent, renewsAt: w.resetsAt, level: usageLevel(w.usedPercent), measuredAt: w.capturedAt, stale: w.stale };
    };
    const windows: LaneUsage["windows"] = [];
    if (namedKeys.size === 0 || raw?.fiveHour || raw?.sevenDay || byKey.has("five_hour") || byKey.has("seven_day")
      || rows.some(r => r.body.reading?.windows.some(w => w.id === "five_hour" || w.id === "seven_day"))) {
      windows.push(project("five_hour", "5-hour", byKey.get("five_hour")), project("seven_day", "Weekly", byKey.get("seven_day")));
    }
    const titles = new Map(limits?.map(w => [`named:${w.label}`, w.title]));
    for (const key of [...namedKeys].sort()) {
      const w = byKey.get(key);
      const title = titles.get(key) ?? windowTitle({ basis: "none", lengthMins: null }, w?.resetsAt ?? null, now);
      windows.push(project(key, title, w));
    }
    if (raw?.spend != null) {
      const capturedAt = raw.statusTimes?.spend ?? base.reportedAt;
      windows.push(project("spend", "Spend", base.spend === null ? undefined : {
        usedPercent: base.spend.usedPercentage, resetsAt: base.spend.resetsAt, capturedAt, stale: now - capturedAt > STATUS_STALE_MS,
      }));
    }
    const pool = this.#store.usagePoolSeats().find(s => s.account === account)?.record ?? null;
    const seat = shownSeat(pool, this.#store.usageSeat(account)?.record ?? null);
    const answer = { known: true as const, seat: opaque("seat"), windows };
    if (seat?.state !== "out") return answer;
    if (seat.owner === "derived") {
      const lastHitAt = seat.lastHitAt ?? seat.markedAt;
      const hitMeasured = seat.windowId === null
        ? windows.length > 0 && windows.every(w => w.leftPercent !== null)
        : shown.some(w => w.cycleKey === seat.windowId);
      const headroom = windows.every(w => w.leftPercent === null ||
        (w.leftPercent > 0 && !w.stale && w.measuredAt !== null && w.measuredAt > lastHitAt));
      if (hitMeasured && headroom) return answer;
    }
    const backAt = reportedBackAt(seat);
    return { ...answer, backAt: backAt !== null && backAt > now ? backAt : null };
  }

  // A 5-hour or week window the usage view has dropped because its reset has passed. The last reading still holds
  // it. A new lane counts that window as fresh until a later reading replaces it. The view itself stays dropped.
  passedWindows(account: string): { fiveHour: UsageWindow | null; sevenDay: UsageWindow | null } {
    const now = this.#now();
    const pick = (id: "five_hour" | "seven_day"): UsageWindow | null => {
      let best: { at: number; window: UsageWindow } | null = null;
      for (const row of this.#store.usageSourcesOf(account)) {
        if (sourceState(row.body.health, now) === "unavailable") continue;
        const reading = row.body.reading;
        if (reading === null) continue;
        const win = reading.windows.find(window => window.id === id);
        if (win?.usedPercent == null || win.resetsAt == null || win.resetsAt > now) continue;
        if (best !== null && reading.capturedAt <= best.at) continue;
        best = { at: reading.capturedAt, window: { usedPercentage: win.usedPercent, resetsAt: win.resetsAt } };
      }
      return best?.window ?? null;
    };
    return { fiveHour: pick("five_hour"), sevenDay: pick("seven_day") };
  }

  // An account only sources speak of: no status line ever reported, so no windows of its own — its readings are its card.
  #skeleton(account: string, rows: readonly UsageSourceRow[]): AccountUsage {
    let reportedAt = 0;
    for (const r of rows) if (r.body.reading !== null && r.body.reading.capturedAt > reportedAt) reportedAt = r.body.reading.capturedAt;
    return { account, reportedAt, fiveHour: null, sevenDay: null, spend: null, limits: null, onDemand: null, profile: null, sessions: [] };
  }

  // The plan name the plan watch has CONFIRMED for the account (plan 4.1 item 3, slice 7 review): the baseline of the
  // watch whose last leased reading is the newest. A change waits for a second agreeing reading there (AT-28), and
  // only leased readings reach the watch, so one odd or forged plan string never flips a title or a notice. None
  // confirmed yet: null.
  #planNameOf(account: string): string | null {
    let plan: string | null = null;
    let at = -1;
    for (const [key, value] of this.#watchMap(account)) {
      if (!key.startsWith("plan|")) continue;
      const w = value as PlanWatch;
      if (w.baseline === null || w.baseline.plan === null || w.lastAt <= at) continue;
      plan = w.baseline.plan;
      at = w.lastAt;
    }
    return plan;
  }

  // The windows one account shows, merged across its sources (plan 4.3 item 5), and the capture time of the candidate
  // that showed each (fix round on PR #125, finding 4b): one function for the principal's view and for the thresholds,
  // so a watch always counts what the merge of every source shows, never one source's raw numbers.
  #mergedWindows(base: AccountUsage, rows: readonly UsageSourceRow[], now: number, statusTimes?: StoredUsageAccount["statusTimes"]): MergedView {
    const stateOf = (r: UsageSourceRow) => sourceState(r.body.health, now);
    // The reading sources that still count (plan 4.3 item 5): an unavailable source's meters are gone, not dimmed.
    const readings = rows.filter((r): r is ReadRow => r.source !== "status-line" && stateOf(r) !== "unavailable" && hasReading(r));
    // A window of a reading that says exactly what the source's last reading said of it is last-known data (F28), as
    // old as the read it repeats unless no status line spoke since then (PR #125, finding 1).
    const echo = (r: ReadRow, w: WindowReading): boolean => {
      const p = r.body.previous?.windows.find(x => x.id === w.id);
      return p !== undefined && p.usedPercent === w.usedPercent && p.resetsAt === w.resetsAt;
    };
    const alive = (w: WindowReading): boolean => w.resetsAt === null || w.resetsAt > now;
    const found = new Map<string, { cand: Candidate; win: WindowReading }[]>();
    for (const r of readings) for (const w of r.body.reading.windows) {
      if (w.usedPercent === null || !alive(w)) continue;
      const list = found.get(w.id) ?? [];
      list.push({ cand: { source: r.source as UsageSource, node: r.node === "" ? null : r.node, capturedAt: r.body.reading.capturedAt, usedPercent: w.usedPercent, resetsAt: w.resetsAt, sameAsPrevious: echo(r, w), previousCapturedAt: r.body.previous?.capturedAt ?? null }, win: w });
      found.set(w.id, list);
    }
    // The status line's own windows stand as its readings of the 5-hour and weekly rows — unless it went unavailable,
    // which silence never does to it (plan 4.3 item 4).
    const statusLive = !rows.some(r => r.source === "status-line" && stateOf(r) === "unavailable");
    const statusCand = (usedPercent: number, resetsAt: number | null, capturedAt: number): { cand: Candidate; win: WindowReading | null } =>
      ({ cand: { source: "status-line", node: null, capturedAt, usedPercent, resetsAt, sameAsPrevious: false }, win: null });
    const side = (c: Candidate): DisagreeView["a"] => ({ source: c.source, usedPercent: c.usedPercent, capturedAt: c.capturedAt });
    const disagree: DisagreeView[] = [];
    const shown: ShownWindow[] = [];
    const staleOf = (cand: Candidate | null, capturedAt: number): boolean => {
      const source = cand?.source ?? "status-line";
      if (source === "status-line") return now - capturedAt > STATUS_STALE_MS;
      const node = cand?.node ?? "";
      const row = rows.find(r => r.source === source && r.node === node);
      return row ? stateOf(row) === "stale" : now - capturedAt > STATUS_STALE_MS;
    };
    const overlay = (id: "five_hour" | "seven_day"): UsageWindow | null => {
      const own = id === "five_hour" ? base.fiveHour : base.sevenDay;
      const statusAt = statusTimes?.[id === "five_hour" ? "fiveHour" : "sevenDay"] ?? base.reportedAt;
      const cands = [...(own !== null && statusLive ? [statusCand(own.usedPercentage, own.resetsAt, statusAt)] : []), ...(found.get(id) ?? [])];
      const m = mergeWindow(cands.map(c => c.cand));
      if (m.disagree !== null) disagree.push({ window: id, a: side(m.disagree.a), b: side(m.disagree.b) });
      const win = m.shown === null || m.shown.source === "status-line" ? own : { usedPercentage: m.shown.usedPercent, resetsAt: m.shown.resetsAt };
      const capturedAt = m.shown?.capturedAt ?? statusAt;
      if (win !== null) shown.push({ key: id, cycleKey: id, usedPercent: win.usedPercentage, resetsAt: win.resetsAt, lengthMins: id === "five_hour" ? 300 : 10080, capturedAt, stale: staleOf(m.shown, capturedAt) });
      return win;
    };
    const fiveHour = overlay("five_hour");
    const sevenDay = overlay("seven_day");
    // A window a source names itself (plan 4.1): titled from its own numbers, never from a caption the provider printed.
    const limits: NamedWindow[] = base.limits === null ? [] : [...base.limits];
    const namedBy = new Map<string, Candidate>();
    const named = new Map<string, { cand: Candidate; win: WindowReading | null }[]>();
    const namedStatusAt = statusTimes?.limits ?? base.reportedAt;
    if (base.limits !== null) for (const w of base.limits) named.set(w.label, [statusCand(w.usedPercentage, w.resetsAt, namedStatusAt)]);
    for (const [id, cands] of found) {
      if (id === "five_hour" || id === "seven_day") continue;
      named.set(id, [...(named.get(id) ?? []), ...cands]);
    }
    if (named.size > 0) {
      const watches = this.#watchMap(base.account);
      // S7 (plan 4.1 item 3): the plan's own family titles a window with no length and no observed gap — the newest
      // reading that named a plan says which, never a caption the poster printed.
      const family = planFamilyOf(this.#planNameOf(base.account));
      for (const [id, cands] of named) {
        const m = mergeWindow(cands.map(c => c.cand));
        if (m.disagree !== null) disagree.push({ window: id, a: side(m.disagree.a), b: side(m.disagree.b) });
        if (m.shown === null || m.shown.source === "status-line") continue;    // the status line's own row stands as it reported it
        const win = cands.find(c => c.cand === m.shown)?.win ?? null;
        if (win === null) continue;
        const book = (watches.get(`cycle|${id}`) as CycleBook | undefined) ?? noCycleBook;
        const at = limits.findIndex(w => w.label === id);
        const row: NamedWindow = {
          label: id, usedPercentage: m.shown.usedPercent, resetsAt: m.shown.resetsAt,
          resetsOn: at !== -1 ? limits[at]!.resetsOn : null,
          lengthMins: win.lengthMins, rolling: win.rolling, note: win.note,
          title: windowTitle(cadenceOf({ lengthMins: win.lengthMins, ...cadenceInput(book), family }), win.resetsAt, now),
        };
        if (at !== -1) limits[at] = row; else limits.push(row);
        namedBy.set(id, m.shown);
      }
    }
    for (const row of limits) {
      const cand = namedBy.get(row.label) ?? null;
      const capturedAt = cand?.capturedAt ?? namedStatusAt;
      shown.push({ key: `named:${row.label}`, cycleKey: row.label, usedPercent: row.usedPercentage, resetsAt: row.resetsAt, lengthMins: row.lengthMins ?? null, capturedAt, stale: staleOf(cand, capturedAt) });
    }
    return { fiveHour, sevenDay, limits: limits.length > 0 ? limits : null, disagree, shown };
  }

  // One account as the principal sees it (plan 4.4): every source's health, the windows the sources read under the
  // 5-hour and weekly rows the status line owns, the windows a source names itself, the account's seat, and any two
  // sources that disagree about one window. All of it is computed here, never stored.
  #accountView(base: StoredUsageAccount, rows: readonly UsageSourceRow[], seat: SeatRecord | null, now: number): MeteredAccountUsage {
    const stateOf = (r: UsageSourceRow) => sourceState(r.body.health, now);
    const sources: SourceView[] = rows.map(r => {
      const state = stateOf(r);
      // A source that reads well says nothing about why it cannot; a hint is the last failure's, cleaned before it was stored.
      const reason = state === "available" || state === "missing" ? null : r.body.health.reason;
      return {
        source: r.source as UsageSource, node: r.node === "" ? null : r.node, state,
        since: unavailableSince(r.body.health, now), asOf: r.body.health.lastOkAt, reason,
        fix: reason === null ? null : fixForReason(reason),
        hint: state === "available" || state === "missing" ? null : r.body.hint,
      };
    });
    const { fiveHour, sevenDay, limits, disagree, shown } = this.#mergedWindows(base, rows, now, base.statusTimes);
    const seatView: SeatView | null = seat === null ? null
      : { state: seat.state, why: seat.why, since: seat.since, backAt: seat.backAt, owner: seat.owner, by: seat.by, fix: fixFor(seat.state, seat.why) };
    return {
      account: base.account, reportedAt: base.reportedAt, fiveHour, sevenDay, spend: base.spend,
      limits, onDemand: base.onDemand, profile: base.profile, sessions: base.sessions,
      sources, disagree, ...(seatView !== null ? { seat: seatView } : {}),
      [usageMeterMeasuredAt]: Math.max(...shown.map(window => window.capturedAt || -Infinity)),
    };
  }

  // A report from a session: its account from the call's header (none: the default account). Told to the feeds only
  // when what is shown changed, since status lines report after every turn of every session. Each report is also a
  // good read of the status-line source (plan 4.3 item 1), so its health shows beside the others'.
  report(body: UsageReportBody, accountHeader: string | null, actor: BoardActor): UsageResult {
    const account = (accountHeader ?? "").trim() || DEFAULT_ACCOUNT;
    if (!ACCOUNT_NAME.test(account)) return { ok: false, problem: "bad_account" };
    const now = this.#now();
    // S3 (plan 4.5 item 4): a lane's report writes the lane record its failures resolve from, replacing the record of
    // that (node, lane) — the lane may have moved to another account since its last report. A lane the fleet's list
    // places on no node writes none (PR #127, finding 4a): no node "" records are written any more, though resolution
    // still tolerates the ones stored before. The store keeps a start record of the last twelve hours against a report.
    const lane = actor.kind === "principal" ? null : actor.name;
    if (lane !== null && lane !== "") {
      const laneNodeOf = this.#laneNode(lane);
      // Fix round 2 on PR #127 (finding 1): the record carries the id of the token that reported it, so another token's
      // word for the same lane is a disagreement, never a silent replacement.
      if (laneNodeOf !== null) this.#store.saveLaneAccount(laneNodeOf, lane, account, now, "report", actor.kind === "principal" ? null : actor.token);
    }
    const current = this.#accounts.get(account);
    const report = reportFrom(body, account, actor, now);
    const next = applyReport(current ?? null, report, now);
    const statusTimes: NonNullable<StoredUsageAccount["statusTimes"]> = {};
    for (const key of ["fiveHour", "sevenDay", "spend", "limits"] as const) {
      if (next[key] === null) continue;
      const measured = now >= (current?.reportedAt ?? 0) && report[key] !== null;
      statusTimes[key] = measured ? now : (current?.statusTimes?.[key] ?? current?.reportedAt ?? now);
    }
    const stored = { ...next, statusTimes };
    this.#accounts.set(account, stored);
    this.#store.saveUsageAccount(stored);
    // The status line's health row is rewritten at most once a minute of the hub clock (PR #125, finding 5a): a lane
    // reports after every turn of every session, and the row says only when it last spoke.
    const row = this.#store.usageSource(account, "status-line", "");
    const lastOk = row?.body.health.lastOkAt ?? null;
    if (lastOk === null || now - lastOk >= STATUS_LINE_HEALTH_MS) {
      const health = okRead(row?.body.health ?? noHealth("status-line"), now, null);
      this.#store.saveUsageSource(account, "status-line", "", { health, reading: null, previous: null, hint: null });
    }
    // The thresholds (U12) watch the merged shown windows — the status line's own rows and whatever a reading source
    // shows of them — each with the capture time of the candidate that showed it (PR #125, finding 4b).
    const { statusTimes: _times, ...shown } = accountNow(next, now) as StoredUsageAccount;
    this.#thresholds(account, this.#mergedWindows(shown, this.#store.usageSourcesOf(account), now), now);
    this.#tellIfChanged();
    return { ok: true, account: shown };
  }

  // The pool's file can change with no report in sight (every lane quiet): what it changed is told the same way.
  refreshProfiles() { this.#tellIfChanged(); }

  // The fleet's usage tap (plan 4.5 item 4): a lane's start with an account writes its lane record; a limit failure
  // resolves to an account — the hook's own word, the lane's record, the session, the node's only one — and marks that
  // account's seat. A failure that resolves to nothing is kept as nothing (U9): no seat changes, and no account is
  // ever created by one.
  fromFleet(node: string, body: unknown): void {
    const parsed = UsageTapBody.safeParse(body);
    if (!parsed.success) return;
    const tap = parsed.data;
    if (tap.kind === "lane_account") {
      this.#store.saveLaneAccount(node, tap.lane, tap.account, tap.at, "start");
      return;
    }
    const kind = limitKindOfError(tap.error);
    if (kind === null) return;
    const now = this.#now();
    // A failure older than the skew is a node replaying its events after a reconnect (PR #127, finding 3a): not news,
    // no mark. A failure stamped ahead of the hub's clock is capped as a reading's stamp is.
    if (now - tap.at > STALE_FAILURE_MS) return;
    const at = Math.min(tap.at, now + CLOCK_SKEW_MS);
    // The fresh sessions of every account, as pruneSessions keeps them: a failure's session id resolves through them.
    const sessions = this.#freshSessions(now);
    const records: readonly LaneRecord[] = this.#store.laneAccounts();
    // The hook's own word is passed on only for an account this node is seen to run (PR #127, finding 1): a lane record
    // of this node names it, or a fresh session of it sits on a lane of this node. Either one means the hub knows the
    // account (a record or a session is how it learns one), so no separate "known" test is left to fail alone. Anything
    // else is dropped and resolution goes on without it: a failure naming an account nobody knows creates nothing, and
    // one node's word never marks another node's account.
    const hook = typeof tap.account === "string" && this.#seenOnNode(tap.account, node, records, sessions) ? tap.account : null;
    const resolved = resolveAccount({
      hookAccount: hook, node, lane: tap.lane, sessionId: tap.sessionId ?? null, now,
      records, sessions, laneNode: this.#laneNode,
    });
    // An unresolved hit is kept as nothing (U9): no seat changes. `by` is the lane's name, cleaned inside noteLimit.
    if (resolved.account === null) return;
    // A pool-owned seat in state "retired" or "logged-out" takes no further hits from a lane (finding 1): the pool's
    // word is final for that account, and no derived mark is made behind it.
    const pool = this.#store.usagePoolSeats().find(s => s.account === resolved.account)?.record ?? null;
    if (pool !== null && (pool.state === "retired" || pool.state === "logged-out")) return;
    this.noteLimit({ account: resolved.account, kind, backAt: null, by: tap.lane ?? "a lane", at });
  }

  #freshSessions(now: number): FreshSession[] {
    const sessions: FreshSession[] = [];
    for (const a of this.#accounts.values()) for (const s of pruneSessions(a.sessions, now)) sessions.push({ account: a.account, sessionId: s.sessionId, lane: s.lane });
    return sessions;
  }

  // Whether this node runs the account (PR #127, finding 1): a lane record of this node naming it, or a fresh session
  // of it whose lane the fleet's list places on this node.
  #seenOnNode(account: string, node: string, records: readonly LaneRecord[], sessions: readonly FreshSession[]): boolean {
    return records.some(r => r.node === node && r.account === account)
      || sessions.some(s => s.account === account && s.lane !== null && this.#laneNode(s.lane) === node);
  }

  // The pool's own word on a seat (U15): set by a token with the usage-pool scope, cleared by the same or by the
  // principal. One seat notice per change, one back notice per clear.
  poolSeat(a: { account: string; action: "set" | "cleared"; state?: SeatState; why?: SeatWhy | null; backAt: number | null; at: number | null; by: string }): { ok: true } | { ok: false; problem: "bad_account" | "bad_state" } {
    if (!ACCOUNT_NAME.test(a.account)) return { ok: false, problem: "bad_account" };
    if (a.action === "cleared") {
      const prev = this.#store.usagePoolSeats().find(s => s.account === a.account)?.record ?? null;
      if (prev === null) return { ok: true };
      this.#tx(() => {
        this.#store.deleteUsagePoolSeat(a.account);
        this.#note(a.account, "back", `pool|back|${prev.markedAt}`, seatClearedNoticeText(a.account, "the pool"));
      });
      this.#tellIfChanged();
      return { ok: true };
    }
    if (a.state === undefined) return { ok: false, problem: "bad_state" };
    // `by` is a reporter's untrusted display text, cleaned before it is stored, like every limit's.
    const by = cleanNote(a.by) ?? "a source";
    const at = a.at ?? this.#now();
    const record = poolSeatOf({ state: a.state, why: a.why ?? null, backAt: a.backAt, at, by });
    const prev = this.#store.usagePoolSeats().find(s => s.account === a.account)?.record ?? null;
    // One seat notice when the state or the why differs from what is already there; no seat yet is a change too.
    const changed = prev === null || prev.state !== record.state || prev.why !== record.why;
    this.#tx(() => {
      this.#store.saveUsagePoolSeat(a.account, record);
      if (changed) this.#note(a.account, "seat", `pool|${record.state}|${record.why}|${at}`, seatNoticeText(a.account, record));
    });
    this.#tellIfChanged();
    return { ok: true };
  }

  // The principal's own clear of a seat (U17): true when something was removed, with one back notice. Without an
  // owner, both the pool's and the derived one go.
  clearSeat(account: string, owner?: "pool" | "derived"): boolean {
    if (!ACCOUNT_NAME.test(account)) return false;
    const pool = owner === undefined || owner === "pool" ? this.#store.usagePoolSeats().find(s => s.account === account)?.record ?? null : null;
    const derived = owner === undefined || owner === "derived" ? this.#store.usageSeats().find(s => s.account === account)?.record ?? null : null;
    if (pool === null && derived === null) return false;
    const now = this.#now();
    this.#tx(() => {
      if (pool !== null) this.#store.deleteUsagePoolSeat(account);
      if (derived !== null) this.#store.deleteUsageSeat(account);
      this.#note(account, "back", `cleared|${now}`, seatClearedNoticeText(account, "the principal"));
    });
    this.#tellIfChanged();
    return true;
  }

  // A usage reading a source posts (plan 4.3, U14): the windows it can see now, or the one reason it cannot. The
  // account comes from the header, as with a status line's report; the body's own `source` says who read it.
  reading(body: UsageReadingsBody, accountHeader: string | null, actor: BoardActor): { ok: true } | { ok: false; problem: "bad_account" | "bad_reading" } {
    // A reading carries no session; who posted it is the source's own business, not the card's — except its lease:
    // a lease is the token's that took it (fix round 2026-10-24, finding 1), so another token's reading with that
    // lease id is unleased. It completes nothing and clears no mark.
    const tokenId = actor.kind === "principal" ? null : actor.token;
    const account = (accountHeader ?? "").trim() || DEFAULT_ACCOUNT;
    if (!ACCOUNT_NAME.test(account)) return { ok: false, problem: "bad_account" };
    if (body.source === "status-line") return { ok: false, problem: "bad_reading" };   // the status line has its own route
    const now = this.#now();
    const node = body.node ?? "";
    // A reading is stamped when its source took it: never later than the hub's clock plus the skew two machines may have.
    const capturedAt = Math.min(body.captured_at * 1000, now + CLOCK_SKEW_MS);
    const row = this.#store.usageSource(account, body.source, node);
    const prev: UsageSourceBody = row?.body ?? { health: noHealth(body.source), reading: null, previous: null, hint: null };
    // The ordering guard (PR #125, finding 2): a reading, good or bad, older than the newest stamp the source ever
    // gave is a late replay. It changes nothing — health, reading, watches, seats and notices all stand — and is answered ok.
    // For ordering alone the stamp is capped at the hub's own clock when it is RECEIVED, and stored that way (R3 on PR
    // #125): a source whose clock runs ahead is ordered as of the receipt, so it never locks out an honest reading that
    // arrives after it (clamping at each later compare would leave the future stamp equal to the hub's clock for ever).
    // What is stored as capturedAt, shown as asOf, keeps the freshness cap of the clock plus the skew.
    const orderingAt = Math.min(body.captured_at * 1000, now);
    const legacy = [prev.health.lastOkAt, prev.health.lastFailAt, prev.reading?.capturedAt ?? null]
      .filter((s): s is number => s !== null).map(s => Math.min(s, now));
    const prevOrdered = prev.orderedAt ?? (legacy.length > 0 ? Math.max(...legacy) : null);
    if (prevOrdered !== null && orderingAt < prevOrdered) return { ok: true };
    const orderedAt = Math.max(prevOrdered ?? orderingAt, orderingAt);
    if (body.failure != null) {
      // A failure keeps the last good reading and its memory; what it says of itself is cleaned before it is stored.
      const health = failedRead(prev.health, capturedAt, reasonOf(body.failure.reason), body.every_s);
      this.#store.saveUsageSource(account, body.source, node, { health, reading: prev.reading, previous: prev.previous, hint: cleanHint(body.failure.hint), orderedAt });
      this.#completeLease(body.lease_id, account, body.source, tokenId, { ok: false, retryAfterS: body.failure.retry_after_s ?? null });
      this.#tellIfChanged();
      return { ok: true };
    }
    // 300 minutes is the 5-hour window and 10080 the weekly one, whatever the source called them (plan 4.1) — but only
    // for a window nobody named explicitly (slice 6 review, finding 1): a reading that already carries `five_hour` or
    // `seven_day` under that id keeps those as the account's main windows, and another window of the same length (a
    // second limit's) keeps its own id and never replaces them. Of several unnamed windows of one length, the first
    // is the main one; the rest keep their ids.
    const explicit = new Set<string>();
    for (const w of body.windows ?? []) {
      const id = typeof w.id === "string" ? w.id.trim() : "";
      if (id === "five_hour" || id === "seven_day") explicit.add(id);
    }
    const windows = new Map<string, WindowReading>();
    for (const w of body.windows ?? []) {
      const id = typeof w.id === "string" ? w.id.trim() : "";
      const usedPercent = takePercent(w.used_percent);
      if (id === "" || id.length > 40 || usedPercent === null) continue;
      const lengthMins = cleanLength(w.length_mins);
      const byLength = lengthMins === 300 ? "five_hour" : lengthMins === 10080 ? "seven_day" : null;
      const canonical = byLength !== null && id !== byLength && !explicit.has(byLength) && !windows.has(byLength) ? byLength : id;
      windows.set(canonical, {
        id: canonical, usedPercent, lengthMins, rolling: w.rolling === true, note: cleanNote(w.note),
        resetsAt: typeof w.resets_at === "number" && Number.isFinite(w.resets_at) ? w.resets_at * 1000 : null,
      });
    }
    const list = [...windows.values()];
    if (list.length === 0) {
      // Nothing readable is a failure the principal sees, not silence (PR #125, finding 4a): the source cannot read
      // its screen, and the hub's own hint says so. The last good reading is kept, as any failure keeps it.
      const health = failedRead(prev.health, capturedAt, "unknown_screen", body.every_s);
      this.#store.saveUsageSource(account, body.source, node, { health, reading: prev.reading, previous: prev.previous, hint: UNREADABLE_HINT, orderedAt });
      this.#completeLease(body.lease_id, account, body.source, tokenId, { ok: false, retryAfterS: null });
      this.#tellIfChanged();
      return { ok: false, problem: "bad_reading" };
    }
    const health = okRead(prev.health, capturedAt, body.every_s);
    // `previous` is the sameAsPrevious rule's memory (plan 4.3 item 5): the reading before this one, and when it was
    // taken — the echo rule's line to draw against a status line's last word (PR #125, finding 1).
    const previous = prev.reading === null ? null : { capturedAt: prev.reading.capturedAt, windows: prev.reading.windows.map(w => ({ id: w.id, usedPercent: w.usedPercent, resetsAt: w.resetsAt })) };
    this.#store.saveUsageSource(account, body.source, node, { health, reading: { capturedAt, plan: body.plan ?? null, windows: list }, previous, hint: null, orderedAt });
    // S6 (plan 4.6, AT-36): the limit flags count only on a leased reading. A flag that says the account cannot use its
    // plan is a limit hit; flags that say all is well reach the FreshRead so they can end a derived mark (AT-34). The
    // free-string type is never shown and never stored beyond this boolean effect.
    const leased = this.#leaseBook.valid(body.lease_id, account, body.source, tokenId);
    const allowed = body.ordinary_usage_allowed === true && (body.rate_limit_reached_type ?? null) === null;
    this.#observe(account, list, capturedAt, body.source, body.plan ?? null, body.lease_id, tokenId, body.identity ?? null, leased && allowed);
    if (leased && (body.ordinary_usage_allowed === false || (body.rate_limit_reached_type ?? null) !== null)) {
      // The soonest reset of a window at or above 100%, else no word on when it is back.
      const back = list.filter(w => w.usedPercent !== null && w.usedPercent >= 100 && w.resetsAt !== null).map(w => w.resetsAt as number);
      this.noteLimit({ account, kind: "usage_limit", backAt: back.length > 0 ? Math.min(...back) : null, by: "the usage reading", at: capturedAt });
    }
    this.#thresholds(account, this.#mergedWindows(this.#baseOf(account, now), this.#store.usageSourcesOf(account), now), now);
    this.#completeLease(body.lease_id, account, body.source, tokenId, { ok: true, capturedAt });
    this.#tellIfChanged();
    return { ok: true };
  }

  // An account's own state for a merged pass outside view(): the status line's last word, or the skeleton of an
  // account only sources speak of.
  #baseOf(account: string, now: number): AccountUsage {
    const own = this.#accounts.get(account);
    return own !== undefined ? accountNow(own, now) : this.#skeleton(account, this.#store.usageSourcesOf(account));
  }

  // S5 (plan 4.4): a reading or failure that carried a valid lease ends it — the cache or the shared cooldown it
  // sets is what the next grant asks. An invalid or absent id ends nothing; the lease then lapses on its own.
  #completeLease(leaseId: unknown, account: string, source: UsageSource, tokenId: string | null, outcome: { ok: true; capturedAt: number } | { ok: false; retryAfterS: number | null }): void {
    if (this.#leaseBook.valid(leaseId, account, source, tokenId)) this.#leaseBook.complete(leaseId as string, outcome);
  }

  // What one good reading changes: the plan watch, the cycle books, and a seat mark it may end or drop. The
  // thresholds no longer run here: they watch the merged shown windows, after the reading is stored (finding 4b).
  // S6 (plan 4.6): the reading's own identity digest feeds the plan watch (a changed identity is an account change),
  // and `flagsAllowed` — true only on a leased reading whose flags say all is well — reaches the FreshRead so the flag
  // path of clearsMark can end a derived mark.
  #observe(account: string, windows: readonly WindowReading[], capturedAt: number, source: UsageSource, plan: string | null, leaseId: unknown, tokenId: string | null, identity: string | null, flagsAllowed: boolean): void {
    const watches = this.#watchMap(account);
    // The plan watch (plan 4.2): a difference is held, and told only once a later reading agrees with it. It sees
    // leased readings only (slice 6 re-check): the readings route is open to any agent token, so an unleased reading
    // must neither tell a change, nor drop a derived mark, nor move the baseline a leased reading is compared with.
    const leased = this.#leaseBook.valid(leaseId, account, source, tokenId);
    if (leased) {
      const planWatch = (watches.get(`plan|${source}`) as PlanWatch | undefined) ?? noPlanWatch;
      // A reading that names no plan carries the confirmed one forward: the baseline must not fall to "no plan" and
      // take the period family (and its titles) with it until a later reading names it again.
      const fact: PlanFact = {
        plan: plan ?? planWatch.baseline?.plan ?? null, identity,
        windows: windows.map(w => ({ id: w.id, lengthMins: w.lengthMins, usedPercent: w.usedPercent, resetsAt: w.resetsAt, rolling: w.rolling })),
        // Only the headless usage report lists the account's whole window set, so only a window missing from it is really gone.
        ...(source === "claude-usage" ? { complete: true } : {}),
      };
      const seen = watchPlan(planWatch, fact, capturedAt);
      this.#tx(() => {
        if (seen.watch !== planWatch) this.#store.saveUsageWatch(account, "plan", source, seen.watch);
        for (const c of seen.told) this.#note(account, "plan", `${changeSignature(c)}|${capturedAt}`, planNoticeText(account, c));
      });
      // A plan or account change the plan watch tells drops the seat the old plan's limit marked (PR #125, finding 3a):
      // a mark from a plan that is gone no longer applies. A pool-owned seat is the pool's, never a reading's, and a
      // mark made after the telling reading was taken stands (PR #125 fix round 2, finding 1a): the change was already
      // observed when the mark landed, so it cannot be what the mark was made under.
      if (seen.told.some(c => c.kind === "name" || c.kind === "account")) {
        const marked = this.#store.usageSeat(account)?.record ?? null;
        if (marked !== null && marked.owner === "derived" && marked.markedAt <= capturedAt) {
          this.#tx(() => {
            this.#store.deleteUsageSeat(account);
            this.#note(account, "back", `reset|${capturedAt}`, seatResetNoticeText(account));
          });
        }
      }
    }
    for (const w of windows) {
      const bookPrev = (watches.get(`cycle|${w.id}`) as CycleBook | undefined) ?? noCycleBook;
      const book = observeCycle(bookPrev, w.resetsAt, capturedAt);
      if (book !== bookPrev) this.#store.saveUsageWatch(account, "cycle", w.id, book);
    }
    // A fresh leased reading of a new cycle is the one thing that ends a seat mark (plan 4.5, U13).
    const seat = this.#store.usageSeat(account)?.record ?? null;
    if (seat !== null) {
      const read: FreshRead = { capturedAt, leased: this.#leaseBook.valid(leaseId, account, source, tokenId), windows: windows.map(w => ({ id: w.id, usedPercent: w.usedPercent, resetsAt: w.resetsAt, lengthMins: w.lengthMins })), ...(flagsAllowed ? { ordinaryUsageAllowed: true, rateLimitReachedType: null } : {}) };
      if (clearSeat(seat, read).cleared) {
        this.#tx(() => {
          this.#store.deleteUsageSeat(account);
          this.#note(account, "back", `back|${seat.markedAt}`, backNoticeText(account, "a fresh reading"));
        });
      }
    }
  }

  // A seat's limit hit as any source reports it (plan 4.5, U9): one seat record per account, one notice per change.
  // `fix` and `hint` are ignored — the Fix shown always comes from the domain's closed list — and `by` is untrusted
  // display text, cleaned before it is stored (PR #125, finding 3b): nothing an agent token wrote is ever shown raw.
  noteLimit(l: { account: string | null; kind: LimitKind; backAt: number | null; by: string; at: number | null; fix?: unknown; hint?: unknown }): { ok: true; resolved: boolean } | { ok: false; problem: "bad_account" } {
    void l.fix; void l.hint;
    const account = l.account === null ? null : l.account.trim();
    if (account === null || account === "") return { ok: true, resolved: false };
    if (!ACCOUNT_NAME.test(account)) return { ok: false, problem: "bad_account" };
    if (l.kind === "unknown") return { ok: true, resolved: true };      // the account is known, the kind is not: no seat changes (U9)
    const now = this.#now();
    const by = cleanNote(l.by) ?? "a source";       // control characters, links and addresses gone, 40 characters
    // The cycle the hit limited, if any reading of the account names one: the 5-hour window with a reset, else the
    // fullest window shown. One account's view, from its own rows alone (PR #125 fix round 2, finding 3c) — not the
    // whole board's, which nobody asked for here.
    const a = this.#accountView(this.#baseOf(account, now), this.#store.usageSourcesOf(account), this.#store.usageSeat(account)?.record ?? null, now);
    const cycle = this.#cycleOf(a);
    const prev = this.#store.usageSeat(account)?.record ?? null;
    const r = applyLimit(prev, { kind: l.kind, at: l.at ?? now, backAt: l.backAt, by, cycle });
    this.#tx(() => {
      if (r.seat !== null && r.seat !== prev) this.#store.saveUsageSeat(account, r.seat);
      if (r.changed && r.seat !== null)
        this.#note(account, "seat", `${r.seat.state}|${r.seat.why}|${r.seat.markedAt}`, seatNoticeText(account, r.seat));
    });
    this.#tellIfChanged();
    return { ok: true, resolved: true };
  }

  // The window a limit hit limited (plan 4.5; re-check R3): the window that reads 100%, the one that holds the account
  // back for longest when several do (the latest reset), else the fullest window the account shows. A full weekly window
  // beside a low 5-hour one is therefore the weekly one, and its reset is the mark's clock. No reading at all: no cycle,
  // so the mark keeps only its own back time.
  #cycleOf(a: AccountUsage | null): LimitHit["cycle"] {
    if (a === null) return null;
    const all: { id: string; usedPercentage: number; resetsAt: number | null }[] = [];
    if (a.fiveHour !== null) all.push({ id: "five_hour", ...a.fiveHour });
    if (a.sevenDay !== null) all.push({ id: "seven_day", ...a.sevenDay });
    for (const w of a.limits ?? []) all.push({ id: w.label, usedPercentage: w.usedPercentage, resetsAt: w.resetsAt });
    if (all.length === 0) return null;
    const full = all.filter(w => w.usedPercentage >= 100);
    const pool = full.length > 0 ? full : all;
    let best = pool[0]!;
    for (const w of pool) {
      const better = full.length > 0 ? (w.resetsAt ?? 0) > (best.resetsAt ?? 0) : w.usedPercentage > best.usedPercentage;
      if (better) best = w;
    }
    return { windowId: best.id, resetsAt: best.resetsAt };
  }

  // The principal's own forget of a source (AT-23): without a source, the whole account is gone. No tombstone — a
  // later post is a first reading, so the watches go with the last of the account's sources. True when something was
  // removed.
  forget(account: string, source?: UsageSource, node?: string | null): boolean {
    if (!ACCOUNT_NAME.test(account)) return false;
    const rows = this.#store.usageSourcesOf(account);
    if (source === undefined) {
      const had = rows.length > 0 || this.#accounts.has(account) || this.#store.usageSeat(account) !== null || this.#store.usagePoolSeats().some(s => s.account === account)
        || this.#store.laneAccounts().some(r => r.account === account);
      this.#store.deleteUsageSources(account);
      this.#store.deleteUsageWatches(account);
      this.#store.deleteUsageSeat(account);
      this.#store.deleteUsagePoolSeat(account);
      this.#store.deleteUsageAccount(account);
      // The account's lane records go with it (fix round 2 on PR #127, finding 4): a later failure of one of its lanes
      // resolves nothing until a start or a report names the account again.
      this.#store.deleteLaneAccountsOf(account);
      this.#accounts.delete(account);
      if (had) this.#tellIfChanged();
      return had;
    }
    // No node named: every node of that source. A node of null is the unnamed row (stored "") and nothing else: the view
    // says null for a source nobody named a node for, and the principal's second tap names exactly that row.
    const any = node === undefined;
    const want = node ?? "";
    const existed = rows.some(r => r.source === source && (any || r.node === want));
    this.#store.deleteUsageSources(account, source, any ? undefined : want);
    if (this.#store.usageSourcesOf(account).length === 0) this.#store.deleteUsageWatches(account);
    if (existed) this.#tellIfChanged();
    return existed;
  }

  // The silence and forgetting pass (AT-24): every 60 s from main.ts. A source silent for two weeks is forgotten,
  // with one notice; an account with no sources, no seat and nothing said for two weeks goes too; and a derived out
  // mark past its back time by six hours expires, with one notice (PR #127, finding 3b).
  sweep(): void {
    const now = this.#now();
    this.#store.pruneUsageNotices(NOTICE_KEEP_ROWS, NOTICE_KEEP_MS, now);      // retention (PR #125, finding 5c)
    const byAccount = new Map<string, UsageSourceRow[]>();
    for (const r of this.#store.usageSources()) {
      const mine = byAccount.get(r.account) ?? [];
      mine.push(r);
      byAccount.set(r.account, mine);
    }
    for (const [account, rows] of byAccount) {
      const gone = new Set<string>();
      for (const r of rows) if (shouldForget(r.body.health, now)) {
        this.#store.deleteUsageSources(account, r.source as UsageSource, r.node);
        gone.add(r.source);
      }
      for (const source of gone) this.#tx(() => this.#note(account, "forgotten", `${source}|${now}`, forgottenNoticeText(account, source as UsageSource)));
      if (gone.size > 0 && !this.#store.usageSources().some(r => r.account === account)) this.#store.deleteUsageWatches(account);
    }
    const remaining = new Set(this.#store.usageSources().map(r => r.account));
    const seated = new Set(this.#store.usageSeats().map(s => s.account));
    for (const a of [...this.#accounts.values()]) {
      if (remaining.has(a.account) || seated.has(a.account)) continue;
      if (now - a.reportedAt < FORGET_MS) continue;
      if (a.sessions.some(s => now - s.at < SESSION_FRESH_MS)) continue;
      this.#store.deleteUsageAccount(a.account);
      this.#store.deleteUsageWatches(a.account);
      // The pool's seat goes with the whole account (U15): the pool sets it again if its word still stands.
      this.#store.deleteUsagePoolSeat(a.account);
      this.#accounts.delete(a.account);
      this.#tx(() => this.#note(a.account, "forgotten", `|${now}`, forgottenNoticeText(a.account, null)));
    }
    // A derived out mark whose back time passed more than six hours ago, with no newer limit post to push it out
    // (applyLimit extends backAt), is dropped with one notice (PR #127, finding 3b). The pool's seats are kept
    // elsewhere and never expire by time; neither does a retired or logged-out derived one.
    for (const s of this.#store.usageSeats()) {
      if (!markExpired(s.record, now)) continue;
      this.#tx(() => {
        this.#store.deleteUsageSeat(s.account);
        this.#note(s.account, "back", `expired|${s.record.markedAt}`, seatExpiredNoticeText(s.account));
      });
    }
    this.#tellIfChanged();
  }

  // Every merged shown window of one account fed to its threshold watch (PR #125, finding 4b). The cycle book of the
  // window's own id titles the notice, as the readings that observed the cycle left it.
  #thresholds(account: string, m: MergedView, now: number): void {
    const watches = this.#watchMap(account);
    // S7 (plan 4.1 item 3): the plan's family titles the notice the same way it titles the row the principal sees.
    const plan = this.#planNameOf(account);
    for (const w of m.shown) {
      const book = (watches.get(`cycle|${w.cycleKey}`) as CycleBook | undefined) ?? noCycleBook;
      this.#threshold(account, w.key, w.usedPercent, w.resetsAt, w.lengthMins, watches, now, book, w.capturedAt, plan);
    }
  }

  // One window's threshold watch (U12): told once per crossing, after two readings at or above the line. The watch
  // stores the capture time of the shown candidate it last counted (PR #125, finding 4b): a value whose time is not
  // later than that is a retried duplicate post or a stale echo, and counts nothing. A body stored in the old shape
  // (the watch alone) reads as time 0, so every fresh reading counts.
  #threshold(account: string, key: string, usedPercent: number | null, resetsAt: number | null, lengthMins: number | null, watches: Map<string, unknown>, now: number, book: CycleBook = noCycleBook, at: number = 0, plan: string | null = null): void {
    const storedRaw = watches.get(`threshold|${key}`);
    const held = storedRaw != null && typeof storedRaw === "object" && "watch" in storedRaw
      ? { watch: (storedRaw as { watch: ThresholdWatch }).watch ?? noThresholdWatch, at: typeof (storedRaw as { at?: unknown }).at === "number" ? (storedRaw as { at?: unknown }).at as number : 0 }
      : { watch: (storedRaw as ThresholdWatch | undefined) ?? noThresholdWatch, at: 0 };
    if (at <= held.at) return;
    const r = watchThreshold(held.watch, usedPercent, resetsAt);
    const body = { watch: r.watch, at };
    this.#tx(() => {
      this.#store.saveUsageWatch(account, "threshold", key, body);
      if (r.told !== null) {
        const title = windowTitle(cadenceOf({ lengthMins, ...cadenceInput(book), family: planFamilyOf(plan) }), resetsAt, now);
        this.#note(account, "threshold", `threshold|${key}|${r.told}|${now}`, thresholdNoticeText(account, title, r.told));
      }
    });
    watches.set(`threshold|${key}`, body);
  }

  #watchMap(account: string): Map<string, unknown> {
    return new Map(this.#store.usageWatches(account).map(w => [`${w.kind}|${w.key}`, w.body]));
  }

  // One transaction of the usage store (S4): what it wrote is only a fact once it committed, so the notices it newly
  // wrote are told after it — and never when it rolled back, since their rows went with it.
  #tx<T>(fn: () => T): T {
    const mark = this.#told.length;
    try {
      const r = this.#store.atomically(fn);
      for (const kind of this.#told.splice(mark)) this.#onNotice?.(kind);
      return r;
    } catch (e) {
      this.#told.length = mark;
      throw e;
    }
  }

  // The notices the hub itself writes (plan 4.4): the signature is the once-only key, so the same event told twice —
  // across a restart too — tells nobody. Every word of one comes from the domain, never from an agent token.
  #note(account: string, kind: NoticeKind, signature: string, text: string): void {
    const inserted = this.#store.saveUsageNotice({ id: `${account}|${kind}|${signature}`, kind, account, at: this.#now(), text }, signature);
    // S4: told once per notice newly inserted (a repeat the store ignored tells nobody), once the write's transaction
    // commits (#tx), and never for "forgotten" — forgetting is housekeeping, not news.
    if (inserted && kind !== "forgotten") this.#told.push(kind);
  }

  #tellIfChanged() {
    // No feed is open: nothing to tell and no view to rebuild (PR #125, finding 5b) — a hub nobody watches keeps its
    // clock for view().
    if (this.#listeners.size === 0) return;
    const v = this.view();
    // What is shown, minus how long ago it was said: a newer timestamp alone never tells anybody anything.
    const shown = JSON.stringify({
      notices: v.notices.map(n => n.id),
      accounts: v.accounts.map(a => ({
        ...a, reportedAt: 0,
        sources: (a.sources ?? []).map(s => ({ ...s, asOf: null })),
        sessions: a.sessions.map(s => ({ ...s, at: 0 })),
      })),
    });
    if (shown !== this.#lastTold) { this.#lastTold = shown; for (const l of this.#listeners) l(v); }
  }
}
