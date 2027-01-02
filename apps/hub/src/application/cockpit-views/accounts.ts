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
// The names a login's numbers and lanes come under. "main" is the login in a CLI's own folder, which its reports do not call that:
// Claude Code says "default", and the collectors of a machine's one Codex or Cursor login use the product's name.
const MAIN_REPORTS_AS: { readonly [K in AccountKind]?: string } = { claude: DEFAULT_ACCOUNT, codex: "codex", cursor: "cursor" };
const usageNames = (kind: AccountKind, name: string): string[] => {
  const reported = name === "main" ? MAIN_REPORTS_AS[kind] : undefined;
  return reported === undefined ? [name] : [name, reported];
};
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

// A status line does not say what kind of login it is from, and collectors post Codex's and Cursor's numbers as one
// (docs/agents/codex.md §4). `loginKinds` are the kinds that have a login of this name. When there is one, the line is its.
function usageKind(usage: AccountUsage, line: StatusLineUsage | undefined, loginKinds: ReadonlySet<AccountKind> | undefined): AccountKind | undefined {
  const [known] = loginKinds?.size === 1 ? loginKinds : [];
  // Otherwise its windows tell: Cursor's are named, with no fixed pair. Inspect those raw windows so that a named window from
  // a separate reading does not change the status line's provider.
  const named = (line?.limits?.length ?? 0) > 0;
  if (known === undefined && named && (line?.fiveHour || line?.sevenDay)) return undefined;
  const lineKind = known ?? (named ? "cursor" : "claude");
  const kinds = new Set(usage.sources?.map(({ source }) => source === "status-line" ? lineKind : SOURCE_KINDS[source]));
  if (line) kinds.add(lineKind);
  if (kinds.size === 0 && usage.seat?.state === "out") return known;
  // UsageService merges readings by name. A mixed account has no safe provider attribution for its meters or seat.
  if (kinds.size !== 1) return undefined;
  const [kind] = kinds;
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
  // A login that is itself called by a product's name has the reports under it, not the one in the CLI's own folder.
  const ownNames = new Set(input.nodes.flatMap(({ runtime, accounts: rows }) => rows.map(row => accountKey(runtime, row.name))));
  const reportNames = (kind: AccountKind, name: string): string[] =>
    usageNames(kind, name).filter(reported => reported === name || !ownNames.has(accountKey(kind, reported)));
  const kindsByName = new Map<string, Set<AccountKind>>();
  for (const { runtime, accounts: rows } of input.nodes) {
    for (const row of rows) {
      if ("kind" in row) continue;                          // an API key is not a login
      for (const name of reportNames(runtime, row.name)) kindsByName.set(name, (kindsByName.get(name) ?? new Set()).add(runtime));
    }
  }
  const usageByKind = new Map<AccountKind, Map<string, AccountUsage>>();
  const limitsWithoutMeters = new Map<string, AccountUsage>();
  for (const usage of input.usage) {
    const line = input.statusLineUsage(usage.account);
    const kind = usageKind(usage, line, kindsByName.get(usage.account));
    if (!kind) continue;
    if ((!line && !usage.sources?.length) || (kind === "cursor" && !usage.limits?.length)) {
      if (usage.seat?.state === "out") limitsWithoutMeters.set(accountKey(kind, usage.account), usage);
      continue;
    }
    const byName = usageByKind.get(kind) ?? new Map<string, AccountUsage>();
    byName.set(usage.account, usage);
    usageByKind.set(kind, byName);
  }
  // A source's last good read and the time of a status line carrying a window are reading times.
  const readAt = (usage: AccountUsage | undefined): number => {
    if (!usage) return -Infinity;
    const line = input.statusLineUsage(usage.account);
    const lineAt = line && (line.fiveHour || line.sevenDay || line.limits?.length) ? usage.reportedAt || -Infinity : -Infinity;
    const reads = (usage.sources ?? []).filter(source => source.source !== "status-line").map(source => source.asOf ?? -Infinity);
    return Math.max(lineAt, ...reads);
  };
  const logins = new Map<string, AccountItem[]>();
  const groups = new Map<string, AccountItem[]>();
  const groupByLogin = new Map<string, AccountItem[]>();
  const usageByLogin = new Map<string, AccountUsage | undefined>();
  const keyCounts = new Map<string, number>();
  const accounts: AccountItem[] = [];
  const usageOnly: AccountItem[] = [];
  const added = new Set<AccountKind>();

  // A name alone cannot identify unprofiled usage when the nodes report different emails for it.
  const emailByUsageName = new Map<string, string | null>();
  for (const { runtime, accounts: rows } of input.nodes) {
    for (const row of rows) {
      if (!row.email) continue;
      const email = row.email.toLowerCase();
      for (const name of reportNames(runtime, row.name)) {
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
      const email = row.email?.toLowerCase();
      const byName = usageByKind.get(kind);
      const names = reportNames(kind, row.name);
      const matchesLogin = (candidate: AccountUsage | undefined) =>
        candidate && (candidate.profile?.email ? candidate.profile.email.toLowerCase() === email
          : emailByUsageName.get(accountKey(kind, candidate.account)) !== null);
      let usage: AccountUsage | undefined;
      for (const name of names) {
        const candidate = byName?.get(name);
        if (matchesLogin(candidate) && (usage === undefined || readAt(candidate) > readAt(usage))) usage = candidate;
      }
      const meters = usageMeters(usage);
      const limit = meters.length === 0 && !atLimit(usage, meters)
        ? names.map(name => limitsWithoutMeters.get(accountKey(kind, name))).find(matchesLogin) : undefined;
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
          : atLimit(limit ?? usage, meters) ? "limit" : "signedIn",
        meters, lanes: 0, sameAs: [],
      };
      usageByLogin.set(id, limit ?? usage);
      // Accounts omits the Cursor placeholder. Its reported usage still has the login's normal label.
      if (runtime === "cursor" && row.name === "main" && row.signedIn === "unknown" && !row.email) {
        usageOnly.push(account);
        continue;
      }
      accounts.push(account);
      added.add(kind);
      for (const name of names) {
        const key = accountKey(node, name);
        logins.set(key, [...(logins.get(key) ?? []), account]);
      }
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
  const strayLanes = new Map<string, number>();
  for (const record of input.laneRecords) {
    const lane = lanes.get(accountKey(record.node, record.lane));
    if (!lane || (record.conflictUntil ?? 0) > input.now) continue;
    const matches = logins.get(accountKey(record.node, record.account));
    // A name shared by two runtimes only identifies a login when the lane's engine is known.
    const account = KINDS.some(kind => kind === lane.engine) ? matches?.find(login => login.kind === lane.engine)
      : matches?.length === 1 ? matches[0] : undefined;
    if (account) { account.lanes += 1; continue; }
    // A node can run a plan's lanes on a token of it, without the login. Such a lane is the plan's, by its name, on Usage.
    const named = kindsByName.get(record.account);
    const kind = KINDS.find(known => known === lane.engine) ?? (named?.size === 1 ? [...named][0] : undefined);
    if (kind) strayLanes.set(accountKey(kind, record.account), (strayLanes.get(accountKey(kind, record.account)) ?? 0) + 1);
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
  const candidates = [...accounts, ...usageOnly].filter(account => account.state === "signedIn" || account.state === "limit"
    || (account.state === "unknown" && (account.kind === "codex" || account.kind === "cursor" || account.kind === "claude")
      && (account.meters.length > 0 || atLimit(usageByLogin.get(account.id), account.meters)))).sort(order);
  // A shared reading needs at most one unknown login to show it. Prefer the node with a good read, then the current order.
  const signedInReadings = new Set<string>();
  const unknownByReading = new Map<string, { account: AccountItem; reportedByNode: boolean }>();
  for (const account of candidates) {
    const usage = usageByLogin.get(account.id);
    if (!usage) continue;
    if (account.state !== "unknown") {
      signedInReadings.add(usage.account);
      continue;
    }
    const reportedByNode = usage.sources?.some(source => source.asOf !== null && source.node === account.node) ?? false;
    const previous = unknownByReading.get(usage.account);
    if (!previous || (reportedByNode && !previous.reportedByNode)) unknownByReading.set(usage.account, { account, reportedByNode });
  }
  const unknownRows = new Set([...unknownByReading].filter(([name]) => !signedInReadings.has(name)).map(([, { account }]) => account));
  const available = candidates.filter(account => account.state !== "unknown" || unknownRows.has(account));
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
  const subscriptionGroups = new Map<string, AccountItem[]>();
  for (const account of available) {
    if (account.kind === "apiKey") continue;
    const group = (groupByLogin.get(account.id) ?? [account]).filter(login => availableIds.has(login.id));
    if (!subscriptionGroups.has(group[0]!.id)) subscriptionGroups.set(group[0]!.id, group);
  }
  const namesIn = (group: readonly AccountItem[]): string[] =>
    [...new Set(group.flatMap(login => reportNames(login.kind, login.name).map(known => accountKey(login.kind, known))))];
  const foldedName = (group: readonly AccountItem[]): string => {
    const first = group[0]!;
    return `${first.provider} · ${group.every(login => login.name === first.name) ? first.name : first.email}`;
  };
  // One email can hold two subscriptions, and one login name can stand for both. The organization tells them apart.
  const foldedNames = new Map<string, number>();
  for (const group of subscriptionGroups.values()) {
    if (group.length > 1) foldedNames.set(foldedName(group), (foldedNames.get(foldedName(group)) ?? 0) + 1);
  }
  const plansByName = new Map<string, number>();
  for (const group of subscriptionGroups.values()) {
    for (const name of namesIn(group)) plansByName.set(name, (plansByName.get(name) ?? 0) + 1);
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
    const strays = namesIn(group).filter(known => plansByName.get(known) === 1).reduce((sum, known) => sum + (strayLanes.get(known) ?? 0), 0);
    const item = subscription(name, group.reduce((sum, login) => sum + login.lanes, strays), newest.meters,
      atLimit(usage, newest.meters));
    const nextNodes = [...new Set(group.filter(login => login.kind === "claude" && nextByNode.get(login.node) === login.name)
      .map(login => login.node))].sort();
    const signedIn = group.filter(login => login.state !== "unknown");
    // The email, unless the row is named by it, the logins of a folded row, and the nodes whose new lanes go to it. One of these
    // stands alone; several are sentences.
    const facts = [
      ...(first.email && !name.includes(first.email) ? [first.email] : []),
      ...(group.length > 1 && signedIn.length > 0 ? [signedInNote(signedIn)] : []),
      ...nextNodes.map(node => nextLaneNote(node, null)),
    ];
    item.note = facts.length > 1 ? facts.map(fact => `${fact}.`).join(" ") : facts[0] ?? null;
    subscriptions.push(item);
    added.add(first.kind);
  }
  // Numbers of a login no node reports, such as one on a node of an older version.
  for (const kind of ["codex", "cursor"] as const) {
    for (const [name, usage] of usageByKind.get(kind) ?? []) {
      if (kindsByName.get(name)?.has(kind)) continue;
      const meters = usageMeters(usage);
      const limited = atLimit(usage, meters);
      if (!limited && meters.length === 0) continue;
      subscriptions.push(subscription(`${PROVIDERS[kind]} · ${name}`, strayLanes.get(accountKey(kind, name)) ?? 0, meters, limited));
      added.add(kind);
    }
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
