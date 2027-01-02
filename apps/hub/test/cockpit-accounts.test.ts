import type { ApiError, Meter, UsageView } from "@morndo/cockpit-api";
import type { AccountProfile, SignInRuntime } from "@morndo/domain";
import type { AccountRow, UsageReadingsBody } from "@morndo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { signinFleet } from "../src/adapters/fleet-adapters.ts";
import { SignInService } from "../src/application/signin-service.ts";
import { delay, expectApiError, expectContract, openFeed, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { localNode, memoryBackend } from "./helpers/fake-fleet.ts";
import { fleetRig, observationFor, type FleetRig } from "./helpers/hub-mode.ts";
import { rosterLane } from "./helpers/lane-records.ts";
import { makeFixtureMember } from "./helpers/people.ts";
import { send } from "./helpers/prefs.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

type ReportRuntime = SignInRuntime | "codex" | "apiKey";
type ReportRow = AccountRow & { kind?: "apiKey"; provider?: string; hint?: string };
type NodeAccounts = Record<string, Partial<Record<ReportRuntime, ReportRow[]>>>;
type Account = {
  id: string;
  kind: string;
  provider: string;
  name: string;
  node: string;
  email?: string | null;
  org?: string | null;
  plan?: string | null;
  state: string;
  sameAs: string[];
  lanes: number;
  meters: Meter[];
};
type AccountsView = { at: string; accounts: Account[] };

const START = Date.parse("2026-09-10T09:00:00Z");
const HOUR = 60 * 60_000;
const FIVE_RESET = START + 2 * HOUR;
const WEEK_RESET = START + 4 * 24 * HOUR;
const row = (name: string, email: string, plan: string, signedIn: AccountRow["signedIn"] = "ok"): AccountRow =>
  ({ name, email, plan, signedIn, retired: false });
const window = (id: "five_hour" | "seven_day", used: number, resetsAt: number, minutes: number) =>
  ({ id, used_percent: used, resets_at: resetsAt / 1000, length_mins: minutes });
const fiveHour = (used: number) => window("five_hour", used, FIVE_RESET, 300);
const week = (used: number) => window("seven_day", used, WEEK_RESET, 10080);

let now: number;
let fleet: FleetRig | undefined;
let hub: InProcessHub | undefined;
afterEach(async () => {
  try { await hub?.close(); }
  finally {
    await fleet?.close();
    hub = undefined;
    fleet = undefined;
  }
});

async function start(
  rows: NodeAccounts = {}, lanes: string[] = [], profiles = new Map<string, AccountProfile>(), southLanes: string[] = [], westLanes: string[] = [],
) {
  now = START;
  const panes = (names: string[]) =>
    memoryBackend(Object.fromEntries(names.map((name, i) => [`%${i + 1}`, { name, cwd: `/work/${name}`, screen: "$ " }])));
  fleet = await fleetRig([
    localNode("south", "b1c2d3e4", panes(southLanes)),
    localNode("north", "a1b2c3d4", panes(lanes)),
    ...(westLanes.length === 0 ? [] : [localNode("west", "c1d2e3f4", panes(westLanes))]),
  ]);
  fleet.fleet.intercept("signin.accounts", async ({ node, args }) => {
    const { runtime } = args as { runtime: ReportRuntime };
    return { ok: true, result: { accounts: rows[node ?? ""]?.[runtime] ?? [] } };
  });
  const signin = new SignInService({ fleet: signinFleet(fleet.client, () => "unused"), now: () => now, audit: () => {} });
  const observation = observationFor(fleet.ports, { now: () => now, quietAfterMs: 60_000 });
  await observation.poll();
  hub = await startInProcessHub({
    officeName: "Sample Annex", now: () => now, signin, observation, fleetSocket: fleet.fleet.socketPath,
    profiles: () => profiles, laneNode: lane => observation.snapshot().workers.find(worker => worker.name === lane)?.node ?? null,
  });
  await signin.sweep();
  const running = hub;
  const owner = await signedCookie(running);
  const collector = running.agents.issue("collector", "worker", ["usage-pool"]);
  const get = (path: string, cookie = owner) => readCockpit(running, `/api/cockpit/${path}`, cookie);
  return {
    hub: running, owner, get, fleet: fleet.fleet, observation, sweep: () => signin.sweep(),
    async reading(account: string, windows: NonNullable<UsageReadingsBody["windows"]>, node = "north", source: UsageReadingsBody["source"] = "claude-usage") {
      const body: UsageReadingsBody = { source, node, captured_at: now / 1000, windows };
      const response = await running.post("/api/agent/usage/readings", body, {
        authorization: `Bearer ${collector.secret}`, "x-morndo-lane": "collector", "x-morndo-account": account,
      });
      expect(response.status, `usage reading for ${account}`).toBe(200);
    },
    async reportLane(lane: string, account: string, node = "north") {
      const response = await running.post("/api/agent/usage", { session_id: `session-${lane}` }, {
        authorization: `Bearer ${collector.secret}`, "x-morndo-lane": lane, "x-morndo-account": account,
      });
      expect(response.status, `status line for ${lane}`).toBe(200);
      expect(running.store.laneAccount(node, lane)?.account, `account reported by ${lane}`).toBe(account);
    },
  };
}

async function accountsOf(rig: Awaited<ReturnType<typeof start>>) {
  const { status, body } = await rig.get("accounts");
  return expectContract<AccountsView>("AccountsView", status, body);
}

it("the owner's accounts list every login the nodes report, with email, plan and state", async () => {
  const rig = await start({
    north: {
      claude: [row("main", "primary@example.com", "Cobalt"), row("a1", "extra@example.com", "Maple")],
      cursor: [row("main", "editor@example.com", "Birch")],
    },
    south: { claude: [row("a1", "away@example.com", "Juniper", "missing")] },
  });

  const view = await accountsOf(rig);
  expect(Date.parse(view.at)).toBe(START);
  expect(view.accounts.map(({ kind, provider, name, node, email, plan, state }) => ({ kind, provider, name, node, email, plan, state }))).toEqual([
    { kind: "claude", provider: "Anthropic", name: "a1", node: "north", email: "extra@example.com", plan: "Maple", state: "signedIn" },
    { kind: "claude", provider: "Anthropic", name: "main", node: "north", email: "primary@example.com", plan: "Cobalt", state: "signedIn" },
    { kind: "claude", provider: "Anthropic", name: "a1", node: "south", email: "away@example.com", plan: "Juniper", state: "signedOut" },
    { kind: "cursor", provider: "Cursor", name: "main", node: "north", email: "editor@example.com", plan: "Birch", state: "signedIn" },
  ]);
  const ids = view.accounts.map(account => account.id);
  for (const id of ids) expect(id).toMatch(/\S/);
  expect(new Set(ids).size).toBe(4);
  now += 10 * 60_000;
  await rig.sweep();
  expect((await accountsOf(rig)).accounts.map(account => account.id)).toEqual(ids);
});

it("two logins of one subscription are marked the same, and the same email in another org is not", async () => {
  const email = "shared@example.com";
  const rig = await start({
    north: { claude: [row("a1", email, "Maple"), row("main", email, "Maple")] },
    south: { claude: [row("a2", email, "Maple")] },
  }, [], new Map([
    ["a1", { email, org: "team", plan: "Maple" }],
    ["a2", { email, org: "team", plan: "Maple" }],
    ["main", { email, org: "personal", plan: "Maple" }],
  ]));
  await rig.reading("a1", [fiveHour(20)]);
  await rig.reading("a2", [fiveHour(20)], "south");
  await rig.reading("main", [fiveHour(20)]);

  const { accounts } = await accountsOf(rig);
  expect(accounts).toHaveLength(3);
  const a1 = accounts.find(account => account.node === "north" && account.name === "a1")!;
  const a2 = accounts.find(account => account.node === "south" && account.name === "a2")!;
  const main = accounts.find(account => account.node === "north" && account.name === "main")!;
  expect(a1).toMatchObject({ email, org: "team", sameAs: [a2.id] });
  expect(a2).toMatchObject({ email, org: "team", sameAs: [a1.id] });
  expect(main).toMatchObject({ email, org: "personal", sameAs: [] });
});

it("an account carries its usage windows with their resets and the lanes on it now", async () => {
  const rig = await start({ north: { claude: [row("a1", "extra@example.com", "Maple")] } }, ["builder"]);
  await rig.reportLane("builder", "a1");
  await rig.reading("a1", [fiveHour(40), week(85)]);

  const { accounts } = await accountsOf(rig);
  expect(accounts).toHaveLength(1);
  const account = accounts[0]!;
  expect(account).toMatchObject({ node: "north", kind: "claude", name: "a1", lanes: 1 });
  expect(account.meters.map(meter => [meter.what, meter.used, Date.parse(meter.resetsAt ?? "")])).toEqual([
    ["5 hours", 0.4, FIVE_RESET], ["Week", 0.85, WEEK_RESET],
  ]);
});

it.each([
  ["ok", "Signed in as a1 on north and a3 on south. Next for new lanes on north. Next for new lanes on south."],
  ["unknown", "Signed in as a1 on north. Next for new lanes on north."],
] as const)("shows one subscription when a second node reports sign-in as %s", async (signedIn, note) => {
  const email = "kite@example.com";
  const profile: AccountProfile = { email, org: "team", plan: "Maple" };
  const rig = await start({
    north: { claude: [row("a1", email, "Maple")] },
    south: { claude: [row("a3", email, "Maple", signedIn)] },
  }, ["builder"], new Map([["a1", profile], ["a3", profile]]), ["reviewer"]);
  await rig.reportLane("builder", "a1");
  await rig.reportLane("reviewer", "a3", "south");
  await rig.reading("a1", [fiveHour(30), week(40)]);
  now += 60_000;
  await rig.reading("a3", [fiveHour(45), week(65)], "south");
  // A status line with no window in it is newer than both readings. It says nothing about the numbers.
  now += 60_000;
  await rig.reportLane("builder", "a1");

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions).toHaveLength(1);
  expect(usage.subscriptions[0]).toMatchObject({
    name: "Anthropic · kite@example.com",
    lanes: 2,
    state: "ok",
    note,
  });
  expect(usage.subscriptions[0]?.meters.map(meter => [meter.what, meter.used])).toEqual([
    ["5 hours", 0.45], ["Week", 0.65],
  ]);
});

