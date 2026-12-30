import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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

let hub: Server;
let base: string;
let stateHome: string;
let answer: object;
let delay: number;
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
  delay = 0;
  requests = 0;
  reading(60);
  stateHome = await mkdtemp(join(tmpdir(), "board-hook-"));
  hub = createServer((req, res) => {
    if (req.url !== "/api/agent/usage/mine") { res.writeHead(404).end(); return; }
    requests++;
    const reply = () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    if (delay === 0) reply();
    else {
      const timer = setTimeout(reply, delay);
      res.once("close", () => clearTimeout(timer));
    }
  });
  await new Promise<void>(resolve => hub.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
});

async function closeHub() {
  if (hub.listening) await new Promise<void>((resolve, reject) => {
    hub.close(error => error ? reject(error) : resolve());
    hub.closeAllConnections();
  });
}

afterEach(async () => {
  await closeHub();
  await rm(stateHome, { recursive: true, force: true });
});

function hook(session = "session-plum", event = "UserPromptSubmit", preload?: string) {
  return new Promise<typeof silent & { ms: number }>((resolve, reject) => {
    const start = performance.now();
    const imports = preload ? ["--import", preload] : [];
    const child = spawn(process.execPath, ["--no-warnings", ...imports, join(import.meta.dirname, "../src/main.ts"), "usage", "--hook"], {
      env: { ...process.env, TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, XDG_STATE_HOME: stateHome,
        MORNDO_HUB: base, MORNDO_AGENT_TOKEN: "example-agent", MORNDO_LANE: "builder" },
      stdio: ["pipe", "pipe", "pipe"],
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
    child.stdin.end(JSON.stringify({ session_id: session, hook_event_name: event }));
  });
}

async function expectLine(text: string, session?: string, event?: string) {
  expect(await hook(session, event)).toMatchObject({ ...silent, stdout: `${text}\n` });
}

const warning = (left: number, renewal = firstRenewal) => `Usage: 5-hour ${left}% left (renews ${localTime(renewal)}).`;

describe("morndo-board usage --hook", () => {
  it("is silent at 60% left after consulting the hub", async () => {
    expect(await hook()).toMatchObject(silent);
    expect(requests).toBe(1);
  });

  it("says one line at 25% and stays silent next time", async () => {
    expect(await hook()).toMatchObject(silent);
    reading(25);
    await expectLine(warning(25));
    expect(await hook()).toMatchObject(silent);
  });

  it("says one line at 10% after an earlier warning", async () => {
    reading(25);
    await expectLine(warning(25));
    reading(10);
    await expectLine(warning(10));
    expect(await hook()).toMatchObject(silent);
  });

  it("says one line after renewal once a fresh reading confirms the new window", async () => {
    reading(10);
    await expectLine(warning(10));
    answer = { known: true, seat, windows: [{ id: shortId, title: "5-hour", leftPercent: null, level: null, renewsAt: null, measuredAt: null, stale: false }] };
    expect(await hook()).toMatchObject(silent);
    const next = firstRenewal + hour;
    reading(85, next, firstRenewal + 1);
    await expectLine(`Usage renewed: 5-hour 85% left (renews ${localTime(next)}).`);
    expect(await hook()).toMatchObject(silent);
  });

  it("keeps two sessions' warnings independent", async () => {
    reading(25);
    await expectLine(warning(25), "session-plum", "SessionStart");
    await expectLine(warning(25), "session-lime");
    expect(await hook("session-plum")).toMatchObject(silent);
    expect(await hook("session-lime")).toMatchObject(silent);
  });

  it("exits 0 without output when the hub is down", async () => {
    await closeHub();
    expect(await hook()).toMatchObject(silent);
  });

  it("exits 0 without output when the hub takes over two seconds", async () => {
    reading(10);
    delay = 4000;
    const result = await hook();
    expect(result).toMatchObject(silent);
    expect(requests).toBe(1);
    expect(result.ms).toBeLessThan(2750); // Includes Node startup on the shared machine.
  });

  it("exits 0 without output when the per-session state file is broken", async () => {
    reading(25);
    await expectLine(warning(25));
    const dir = join(stateHome, "morndo", "usage-hook");
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    await writeFile(join(dir, files[0]!), "{broken");
    reading(10);
    expect(await hook()).toMatchObject(silent);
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
    const past = new Date(Date.now() - 31 * 24 * hour);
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
    expect(await hook()).toMatchObject(silent);
    answer = { ...answer, windows: [windowReading(7, next, measuredAt), weekly] };
    await expectLine(`Usage renewed: 5-hour 7% left (renews ${localTime(next)}).`);
    expect(await hook()).toMatchObject(silent);
  });

  it("warns for a newly inserted first window with an equal title", async () => {
    const original = windowReading(10, firstRenewal, firstRead, weeklyId, "Weekly");
    answer = { known: true, seat, windows: [original] };
    await expectLine(`Usage: Weekly 10% left (renews ${localTime(firstRenewal)}).`);
    answer = { ...answer, windows: [windowReading(5, firstRenewal, firstRead, shortId, "Weekly"), original] };
    await expectLine(`Usage: Weekly (1) 5% left (renews ${localTime(firstRenewal)}).`);
    expect(await hook()).toMatchObject(silent);
  });

  it("warns at 5% when a resumed session has moved to another seat", async () => {
    reading(10);
    await expectLine(warning(10));
    reading(5, firstRenewal, firstRead + 1000, otherSeat);
    await expectLine(warning(5), "session-plum", "SessionStart");
    expect(await hook()).toMatchObject(silent);
  });

  it("rearms a window with no renewal time after a fresh ok reading", async () => {
    reading(10, null);
    await expectLine("Usage: 5-hour 10% left.");
    reading(60, null, firstRead + 1000);
    expect(await hook()).toMatchObject(silent);
    reading(7, null, firstRead + 2000);
    await expectLine("Usage: 5-hour 7% left.");
  });

  it("can tell the warning again if the process exits just before writing stdout", async () => {
    const preload = join(stateHome, "before-output.mjs");
    await writeFile(preload, `const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => {
  if (typeof chunk === "string" && chunk.startsWith("Usage: ")) process.exit(0);
  return write(chunk, ...args);
};
`);
    reading(10);
    expect(await hook("session-plum", "UserPromptSubmit", preload)).toMatchObject(silent);
    await expectLine(warning(10));
    expect(await hook()).toMatchObject(silent);
  });
});
