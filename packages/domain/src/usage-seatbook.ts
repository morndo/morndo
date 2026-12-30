// One seat state per account, whatever reported the limit (plan 4.5, U9): a limit hit from any source lands on the
// same record, the worse state always wins, and a fresh leased reading of a new cycle clears an "out" mark. The
// record says who derived it ("derived": the hub, from readings; "pool": the accounts pool set it by hand) and who
// reported the hit. A mark's back time is clamped between one minute and a week from the hit.
import type { SeatState } from "./pool.ts";
import { clearsMark, worseSeatState, type FreshRead, type SeatWhy } from "./usage-seat.ts";

export type LimitKind = "usage_limit" | "refused" | "signed_out" | "billing" | "unknown";
export type SeatRecord = {
  state: SeatState; why: SeatWhy | null; since: number; markedAt: number; backAt: number | null;
  cycleReset: number | null; windowId: string | null; owner: "derived" | "pool"; by: string;
  backAtEstimated?: boolean; lastHitAt?: number;
};
export type LimitHit = { kind: LimitKind; at: number; backAt: number | null; by: string; cycle: { windowId: string; resetsAt: number | null } | null };
export const DEFAULT_MARK_MS = 60 * 60_000;
export const MIN_MARK_MS = 60_000;
export const MAX_MARK_MS = 168 * 3_600_000;
// Fix round on PR #127, finding 3b: a derived out mark whose back time passed, with no newer hit to push it out, is
// dropped after six hours. A pool seat never expires, and neither does a retired or logged-out derived one: only an
// out mark carries a back time that can pass.
export const MARK_EXPIRY_MS = 6 * 3_600_000;

export function isBackTimeEstimated(seat: SeatRecord): boolean {
  // Old derived records did not distinguish an explicit one-hour estimate from the default.
  return seat.owner === "derived" && (seat.backAtEstimated ?? seat.backAt === seat.markedAt + DEFAULT_MARK_MS);
}

export function applyLimit(prev: SeatRecord | null, hit: LimitHit): { seat: SeatRecord | null; changed: boolean } {
  if (hit.kind === "unknown") return { seat: prev, changed: false };
  let next: SeatRecord;
  if (hit.kind === "usage_limit") {
    // The back time the reporter named, clamped to between a minute and a week from the hit; an unnamed one is an hour.
    const backAt = Math.min(Math.max(hit.backAt ?? hit.at + DEFAULT_MARK_MS, hit.at + MIN_MARK_MS), hit.at + MAX_MARK_MS);
    next = { state: "out", why: "usage_limit", since: hit.at, markedAt: hit.at, backAt, backAtEstimated: hit.backAt === null, cycleReset: hit.cycle?.resetsAt ?? null, windowId: hit.cycle?.windowId ?? null, owner: "derived", by: hit.by };
  } else if (hit.kind === "refused") {
    next = { state: "retired", why: "refused", since: hit.at, markedAt: hit.at, backAt: null, cycleReset: null, windowId: null, owner: "derived", by: hit.by };
  } else if (hit.kind === "signed_out") {
    next = { state: "logged-out", why: "signed_out", since: hit.at, markedAt: hit.at, backAt: null, cycleReset: null, windowId: null, owner: "derived", by: hit.by };
  } else {
    next = { state: "retired", why: "billing", since: hit.at, markedAt: hit.at, backAt: null, cycleReset: null, windowId: null, owner: "derived", by: hit.by };
  }
  if (prev !== null) {
    // The worse state always wins, whatever reported the new hit.
    if (worseSeatState(prev.state, next.state) === prev.state && prev.state !== next.state) return { seat: prev, changed: false };
    if (prev.state === next.state && prev.why === next.why) {
      // Repeated hits keep the seat and its cycle. Track the newest hit for the lane's usage view.
      const backAt = prev.backAt !== null && next.backAt !== null ? Math.max(prev.backAt, next.backAt) : prev.backAt ?? next.backAt;
      if (next.state !== "out") return { seat: { ...prev, backAt }, changed: false };
      // A reported time takes precedence when it equals the estimated time.
      const backAtEstimated = (prev.backAt !== backAt || isBackTimeEstimated(prev))
        && (next.backAt !== backAt || isBackTimeEstimated(next));
      const lastHitAt = Math.max(prev.lastHitAt ?? prev.markedAt, hit.at);
      return { seat: { ...prev, backAt, backAtEstimated, lastHitAt }, changed: false };
    }
  }
  return { seat: next, changed: true };
}

// The pool-owned seat (U15, U17): what the accounts pool set by hand. The pool's own record, never a reading's to end.
export function poolSeat(hit: { state: SeatState; why: SeatWhy | null; backAt: number | null; at: number; by: string }): SeatRecord {
  return { state: hit.state, why: hit.why, since: hit.at, markedAt: hit.at, backAt: hit.backAt, cycleReset: null, windowId: null, owner: "pool", by: hit.by };
}

// The seat the principal is shown (U17): the worse of the pool's and the hub's derived one by worseSeatState; on an
// equal state, the pool's. Either null: the other; both null: null.
export function shownSeat(pool: SeatRecord | null, derived: SeatRecord | null): SeatRecord | null {
  if (pool === null) return derived;
  if (derived === null) return pool;
  return worseSeatState(pool.state, derived.state) === derived.state && pool.state !== derived.state ? derived : pool;
}

// True only for a derived seat in state "out" whose own clock passed more than MARK_EXPIRY_MS ago (PR #127, finding
// 3b): the later of its back time and the cycle's own reset (fix round 2, finding 2) — the cycle the limit hit is the
// clock, so a weekly window that resets days after the default one-hour back time is not shown as fine while it still
// reads 100%. The sweep drops such a mark with one notice. Everything else — a pool seat, a retired or logged-out
// derived seat, an out mark with no back time, one whose clock is not past the six hours — stays.
export function markExpired(seat: SeatRecord, now: number): boolean {
  if (seat.owner !== "derived" || seat.state !== "out" || seat.backAt === null) return false;
  const clock = Math.max(seat.backAt, seat.cycleReset ?? seat.backAt);
  return now - clock > MARK_EXPIRY_MS;
}

export function clearSeat(prev: SeatRecord, read: FreshRead): { seat: SeatRecord | null; cleared: boolean } {
  // A seat the pool set by hand is the pool's to end, never a reading's.
  if (prev.owner === "pool") return { seat: prev, cleared: false };
  if (prev.state === "out") {
    const cleared = clearsMark({ markedAt: prev.markedAt, backAt: prev.backAt ?? prev.markedAt, cycleReset: prev.cycleReset, windowId: prev.windowId }, read);
    return cleared ? { seat: null, cleared: true } : { seat: prev, cleared: false };
  }
  if (prev.state === "logged-out" || (prev.state === "retired" && (prev.why === "refused" || prev.why === "plan_ended"))) {
    // A sign-in that works again, seen by a leased read taken after the seat went: the account is back.
    const cleared = read.leased && read.capturedAt > prev.since && read.windows.some(w => w.usedPercent !== null);
    return cleared ? { seat: null, cleared: true } : { seat: prev, cleared: false };
  }
  return { seat: prev, cleared: false };
}
