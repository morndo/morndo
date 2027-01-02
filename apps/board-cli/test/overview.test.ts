import { expect, it } from "vitest";
import { run } from "../src/cli.ts";

const sheet = {
  at: "2026-10-04T11:00:00Z", shippedSince: "2026-10-04T09:00:00Z", lede: null,
  projects: [], burns: [], shipped: [],
  work: { zone: "UTC", providers: [{ provider: "Sample Engine", days: [
    { date: "2026-10-04", hours: [100, 0, ...Array(22).fill(null)] },
    { date: "2026-10-03", hours: null },
  ] }] },
};
const agentPath = "/api/agent/overview";
const cockpitPath = "/api/cockpit/overview";

function cli(args: string[], replies: Response[], input = JSON.stringify(sheet)) {
  const calls: { method?: string; path: string; body: unknown }[] = [];
  const bodies: string[] = [];
  const files: string[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const done = run(["overview", ...args], { MORNDO_HUB: "https://hub.example.test", MORNDO_AGENT_TOKEN: "sample" }, {
    lane: async () => "sample-manager",
    readFile: async path => { files.push(path); return input; },
    fetch: async (url, init) => {
      const target = typeof url === "string" ? new URL(url) : url instanceof URL ? url : new URL(url.url);
      if (typeof init?.body === "string") bodies.push(init.body);
      calls.push({
        ...(init?.method !== undefined ? { method: init.method } : {}),
        path: target.pathname + target.search,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return replies.shift()!;
    },
    out: line => output.push(line), err: line => errors.push(line),
  });
  return { done, calls, bodies, files, output, errors };
}

it("reads the current version and sends the whole file using PUT", async () => {
  const { done, calls, files, output } = cli(["push", "kites.json"], [
    Response.json({ version: 4, sheet }), Response.json({ version: 5 }),
  ]);
  expect(await done).toBe(0);
  expect(files).toEqual(["kites.json"]);
  expect(calls).toEqual([
    { method: "GET", path: agentPath, body: null },
    { method: "PUT", path: cockpitPath, body: { expectedVersion: 4, sheet } },
  ]);
  expect(output).toEqual(["Saved overview version 5."]);
});

it("validates stdin in dry mode and prints the current sheet as JSON on show", async () => {
  const dry = cli(["push", "-", "--dry"], [Response.json({ version: 1 })]);
  expect(await dry.done).toBe(0);
  expect(dry.files).toEqual(["-"]);
  expect(dry.calls).toEqual([{ method: "PUT", path: cockpitPath + "?dry=1", body: { expectedVersion: 0, sheet } }]);
  expect(dry.output).toEqual(["Overview is valid."]);
  const show = cli(["show"], [Response.json({ sheet: null })]);
  expect(await show.done).toBe(0);
  expect(JSON.parse(show.output[0]!)).toEqual({ sheet: null });
});

it.each([false, true])("refuses a non-finite sheet number before any request (dry=%s)", async dry => {
  const input = JSON.stringify(sheet).replace("[100,0,", "[1e400,0,");
  const { done, calls, errors } = cli(["push", "-", ...(dry ? ["--dry"] : [])],
    [Response.json({ sheet: null, version: 1 }), Response.json({ version: 1 })], input);
  expect(await done).toBe(2);
  expect(calls).toEqual([]);
  expect(errors.join(" ")).toContain("/sheet/work/providers/0/days/0/hours/0");
});

it("preserves finite numbers in the request body", async () => {
  const numbers = "[0.100000000000000001,-0,";
  const input = JSON.stringify(sheet).replace("[100,0,", numbers);
  const { done, bodies } = cli(["push", "-", "--dry"], [Response.json({ version: 1 })], input);
  expect(await done).toBe(0);
  expect(bodies[0]).toContain(numbers);
});

it("prints the server's field pointer and refuses a stale write without retrying", async () => {
  const invalid = cli(["push", "-", "--dry"], [
    Response.json({ errors: [{ path: "/sheet/shipped/0/at", message: "Use a timestamp at or after shippedSince." }] }, { status: 422 }),
  ]);
  expect(await invalid.done).toBe(1);
  expect(invalid.errors.join(" ")).toContain("/sheet/shipped/0/at");
  const stale = cli(["push", "-"], [
    Response.json({ sheet: null }),
    Response.json({ detail: "The overview changed. Read the current sheet before pushing again." }, { status: 409 }),
  ]);
  expect(await stale.done).toBe(1);
  expect(stale.calls).toHaveLength(2);
  expect(stale.errors.join(" ")).toContain("The overview changed.");
});

it("refuses bad file JSON locally and reports an older hub clearly", async () => {
  const bad = cli(["push", "-"], [], "{");
  expect(await bad.done).toBe(2);
  expect(bad.calls).toEqual([]);
  const old = cli(["show"], [new Response("", { status: 404 })]);
  expect(await old.done).toBe(1);
  expect(old.errors.join(" ")).toContain("This hub does not support the overview yet.");
});

it("lists the required shipping cutoff and plain-text rule for the overview command", async () => {
  const help = cli(["--help"], []);
  expect(await help.done).toBe(0);
  expect(help.output[0]).toContain("shippedSince");
  expect(help.output[0]).toContain("without links");
  expect(help.calls).toEqual([]);
});
