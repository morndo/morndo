import { describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";

const measuredAt = 1_800_000_000_000;
const renewsAt = measuredAt + 3_600_000;
const localTime = (at: number) => new Date(at).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

const current = {
  known: true, measuredAt, stale: false,
  windows: [{ title: "5-hour", leftPercent: 20, renewsAt, level: "warning" }],
};
const weeklyUnknown = { title: "Weekly", leftPercent: null, renewsAt: null, level: null };

async function usage(response: Response, flags: string[] = []) {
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
  expect({ code, err }, "usage should succeed with no diagnostic").toEqual({ code: 0, err: [] });
  expect(paths).toEqual(["https://hub.example.test/api/agent/usage/mine"]);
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
    expect(await usage(Response.json({ known: false, reason: "no_account", measuredAt: null, stale: false, windows: [] })))
      .toEqual(["Usage is unknown for this lane."]);
  });

  it("puts the reading time next to a stale amount", async () => {
    expect(await usage(Response.json({ ...current, stale: true })))
      .toEqual([`5-hour 20% left (renews ${localTime(renewsAt)}). Last reading ${localTime(measuredAt)} is stale.`]);
  });

  it("gives the time a blocked account is due back", async () => {
    expect(await usage(Response.json({ ...current, backAt: renewsAt })))
      .toEqual([`5-hour 20% left (renews ${localTime(renewsAt)}).`, `Usage is blocked until ${localTime(renewsAt)}.`]);
  });

  it("prints exactly one JSON document under --json", async () => {
    const out = await usage(Response.json(current), ["--json"]);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual(current);
  });

  it("gives one plain sentence when an older hub answers 404", async () => {
    expect(await usage(new Response("Not found", { status: 404 }))).toEqual(["This hub does not support lane usage yet."]);
  });
});
