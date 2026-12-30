import { describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";

const measuredAt = 1_800_000_000_000;
const renewsAt = measuredAt + 3_600_000;
const localTime = (at: number) => new Date(at).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

const current = {
  known: true, seat: "1234567890abcdef",
  windows: [{ id: "1111111111111111", title: "5-hour", leftPercent: 20, renewsAt, level: "warning", measuredAt, stale: false }],
};
const weeklyUnknown = { id: "2222222222222222", title: "Weekly", leftPercent: null, renewsAt: null, level: null, measuredAt: null, stale: false };

async function usageResult(response: Response, flags: string[] = []) {
  const out: string[] = [], err: string[] = [], paths: string[] = [];
  const code = await run(["usage", ...flags], {
    MORNDO_HUB: "https://hub.example.test/", MORNDO_AGENT_TOKEN: "example-agent", MORNDO_LANE: "builder",
  }, {
    fetch: async (url, init) => {
      paths.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
      expect(init?.headers).toMatchObject({ authorization: "Bearer example-agent", "x-morndo-lane": "builder" });
      return response;
    },
    lane: async () => null,
    out: line => out.push(line),
    err: line => err.push(line),
  });
  expect(paths).toEqual(["https://hub.example.test/api/agent/usage/mine"]);
  return { code, out, err };
}

async function usage(response: Response, flags: string[] = []) {
  const { code, out, err } = await usageResult(response, flags);
  expect({ code, err }, "usage should succeed with no diagnostic").toEqual({ code: 0, err: [] });
  return out;
}

describe("morndo-board usage", () => {
  it("gives the remaining amount and renewal in local time for known usage", async () => {
    expect(await usage(Response.json(current))).toEqual([`5-hour 20% left (renews ${localTime(renewsAt)}).`]);
  });

  it("puts known and unknown windows together in plain words", async () => {
    expect(await usage(Response.json({ ...current, windows: [...current.windows, weeklyUnknown] })))
      .toEqual([`5-hour 20% left (renews ${localTime(renewsAt)}). Weekly unknown.`]);
  });

  it("explains unknown usage and exits successfully", async () => {
    expect(await usage(Response.json({ known: false, reason: "no_account", windows: [] })))
      .toEqual(["Usage is unknown for this lane."]);
  });

  it("puts the reading time next to a stale amount", async () => {
    expect(await usage(Response.json({ ...current, windows: [{ ...current.windows[0], stale: true }] })))
      .toEqual([`5-hour 20% left, last read ${localTime(measuredAt)} (renews ${localTime(renewsAt)}).`]);
  });

  it("gives the time a blocked account is due back", async () => {
    const backAt = Date.now() + 3_600_000;
    expect(await usage(Response.json({ ...current, backAt })))
      .toEqual([`5-hour 20% left (renews ${localTime(renewsAt)}).`, `Usage is blocked until ${localTime(backAt)}.`]);
  });

  it("names the stale window and its older measurement without calling the short window stale", async () => {
    const weeklyAt = measuredAt - 3_600_000;
    const weekly = { ...current.windows[0], id: "2222222222222222", title: "Weekly", leftPercent: 40, measuredAt: weeklyAt, stale: true, renewsAt: null };
    expect(await usage(Response.json({ ...current, windows: [...current.windows, weekly] })))
      .toEqual([`5-hour 20% left (renews ${localTime(renewsAt)}). Weekly 40% left, last read ${localTime(weeklyAt)}.`]);
  });

  it("prints the unknown back time words if the time passed after the hub answered", async () => {
    expect(await usage(Response.json({ ...current, backAt: 1 })))
      .toEqual([`5-hour 20% left (renews ${localTime(renewsAt)}).`, "Usage is blocked. The back time is unknown."]);
  });

  it("prints exactly one JSON document under --json", async () => {
    const out = await usage(Response.json(current), ["--json"]);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual(current);
  });

  it("gives one plain sentence when an older hub answers 404", async () => {
    expect(await usage(new Response("Not found", { status: 404 }))).toEqual(["This hub does not support lane usage yet."]);
  });

  it("keeps stdout empty and exits 1 under --json when an older hub answers 404", async () => {
    expect(await usageResult(new Response("Not found", { status: 404 }), ["--json"])).toEqual({
      code: 1, out: [], err: ["This hub does not support lane usage yet."],
    });
  });
});
