import type { AccountUsage } from "@morndo/domain";
import type { AccountsView } from "@morndo/protocol";
import { expect, it } from "vitest";
import { accountViews } from "../src/application/cockpit-views/accounts.ts";
import { usageMeterMeasuredAt, type MeteredAccountUsage } from "../src/application/usage-service.ts";

const now = Date.parse("2026-09-10T09:00:00Z");
const login = (node: string, runtime: AccountsView["runtime"], email: string | null): AccountsView => ({
  node, runtime, accounts: [{ name: "main", email, signedIn: email ? "ok" : "unknown", plan: null, retired: false }],
});

const usageFor = (account: string): AccountUsage => ({
  account, reportedAt: 0, fiveHour: null, sevenDay: null, spend: null, limits: null,
  onDemand: null, profile: null, sessions: [],
});

const codexReading = (account: string, usedPercentage: number, asOf: number | null): MeteredAccountUsage => ({
  ...usageFor(account),
  fiveHour: { usedPercentage, resetsAt: null },
  [usageMeterMeasuredAt]: asOf ?? -Infinity,
  sources: [{ source: "app-server", node: "birch", state: "available", since: null, asOf, reason: null, fix: null, hint: null }],
});

const view = (nodes: AccountsView[], usage: MeteredAccountUsage[]) => accountViews({
  now, nodes, usage, statusLineUsage: () => undefined, laneRecords: [], lanes: [],
}).usage.subscriptions.map(({ name, state, meters }) => [name, state, meters.map(meter => meter.used)]);

it.each([
  ["an older reading", now - 60_000],
  ["an undated reading", null],
] as const)("takes the newest Codex reading when main has %s", (_name, mainAt) => {
  const nodes = [login("birch", "codex", "reader@example.com")];
  const usage = [codexReading("main", 20, mainAt), codexReading("codex", 95, now)];
  expect(view(nodes, usage)).toEqual([["OpenAI · main (birch)", "near", [0.95]]]);
});

it("shows a shared seat at its limit on the confirmed Cursor login", () => {
  const nodes = [login("alder", "cursor", null), login("birch", "cursor", "editor@example.com")];
  const usage: AccountUsage = { ...usageFor("cursor"), seat: {
    state: "out", why: "usage_limit", since: now, backAt: null, owner: "derived", by: "sample-reporter", fix: null,
  } };
  expect(view(nodes, [usage])).toEqual([["Cursor · main (birch)", "limit", []]]);
});

it("shows an active Cursor seat limit alongside the meters from the other alias", () => {
  const nodes = [login("birch", "cursor", "editor@example.com")];
  const reading: AccountUsage = {
    ...usageFor("main"),
    limits: [{ label: "Cursor models", usedPercentage: 60, resetsAt: null, resetsOn: null }],
    sources: [{ source: "cli-screen", node: "birch", state: "available", since: null, asOf: now - 60_000, reason: null, fix: null, hint: null }],
  };
  const limit: AccountUsage = { ...usageFor("cursor"), seat: {
    state: "out", why: "usage_limit", since: now, backAt: null, owner: "derived", by: "sample-reporter", fix: null,
  } };
  expect(view(nodes, [reading, limit])).toEqual([["Cursor · main (birch)", "limit", [0.6]]]);
});