it("a subscription with one login name on two nodes is named by it, and its note starts with the email", async () => {
  const profile: AccountProfile = { email: "kite@example.com", org: "team", plan: "Maple" };
  // a9 has room, so it is the one that is next on both nodes.
  const rows = { claude: [row("a1", "kite@example.com", "Maple"), row("a9", "room@example.com", "Maple")] };
  const rig = await start({ north: rows, south: rows }, [], new Map([["a1", profile]]));
  await rig.reading("a1", [fiveHour(100), week(20)]);

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions.find(item => item.name === "Anthropic · a1")?.note).toBe("kite@example.com. Signed in as a1 on north and south.");
});

it("two logins with one email in different organizations stay two rows on Usage", async () => {
  const email = "shared@example.com";
  const rig = await start({
    north: { claude: [row("a1", email, "Maple")] },
    south: { claude: [row("a3", email, "Maple")] },
  }, [], new Map<string, AccountProfile>([
    ["a1", { email, org: "team", plan: "Maple" }],
    ["a3", { email, org: "personal", plan: "Maple" }],
  ]));
  // The organization comes with a login's usage; without it the two could not be told apart, or folded, at all.
  await rig.reading("a1", [fiveHour(10), week(20)]);
  await rig.reading("a3", [fiveHour(10), week(20)], "south");

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions.map(({ name, note }) => ({ name, note }))).toEqual([
    { name: "Anthropic · a1 (north)", note: `${email}. Next for new lanes on north.` },
    { name: "Anthropic · a3 (south)", note: `${email}. Next for new lanes on south.` },
  ]);
});

