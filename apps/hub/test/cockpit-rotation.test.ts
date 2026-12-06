// A new Claude lane with no account named is filed on the node's login with the most room (D5). The node already
// takes an account on session.create; the hub does not pass one yet, and Usage does not mark the login a new lane
// would get. These tests lock that choice. Synthetic nodes, logins and readings only.
import type { AccountsView, Meter, UsageView } from "@morndo/cockpit-api";
import type { AccountRow, UsageReadingsBody } from "@morndo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignInService, type SignInFleet } from "../src/application/signin-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { fakeSessionFleet, type SessionFleet } from "./helpers/session-fleet.ts";

// lane.file's contract has no account field, and this round does not add one. Validation would reject the owner's
// name before the hub could keep it. While a test files a named account, validation sees the body without that
// field and the hub still runs the original body, so a kept name is the one session.create is given.
const acceptNamedAccount = vi.hoisted(() => ({ on: false }));
vi.mock("@morndo/cockpit-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@morndo/cockpit-api")>();
  return {
    ...actual,
    commandErrors(body: unknown) {
      if (!acceptNamedAccount.on || body === null || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, "account")) {
        return actual.commandErrors(body);
      }
      const rest = { ...(body as Record<string, unknown>) };
      delete rest.account;
      return actual.commandErrors(rest);
    },
  };
});

const START = Date.parse("2026-09-10T09:00:00Z");
const HOUR = 60 * 60_000;
// 5-hour used percent, hours until that reset, then the week the same way. Week resets are at least 2 hours out,
// so a floor of one hour cannot reorder pressure. Room is the 5-hour window under 90 and the week under 95.
type Windows = readonly [number, number, number, number];
type ClaudeLogin = {
  name: string;
  signedIn?: "ok" | "missing";
  retired?: boolean;
  usage?: Windows;
  limit?: boolean;
};
type NodeSpec = { claude?: ClaudeLogin[]; cursor?: boolean };
type Rig = { hub: InProcessHub; fleet: SessionFleet; cookie: string; host: string };

// spruce has room and the most week left per hour to its reset (60 / 48). cedar and main have room and less.
// tight is exactly 90 on the 5-hour window and wide exactly 95 on the week; both would outrank spruce if the
// line were inclusive. fresh has no reading. ample, on another node, has more room than any of them.
const HARBOR: ClaudeLogin[] = [
  { name: "spruce", usage: [20, 4, 40, 48] },
  { name: "cedar", usage: [40, 1, 80, 120] },
  { name: "main", usage: [80, 1, 80, 168] },
  { name: "tight", usage: [90, 1, 20, 24] },
  { name: "wide", usage: [20, 1, 95, 2] },
  { name: "fresh" },
];
const AMPLE: ClaudeLogin = { name: "ample", usage: [4, 1, 4, 24] };
// spent is at a limit and has the most pressure. old is retired and away is signed out; both outrank spruce too.
const BARRED: ClaudeLogin[] = [
  { name: "spent", usage: [20, 1, 20, 12], limit: true },
  { name: "old", usage: [20, 1, 20, 24], retired: true },
  { name: "away", usage: [20, 1, 20, 48], signedIn: "missing" },
  { name: "spruce", usage: [40, 4, 50, 48] },
];
// languid has less week left than brisk, and a later 5-hour reset, but more left per hour (50 / 24 against 90 / 144).
const PRESSURE: ClaudeLogin[] = [
  { name: "languid", usage: [20, 4, 50, 24] },
  { name: "brisk", usage: [20, 1, 10, 144] },
];
// The same pressure (40 / 40 and 80 / 80). zephyr's 5-hour window resets first; amber sorts first by name.
const TIE: ClaudeLogin[] = [
  { name: "zephyr", usage: [20, 1, 60, 40] },
  { name: "amber", usage: [20, 5, 20, 80] },
];

let now = START;
let hub: InProcessHub | undefined;
let fleet: SessionFleet | undefined;
let seq = 0;

afterEach(async () => {
  acceptNamedAccount.on = false;
  try { await hub?.close(); }
  finally {
    fleet?.restore();
    hub = undefined;
    fleet = undefined;
  }
});

function claudeRow(login: ClaudeLogin): AccountRow {
  return {
    name: login.name, email: `${login.name}@example.com`, plan: "Larch",
    signedIn: login.signedIn ?? "ok", retired: login.retired === true,
  };
}

const cursorMain = (): AccountRow => ({ name: "main", email: "editor@example.com", plan: "Birch", signedIn: "ok", retired: false });

function accountsFleet(nodes: Record<string, NodeSpec>): SignInFleet {
  return {
    nodes: async () => Object.keys(nodes),
    op: (async (node: string, op: string, args: Record<string, unknown>) => {
      if (op !== "signin.accounts") return { ok: false, error: { code: "unknown_op", executed: "no", message: "not used" } };
      const spec = nodes[node];
      const accounts = args.runtime === "claude" ? (spec?.claude ?? []).map(claudeRow)
        : args.runtime === "cursor" && spec?.cursor === true ? [cursorMain()]
        : [];
      return { ok: true, result: { accounts } };
    }) as SignInFleet["op"],
  };
}

