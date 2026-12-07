import type { AccountItem, AccountKind, AccountsView, Meter, UsageAccount, UsageView } from "@morndo/cockpit-api";
import type { AccountUsage, LaneRecord, UsageSource, UsageWindow } from "@morndo/domain";
import type { AccountsView as NodeAccounts } from "@morndo/protocol";
import { DEFAULT_ACCOUNT, targetKey } from "@morndo/domain";
import { stamp } from "./common.ts";
import { nextLaneAccount, nextLaneNote } from "./rotation.ts";

const KINDS: readonly AccountKind[] = ["claude", "codex", "cursor", "mistral", "apiKey"];
const PROVIDERS = { claude: "Anthropic", codex: "OpenAI", cursor: "Cursor", mistral: "Mistral" } as const;
const SOURCE_KINDS = {
  "claude-usage": "claude", "app-server": "codex", "cli-screen": "cursor", "vendor-api": null,
} as const satisfies Record<Exclude<UsageSource, "status-line">, AccountKind | null>;
const accountKey = (node: string, name: string) => `${node}/${name}`;
const usageNames = (kind: AccountKind, name: string) => kind === "claude" && name === "main" ? [name, DEFAULT_ACCOUNT] : [name];
const usageLabel = (account: AccountItem) => `${account.provider} · ${account.name} (${account.node})`;
const andList = (words: readonly string[]) => words.length < 2 ? words.join("")
  : words.length === 2 ? `${words[0]} and ${words[1]}` : `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`;

type LiveLane = { node: string; name: string; engine: string | undefined };
type StatusLineUsage = Readonly<Pick<AccountUsage, "fiveHour" | "sevenDay" | "limits">>;

function meter(what: string, window: UsageWindow): Meter {
  return {
    what, used: window.usedPercentage / 100, resetsAt: window.resetsAt === null ? null : stamp(window.resetsAt),
    cap: null, spend: null, count: null, note: null,
  };
}

function usageKind(usage: AccountUsage, line: StatusLineUsage | undefined): AccountKind | undefined {
  // Older Cursor reports used the status-line endpoint with named windows and no fixed pair. Inspect those raw
  // windows so that a named window from a separate reading does not change the status line's provider.
  const named = (line?.limits?.length ?? 0) > 0;
  if (named && (line?.fiveHour || line?.sevenDay)) return undefined;
  const lineKind = named ? "cursor" : "claude";
  const kinds = new Set(usage.sources?.map(({ source }) => source === "status-line" ? lineKind : SOURCE_KINDS[source]));
  if (line) kinds.add(lineKind);
  // UsageService merges readings by name. A mixed account has no safe provider attribution for its meters or seat.
  if (kinds.size !== 1) return undefined;
  const [kind] = kinds;
  if (kind === "cursor" && !usage.limits?.length) return undefined;
  return kind ?? undefined;
}

type PassedWindows = { fiveHour: UsageWindow | null; sevenDay: UsageWindow | null };

// The usage view drops a window once its reset has passed. Ranking still needs that last reading, on a copy, so the
// accounts page keeps showing the window as gone.
function withPassedWindows(accounts: readonly AccountItem[], now: number, passed?: (account: string) => PassedWindows): AccountItem[] {
  if (!passed) return accounts.slice();
  return accounts.map(account => {
    if (account.kind !== "claude") return account;
    const extra: Meter[] = [];
    const take = (what: string, window: UsageWindow | null) => {
      if (!window || window.resetsAt === null || window.resetsAt > now) return;
      if (account.meters.some(meter => meter.what === what) || extra.some(meter => meter.what === what)) return;
      extra.push(meter(what, window));
    };
    for (const name of usageNames(account.kind, account.name)) {
      const windows = passed(name);
      take("5 hours", windows.fiveHour);
      take("Week", windows.sevenDay);
    }
    return extra.length === 0 ? account : { ...account, meters: [...account.meters, ...extra] };
  });
}