it("two subscriptions of one email are told apart on Usage by their organization", async () => {
  const email = "shared@example.com";
  const team: AccountProfile = { email, org: "team", plan: "Maple" };
  const personal: AccountProfile = { email, org: "personal", plan: "Maple" };
  const rig = await start({
    north: { claude: [row("a1", email, "Maple"), row("b1", email, "Maple")] },
    south: { claude: [row("a3", email, "Maple"), row("b3", email, "Maple")] },
  }, [], new Map([["a1", team], ["a3", team], ["b1", personal], ["b3", personal]]));
  // The organization comes with a login's usage.
  for (const [account, node] of [["a1", "north"], ["b1", "north"], ["a3", "south"], ["b3", "south"]] as const) {
    await rig.reading(account, [fiveHour(10), week(20)], node);
  }

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions.map(({ name }) => name).sort()).toEqual([
    "Anthropic · shared@example.com (personal)", "Anthropic · shared@example.com (team)",
  ]);
});

it("a login's email is on its Usage row", async () => {
  const rig = await start({ north: { cursor: [row("main", "editor@example.com", "Birch")] } });

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions).toHaveLength(1);
  expect(usage.subscriptions[0]).toMatchObject({
    name: "Cursor · main (north)",
    note: "editor@example.com",
  });
});

it("usage serves subscriptions and API keys apart and names the kinds not added", async () => {
  const rig = await start({ north: {
    claude: [row("steady", "steady@example.com", "Cobalt"), row("close", "close@example.com", "Maple"), row("spent", "spent@example.com", "Juniper")],
    cursor: [row("main", "editor@example.com", "Birch")],
  } }, ["builder", "reviewer", "checker"]);
  for (const [lane, name] of [["builder", "steady"], ["reviewer", "close"], ["checker", "spent"]] as const) await rig.reportLane(lane, name);
  await rig.reading("steady", [fiveHour(79)]);
  await rig.reading("close", [fiveHour(20), week(80)]);
  await rig.reading("spent", [fiveHour(100)]);

  const { status, body } = await rig.get("usage");
  const view = expectContract<UsageView>("UsageView", status, body);
  expect(Date.parse(view.at)).toBe(START);
  expect(view.keys).toEqual([]);
  expect([...view.missing].sort()).toEqual(["apiKey", "codex", "mistral"]);
  const subscriptions = view.subscriptions.map(({ state, lanes, meters }) => [state, lanes, meters.map(meter => meter.used)]);
  expect(subscriptions).toHaveLength(4);
  expect(subscriptions).toEqual(expect.arrayContaining([
    ["ok", 1, [0.79]], ["near", 1, [0.2, 0.8]], ["limit", 1, [1]], ["standingBy", 0, []],
  ]));
});

it("the cockpit lists Codex logins and keys with their providers and stops calling those kinds missing", async () => {
  const rig = await start({
    north: {
      claude: [row("main", "primary@example.com", "max")],
      codex: [row("main", "plus@example.com", "plus"), row("studio", "pro@example.com", "pro")],
      apiKey: [{ name: "cedar", kind: "apiKey", provider: "OpenAI", hint: "1111", signedIn: "ok", retired: false, email: null, plan: null }],
    },
    south: {
      cursor: [row("main", "editor@example.com", "Birch")],
      apiKey: [{ name: "birch", kind: "apiKey", provider: "Mistral", hint: "2222", signedIn: "ok", retired: false, email: null, plan: null }],
    },
  });

  const { accounts } = await accountsOf(rig);
  expect.soft(accounts.map(({ node, kind, provider, name, email, plan, state }) => [node, kind, provider, name, email, plan, state]))
    .toEqual(expect.arrayContaining([
      ["north", "claude", "Anthropic", "main", "primary@example.com", "max", "signedIn"],
      ["north", "codex", "OpenAI", "main", "plus@example.com", "plus", "signedIn"],
      ["north", "codex", "OpenAI", "studio", "pro@example.com", "pro", "signedIn"],
      ["south", "cursor", "Cursor", "main", "editor@example.com", "Birch", "signedIn"],
      ["north", "apiKey", "OpenAI", "cedar", null, null, "signedIn"],
      ["south", "apiKey", "Mistral", "birch", null, null, "signedIn"],
    ]));

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect.soft(usage.subscriptions.map(({ name }) => name)).toEqual(expect.arrayContaining([
    "OpenAI · main (north)", "OpenAI · studio (north)",
  ]));
  expect.soft(usage.keys.map(({ name }) => name).sort()).toEqual(["Mistral · birch (south)", "OpenAI · cedar (north)"]);
  expect(usage.missing).toEqual([]);
});

