import { expect, it } from "vitest";
import { run, type Io } from "../src/decide.ts";

const env = { MORNDO_HUB: "https://hub.example.test", MORNDO_AGENT_TOKEN: "sample", MORNDO_LANE: "sprout" };

function rig(status: number, reply: unknown) {
  const err: string[] = [];
  const calls: { method: string | undefined; path: string; query: Record<string, string> }[] = [];
  const io: Io = {
    fetch: async (url, init) => {
      const parsed = new URL(url instanceof Request ? url.url : url);
      calls.push({ method: init?.method, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams) });
      return Response.json(reply, { status });
    },
    lane: async () => "sprout",
    read: async () => "{}",
    out: () => {},
    err: line => err.push(line),
  };
  return { io, calls, err };
}

it("checks a JSON reference before sending a dry run", async () => {
  const { io, calls, err } = rig(200, { dry: true });
  io.read = async () => JSON.stringify({ ref: "wrong" });
  expect(await run(["new", "ask.json", "--json", "--dry"], env, io)).toBe(1);
  expect(calls).toEqual([]);
  expect(err[0]).toContain("ny-742");
});

it.each([
  ["bad_ref", "ny-742"],
  ["ref_taken", "already uses that reference"],
  ["too_many_open", "settle or withdraw"],
  ["not_allowed", "permission"],
  ["no_ledger", "leave out ref"],
  ["bad_text", "control character"],
  ["too_long", "300"],
  ["not_open", "no longer open"],
])("explains a hub refusal of %s", async (error, hint) => {
  const { io, err } = rig(422, { error });
  expect(await run(["new", "sample.json", "--json"], env, io)).toBe(1);
  expect(err[0]).toContain(hint);
});

it("sends --again together with --dry on new", async () => {
  const { io, calls } = rig(200, { dry: true, warnings: [] });
  expect(await run(["new", "sample.json", "--json", "--dry", "--again", "d-42"], env, io)).toBe(0);
  expect(calls).toEqual([{ method: "POST", path: "/api/agent/decisions", query: { dry: "1", again: "d-42" } }]);
});

it("sends --again on forward and prints each earlier answer as supplied", async () => {
  const text = "d-42 · 2026-10-02 · Choose a sample cover? · b: Blue · If it is really open again, file it with --again d-42";
  const { io, calls, err } = rig(422, { error: "brief_refused", problems: [{ level: "error", code: "already_answered", where: "headline", text }] });
  expect(await run(["forward", "d-43", "--again", "d-99"], env, io)).toBe(1);
  expect(calls).toEqual([{ method: "POST", path: "/api/agent/decisions/d-43/forward", query: { again: "d-99" } }]);
  expect(err).toEqual([`error already_answered (headline): ${text}`]);
});

it("treats a missing earlier match as a usage error", async () => {
  const text = "Use --again only when the hub names an earlier decision.";
  const { io, err } = rig(422, { problems: [{ level: "error", code: "bad_again", where: "again", text }] });
  expect(await run(["forward", "d-43", "--again", "d-99"], env, io)).toBe(2);
  expect(err).toEqual([text]);
});

it("requires a value after --again", async () => {
  const { io, calls, err } = rig(200, {});
  expect(await run(["forward", "d-43", "--again"], env, io)).toBe(2);
  expect(calls).toEqual([]);
  expect(err[0]).toMatch(/id after --again/);
});
