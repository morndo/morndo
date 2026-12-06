import type { AccountItem, AccountKind, AccountsView, Meter, UsageAccount, UsageView } from "@morndo/cockpit-api";
import type { AccountUsage, LaneRecord, UsageWindow } from "@morndo/domain";
import type { AccountsView as NodeAccounts } from "@morndo/protocol";
import { targetKey } from "@morndo/domain";
import { stamp } from "./common.ts";

const KINDS: readonly AccountKind[] = ["claude", "codex", "cursor", "mistral", "apiKey"];
const PROVIDERS = { claude: "Anthropic", cursor: "Cursor" } as const;
const accountKey = (node: string, name: string) => `${node}/${name}`;

type LiveLane = { node: string; name: string; engine: string | undefined };

function meter(what: string, window: UsageWindow): Meter {
  return {
    what, used: window.usedPercentage / 100, resetsAt: window.resetsAt === null ? null : stamp(window.resetsAt),
    cap: null, spend: null, count: null, note: null,
  };
}

export function accountViews(input: {
  now: number;
  nodes: readonly NodeAccounts[];
  usage: readonly AccountUsage[];
  laneRecords: readonly LaneRecord[];
  lanes: readonly LiveLane[];
}): { accounts: AccountsView; usage: UsageView } {
  const usageByName = new Map(input.usage.map(usage => [usage.account, usage]));
  const logins = new Map<string, AccountItem[]>();
  const groups = new Map<string, AccountItem[]>();
  const atLimit = new Set<string>();
  const accounts: AccountItem[] = [];

  for (const { node, runtime, accounts: rows } of input.nodes) {
    for (const row of rows) {
      const usage = usageByName.get(row.name);
      const meters: Meter[] = [];
      if (usage?.fiveHour) meters.push(meter("5 hours", usage.fiveHour));
      if (usage?.sevenDay) meters.push(meter("Week", usage.sevenDay));
      for (const window of usage?.limits ?? []) meters.push(meter(window.label, window));
      const limited = usage?.seat?.state === "out" || meters.some(meter => meter.used >= 1);
      const id = targetKey({ node, runtime, account: row.name });
      if (limited) atLimit.add(id);

      // Pool metadata is keyed by name too. The node's email identifies which login it describes.
      const profile = usage?.profile;
      const matchingProfile = row.email && profile?.email && row.email.toLowerCase() !== profile.email.toLowerCase() ? null : profile;
      const account: AccountItem = {
        id, node, kind: runtime, provider: PROVIDERS[runtime], name: row.name,
        email: row.email ?? matchingProfile?.email ?? null,
        org: matchingProfile?.org ?? null,
        plan: row.plan ?? matchingProfile?.plan ?? null,
        state: row.retired ? "retired" : row.signedIn !== "ok" ? "signedOut" : limited ? "limit" : "signedIn",
        meters, lanes: 0, sameAs: [],
      };
      accounts.push(account);
      const key = accountKey(node, row.name);
      const matches = logins.get(key) ?? [];
      matches.push(account);
      logins.set(key, matches);
      if (account.email && account.org) {
        const key = `${account.email.toLowerCase()}\0${account.org}`;
        const same = groups.get(key) ?? [];
        same.push(account);
        groups.set(key, same);
      }
    }
  }

  const lanes = new Map(input.lanes.map(lane => [accountKey(lane.node, lane.name), lane]));
  for (const record of input.laneRecords) {
    const lane = lanes.get(accountKey(record.node, record.lane));
    const matches = logins.get(accountKey(record.node, record.account));
    if (!lane || !matches || (record.conflictUntil ?? 0) > input.now) continue;
    // A name shared by two runtimes only identifies a login when the lane's engine is known.
    const account = KINDS.some(kind => kind === lane.engine) ? matches.find(login => login.kind === lane.engine)
      : matches.length === 1 ? matches[0] : undefined;
    if (account) account.lanes += 1;
  }

  const order = (a: AccountItem, b: AccountItem) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)
    || a.node.localeCompare(b.node) || a.name.localeCompare(b.name);
  accounts.sort(order);
  for (const same of groups.values()) {
    const ids = same.sort(order).map(account => account.id);
    for (const account of same) account.sameAs = ids.filter(id => id !== account.id);
  }

  const subscriptions: UsageAccount[] = [];
  const keys: UsageAccount[] = [];
  for (const account of accounts) {
    const item: UsageAccount = {
      name: `${account.provider} · ${account.name} (${account.node})`, lanes: account.lanes, meters: account.meters,
      state: atLimit.has(account.id) ? "limit" : account.meters.some(meter => meter.used >= 0.8) ? "near"
        : account.lanes === 0 ? "standingBy" : "ok",
      note: null, failsOverTo: null,
    };
    if (account.kind === "apiKey") keys.push(item);
    else if (account.kind !== "mistral") subscriptions.push(item);
  }
  const at = stamp(input.now);
  const missing = KINDS.filter(kind => !accounts.some(account => account.kind === kind));
  return { accounts: { at, accounts }, usage: { at, subscriptions, keys, missing } };
}

// One invalidation covers all changes within the interval. Use a monotonic clock so wall clock adjustments
// cannot make an update arrive early or leave it waiting indefinitely.
export function watchAccountViews(read: (usage?: readonly AccountUsage[]) => ReturnType<typeof accountViews>, publish: () => void) {
  const projection = (usage?: readonly AccountUsage[]) => {
    const views = read(usage);
    return JSON.stringify([views.accounts.accounts, views.usage.subscriptions, views.usage.keys]);
  };
  let published = projection();
  let latest = published;
  let sentAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    if (latest === published) return;
    const remaining = sentAt + 1000 - performance.now();
    if (remaining > 0) {
      timer = setTimeout(flush, Math.ceil(remaining)).unref();
      return;
    }
    published = latest;
    sentAt = performance.now();
    publish();
  };
  return {
    changed(usage?: readonly AccountUsage[]) {
      latest = projection(usage);
      if (!timer) flush();
    },
    stop: () => clearTimeout(timer),
  };
}