it("two keys in one pool are told apart on Usage by their last four", async () => {
  const key = { kind: "apiKey", provider: "Anthropic", name: "cedar", signedIn: "ok", retired: false, email: null, plan: null } as const;
  const rig = await start({ north: { apiKey: [{ ...key, hint: "1111" }, { ...key, hint: "2222" }] } });

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.keys.map(({ name }) => name).sort()).toEqual([
    "Anthropic · cedar (north) · …1111", "Anthropic · cedar (north) · …2222",
  ]);
});

it("only the owner reads accounts and usage", async () => {
  const rig = await start();
  const member = await makeFixtureMember(rig.hub, "active");
  const paths = ["accounts", "usage"];
  const replies = await Promise.all(paths.map(async path => ({ path, ...await rig.get(path, member.cookie) })));
  expect(replies.map(({ path, status }) => [path, status])).toEqual([["accounts", 403], ["usage", 403]]);
  for (const { status, body } of replies) {
    expectApiError(status, body);
    expect(body).toMatchObject({ code: "forbidden", detail: "This is the owner's." } satisfies Partial<ApiError>);
  }
});

it("a usage.changed frame reaches the owner when an account's usage changes", async () => {
  const rig = await start({ north: { claude: [row("a1", "extra@example.com", "Maple")] } });
  await rig.reading("a1", [fiveHour(40)]);
  const feed = await openFeed(rig.hub, "/api/cockpit/feed?after=999999", rig.owner);
  try {
    const types = () => feed.messages.map(raw => (JSON.parse(raw) as { type: string }).type);
    await expect.poll(types).toContain("feed.reset");
    const mark = feed.messages.length;
    now += 60_000;
    await rig.reading("a1", [fiveHour(55)]);
    expect(rig.hub.usage.view().accounts.find(account => account.account === "a1")?.fiveHour?.usedPercentage).toBe(55);
    await expect.poll(() => types().slice(mark), { timeout: 2_000, message: "owner feed after the new reading" }).toContain("usage.changed");
    expect(feed.invalid).toEqual([]);
  } finally {
    feed.ws.terminate();
  }
});

it("a login takes only its own kind's usage and never another email's", async () => {
  const email = "shared@example.com";
  const rig = await start({ north: {
    claude: [row("main", email, "Maple"), row("a1", "other@example.com", "Birch")],
    cursor: [row("main", email, "Cobalt")],
  } }, [], new Map([
    ["main", { email, org: "team", plan: "Maple" }],
    ["a1", { email, org: "team", plan: "Maple" }],
  ]));
  await rig.reading("main", [fiveHour(100)]);
  await rig.reading("a1", [fiveHour(100)]);

  const { accounts } = await accountsOf(rig);
  expect(accounts.map(({ kind, name, email, org, plan, state, meters, sameAs }) =>
    ({ kind, name, email, org, plan, state, used: meters.map(meter => meter.used), sameAs }))).toEqual([
    { kind: "claude", name: "a1", email: "other@example.com", org: null, plan: "Birch", state: "signedIn", used: [], sameAs: [] },
    { kind: "claude", name: "main", email, org: "team", plan: "Maple", state: "limit", used: [1], sameAs: [] },
    { kind: "cursor", name: "main", email, org: null, plan: "Cobalt", state: "signedIn", used: [], sameAs: [] },
  ]);
});

it("an unknown sign-in reads unknown, and a Cursor row the node cannot vouch for is left out", async () => {
  const rig = await start({ north: {
    claude: [row("main", "sample@example.com", "Maple", "unknown")],
    cursor: [{ name: "main", signedIn: "unknown", retired: false, email: null, plan: null }],
  }, south: { cursor: [row("main", "editor@example.com", "Birch", "unknown")] } });

  expect((await accountsOf(rig)).accounts.map(({ node, kind, state }) => [node, kind, state])).toEqual([
    ["north", "claude", "unknown"], ["south", "cursor", "unknown"],
  ]);
});