async function reading(rig: Rig, secret: string, account: string, windows: Windows, node: string) {
  const [fiveUsed, fiveHours, weekUsed, weekHours] = windows;
  const body: UsageReadingsBody = {
    source: "claude-usage", node, captured_at: now / 1000,
    windows: [
      { id: "five_hour", used_percent: fiveUsed, resets_at: (START + fiveHours * HOUR) / 1000, length_mins: 300 },
      { id: "seven_day", used_percent: weekUsed, resets_at: (START + weekHours * HOUR) / 1000, length_mins: 10080 },
    ],
  };
  const response = await rig.hub.post("/api/agent/usage/readings", body, {
    authorization: `Bearer ${secret}`, "x-morndo-lane": "collector", "x-morndo-account": account,
  });
  expect(response.status, response.status === 200 ? "" : await response.text()).toBe(200);
}

async function markLimit(rig: Rig, secret: string, account: string) {
  const response = await rig.hub.post("/api/agent/usage/limit", {
    kind: "usage_limit", account, back_at: Math.floor((START + 3 * HOUR) / 1000), by: "sample-lane",
  }, { authorization: `Bearer ${secret}` });
  expect(response.status, response.status === 200 ? "" : await response.text()).toBe(200);
}

async function start(nodes: Record<string, NodeSpec>, host = "harbor"): Promise<Rig> {
  await hub?.close();
  fleet?.restore();
  now = START;
  const session = fakeSessionFleet({ node: host, claude: "ok" });
  fleet = session;
  const signin = new SignInService({ fleet: accountsFleet(nodes), now: () => now, audit: () => {} });
  const running = await startInProcessHub({
    officeName: "Sample Annex", now: () => now, signin, fleetSocket: "/sample/fleet.sock",
  });
  hub = running;
  await signin.sweep();
  const cookie = await signedCookie(running);
  const rig: Rig = { hub: running, fleet: session, cookie, host };
  const collector = running.agents.issue("collector", "worker", ["usage-pool"]).secret;
  const manager = running.agents.issue("sample-manager", "manager").secret;
  for (const [node, spec] of Object.entries(nodes)) {
    for (const login of spec.claude ?? []) {
      if (!login.usage) continue;
      await reading(rig, collector, login.name, login.usage, node);
      if (login.limit === true) await markLimit(rig, manager, login.name);
    }
  }
  return rig;
}

async function accountsOf(rig: Rig) {
  const got = await readCockpit(rig.hub, "/api/cockpit/accounts", rig.cookie);
  return expectContract<AccountsView>("AccountsView", got.status, got.body);
}

async function usageOf(rig: Rig) {
  const got = await readCockpit(rig.hub, "/api/cockpit/usage", rig.cookie);
  return expectContract<UsageView>("UsageView", got.status, got.body);
}

function claude(view: AccountsView, node: string, name: string) {
  const found = view.accounts.find(account => account.node === node && account.kind === "claude" && account.name === name);
  expect(found, `${node}/${name}`).toBeTruthy();
  return found!;
}

const meterPairs = (meters: readonly Meter[]) => meters.map(meter => [meter.what, meter.used]);

async function filedAccount(rig: Rig, text: string, fields: Record<string, unknown> = {}) {
  seq += 1;
  const got = await readCockpit(rig.hub, "/api/cockpit/actions", rig.cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": `rotate-${seq}` },
    body: JSON.stringify({ type: "lane.file", engine: "claude", text, ...fields }),
  });
  expect(got.status, JSON.stringify(got.body)).toBe(200);
  const call = rig.fleet.creates().at(-1);
  expect(call, "session.create was not sent").toMatchObject({
    node: rig.host, op: "session.create", args: { title: text, engine: "claude", prompt: text },
  });
  return call?.args.account;
}

const usageName = (node: string, name: string) => `Anthropic \u00b7 ${name} (${node})`;
const nextOn = (view: UsageView, node: string) =>
  view.subscriptions.filter(item => item.note === `Next for new lanes on ${node}`).map(item => item.name);

