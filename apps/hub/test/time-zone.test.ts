import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ledgerReader } from "../src/adapters/ledger.ts";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { hubTimeZone } from "../src/application/time-zone.ts";
import { runHub, spawnHubSync } from "./cli-teardown.ts";
import { readCockpit } from "./helpers/cockpit.ts";
import { machineZone } from "./helpers/time-zone.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let dir: string;
let hub: InProcessHub | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "morndo-zone-"));
  openKeyring({ path: join(dir, "record-keys.json") });
});
afterEach(async () => {
  await hub?.close();
  hub = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function consoleOptions() {
  return {
    env: { PATH: process.env.PATH, HOME: dir, MORNDO_HOME: dir, MORNDO_RECORD_KEYS: join(dir, "record-keys.json"), TZ: "Asia/Tokyo" },
    timeout: 10_000,
  };
}

function morndo(...args: string[]) {
  return runHub(["time-zone", ...args], consoleOptions());
}

it("prints help and refuses bad arguments before opening the hub", () => {
  const run = (...args: string[]) => spawnHubSync(["time-zone", ...args], { ...consoleOptions(), encoding: "utf8" });
  expect(run("--help")).toMatchObject({ status: 0, stdout: expect.stringContaining("usage: morndo time-zone"), stderr: "" });
  for (const args of [["Sample/Unknown"], ["--bogus"], ["--machine", "Europe/Berlin"]]) {
    expect(run(...args)).toMatchObject({ status: 2, stdout: "", stderr: expect.stringContaining("morndo time-zone:") });
  }
  expect(readdirSync(dir)).toEqual(["record-keys.json"]);
});

it("uses the console change for the next workspace and brief reads on the same hub", async () => {
  machineZone("Asia/Tokyo");
  hub = await startInProcessHub({ dataDir: dir, officeName: "Sample Print Room", now: () => Date.parse("2026-10-01T04:30:00Z") });
  const cookie = await hub.cookie();
  const read = (page: string) => readCockpit(hub!, "/api/cockpit/" + page, cookie);
  const manager = hub.agents.issue("Sample manager", "manager");
  const started = await fetch(hub.base + "/api/agent/brief/start", {
    method: "POST", headers: { authorization: `Bearer ${manager.secret}`, "x-morndo-lane": "manager" },
  });
  expect(started.status).toBe(200);
  expect(await read("workspace")).toMatchObject({ status: 200, body: { timezone: "Asia/Tokyo" } });
  expect(await read("brief")).toMatchObject({ status: 200, body: { nextBriefAt: "2026-10-01T18:00:00+09:00" } });
  expect(await morndo()).toMatchObject({ status: 0, stdout: "Asia/Tokyo (this machine)\n", stderr: "" });

  expect(await morndo("europe/berlin")).toMatchObject({ status: 0, stdout: "Europe/Berlin (set)\n", stderr: "" });
  expect(hub.store.setting("time_zone")).toBe("Europe/Berlin");
  expect(await morndo("Sample/Unknown")).toMatchObject({ status: 2, stderr: expect.stringContaining("Sample/Unknown") });
  expect(await morndo()).toMatchObject({ status: 0, stdout: "Europe/Berlin (set)\n", stderr: "" });
  expect(await read("workspace")).toMatchObject({ status: 200, body: { timezone: "Europe/Berlin" } });
  expect(await read("brief")).toMatchObject({ status: 200, body: { nextBriefAt: "2026-10-01T08:00:00+02:00" } });

  expect(await morndo("--machine")).toMatchObject({ status: 0, stdout: "Asia/Tokyo (this machine)\n", stderr: "" });
  expect(hub.store.db.prepare("SELECT value FROM settings WHERE key = ?").get("time_zone")).toBeUndefined();
  expect(await read("workspace")).toMatchObject({ status: 200, body: { timezone: "Asia/Tokyo" } });
  expect(await read("brief")).toMatchObject({ status: 200, body: { nextBriefAt: "2026-10-01T18:00:00+09:00" } });
});

it("reports the canonical name for a setting already stored in lower case", async () => {
  hub = await startInProcessHub({ dataDir: dir, officeName: "Sample Print Room" });
  hub.store.saveSetting("time_zone", "europe/berlin");
  const got = await readCockpit(hub, "/api/cockpit/workspace", await hub.cookie());
  expect(got).toMatchObject({ status: 200, body: { timezone: "Europe/Berlin" } });
  expect(await morndo()).toMatchObject({ status: 0, stdout: "Europe/Berlin (set)\n", stderr: "" });
});

it("uses UTC when neither the setting nor the machine names a zone", async () => {
  expect(hubTimeZone(undefined, () => undefined)).toEqual({ zone: "UTC", source: "UTC fallback" });
  machineZone("Sample/Machine");
  hub = await startInProcessHub({ officeName: "Sample Print Room" });
  hub.store.saveSetting("time_zone", "Sample/Unknown");
  const got = await readCockpit(hub, "/api/cockpit/workspace", await hub.cookie());
  expect(got).toMatchObject({ status: 200, body: { timezone: "UTC" } });
});

it("reads date-only ledger deadlines again when the hub zone changes", () => {
  const path = join(dir, "ledger.json");
  writeFileSync(path, JSON.stringify({ needsYou: [{ id: "sample-proof", item: "Check the sample proof", deadline: "2026-10-14" }] }));
  let zone = "Asia/Tokyo";
  const read = ledgerReader(path, () => 0, () => zone);
  expect(read()).toMatchObject({ ok: true, items: [{ deadline: Date.parse("2026-10-14T14:59:59Z") }] });
  zone = "Europe/Berlin";
  expect(read()).toMatchObject({ ok: true, items: [{ deadline: Date.parse("2026-10-14T21:59:59Z") }] });
});