it("usage leaves out retired, signed-out and unknown logins without readings", async () => {
  const rig = await start({ north: {
    claude: [row("main", "sample@example.com", "Maple"), row("spent", "spent@example.com", "Birch"),
      { ...row("retired", "retired@example.com", "Juniper"), retired: true },
      row("signed-out", "away@example.com", "Maple", "missing"), row("unknown", "check@example.com", "Maple", "unknown")],
  } });
  await rig.reading("default", [fiveHour(25)]);
  await rig.reading("spent", [fiveHour(100)]);
  await rig.reading("codex-sample", [fiveHour(45)], "north", "app-server");

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions.map(({ name, state, meters }) => [name, state, meters.map(meter => meter.used)])).toEqual([
    ["Anthropic · main (north)", "standingBy", [0.25]],
    ["Anthropic · spent (north)", "limit", [1]],
    ["OpenAI · codex-sample", "standingBy", [0.45]],
  ]);
  expect(usage.missing).toEqual(["cursor", "mistral", "apiKey"]);
});

it("shows meters for unknown logins under their usual Usage names", async () => {
  const rig = await start({ north: {
    claude: [row("maple", "maple@example.com", "Maple", "unknown"),
      row("unread", "unread@example.com", "Maple", "unknown"), row("away", "away@example.com", "Maple", "missing"),
      { ...row("old", "old@example.com", "Juniper", "unknown"), retired: true }],
    codex: [row("main", "sample@example.com", "Juniper", "unknown")],
    cursor: [{ name: "main", signedIn: "unknown", retired: false, email: null, plan: null }],
  } });
  await rig.reading("maple", [fiveHour(25)]);
  await rig.reading("away", [fiveHour(20)]);
  await rig.reading("old", [fiveHour(20)]);
  await rig.reading("codex", [fiveHour(45)], "north", "app-server");
  await rig.reading("cursor", [{ id: "Cursor models", used_percent: 60, resets_at: WEEK_RESET / 1_000 }], "north", "cli-screen");

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions.map(({ name, note, meters }) => [name, note, meters.map(meter => meter.used)])).toEqual([
    ["Anthropic · maple (north)", "maple@example.com", [0.25]],
    ["OpenAI · main (north)", "sample@example.com", [0.45]],
    ["Cursor · main (north)", null, [0.6]],
  ]);
  expect(usage.missing).toEqual(["mistral", "apiKey"]);
  expect((await accountsOf(rig)).accounts.map(({ kind, name, state }) => [kind, name, state])).toEqual([
    ["claude", "away", "signedOut"], ["claude", "maple", "unknown"], ["claude", "old", "retired"],
    ["claude", "unread", "unknown"], ["codex", "main", "unknown"],
  ]);
});

it("shows an unknown login at its limit even when it has no meters", async () => {
  const rig = await start({ north: {
    claude: [row("maple", "maple@example.com", "Maple", "unknown")],
    codex: [row("main", "sample@example.com", "Juniper", "unknown")],
    cursor: [{ name: "main", signedIn: "unknown", retired: false, email: null, plan: null }],
  } });
  for (const account of ["maple", "codex", "cursor"]) {
    rig.hub.store.saveUsageSeat(account, {
      state: "out", why: "usage_limit", since: START, markedAt: START, backAt: null,
      cycleReset: null, windowId: null, owner: "derived", by: "sample-reporter",
    });
  }

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions.map(({ name, state, meters }) => [name, state, meters])).toEqual([
    ["Anthropic · maple (north)", "limit", []], ["OpenAI · main (north)", "limit", []], ["Cursor · main (north)", "limit", []],
  ]);
});

it("an offline node's logins leave the list, and the owner hears of it", async () => {
  const rig = await start({
    north: { claude: [row("main", "sample@example.com", "Maple")] },
    south: { cursor: [row("main", "editor@example.com", "Birch")] },
  });
  expect((await accountsOf(rig)).accounts.map(account => account.node)).toEqual(["north", "south"]);
  const feed = await openFeed(rig.hub, "/api/cockpit/feed?after=999999", rig.owner);
  try {
    const types = () => feed.messages.map(raw => (JSON.parse(raw) as { type: string }).type);
    await expect.poll(types).toContain("feed.reset");
    await rig.fleet.setStatus("north", "offline");
    await rig.sweep();
    expect((await accountsOf(rig)).accounts.map(account => account.node)).toEqual(["south"]);
    await expect.poll(types, { timeout: 2_000 }).toContain("usage.changed");
    const mark = feed.messages.length;
    rig.fleet.revoke("south");
    await rig.sweep();
    expect((await accountsOf(rig)).accounts).toEqual([]);
    await expect.poll(() => types().slice(mark), { timeout: 2_000 }).toContain("usage.changed");
    expect(feed.invalid).toEqual([]);
  } finally {
    feed.ws.terminate();
  }
});

