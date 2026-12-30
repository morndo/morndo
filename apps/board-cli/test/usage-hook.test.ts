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

function reading(leftPercent: number, renewsAt = firstRenewal, measuredAt = firstRead) {
  answer = {
    known: true, stale: false, measuredAt,
    windows: [{ title: "5-hour", leftPercent, renewsAt, level: leftPercent <= 10 ? "critical" : leftPercent <= 25 ? "warning" : "ok" }],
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

function hook(session = "session-plum", event = "UserPromptSubmit") {
  return new Promise<typeof silent & { ms: number }>((resolve, reject) => {
    const start = performance.now();
    const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "../src/main.ts"), "usage", "--hook"], {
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
    answer = { known: true, stale: true, measuredAt: firstRead, windows: [{ title: "5-hour", leftPercent: null, level: null, renewsAt: null }] };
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
});
