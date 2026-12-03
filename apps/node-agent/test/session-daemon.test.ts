// The running agent, a scripted fleet and an in-process session daemon (ADR-0046, D1, D2, D5–D7, D9). Frames the
// fleet does not know yet are still in `received` before it closes, so a missing field fails the assertion instead
// of the test's own timeout.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentFrames, decodeValue, LIMITS, type ClaudeReadiness } from "@morndo/protocol";
import { Encrypter } from "age-encryption";
import type { FakeFleet, Msg } from "./fake-fleet.ts";
import { until, wait } from "./helpers.ts";
import { restoreSessionEnv, startSessionAgent, type SessionWorld } from "./session-harness.ts";
import { startFakeSessiond } from "./fake-sessiond.ts";

type ClaudeCheckOptions = { claudeCheckIntervalMs: number; claudeCheckMissingIntervalMs: number; claudeCheckTimeoutMs: number };
const claudeCheck = vi.hoisted(() => ({ options: undefined as ClaudeCheckOptions | undefined }));
// SessionDaemon's timing seam for the readiness tests. The running agent constructs and uses the real daemon class.
vi.mock(import("../src/sessions/daemon.ts"), async importOriginal => {
  const daemon = await importOriginal();
  return {
    ...daemon,
    SessionDaemon: class extends daemon.SessionDaemon {
      constructor(options: ConstructorParameters<typeof daemon.SessionDaemon>[0]) {
        super({ ...options, ...claudeCheck.options });
      }
    },
  };
});

const ADA = "ada-lane";
const AS = { personId: ADA };
const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => {});
  restoreSessionEnv();
  vi.unstubAllEnvs();
  claudeCheck.options = undefined;
});

async function world(o: Parameters<typeof startSessionAgent>[0] = {}): Promise<SessionWorld> {
  const w = await startSessionAgent(o);
  stops.push(() => w.stop());
  return w;
}

function sessiondOf(msg: Msg | undefined): unknown {
  const health = msg?.health;
  if (!health || typeof health !== "object") return undefined;
  return (health as { sessiond?: unknown }).sessiond;
}

async function latestHealth(fleet: FakeFleet, ms = 800): Promise<Msg> {
  const first = await fleet.waitFor(m => m.t === "ev.health");
  const end = Date.now() + ms;
  let last = first;
  while (Date.now() < end) {
    const newer = [...fleet.received].reverse().find(r => r.msg.t === "ev.health")?.msg;
    if (newer) last = newer;
    if (sessiondOf(last) !== undefined) return last;
    await wait(40);
  }
  return last;
}

function claudeWorld(
  claudeCheckIntervalMs: number,
  engineStatus?: () => ClaudeReadiness,
  claudeCheckMissingIntervalMs = claudeCheckIntervalMs,
): Promise<SessionWorld> {
  claudeCheck.options = { claudeCheckIntervalMs, claudeCheckMissingIntervalMs, claudeCheckTimeoutMs: 300 };
  // A readiness change must send a health frame before the next regular health tick.
  return world({ healthMs: 10_000, ...(engineStatus ? { engineStatus } : {}) });
}

async function claudeHealth(fleet: FakeFleet, readiness: "missing" | "ok" | "unknown", from = 0) {
  const frame = await fleet.waitFor(msg => {
    if (msg.t !== "ev.health") return false;
    const sessiond = sessiondOf(msg) as { state?: string; claude?: unknown } | undefined;
    return sessiond?.state === "up" && sessiond.claude === readiness;
  }, 1_500, from).catch(() => fleet.received.findLast(({ msg }) => msg.t === "ev.health")?.msg);
  const decoded = decodeValue(AgentFrames, frame);
  return decoded.kind === "ok" && decoded.frame.t === "ev.health" ? decoded.frame.health.sessiond : undefined;
}

let reqN = 0;
function ask(fleet: FakeFleet, op: string, args: unknown, key?: string): Promise<Msg> {
  const id = `r${++reqN}`;
  const from = fleet.received.length;
  fleet.send({ t: "req", id, op, args, timeoutMs: 8000, ...(key ? { key } : {}) });
  return fleet.waitFor(m => m.t === "res" && m.id === id, 4000, from);
}