it("the last of several quick changes still reaches the owner", async () => {
  const rig = await start({ north: { claude: [row("main", "sample@example.com", "Maple")] } }, ["builder"]);
  await rig.reportLane("builder", "main");
  // Let any frame from setup clear the window before measuring the next burst.
  await delay(1_050);
  const feed = await openFeed(rig.hub, "/api/cockpit/feed?after=999999", rig.owner);
  try {
    const types = () => feed.messages.map(raw => (JSON.parse(raw) as { type: string }).type);
    const changes = () => types().filter(type => type === "usage.changed");
    await expect.poll(types).toContain("feed.reset");
    expect((await accountsOf(rig)).accounts[0]?.lanes).toBe(1);
    const began = performance.now();
    await rig.reading("main", [fiveHour(40)]);
    await expect.poll(changes).toHaveLength(1);

    // Both changes arrive inside the same window. The final roster change has no new usage reading.
    for (const status of ["offline", "online", "offline"] as const) {
      await rig.fleet.setStatus("north", status);
      await expect.poll(async () => {
        await rig.observation.poll();
        return (await accountsOf(rig)).accounts[0]?.lanes;
      }, { interval: 10 }).toBe(status === "online" ? 1 : 0);
    }
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(changes()).toHaveLength(1);
    await expect.poll(changes, { timeout: 2_000, message: "owner feed after the final lane went offline" }).toHaveLength(2);
    expect(performance.now() - began).toBeGreaterThanOrEqual(1_000);

    await rig.fleet.setStatus("north", "online");
    await expect.poll(async () => {
      await rig.observation.poll();
      return (await accountsOf(rig)).accounts[0]?.lanes;
    }, { interval: 10 }).toBe(1);
    await expect.poll(changes, { timeout: 2_000, message: "owner feed after the lane came back" }).toHaveLength(3);
    expect(feed.invalid).toEqual([]);
  } finally {
    feed.ws.terminate();
  }
});

it("keeps Cursor windows apart from Claude and leaves mixed-source usage unassigned", async () => {
  const email = "shared@example.com";
  const profile: AccountProfile = { email, org: "team", plan: "Maple" };
  const rig = await start({ north: {
    claude: [row("a1", email, "Maple"), row("main", email, "Maple")],
    cursor: [row("main", email, "Birch")],
  } }, [], new Map([["a1", profile], ["main", profile]]));
  await rig.reading("a1", [fiveHour(80)]);
  await rig.reading("main", [{ id: "Cursor models", used_percent: 60, resets_at: WEEK_RESET / 1_000 }], "north", "cli-screen");
  const summary = async () => (await accountsOf(rig)).accounts.map(({ kind, name, meters, sameAs }) =>
    [kind, name, meters.map(meter => [meter.what, meter.used]), sameAs]);
  expect(await summary()).toEqual([
    ["claude", "a1", [["5 hours", 0.8]], []],
    ["claude", "main", [], []],
    ["cursor", "main", [["Cursor models", 0.6]], []],
  ]);

  await rig.reading("main", [fiveHour(100)]);
  expect(await summary()).toEqual([
    ["claude", "a1", [["5 hours", 0.8]], []],
    ["claude", "main", [], []],
    ["cursor", "main", [], []],
  ]);
});

it("keeps legacy Cursor reports out of Claude usage when a name is shared", async () => {
  const rig = await start({ north: {
    claude: [row("main", "sample@example.com", "Maple")],
    cursor: [row("main", "editor@example.com", "Birch")],
  } });
  const agent = rig.hub.agents.issue("sample-reporter", "worker");
  const reply = await rig.hub.post("/api/agent/usage", {
    session_id: "sample-session", limits: [{ label: "Cursor models", used_percentage: 60, resets_at: WEEK_RESET / 1_000 }],
  }, { authorization: `Bearer ${agent.secret}`, "x-morndo-lane": "sample-reporter", "x-morndo-account": "main" });
  expect(reply.status).toBe(200);
  expect((await accountsOf(rig)).accounts.map(account => account.meters.map(meter => meter.used))).toEqual([[], [0.6]]);

  await rig.reading("main", [fiveHour(80)]);
  expect((await accountsOf(rig)).accounts.map(account => account.meters)).toEqual([[], []]);
});

// A collector outside Claude Code posts an account's numbers as a status line too (docs/agents/codex.md §4), and a status line
// does not say what kind of login it is from. The logins do: one kind has the name.
async function statusLine(rig: Awaited<ReturnType<typeof start>>, account: string, numbers: Record<string, unknown>): Promise<void> {
  const agent = rig.hub.agents.issue(`collector-${account}`, "worker");
  const reply = await rig.hub.post("/api/agent/usage", { session_id: `${account}-limits`, ...numbers },
    { authorization: `Bearer ${agent.secret}`, "x-morndo-lane": "usage-collector", "x-morndo-account": account });
  expect(reply.status, `status line of ${account}`).toBe(200);
}
const pair = (five: number, seven: number) => ({ rate_limits: {
  five_hour: { used_percentage: five, resets_at: FIVE_RESET / 1_000 }, seven_day: { used_percentage: seven, resets_at: WEEK_RESET / 1_000 },
} });
const cursorWindows = (cursor: number, other: number) => ({ limits: [
  { label: "Cursor models (weekly)", used_percentage: cursor, resets_at: WEEK_RESET / 1_000 },
  { label: "Other models (weekly)", used_percentage: other, resets_at: WEEK_RESET / 1_000 },
] });
const rowsOf = async (rig: Awaited<ReturnType<typeof start>>) => {
  const { status, body } = await rig.get("usage");
  return expectContract<UsageView>("UsageView", status, body).subscriptions
    .map(({ name, state, meters }) => [name, state, meters.map(meter => [meter.what, meter.used])]);
};