function usageMeters(usage: AccountUsage | undefined): Meter[] {
  if (!usage) return [];
  const meters: Meter[] = [];
  if (usage.fiveHour) meters.push(meter("5 hours", usage.fiveHour));
  if (usage.sevenDay) meters.push(meter("Week", usage.sevenDay));
  for (const window of usage.limits ?? []) meters.push(meter(window.label, window));
  return meters;
}

function atLimit(usage: AccountUsage | undefined, meters: readonly Meter[]): boolean {
  return usage?.seat?.state === "out" || meters.some(meter => meter.used >= 1);
}

function subscription(name: string, lanes: number, meters: Meter[], limited: boolean): UsageAccount {
  return {
    name, lanes, meters,
    state: limited ? "limit" : meters.some(meter => meter.used >= 0.8) ? "near" : lanes === 0 ? "standingBy" : "ok",
    note: null, failsOverTo: null,
  };
}

function signedInNote(logins: readonly AccountItem[]): string {
  const nodesByName = new Map<string, string[]>();
  for (const login of logins) {
    const nodes = nodesByName.get(login.name) ?? [];
    if (!nodes.includes(login.node)) nodes.push(login.node);
    nodesByName.set(login.name, nodes);
  }
  const loginsAndNodes = [...nodesByName].sort(([a], [b]) => a.localeCompare(b))
    .map(([name, nodes]) => `${name} on ${andList(nodes.sort())}`);
  return `Signed in as ${andList(loginsAndNodes)}`;
}

