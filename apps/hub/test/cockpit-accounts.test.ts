import type { ApiError, Meter, UsageView } from "@morndo/cockpit-api";
import type { AccountProfile, SignInRuntime } from "@morndo/domain";
import type { AccountRow, UsageReadingsBody } from "@morndo/protocol";
import { afterEach, expect, it } from "vitest";
import { signinFleet } from "../src/adapters/fleet-adapters.ts";
import { SignInService } from "../src/application/signin-service.ts";
import { expectApiError, expectContract, openFeed, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { localNode, memoryBackend } from "./helpers/fake-fleet.ts";
import { fleetRig, observationFor, type FleetRig } from "./helpers/hub-mode.ts";
import { makeFixtureMember } from "./helpers/people.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

type NodeAccounts = Record<string, Partial<Record<SignInRuntime, AccountRow[]>>>;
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

async function start(rows: NodeAccounts = {}, lanes: string[] = [], profiles = new Map<string, AccountProfile>()) {
  now = START;
  const north = memoryBackend(Object.fromEntries(lanes.map((name, i) => [`%${i + 1}`, { name, cwd: `/work/${name}`, screen: "$ " }])));
  fleet = await fleetRig([
    localNode("south", "b1c2d3e4", memoryBackend({})),
    localNode("north", "a1b2c3d4", north),
  ]);
  fleet.fleet.intercept("signin.accounts", async ({ node, args }) => {
    const { runtime } = args as { runtime: SignInRuntime };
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
    hub: running, owner, get, sweep: () => signin.sweep(),
    async reading(account: string, windows: NonNullable<UsageReadingsBody["windows"]>, node = "north") {
      const body: UsageReadingsBody = { source: "claude-usage", node, captured_at: now / 1000, windows };
      const response = await running.post("/api/agent/usage/readings", body, {
        authorization: `Bearer ${collector.secret}`, "x-morndo-lane": "collector", "x-morndo-account": account,
      });
      expect(response.status, `usage reading for ${account}`).toBe(200);
    },
    async reportLane(lane: string, account: string) {
      const response = await running.post("/api/agent/usage", { session_id: `session-${lane}` }, {
        authorization: `Bearer ${collector.secret}`, "x-morndo-lane": lane, "x-morndo-account": account,
      });
      expect(response.status, `status line for ${lane}`).toBe(200);
      expect(running.store.laneAccount("north", lane)?.account, `account reported by ${lane}`).toBe(account);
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