it.each([
  ["the reporting node when both logins are unknown", "unknown", true, "south"],
  ["the first node when the reading has no node", "unknown", false, "north"],
  ["the signed-in node even when the other node reported", "ok", true, "north"],
] as const)("shows one Cursor Usage row for %s", async (_name, signedIn, namesNode, expectedNode) => {
  const unknown: AccountRow = { name: "main", signedIn: "unknown", retired: false, email: null, plan: null };
  const rig = await start({
    north: { cursor: [signedIn === "ok" ? row("main", "editor@example.com", "Birch") : unknown] },
    south: { cursor: [unknown] },
  });
  if (namesNode) {
    await rig.reading("cursor", [{ id: "Cursor models (weekly)", used_percent: 60, resets_at: WEEK_RESET / 1_000 }], "south", "cli-screen");
  } else {
    await statusLine(rig, "cursor", { limits: cursorWindows(60, 8).limits.slice(0, 1) });
  }
  expect(await rowsOf(rig)).toEqual([
    [`Cursor · main (${expectedNode})`, "standingBy", [["Cursor models (weekly)", 0.6]]],
  ]);
});

it("Codex and Cursor logins have the numbers that came as a status line", async () => {
  const rig = await start({ north: {
    claude: [row("a1", "kite@example.com", "max")],
    codex: [row("main", "own@example.com", "plus"), row("codex-a", "thread@example.com", "plus"), row("codex-b", "quill@example.com", "plus")],
    cursor: [row("main", "editor@example.com", "pro")],
  } });
  await statusLine(rig, "a1", pair(86, 41));
  await statusLine(rig, "codex-a", pair(42, 17));
  await statusLine(rig, "codex-b", pair(100, 60));
  await statusLine(rig, "cursor", cursorWindows(62, 8));

  expect(await rowsOf(rig)).toEqual([
    ["Anthropic · a1 (north)", "near", [["5 hours", 0.86], ["Week", 0.41]]],
    ["OpenAI · codex-a (north)", "standingBy", [["5 hours", 0.42], ["Week", 0.17]]],
    ["OpenAI · codex-b (north)", "limit", [["5 hours", 1], ["Week", 0.6]]],
    ["OpenAI · main (north)", "standingBy", []],
    ["Cursor · main (north)", "standingBy", [["Cursor models (weekly)", 0.62], ["Other models (weekly)", 0.08]]],
  ]);
  expect((await accountsOf(rig)).accounts.find(account => account.name === "codex-b")?.state).toBe("limit");
});

it("the numbers of the one Codex login on a node come under codex, and are not a second row", async () => {
  const rig = await start({ north: { codex: [row("main", "thread@example.com", "plus")] } });
  await statusLine(rig, "codex", pair(42, 17));
  expect(await rowsOf(rig)).toEqual([["OpenAI · main (north)", "standingBy", [["5 hours", 0.42], ["Week", 0.17]]]]);
});

it("keeps the newest Codex meters after a session-only report under the older alias", async () => {
  const rig = await start({ north: { codex: [row("main", "thread@example.com", "plus")] } });
  await statusLine(rig, "codex", pair(20, 10));
  now += 1_000;
  await statusLine(rig, "main", pair(95, 10));
  now += 1_000;
  await statusLine(rig, "codex", {});

  expect(await rowsOf(rig)).toEqual([["OpenAI · main (north)", "near", [["5 hours", 0.95], ["Week", 0.1]]]]);
});

// A node can run a plan's lanes on a token of it, without the login: the Manager's node does.
it("a lane on a node without the plan's login counts on the plan's Usage row, and on no login", async () => {
  const rig = await start({
    north: { claude: [row("a3", "kite@example.com", "team")] }, south: { claude: [row("main", "own@example.com", "max")] },
  }, ["writer"], new Map(), ["manager"]);
  await rig.reportLane("writer", "a3");
  await rig.reportLane("manager", "a3", "south");

  const { status, body } = await rig.get("usage");
  const usage = expectContract<UsageView>("UsageView", status, body);
  expect(usage.subscriptions.map(({ name, lanes }) => [name, lanes])).toEqual([["Anthropic · a3 (north)", 2], ["Anthropic · main (south)", 0]]);
  expect((await accountsOf(rig)).accounts.map(({ name, lanes }) => [name, lanes])).toEqual([["a3", 1], ["main", 0]]);
});

it.each([
  ["of two kinds", { north: { claude: [row("a3", "kite@example.com", "team")], codex: [row("a3", "thread@example.com", "plus")] } }],
  ["of one kind", { north: { claude: [row("a3", "kite@example.com", "team")] }, south: { claude: [row("a3", "other@example.com", "max")] } }],
] as const)("a lane under a name that two plans %s have counts on neither", async (_label, rows) => {
  const rig = await start(rows as unknown as NodeAccounts, [], new Map(), [], ["manager"]);
  await rig.reportLane("manager", "a3", "west");
  const { status, body } = await rig.get("usage");
  expect(expectContract<UsageView>("UsageView", status, body).subscriptions.map(({ lanes }) => lanes)).toEqual([0, 0]);
});

it("a login that is itself called codex keeps its numbers, and the one in Codex's own folder has none", async () => {
  const rig = await start({ north: { codex: [row("main", "own@example.com", "plus"), row("codex", "thread@example.com", "plus")] } });
  await statusLine(rig, "codex", pair(42, 17));
  expect(await rowsOf(rig)).toEqual([
    ["OpenAI · codex (north)", "standingBy", [["5 hours", 0.42], ["Week", 0.17]]], ["OpenAI · main (north)", "standingBy", []],
  ]);
});

