// Which login a new lane on a node would get. The accounts view marks that login, and lane filing uses the same order.
import type { AccountItem, Meter } from "@morndo/cockpit-api";

const HOUR_MS = 60 * 60_000;
const FIVE = "5 hours";
const WEEK = "Week";
// Room is both windows under the line: the 5-hour window under 90 percent and the week under 95.
const FIVE_UNDER = 90;
const WEEK_UNDER = 95;

type Rank = { band: number; left: number; hours: number; reset: number; name: string };

const percent = (used: number) => Math.round(used * 100);

function windowOf(meters: readonly Meter[], what: string): Meter | undefined {
  return meters.find(meter => meter.what === what);
}

function instant(iso: string | null | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

// Room first, then no reading yet, then a reading that is outside the line. Pressure is the week's room left,
// in percent, per hour until that reset. The same ratio stays equal without dividing.
function rankOf(account: AccountItem, now: number): Rank {
  const five = windowOf(account.meters, FIVE);
  const week = windowOf(account.meters, WEEK);
  const weekAt = instant(week?.resetsAt);
  const hours = weekAt === Number.POSITIVE_INFINITY ? 0 : (weekAt - now) / HOUR_MS;
  const left = week ? 100 - percent(week.used) : 0;
  const known = five !== undefined || week !== undefined;
  const room = five !== undefined && week !== undefined && percent(five.used) < FIVE_UNDER && percent(week.used) < WEEK_UNDER;
  return { band: room ? 0 : known ? 2 : 1, left, hours, reset: instant(five?.resetsAt), name: account.name };
}

function byPressure(a: Rank, b: Rank): number {
  if (!(a.hours > 0) && !(b.hours > 0)) return 0;
  if (!(a.hours > 0)) return 1;
  if (!(b.hours > 0)) return -1;
  return b.left * a.hours - a.left * b.hours;
}

/** The login on `node` a new lane would get, or null when none there can work. */
export function nextLaneAccount(accounts: readonly AccountItem[], node: string, now: number): string | null {
  const ranked = accounts
    .filter(account => account.node === node && account.kind === "claude" && account.state === "signedIn")
    .map(account => rankOf(account, now));
  ranked.sort((a, b) => a.band - b.band || byPressure(a, b) || a.reset - b.reset || a.name.localeCompare(b.name));
  return ranked[0]?.name ?? null;
}

/** The Usage note for that login. A note the account already has stays after it. */
export function nextLaneNote(node: string, note: string | null): string {
  const line = `Next for new lanes on ${node}`;
  return note ? `${line} ${note}` : line;
}