export function accountViews(input: {
  now: number;
  nodes: readonly NodeAccounts[];
  usage: readonly AccountUsage[];
  statusLineUsage: (account: string) => StatusLineUsage | undefined;
  laneRecords: readonly LaneRecord[];
  lanes: readonly LiveLane[];
  passedWindows?: (account: string) => PassedWindows;
}): { accounts: AccountsView; usage: UsageView; laneAccounts: readonly AccountItem[] } {
  const usageByKind = new Map<AccountKind, Map<string, AccountUsage>>();
  for (const usage of input.usage) {
    const kind = usageKind(usage, input.statusLineUsage(usage.account));
    if (!kind) continue;
    const byName = usageByKind.get(kind) ?? new Map<string, AccountUsage>();
    byName.set(usage.account, usage);
    usageByKind.set(kind, byName);
  }
  const logins = new Map<string, AccountItem[]>();
  const groups = new Map<string, AccountItem[]>();
  const groupByLogin = new Map<string, AccountItem[]>();
  const usageByLogin = new Map<string, AccountUsage | undefined>();
  const keyCounts = new Map<string, number>();
  const accounts: AccountItem[] = [];
  const added = new Set<AccountKind>();

  // A name alone cannot identify unprofiled usage when the nodes report different emails for it.
  const emailByUsageName = new Map<string, string | null>();
  for (const { runtime, accounts: rows } of input.nodes) {
    for (const row of rows) {
      if (!row.email) continue;
      const email = row.email.toLowerCase();
      for (const name of usageNames(runtime, row.name)) {
        const key = accountKey(runtime, name);
        const previous = emailByUsageName.get(key);
        emailByUsageName.set(key, previous === undefined || previous === email ? email : null);
      }
    }
  }
  for (const { node, runtime, accounts: rows } of input.nodes) {
    for (const row of rows) {
      const keyRow = "kind" in row ? row : null;
      const kind = keyRow?.kind ?? runtime;
      const provider = kind === "apiKey" ? keyRow?.provider : PROVIDERS[kind];
      if (!provider) continue;
      if (runtime === "cursor" && row.name === "main" && row.signedIn === "unknown" && !row.email) continue;
      const email = row.email?.toLowerCase();
      const byName = usageByKind.get(kind);
      const usage = usageNames(kind, row.name).map(name => byName?.get(name)).find(candidate =>
        candidate && (candidate.profile?.email ? candidate.profile.email.toLowerCase() === email
          : emailByUsageName.get(accountKey(kind, candidate.account)) !== null));
      const meters = usageMeters(usage);
      let id = targetKey({ node, runtime: kind, account: row.name });
      const hint = keyRow?.hint;
      if (keyRow) {
        // Earlier reports carried only the provider label.
        if (keyRow.vendor === undefined ? provider === PROVIDERS.mistral : keyRow.vendor === "mistral") added.add("mistral");
        // A pool can report several keys with the same label, even with identical last four characters.
        const key = `${id}/${encodeURIComponent(provider)}/${encodeURIComponent(hint ?? "")}`;
        const occurrence = (keyCounts.get(key) ?? 0) + 1;
        keyCounts.set(key, occurrence);
        id = `${key}/${occurrence}`;
      }
      const profile = usage?.profile;
      const account: AccountItem = {
        id, node, kind, provider, name: row.name,
        email: row.email ?? null, org: profile?.org ?? null, plan: row.plan ?? profile?.plan ?? null,
        ...(hint === undefined ? {} : { hint }),
        state: row.retired ? "retired" : row.signedIn === "unknown" ? "unknown" : row.signedIn === "missing" ? "signedOut"
          : atLimit(usage, meters) ? "limit" : "signedIn",
        meters, lanes: 0, sameAs: [],
      };
      accounts.push(account);
      usageByLogin.set(id, usage);
      added.add(kind);
      const key = accountKey(node, row.name);
      const matches = logins.get(key) ?? [];
      matches.push(account);
      logins.set(key, matches);
      if (account.email && account.org) {
        const key = `${account.kind}\0${account.email.toLowerCase()}\0${account.org}`;
        const same = groups.get(key) ?? [];
        same.push(account);
        groups.set(key, same);
        groupByLogin.set(account.id, same);
      }
    }
  }

  const lanes = new Map(input.lanes.map(lane => [accountKey(lane.node, lane.name), lane]));
  const codexLanes = new Map<string, number>();
  for (const record of input.laneRecords) {
    const lane = lanes.get(accountKey(record.node, record.lane));
    if (!lane || (record.conflictUntil ?? 0) > input.now) continue;
    const matches = logins.get(accountKey(record.node, record.account));
    if (record.account === DEFAULT_ACCOUNT && (!lane.engine || lane.engine === "claude")) {
      const account = matches?.find(login => login.kind === "claude")
        ?? logins.get(accountKey(record.node, "main"))?.find(login => login.kind === "claude");
      if (account) { account.lanes += 1; continue; }
    }
    // A name shared by two runtimes only identifies a login when the lane's engine is known.
    const account = KINDS.some(kind => kind === lane.engine) ? matches?.find(login => login.kind === lane.engine)
      : matches?.length === 1 ? matches[0] : undefined;
    if (account) account.lanes += 1;
    else if (lane.engine === "codex") codexLanes.set(record.account, (codexLanes.get(record.account) ?? 0) + 1);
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
  const forLanes = withPassedWindows(accounts, input.now, input.passedWindows);
  const nextByNode = new Map<string, string | null>();
  for (const account of forLanes) {
    if (account.kind !== "claude" || nextByNode.has(account.node)) continue;
    nextByNode.set(account.node, nextLaneAccount(forLanes, account.node, input.now));
  }
  const available = accounts.filter(account => account.state === "signedIn" || account.state === "limit");
  const keyLabels = new Map<string, number>();
  for (const account of available) {
    if (account.kind !== "apiKey") continue;
    const label = usageLabel(account);
    keyLabels.set(label, (keyLabels.get(label) ?? 0) + 1);
  }
  for (const account of available) {
    if (account.kind !== "apiKey") continue;
    const label = usageLabel(account);
    const item = subscription(label, account.lanes, account.meters, account.state === "limit");
    if (account.hint) {
      const suffix = `…${account.hint}`;
      if ((keyLabels.get(label) ?? 0) > 1) item.name = `${label} · ${suffix}`;
      else item.note = suffix;
    }
    keys.push(item);
  }
  const availableIds = new Set(available.map(account => account.id));
  // When a login's numbers were read: its sources' last good reads, and its status line only when that line carried a
  // window. A merged account keeps the status line's own time, and a line without a window says nothing new.
  const readAt = (usage: AccountUsage | undefined): number => {
    if (!usage) return -Infinity;
    const line = input.statusLineUsage(usage.account);
    const lineAt = line && (line.fiveHour || line.sevenDay || line.limits?.length) ? usage.reportedAt : -Infinity;
    const reads = (usage.sources ?? []).filter(source => source.source !== "status-line").map(source => source.asOf ?? -Infinity);
    return Math.max(lineAt, ...reads);
  };
  const subscriptionGroups = new Map<string, AccountItem[]>();
  for (const account of available) {
    if (account.kind === "apiKey") continue;
    const group = (groupByLogin.get(account.id) ?? [account]).filter(login => availableIds.has(login.id));
    if (!subscriptionGroups.has(group[0]!.id)) subscriptionGroups.set(group[0]!.id, group);
  }
  const foldedName = (group: readonly AccountItem[]): string => {
    const first = group[0]!;
    return `${first.provider} · ${group.every(login => login.name === first.name) ? first.name : first.email}`;
  };
  // One email can hold two subscriptions, and one login name can stand for both. The organization tells them apart.
  const foldedNames = new Map<string, number>();
  for (const group of subscriptionGroups.values()) {
    if (group.length > 1) foldedNames.set(foldedName(group), (foldedNames.get(foldedName(group)) ?? 0) + 1);
  }
  for (const group of subscriptionGroups.values()) {
    const first = group[0]!;
    let newest = first;
    for (const login of group.slice(1)) {
      if (readAt(usageByLogin.get(login.id)) > readAt(usageByLogin.get(newest.id))) newest = login;
    }
    const usage = usageByLogin.get(newest.id);
    const folded = foldedName(group);
    const name = group.length === 1 ? usageLabel(first)
      : (foldedNames.get(folded) ?? 0) > 1 ? `${folded} (${first.org})` : folded;
    const item = subscription(name, group.reduce((sum, login) => sum + login.lanes, 0), newest.meters,
      atLimit(usage, newest.meters));
    const nextNodes = [...new Set(group.filter(login => login.kind === "claude" && nextByNode.get(login.node) === login.name)
      .map(login => login.node))].sort();
    // The email, unless the row is named by it, the logins of a folded row, and the nodes whose new lanes go to it. One of these
    // stands alone; several are sentences.
    const facts = [
      ...(first.email && !name.includes(first.email) ? [first.email] : []),
      ...(group.length > 1 ? [signedInNote(group)] : []),
      ...nextNodes.map(node => nextLaneNote(node, null)),
    ];
    item.note = facts.length > 1 ? facts.map(fact => `${fact}.`).join(" ") : facts[0] ?? null;
    subscriptions.push(item);
  }
  const codexLogins = new Set(accounts.filter(account => account.kind === "codex").map(account => account.name));
  for (const [name, usage] of usageByKind.get("codex") ?? []) {
    if (codexLogins.has(name)) continue;
    const meters = usageMeters(usage);
    const limited = atLimit(usage, meters);
    if (!limited && meters.length === 0) continue;
    subscriptions.push(subscription(`${PROVIDERS.codex} · ${name}`, codexLanes.get(name) ?? 0, meters, limited));
    added.add("codex");
  }
  const at = stamp(input.now);
  const missing = KINDS.filter(kind => !added.has(kind));
  return { accounts: { at, accounts }, usage: { at, subscriptions, keys, missing }, laneAccounts: forLanes };
}

// One invalidation covers all changes within the interval. Use a monotonic clock so wall clock adjustments
// cannot make an update arrive early or leave it waiting indefinitely.
export function watchAccountViews(read: (usage?: readonly AccountUsage[]) => ReturnType<typeof accountViews>, publish: () => void) {
  const projection = (usage?: readonly AccountUsage[]) => {
    const views = read(usage);
    return JSON.stringify([views.accounts.accounts, views.usage.subscriptions, views.usage.keys, views.usage.missing]);
  };
  let published: string | undefined;
  let latest: string | undefined;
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
    start() {
      latest = projection();
      if (published === undefined) published = latest;
      else flush();
    },
    changed(usage?: readonly AccountUsage[]) {
      latest = projection(usage);
      if (!timer) flush();
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