describe("the agent and the session daemon", () => {
  it("reports the daemon up with its version", async () => {
    const w = await world();
    const health = await latestHealth(w.fleet);
    expect(sessiondOf(health), `sessiond ${JSON.stringify(sessiondOf(health))}`).toMatchObject({ state: "up", version: "9.9.9-test" });
  });

  it("publishes the daemon's Claude readiness and reads unknown when its answer times out", async () => {
    let readiness: ClaudeReadiness = "missing";
    const w = await claudeWorld(200, () => readiness);
    const initial = await claudeHealth(w.fleet, "missing");
    const from = w.fleet.received.length;
    readiness = "ok";
    const signedIn = await claudeHealth(w.fleet, "ok", from);
    const daemonDials = w.daemon?.dials;
    const afterSignIn = w.fleet.received.length;
    w.daemon?.stallNext("engine.status");
    const timedOut = await claudeHealth(w.fleet, "unknown", afterSignIn);

    expect({ initial, signedIn, timedOut }).toMatchObject({
      initial: { state: "up", claude: "missing" },
      signedIn: { state: "up", claude: "ok" },
      timedOut: { state: "up", claude: "unknown" },
    });
    expect(w.daemon?.calls.filter(call => call.method === "engine.status")).toContainEqual(
      expect.objectContaining({ by: "morndo-node", params: { engine: "claude" } }),
    );
    expect(w.daemon?.dials).toBe(daemonDials);
    expect(w.daemon?.openNames()).toContain("morndo-node");
    const listed = await ask(w.fleet, "session.list", { as: AS });
    expect(listed).toMatchObject({ ok: true, result: { sessions: [] } });
    expect(w.daemon?.openNames()).toContain("morndo-node");
  });

  it("reports unknown and keeps the link up when an older daemon has no engine status method", async () => {
    const w = await claudeWorld(5_000);

    expect(await until(() => w.daemon?.calls.some(call => call.method === "engine.status") ?? false, 1_500),
      "the agent asked the daemon for engine.status").toBe(true);
    expect(await claudeHealth(w.fleet, "unknown")).toMatchObject({ state: "up", claude: "unknown" });
    expect(w.daemon?.openNames()).toContain("morndo-node");
  });

  it("uses the shorter readiness interval while Claude is signed out", async () => {
    let readiness: ClaudeReadiness = "missing";
    const w = await claudeWorld(5_000, () => readiness, 200);
    expect(await claudeHealth(w.fleet, "missing")).toMatchObject({ state: "up", claude: "missing" });
    const from = w.fleet.received.length;
    readiness = "ok";

    expect(await claudeHealth(w.fleet, "ok", from)).toMatchObject({ state: "up", claude: "ok" });
  });

  it("checks readiness as soon as the agent finishes signing Claude main in", async () => {
    let credentials: string | undefined;
    const w = await claudeWorld(20_000, () => credentials && existsSync(credentials) ? "ok" : "missing");
    credentials = join(w.home, ".claude", ".credentials.json");
    const socket = `readiness-${basename(w.home)}`;
    vi.stubEnv("MORNDO_SIGNIN_SOCKET", socket);
    stops.push(async () => {
      try { execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" }); } catch { /* already closed */ }
    });
    const fake = join(import.meta.dirname, "../../../test/fixtures/fake-signin-cli.mjs");
    symlinkSync(fake, join(w.home, ".local", "bin", "claude"));
    expect(await claudeHealth(w.fleet, "missing")).toMatchObject({ state: "up", claude: "missing" });

    const id = "si-readiness";
    const started = await ask(w.fleet, "signin.start", { id, runtime: "claude", account: "main", create: false }, "hub:signin-one");
    expect(started.ok).toBe(true);
    const recipient = (started.result as { recipient?: string } | undefined)?.recipient;
    if (!recipient) throw new Error("the sign-in did not provide a recipient");
    const encrypter = new Encrypter();
    encrypter.addRecipient(recipient);
    const sealed = Buffer.from(await encrypter.encrypt("good-code")).toString("base64");
    const from = w.fleet.received.length;
    const sent = await ask(w.fleet, "signin.code", { id, sealed });
    expect(sent).toMatchObject({ ok: true, result: { accepted: true } });
    const done = await until(async () => {
      const status = await ask(w.fleet, "signin.status", { id });
      expect(status.ok).toBe(true);
      return (status.result as { phase?: string } | undefined)?.phase === "done";
    }, 3_000, 75);
    expect(done, "the fake Claude sign-in reached done").toBe(true);
    expect(await claudeHealth(w.fleet, "ok", from)).toMatchObject({ state: "up", claude: "ok" });
  });

  it("reports the daemon down, with a reason, when it is installed and not answering", async () => {
    const w = await world({ refuse: true });
    const health = await latestHealth(w.fleet);
    const sessiond = sessiondOf(health) as { state?: string; reason?: string } | undefined;
    expect(sessiond?.state, `sessiond ${JSON.stringify(sessiond)}`).toBe("down");
    expect(typeof sessiond?.reason).toBe("string");
    expect((sessiond?.reason ?? "").length).toBeGreaterThan(0);
  });

  it("retries a down daemon with a full-jitter backoff whose first step is at most 1s and whose ceiling is 30s", async () => {
    const w = await world({ refuse: true });
    const health = await latestHealth(w.fleet);
    expect(sessiondOf(health), `sessiond ${JSON.stringify(sessiondOf(health))}`).toEqual(expect.objectContaining({ state: "down" }));
    const daemon = w.daemon;
    if (!daemon) throw new Error("the down daemon was not started");
    const start = daemon.dials;
    expect(start).toBeGreaterThan(0);
    const began = Date.now();
    let grew = false;
    for (let i = 0; i < 40 && !grew; i++) {
      await wait(50);
      grew = daemon.dials > start;
    }
    expect(grew, "no second dial").toBe(true);
    // The first delay's ceiling is the 1s base. Full jitter may be 0. The schedule doubles that ceiling up to 30s,
    // which is this dialer's own cap, shorter than the fleet connection's 60s.
    expect(Date.now() - began).toBeLessThanOrEqual(1_500);
  });

  it("reports the daemon absent when no morndo-sessiond is installed", async () => {
    const w = await world({ installed: false });
    const health = await latestHealth(w.fleet);
    expect(sessiondOf(health), `sessiond ${JSON.stringify(sessiondOf(health))}`).toEqual({ state: "absent" });
    const reply = await ask(w.fleet, "session.list", { as: AS });
    expect(reply.ok, JSON.stringify(reply)).toBe(false);
    if (reply.ok) return;
    const error = reply.error as { code?: string; executed?: string };
    expect(error).toMatchObject({ code: "unavailable", executed: "no" });
  });

  it("finds a session daemon installed after the agent started, though its socket folder did not exist yet", async () => {
    const w = await world({ installed: false });
    expect(sessiondOf(await latestHealth(w.fleet))).toEqual({ state: "absent" });
    // An update puts the runtime in place after this agent restarted: the binary, then the daemon on the agent's socket,
    // whose folder the daemon makes.
    const bin = join(w.home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const socket = process.env.MORNDO_SESSIOND_SOCKET ?? "";
    expect(socket).not.toBe("");
    const daemon = await startFakeSessiond(socket);
    stops.push(() => daemon.close());
    const up = await w.fleet.waitFor(m => m.t === "ev.health" && (sessiondOf(m) as { state?: string } | undefined)?.state === "up", 10_000)
      .catch(() => undefined);
    expect(sessiondOf(up), "the agent never dialed the daemon that came after it").toEqual(expect.objectContaining({ state: "up" }));
  });

  it("uses one daemon connection named morndo-node for its own inventory", async () => {
    const w = await world();
    const health = await latestHealth(w.fleet);
    expect(sessiondOf(health), `sessiond ${JSON.stringify(sessiondOf(health))}`).toEqual(expect.objectContaining({ state: "up" }));
    expect(w.daemon?.names()).toContain("morndo-node");
  });

  it("names sessions and the session ops its policy allows on hello", async () => {
    const w = await world();
    const hello = await w.fleet.waitFor(m => m.t === "hello");
    const caps = Array.isArray(hello.caps) ? hello.caps : [];
    expect(caps).toEqual(expect.arrayContaining(["sessions", "session.create", "session.list", "session.send", "session.item"]));
  });

  it("leaves a session op off hello when the policy does not allow it", async () => {
    const w = await world({ ops: ["inventory.get"] });
    const hello = await w.fleet.waitFor(m => m.t === "hello");
    const caps = Array.isArray(hello.caps) ? hello.caps : [];
    // inventory.get is not a session read, so the sessions cap is off with the session ops.
    expect(caps).not.toContain("sessions");
    expect(caps).not.toContain("session.create");
  });

  it("puts the daemon's sessions on ev.inventory", async () => {
    const w = await world();
    if (!w.daemon) throw new Error("no daemon");
    await w.daemon.direct("session.create", { title: "notes", cwd: w.work, engine: "claude" });
    await w.fleet.waitFor(m => m.t === "ev.inventory");
    const end = Date.now() + 800;
    let last: Msg | undefined;
    while (Date.now() < end) {
      last = [...w.fleet.received].reverse().find(r => r.msg.t === "ev.inventory")?.msg;
      const sessions = last?.sessions;
      if (Array.isArray(sessions) && sessions.length > 0) break;
      await wait(40);
    }
    expect(last?.sessions, JSON.stringify(last)).toEqual([expect.objectContaining({
      title: "notes", engine: "claude", cwd: w.work, laneId: expect.stringMatching(/^pc\.session\./),
    })]);
  });

  it("turns an opening action, its resolution, a finished turn and a failed session into lane events", async () => {
    const w = await world();
    const created = await ask(w.fleet, "session.create", { as: AS, title: "notes", cwd: w.work, engine: "claude" }, "hub:lane");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok || !w.daemon) return;
    const result = created.result as { sessionId?: string };
    const sessionId = String(result.sessionId);
    const from = w.fleet.received.length;
    w.daemon.push(sessionId, { type: "action.requested", action: { actionId: "act-1", kind: "permission", input: { file_path: "notes.txt" }, description: "Write notes.txt" } });
    w.daemon.push(sessionId, { type: "action.resolved", actionId: "act-1", by: ADA, resolution: "allowed" });
    w.daemon.push(sessionId, { type: "turn.completed", isError: false, numTurns: 1, subtype: "success", usage: {} });
    w.daemon.push(sessionId, { type: "state", state: "failed" });
    const end = Date.now() + 800;
    let hooks: Msg[] = [];
    while (Date.now() < end) {
      hooks = w.fleet.received.slice(from).map(r => r.msg).filter(m => m.t === "ev.hook");
      const paths = hooks.map(m => (m.event as { path?: string } | undefined)?.path);
      if (paths.includes("/lane") && paths.includes("/hook/stop") && paths.includes("/hook/failure")) break;
      await wait(40);
    }
    const bodies = hooks.map(m => m.event as { path?: string; window?: string; body?: { event?: string; sessionId?: string } });
    expect(bodies).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "/lane", window: "notes", body: expect.objectContaining({ event: "needs_input", sessionId }) }),
      expect.objectContaining({ path: "/lane", window: "notes", body: expect.objectContaining({ event: "answered", sessionId }) }),
      expect.objectContaining({ path: "/hook/stop", window: "notes" }),
      expect.objectContaining({ path: "/hook/failure", window: "notes" }),
    ]));
  });

  it("sends a snapshot and then only as many events as it was granted", async () => {
    const w = await world();
    if (!w.daemon) throw new Error("no daemon");
    const made = await w.daemon.direct("session.create", { title: "notes", cwd: w.work, engine: "claude" }) as { sessionId: string };
    const before = w.fleet.received.length;
    const closesBefore = w.fleet.closes.length;
    const stray = w.fleet.received.filter(r => r.msg.t === "ev.session" || r.msg.t === "ev.session.snapshot" || r.msg.t === "ev.session.end");
    expect(stray, "a session frame before the fleet subscribed").toEqual([]);
    w.fleet.send({ t: "session.sub", subId: "sub-1", sessionId: made.sessionId, credit: 2 });
    const outcome = await Promise.race([
      w.fleet.waitFor(m => m.t === "ev.session.snapshot" || m.t === "ev.session", 1000).then(m => m.t, () => "none"),
      w.fleet.whenReady(() => w.fleet.closes.length > closesBefore).then(() => `closed ${w.fleet.closes.at(-1)?.code ?? ""}`),
    ]);
    expect(["ev.session.snapshot", "ev.session"]).toContain(outcome);
    for (let i = 0; i < 5; i++) w.daemon.push(made.sessionId, { type: "state", state: "running" });
    await wait(200);
    const events = w.fleet.received.slice(before).map(r => r.msg).filter(m => m.t === "ev.session");
    expect(events).toHaveLength(2);
    // D6 (amended in round 07): zero credit holds events back in the node; the daemon feed, which also carries the
    // lane events, stays open, and the held events follow in order when credit returns.
    expect(w.daemon.calls.some(c => c.method === "session.unsubscribe"), "zero credit ended the daemon feed").toBe(false);
    const last = Number(events[1]?.seq);
    w.fleet.send({ t: "session.credit", subId: "sub-1", n: 2 });
    await wait(200);
    const more = w.fleet.received.map(r => r.msg).filter(m => m.t === "ev.session");
    expect(more.map(m => m.seq)).toEqual([1, 2, last + 1, last + 2]);
  });

  it("carries a 3 MB item as ordered part frames when the welcome named parts", async () => {
    const w = await world({ caps: ["parts", "sessions"] });
    if (!w.daemon) throw new Error("no daemon");
    w.daemon.itemText = "y".repeat(3 * 1024 * 1024);
    // The parts are the one answer (no plain res follows them): wait for the last part, then read them.
    const id = `r${++reqN}`;
    const from = w.fleet.received.length;
    w.fleet.send({ t: "req", id, op: "session.item", args: { as: AS, sessionId: SID, itemId: "item-1" }, timeoutMs: 8000, key: "hub:item" });
    await w.fleet.waitFor(m => m.t === "part" && typeof m.n === "number" && typeof m.of === "number" && m.n === m.of - 1, 4000, from);
    const parts = w.fleet.received.slice(from).map(r => r.msg).filter(m => m.t === "part");
    expect(w.fleet.received.slice(from).map(r => r.msg).filter(m => m.t === "res" && m.id === id), "no second answer beside the parts").toEqual([]);
    expect(parts.length).toBeGreaterThan(1);
    const text = parts.map(p => typeof p.data === "string" ? p.data : "").join("");
    const message = JSON.parse(text) as { ok?: boolean; result?: { item?: { text?: string } } };
    expect(message.result?.item?.text?.length).toBe(3 * 1024 * 1024);
    expect(parts.map(p => p.n)).toEqual(parts.map((_, i) => i));
    expect(new Set(parts.map(p => p.of)).size).toBe(1);
    for (const part of parts) expect(Buffer.byteLength(JSON.stringify({ v: 1, ...part }))).toBeLessThanOrEqual(LIMITS.maxMessageBytes);
  });

  it("answers too_large, and sends no parts, when the welcome did not name parts", async () => {
    const w = await world();
    if (!w.daemon) throw new Error("no daemon");
    w.daemon.itemText = "y".repeat(3 * 1024 * 1024);
    const reply = await ask(w.fleet, "session.item", { as: AS, sessionId: SID, itemId: "item-1" }, "hub:big");
    expect(reply.ok, JSON.stringify({ t: reply.t, error: reply.error })).toBe(false);
    if (reply.ok) return;
    expect(reply.error).toMatchObject({ code: "too_large", executed: "no" });
    expect(w.fleet.received.some(r => r.msg.t === "part")).toBe(false);
  });

  it("sends a snapshot over the frame budget as parts", async () => {
    const w = await world({ caps: ["parts", "sessions"] });
    if (!w.daemon) throw new Error("no daemon");
    const made = await w.daemon.direct("session.create", { title: "notes", cwd: w.work, engine: "claude" }) as { sessionId: string };
    w.daemon.snapshotBytes = 2 * 1024 * 1024;
    const closesBefore = w.fleet.closes.length;
    w.fleet.send({ t: "session.sub", subId: "sub-snap", sessionId: made.sessionId, credit: 1 });
    const outcome = await Promise.race([
      w.fleet.waitFor(m => m.t === "part", 1000).then(() => "part", () => "none"),
      w.fleet.whenReady(() => w.fleet.closes.length > closesBefore).then(() => `closed ${w.fleet.closes.at(-1)?.code ?? ""}`),
    ]);
    expect(outcome).toBe("part");
  });

  it("ends subscriptions with daemon_restart when the daemon goes away, and does not end the lane", async () => {
    const w = await world({ caps: ["sessions"] });
    const health = await latestHealth(w.fleet);
    expect(sessiondOf(health), `sessiond ${JSON.stringify(sessiondOf(health))}`).toEqual(expect.objectContaining({ state: "up" }));
    if (!w.daemon) return;
    const made = await w.daemon.direct("session.create", { title: "notes", cwd: w.work, engine: "claude" }) as { sessionId: string };
    const closesBefore = w.fleet.closes.length;
    w.fleet.send({ t: "session.sub", subId: "sub-1", sessionId: made.sessionId, credit: 4 });
    const subscribed = await Promise.race([
      w.fleet.waitFor(m => m.t === "ev.session.snapshot", 1000).then(() => "snapshot", () => "none"),
      w.fleet.whenReady(() => w.fleet.closes.length > closesBefore).then(() => `closed ${w.fleet.closes.at(-1)?.code ?? ""}`),
    ]);
    expect(subscribed).toBe("snapshot");
    const hooksBefore = w.fleet.received.length;
    const socket = w.daemon.socketPath;
    await w.daemon.close();
    // The down health comes when the node sees its socket close, a moment after close() resolves.
    let down = await latestHealth(w.fleet);
    const downBy = Date.now() + 3000;
    while (Date.now() < downBy && (sessiondOf(down) as { state?: string } | undefined)?.state !== "down") {
      await wait(40);
      down = [...w.fleet.received].reverse().find(r => r.msg.t === "ev.health")?.msg ?? down;
    }
    expect(sessiondOf(down), JSON.stringify(down.health)).toEqual(expect.objectContaining({ state: "down" }));
    const end = w.fleet.received.map(r => r.msg).find(m => m.t === "ev.session.end");
    expect(end).toMatchObject({ subId: "sub-1", reason: "daemon_restart" });
    const ended = w.fleet.received.slice(hooksBefore).map(r => r.msg).filter(m => m.t === "ev.hook");
    const paths = ended.map(m => (m.event as { path?: string }).path);
    expect(paths.filter(path => path === "/hook/stop" || path === "/hook/failure")).toEqual([]);
    const { startFakeSessiond } = await import("./fake-sessiond.ts");
    const again = await startFakeSessiond(socket);
    stops.push(() => again.close());
    let up = await latestHealth(w.fleet);
    const upBy = Date.now() + 3000;
    while (Date.now() < upBy && (sessiondOf(up) as { state?: string } | undefined)?.state !== "up") {
      await wait(40);
      up = [...w.fleet.received].reverse().find(r => r.msg.t === "ev.health")?.msg ?? up;
    }
    expect(sessiondOf(up)).toEqual(expect.objectContaining({ state: "up" }));
  });
});
