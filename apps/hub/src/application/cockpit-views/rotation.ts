// Which login a new lane on a node would get. The accounts view marks that login, and lane filing uses the same order.
import type { AccountItem, Meter } from "@morndo/cockpit-api";
import { SESSION_ACCOUNT } from "@morndo/protocol";

const HOUR_MS = 60 * 60_000;
const FIVE_MS = 5 * HOUR_MS;
const WEEK_MS = 7 * 24 * HOUR_MS;
const FIVE = "5 hours";
const WEEK = "Week";
// Room is both windows under the line: the 5-hour window under 90 percent and the week under 95.
const FIVE_UNDER = 90;
const WEEK_UNDER = 95;
// The login in the CLI's own folder is the person's: they sign it in and out as they like. A new lane takes it only on a node
// where no other login is signed in.
const PERSONAL = "main";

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

// A window whose reset has passed is fresh: 0 percent used, until a new reading, and it resets again one window on.
function opened(meter: Meter | undefined, length: number, now: number): { used: number; reset: number } | undefined {
  if (!meter) return undefined;
  const at = instant(meter.resetsAt);
  if (at === Number.POSITIVE_INFINITY || at > now) return { used: percent(meter.used), reset: at };
  const steps = Math.floor((now - at) / length) + 1;
  return { used: 0, reset: at + steps * length };
}

// Room first: both windows under the line. A login whose week is not known ranks with those that have no reading. Both
// windows known and not under the line rank last. Pressure is the week's room left, in percent, per hour until that reset.
// The same ratio stays equal without dividing.
function rankOf(account: AccountItem, now: number): Rank {
  const week = opened(windowOf(account.meters, WEEK), WEEK_MS, now);
  // A 5-hour window that is not running is not reported, so beside a known week it is a fresh one.
  const five = opened(windowOf(account.meters, FIVE), FIVE_MS, now) ?? (week && { used: 0, reset: Number.POSITIVE_INFINITY });
  const both = five !== undefined && week !== undefined;
  const room = five !== undefined && week !== undefined && five.used < FIVE_UNDER && week.used < WEEK_UNDER;
  const weekAt = week?.reset ?? Number.POSITIVE_INFINITY;
  const hours = weekAt === Number.POSITIVE_INFINITY ? 0 : (weekAt - now) / HOUR_MS;
  const left = week ? 100 - week.used : 0;
  return { band: room ? 0 : both ? 2 : 1, left, hours, reset: five?.reset ?? Number.POSITIVE_INFINITY, name: account.name };
}

function byPressure(a: Rank, b: Rank): number {
  if (!(a.hours > 0) && !(b.hours > 0)) return 0;
  if (!(a.hours > 0)) return 1;
  if (!(b.hours > 0)) return -1;
  return b.left * a.hours - a.left * b.hours;
}

// When a login at its limit works again: once the last of its full windows has reset, which may be past while the login is still
// marked. A limit that no window shows has no end that is known.
function limitEnds(account: AccountItem): number {
  const full = account.meters.filter(meter => meter.used >= 1).map(meter => instant(meter.resetsAt));
  return full.length === 0 ? Number.POSITIVE_INFINITY : Math.max(...full);
}

const order = (a: number, b: number): number => a === b ? 0 : a - b;

/** The login on `node` a new lane would get, or null when none there is signed in. */
export function nextLaneAccount(accounts: readonly AccountItem[], node: string, now: number): string | null {
  const signedIn = accounts.filter(account => account.node === node && account.kind === "claude"
    && (account.state === "signedIn" || account.state === "limit") && SESSION_ACCOUNT.test(account.name));
  const others = signedIn.filter(account => account.name !== PERSONAL);
  const pool = others.length > 0 ? others : signedIn;
  const [best] = pool.filter(account => account.state === "signedIn").map(account => rankOf(account, now))
    .sort((a, b) => a.band - b.band || byPressure(a, b) || order(a.reset, b.reset) || a.name.localeCompare(b.name));
  if (best) return best.name;
  // Every one is at its limit. A lane waits least on the one whose limit ends first.
  const [soonest] = pool.map(account => ({ name: account.name, ends: limitEnds(account) }))
    .sort((a, b) => order(a.ends, b.ends) || a.name.localeCompare(b.name));
  return soonest?.name ?? null;
}

/** The Usage note for that login. A note the account already has stays after it. */
export function nextLaneNote(node: string, note: string | null): string {
  const line = `Next for new lanes on ${node}`;
  return note ? `${line} ${note}` : line;
}