it("a Codex plan with a limit of its own beside the two windows keeps all three", async () => {
  const rig = await start({ north: { codex: [row("codex-a", "thread@example.com", "pro")] } });
  await statusLine(rig, "codex-a", { ...pair(42, 17), limits: [{ label: "Spark", used_percentage: 5, resets_at: WEEK_RESET / 1_000 }] });
  expect(await rowsOf(rig)).toEqual([["OpenAI · codex-a (north)", "standingBy", [["5 hours", 0.42], ["Week", 0.17], ["Spark", 0.05]]]]);
});

it("Cursor's numbers have a row of their own while no node reports the login", async () => {
  const rig = await start();
  await statusLine(rig, "cursor", cursorWindows(62, 8));
  expect(await rowsOf(rig)).toEqual([["Cursor · cursor", "standingBy", [["Cursor models (weekly)", 0.62], ["Other models (weekly)", 0.08]]]]);
});

it("leaves unprofiled usage unassigned when the same kind and name have different known emails", async () => {
  const rig = await start({
    north: { claude: [row("main", "sample@example.com", "Maple")] },
    south: { claude: [row("main", "other@example.com", "Maple")] },
  });
  await rig.reading("default", [fiveHour(100)]);
  expect((await accountsOf(rig)).accounts.map(({ state, meters }) => [state, meters])).toEqual([
    ["signedIn", []], ["signedIn", []],
  ]);
});

it("a closed lane stops counting even while it remains in the fleet listing", async () => {
  const rig = await start({ north: { claude: [row("main", "sample@example.com", "Maple")] } }, ["builder"]);
  await rig.reportLane("builder", "default");
  // Keep the roster entry to model the interval before the fleet reports the pane's removal.
  rig.fleet.intercept("lane.stop", async () => ({ ok: true, result: { ok: true } }));
  const owner = { hub: rig.hub, cookie: rig.owner };
  const { id } = await rosterLane(owner, "builder");
  const feed = await openFeed(rig.hub, "/api/cockpit/feed?after=999999", rig.owner);
  try {
    const types = () => feed.messages.map(raw => (JSON.parse(raw) as { type: string }).type);
    await expect.poll(types).toContain("feed.reset");
    expect((await accountsOf(rig)).accounts[0]?.lanes).toBe(1);
    expect((await send(owner, { type: "lane.act", laneId: id, act: "close" })).status).toBe(200);
    expect(rig.observation.snapshot().workers.map(worker => worker.name)).toContain("builder");
    expect((await accountsOf(rig)).accounts[0]?.lanes).toBe(0);
    await expect.poll(types).toContain("usage.changed");
  } finally {
    feed.ws.terminate();
  }
});

it("watches usage only while an owner feed is open", async () => {
  const rig = await start({ north: { claude: [row("main", "sample@example.com", "Maple")] } });
  const member = await makeFixtureMember(rig.hub, "active");
  const path = "/api/cockpit/feed?after=999999";
  const memberFeed = await openFeed(rig.hub, path, member.cookie);
  const view = vi.spyOn(rig.hub.usage, "view");
  // The hub stops watching when it sees the owner's connection close, which can be after this end has.
  let watching = 0;
  const subscribe = rig.hub.usage.subscribe.bind(rig.hub.usage);
  vi.spyOn(rig.hub.usage, "subscribe").mockImplementation(listener => {
    const stop = subscribe(listener);
    watching += 1;
    return () => { watching -= 1; return stop(); };
  });
  const types = (feed: typeof memberFeed) => feed.messages.map(raw => (JSON.parse(raw) as { type: string }).type);
  try {
    await expect.poll(() => types(memberFeed)).toContain("feed.reset");
    await rig.reading("main", [fiveHour(20)]);
    expect(view).not.toHaveBeenCalled();

    const ownerFeed = await openFeed(rig.hub, path, rig.owner);
    try {
      await expect.poll(() => types(ownerFeed)).toContain("feed.reset");
      now += 60_000;
      await rig.reading("main", [fiveHour(35)]);
      await expect.poll(() => types(ownerFeed)).toContain("usage.changed");
      expect(view).toHaveBeenCalled();
      expect(watching).toBe(1);
      await new Promise<void>(resolve => { ownerFeed.ws.once("close", resolve); ownerFeed.ws.close(); });
      await expect.poll(() => watching).toBe(0);
    } finally {
      ownerFeed.ws.terminate();
    }

    view.mockClear();
    now += 60_000;
    await rig.reading("main", [fiveHour(50)]);
    expect(view).not.toHaveBeenCalled();
    expect(types(memberFeed)).not.toContain("usage.changed");

    const resumed = await openFeed(rig.hub, path, rig.owner);
    try {
      const changes = () => types(resumed).filter(type => type === "usage.changed");
      await expect.poll(changes, { timeout: 2_000 }).toHaveLength(1);
      now += 60_000;
      await rig.reading("main", [fiveHour(35)]);
      await expect.poll(changes, { timeout: 2_000 }).toHaveLength(2);
    } finally {
      resumed.ws.terminate();
    }
  } finally {
    vi.restoreAllMocks();
    memberFeed.ws.terminate();
  }
});