describe("choosing an account for a new lane", () => {
  it("a lane filed with no account goes to the node's login with the most room", async () => {
    const rig = await start({ harbor: { claude: HARBOR, cursor: true }, inlet: { claude: [AMPLE] } });
    const view = await accountsOf(rig);
    expect(view.accounts.map(account => [account.node, account.kind, account.name, account.state])).toEqual([
      ["harbor", "claude", "cedar", "signedIn"],
      ["harbor", "claude", "fresh", "signedIn"],
      ["harbor", "claude", "main", "signedIn"],
      ["harbor", "claude", "spruce", "signedIn"],
      ["harbor", "claude", "tight", "signedIn"],
      ["harbor", "claude", "wide", "signedIn"],
      ["inlet", "claude", "ample", "signedIn"],
      ["harbor", "cursor", "main", "signedIn"],
    ]);
    expect(meterPairs(claude(view, "harbor", "spruce").meters)).toEqual([["5 hours", 0.2], ["Week", 0.4]]);
    expect(meterPairs(claude(view, "harbor", "tight").meters)).toEqual([["5 hours", 0.9], ["Week", 0.2]]);
    expect(meterPairs(claude(view, "harbor", "wide").meters)).toEqual([["5 hours", 0.2], ["Week", 0.95]]);
    expect(meterPairs(claude(view, "harbor", "fresh").meters)).toEqual([]);
    expect(meterPairs(claude(view, "inlet", "ample").meters)).toEqual([["5 hours", 0.04], ["Week", 0.04]]);
    expect(await filedAccount(rig, "Check the harbor queue."), "the hub passes no account").toBe("spruce");

    // Nobody has room, so the login with no reading yet is next, ahead of the one outside the line.
    const quiet = await start({ harbor: { claude: [{ name: "fresh" }, { name: "tight", usage: [90, 1, 20, 24] }] } });
    expect(await filedAccount(quiet, "Check the quiet queue."), "the hub passes no account").toBe("fresh");
  });

  it("a login at its limit, retired or signed out is never chosen", async () => {
    const rig = await start({ harbor: { claude: BARRED, cursor: true } });
    const view = await accountsOf(rig);
    expect(view.accounts.filter(account => account.node === "harbor" && account.kind === "claude").map(account => [account.name, account.state])).toEqual([
      ["away", "signedOut"], ["old", "retired"], ["spent", "limit"], ["spruce", "signedIn"],
    ]);
    expect(meterPairs(claude(view, "harbor", "spent").meters)).toEqual([["5 hours", 0.2], ["Week", 0.2]]);
    expect(await filedAccount(rig, "Check the spare queue."), "the hub passes no account").toBe("spruce");
  });

  it("between two with room, the one with more week left per hour to its reset goes first", async () => {
    const rig = await start({ harbor: { claude: PRESSURE, cursor: true } });
    const view = await accountsOf(rig);
    expect(meterPairs(claude(view, "harbor", "languid").meters)).toEqual([["5 hours", 0.2], ["Week", 0.5]]);
    expect(meterPairs(claude(view, "harbor", "brisk").meters)).toEqual([["5 hours", 0.2], ["Week", 0.1]]);
    expect(await filedAccount(rig, "Check the weekly queue."), "the hub passes no account").toBe("languid");

    const tie = await start({ harbor: { claude: TIE } });
    const tied = await accountsOf(tie);
    expect(meterPairs(claude(tied, "harbor", "zephyr").meters)).toEqual([["5 hours", 0.2], ["Week", 0.6]]);
    expect(meterPairs(claude(tied, "harbor", "amber").meters)).toEqual([["5 hours", 0.2], ["Week", 0.2]]);
    expect(await filedAccount(tie, "Check the reset queue."), "the hub passes no account").toBe("zephyr");
  });

  it("a lane filed with an account named keeps it", async () => {
    const rig = await start({
      harbor: { claude: [
        { name: "spruce", usage: [20, 4, 20, 48] },
        { name: "cedar", usage: [70, 1, 80, 120] },
      ], cursor: true },
    });
    const view = await accountsOf(rig);
    expect(meterPairs(claude(view, "harbor", "spruce").meters)).toEqual([["5 hours", 0.2], ["Week", 0.2]]);
    expect(meterPairs(claude(view, "harbor", "cedar").meters)).toEqual([["5 hours", 0.7], ["Week", 0.8]]);
    acceptNamedAccount.on = true;
    try {
      expect(await filedAccount(rig, "Check the named queue.", { account: "cedar" }), "the hub passes no account").toBe("cedar");
    } finally {
      acceptNamedAccount.on = false;
    }
  });

  it("with no login that can work, the lane is created as before, with no account", async () => {
    const rig = await start({ harbor: { claude: BARRED.filter(login => login.name !== "spruce"), cursor: true } });
    const view = await accountsOf(rig);
    expect(view.accounts.filter(account => account.node === "harbor" && account.kind === "claude").map(account => [account.name, account.state])).toEqual([
      ["away", "signedOut"], ["old", "retired"], ["spent", "limit"],
    ]);
    expect(await filedAccount(rig, "Check the empty queue.")).toBeUndefined();
    expect(rig.fleet.creates().at(-1)?.args).not.toHaveProperty("account");
  });

  it("usage names, on each node, the login a new lane would get", async () => {
    const rig = await start({
      harbor: { claude: HARBOR, cursor: true },
      inlet: { claude: [{ name: "quiet" }, { name: "narrow", usage: [90, 1, 20, 24] }] },
      ridge: { claude: [{ name: "spent", usage: [20, 1, 20, 12], limit: true }] },
    });
    const view = await usageOf(rig);
    expect(view.subscriptions.map(item => item.name)).toEqual(expect.arrayContaining([
      usageName("harbor", "spruce"), usageName("inlet", "quiet"), usageName("ridge", "spent"),
    ]));
    expect(nextOn(view, "harbor"), "Usage names none").toEqual([usageName("harbor", "spruce")]);
    expect(nextOn(view, "inlet"), "Usage names none").toEqual([usageName("inlet", "quiet")]);
    expect(nextOn(view, "ridge")).toEqual([]);
  });
});
