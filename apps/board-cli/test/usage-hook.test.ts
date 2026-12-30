import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageHook } from "../src/usage-hook.ts";

const hour = 3_600_000;
const firstRead = 1_800_000_000_000;
const firstRenewal = firstRead + hour;
const seat = "1234567890abcdef";
const otherSeat = "abcdef1234567890";
const shortId = "1111111111111111";
const weeklyId = "2222222222222222";
const silent = { code: 0, stdout: "", stderr: "" };
const localTime = (at: number) => new Date(at).toLocaleString(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

let stateHome: string;
let answer: object;
let expired: boolean;
let now: number;
let requests: number;

function windowReading(leftPercent: number, renewsAt: number | null, measuredAt: number, id = shortId, title = "5-hour", stale = false) {
  const level = leftPercent <= 10 ? "critical" : leftPercent <= 25 ? "warning" : "ok";
  return { id, title, leftPercent, renewsAt, level, measuredAt, stale };
}

function reading(leftPercent: number, renewsAt: number | null = firstRenewal, measuredAt = firstRead, forSeat = seat) {
  answer = {
    known: true, seat: forSeat,
    windows: [windowReading(leftPercent, renewsAt, measuredAt)],
  };
}

beforeEach(async () => {
  expired = false;
  now = firstRead;
  requests = 0;
  reading(60);
  stateHome = await mkdtemp(join(tmpdir(), "board-hook-"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(stateHome, { recursive: true, force: true });
});

const input = (session: string, event: string) => JSON.stringify({ session_id: session, hook_event_name: event });
const env = () => ({ XDG_STATE_HOME: stateHome, MORNDO_HUB: "http://hub.example.test",
  MORNDO_AGENT_TOKEN: "example-agent", MORNDO_LANE: "builder" });

async function hook(session = "session-plum", event = "UserPromptSubmit", print?: (line: string) => Promise<void>) {
  vi.stubGlobal("fetch", async () => {
    requests++;
    return Response.json(answer);
  });
  const lines: string[] = [];
  await usageHook(env(), async () => input(session, event), new AbortController().signal, () => expired,
    print ?? (async line => { lines.push(line); }), () => now);
  return lines;
}

function hookProcess(url: string) {
  return new Promise<typeof silent & { ms: number }>((resolve, reject) => {
    const start = performance.now();
    const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "../src/main.ts"), "usage", "--hook"], {
      env: { ...process.env, ...env(), MORNDO_HUB: url }, stdio: ["pipe", "pipe", "pipe"], timeout: 6000,
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (_code, signal) => { if (signal) reject(new Error(`hook exited on ${signal}`)); });
    child.once("close", code => {
      if (code === null) reject(new Error("hook was terminated"));
      else resolve({ code, stdout, stderr, ms: performance.now() - start });
    });
    child.stdin.on("error", reject);
    child.stdin.end(input("session-plum", "UserPromptSubmit"));
  });
}

async function expectLine(text: string, session?: string, event?: string) {
  expect(await hook(session, event)).toEqual([text]);
}

const warning = (left: number, renewal = firstRenewal) => `Usage: 5-hour ${left}% left (renews ${localTime(renewal)}).`;

describe("morndo-board usage --hook", () => {
  it("is silent at 60% left after consulting the hub", async () => {
    expired = true;
    expect(await hook()).toEqual([]);
    expect(requests).toBe(0);
    expired = false;
    expect(await hook()).toEqual([]);
    expect(requests).toBe(1);
  });

  it("says one line at 25% and stays silent next time", async () => {
    expect(await hook()).toEqual([]);
    reading(25);
    await expectLine(warning(25));
    expect(await hook()).toEqual([]);
  });

  it("says one line at 10% after an earlier warning", async () => {
    reading(25);
    await expectLine(warning(25));
    reading(10);
    await expectLine(warning(10));
    expect(await hook()).toEqual([]);
  });

  it("says one line after renewal once a fresh reading confirms the new window", async () => {
    reading(10);
    await expectLine(warning(10));
    answer = { known: true, seat, windows: [{ id: shortId, title: "5-hour", leftPercent: null, level: null, renewsAt: null, measuredAt: null, stale: false }] };
    expect(await hook()).toEqual([]);
    const next = firstRenewal + hour;
    reading(85, next, firstRenewal + 1);
    await expectLine(`Usage renewed: 5-hour 85% left (renews ${localTime(next)}).`);
    expect(await hook()).toEqual([]);
  });

  it("keeps two sessions' warnings independent", async () => {
    reading(25);
    await expectLine(warning(25), "session-plum", "SessionStart");
    await expectLine(warning(25), "session-lime");
    expect(await hook("session-plum")).toEqual([]);
    expect(await hook("session-lime")).toEqual([]);
  });

  it("exits 0 without output on a hub connection error", async () => {
    expect(await hookProcess("http://127.0.0.1:0")).toMatchObject(silent);
  });

  it("exits 0 without output when the hub never answers", async () => {
    const hub: Server = createServer(() => { requests++; });
    await new Promise<void>(resolve => hub.listen(0, "127.0.0.1", resolve));
    try {
      const result = await hookProcess(`http://127.0.0.1:${(hub.address() as AddressInfo).port}`);
      expect(result).toMatchObject(silent);
      expect(requests).toBe(1);
      expect(result.ms).toBeGreaterThan(1800);
      expect(result.ms).toBeLessThan(4000);
    } finally {
      await new Promise<void>(resolve => {
        hub.close(() => resolve());
        hub.closeAllConnections();
      });
    }
  });

  it("rejects a broken state file before printing", async () => {
    reading(25);
    await expectLine(warning(25));
    const dir = join(stateHome, "morndo", "usage-hook");
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    await writeFile(join(dir, files[0]!), "{broken");
    reading(10);
    await expect(hook()).rejects.toThrow(SyntaxError);
  });

  it("prints exactly the documented plain context line for both events", async () => {
    reading(10);
    await expectLine(warning(10), "session-plum", "SessionStart");
    await expectLine(warning(10), "session-lime", "UserPromptSubmit");
  });

  it("uses private state files and prunes old sessions", async () => {
    const dir = join(stateHome, "morndo", "usage-hook");
    await mkdir(dir, { recursive: true });
    const old = join(dir, `${"a".repeat(64)}.json`);
    await writeFile(old, "{}");
    const past = new Date(now - 31 * 24 * hour);
    await utimes(old, past, past);
    reading(25);
    await expectLine(warning(25));
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).not.toBe(`${"a".repeat(64)}.json`);
    expect((await stat(join(dir, files[0]!))).mode & 0o777).toBe(0o600);
  });

  it("announces a fresh 7% second cycle even with a stale weekly window", async () => {
    reading(10);
    await expectLine(warning(10));
    const measuredAt = firstRenewal + 1;
    const next = firstRenewal + hour;
    const weekly = windowReading(40, next + hour, firstRead, weeklyId, "Weekly", true);
    answer = { known: true, seat, windows: [windowReading(7, next, measuredAt, shortId, "5-hour", true), weekly] };
    expect(await hook()).toEqual([]);
    answer = { ...answer, windows: [windowReading(7, next, measuredAt), weekly] };
    await expectLine(warning(7, next));
    expect(await hook()).toEqual([]);
  });

  it("warns for a newly inserted first window with an equal title", async () => {
    const original = windowReading(10, firstRenewal, firstRead, weeklyId, "Weekly");
    answer = { known: true, seat, windows: [original] };
    await expectLine(`Usage: Weekly 10% left (renews ${localTime(firstRenewal)}).`);
    answer = { ...answer, windows: [windowReading(5, firstRenewal, firstRead, shortId, "Weekly"), original] };
    await expectLine(`Usage: Weekly (1) 5% left (renews ${localTime(firstRenewal)}).`);
    expect(await hook()).toEqual([]);
  });

  it("warns at 5% when a resumed session has moved to another seat", async () => {
    reading(10);
    await expectLine(warning(10));
    reading(5, firstRenewal, firstRead + 1000, otherSeat);
    await expectLine(warning(5), "session-plum", "SessionStart");
    expect(await hook()).toEqual([]);
  });

  it("rearms a window with no renewal time after a fresh ok reading", async () => {
    reading(10, null);
    await expectLine("Usage: 5-hour 10% left.");
    reading(60, null, firstRead + 1000);
    expect(await hook()).toEqual([]);
    reading(7, null, firstRead + 2000);
    await expectLine("Usage: 5-hour 7% left.");
  });

  it("can tell the warning again if stdout fails", async () => {
    reading(10);
    await expect(hook("session-plum", "UserPromptSubmit", async () => { throw new Error("stdout closed"); }))
      .rejects.toThrow("stdout closed");
    await expectLine(warning(10));
    expect(await hook()).toEqual([]);
  });

  it("announces an early reset and warns again before the old renewal", async () => {
    reading(10);
    await expectLine(warning(10));
    const next = firstRenewal + hour;
    reading(100, next, firstRead + 1000);
    await expectLine(`Usage renewed: 5-hour 100% left (renews ${localTime(next)}).`);
    reading(5, next, firstRead + 2000);
    await expectLine(warning(5, next));
    expect(await hook()).toEqual([]);
  });

  it("uses warning words for a sliding window that stays at 5%", async () => {
    reading(5);
    await expectLine(warning(5));
    const next = firstRenewal + hour;
    reading(5, next, firstRenewal - 1000);
    expect(await hook()).toEqual([]);
    reading(5, next, firstRenewal + 1);
    await expectLine(warning(5, next));
    expect(await hook()).toEqual([]);
  });

  it("rearms silently on a fresh ok reading with the same renewal time", async () => {
    reading(10);
    await expectLine(warning(10));
    reading(55, firstRenewal, firstRead + 1000);
    expect(await hook()).toEqual([]);
    reading(5, firstRenewal, firstRead + 2000);
    await expectLine(warning(5));
  });

  it("can tell a worse stale level but keeps it through a stale recovery", async () => {
    reading(25);
    await expectLine(warning(25));
    const next = firstRenewal + hour;
    answer = { known: true, seat, windows: [windowReading(5, next, firstRenewal + 1, shortId, "5-hour", true)] };
    await expectLine(`Usage: 5-hour 5% left, last read ${localTime(firstRenewal + 1)} (renews ${localTime(next)}).`);
    answer = { known: true, seat, windows: [windowReading(100, next, firstRenewal + 2, shortId, "5-hour", true)] };
    expect(await hook()).toEqual([]);
    reading(5, next, firstRenewal + 3);
    expect(await hook()).toEqual([]);
  });

  it("ignores an older recovery reading and rearms on a newer one", async () => {
    reading(10, firstRenewal, firstRead + 1000);
    await expectLine(warning(10));
    reading(100, firstRenewal + hour, firstRead);
    expect(await hook()).toEqual([]);
    reading(10, firstRenewal, firstRead + 2000);
    expect(await hook()).toEqual([]);
    reading(100, firstRenewal, firstRead + 3000);
    expect(await hook()).toEqual([]);
    reading(10, firstRenewal, firstRead + 4000);
    await expectLine(warning(10));
  });
});
