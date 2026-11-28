// A real fleet, a real node agent and a real morndo-sessiond (ADR-0046, D12). MORNDO_SESSIONS_BIN unset fails
// these before any process starts. With the daemon, each one fails because the fleet has no session op yet.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { joinAgent, startFleet, stopAll, tempDir, tmuxServer, type Agent, type Fleet } from "../fleet-harness.ts";
import { sessionsBin } from "./bin.ts";
import { claudeWrapper, pathWithSessiond, startRealSessiond, type LiveDaemon } from "./daemon.ts";

const ADA = { personId: "ada-lane" };

type Answer = { ok: boolean; result?: unknown; error?: { code?: string; executed?: string; message?: string } };

function sessionOp(client: Fleet["client"], op: string, args: unknown, key?: string): Promise<Answer> {
  const widened = client as unknown as { op(target: { node: string }, name: string, args: unknown, opts?: { key?: string }): Promise<Answer> };
  return widened.op({ node: "pc" }, op, args, key ? { key } : {});
}

describe("session lanes across the fleet", () => {
  let fleet: Fleet | null = null;
  let agent: Agent | null = null;
  let daemon: LiveDaemon | null = null;
  let work = "";

  beforeAll(async () => {
    if (!process.env.MORNDO_SESSIONS_BIN) return;
    sessionsBin();
    fleet = await startFleet();
    const tmux = tmuxServer();
    agent = await joinAgent(fleet, "pc", { tmux });
    work = join(agent.home, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(agent.home, ".claude-accounts", "ada"), { recursive: true });
    const home = tempDir("morndo-sd-");
    daemon = await startRealSessiond({
      home, dataDir: join(home, "data"), logDir: join(home, "fake-log"), claudeBin: claudeWrapper(join(home, "bin")),
    });
    const listed = await daemon.call("session.list", {});
    if (!listed || typeof listed !== "object" || !("sessions" in (listed as object))) {
      throw new Error("morndo-sessiond did not answer session.list");
    }
    await agent.run(undefined, { env: { MORNDO_SESSIOND_SOCKET: daemon.socketPath, PATH: pathWithSessiond(agent.home) } });
    await agent.waitOnline();
  });

  afterAll(async () => {
    await daemon?.stop().catch(() => {});
    await stopAll();
  });

  function op(name: string, args: unknown, key?: string): Promise<Answer> {
    if (!fleet) throw new Error("the fleet is not running");
    return sessionOp(fleet.client, name, args, key);
  }

  it("starts a session lane", async () => {
    sessionsBin();
    const created = await op("session.create", { as: ADA, title: "notes", cwd: work, engine: "claude", account: "ada", prompt: "remember the note" }, "hub:notes");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    expect(created.result).toMatchObject({ sessionId: expect.any(String), laneId: expect.stringMatching(/^pc\.session\./) });
  });

  it("answers a permission on that lane", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "permit", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO permissionfold",
    }, "hub:permit");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = (created.result as { sessionId?: string }).sessionId;
    const answered = await op("session.answer", { as: ADA, sessionId, actionId: "act-1", answer: { kind: "allow" } }, "hub:permit-answer");
    expect(answered.ok, JSON.stringify(answered)).toBe(true);
  });

  it("fetches a 3 MB session item", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "big", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO bigpermission",
    }, "hub:big");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = (created.result as { sessionId?: string }).sessionId;
    const whole = await op("session.item", { as: ADA, sessionId, itemId: "item-1" }, "hub:big-item");
    expect(whole.ok, JSON.stringify({ ok: whole.ok, error: whole.error })).toBe(true);
    if (!whole.ok) return;
    const text = (whole.result as { item?: { text?: string } }).item?.text ?? "";
    expect(text.length).toBe(3 * 1024 * 1024);
  });

  it("interrupts a long count without waiting the turn out", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "count", cwd: work, engine: "claude", account: "ada", prompt: "SCENARIO count 150",
    }, "hub:count");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const sessionId = (created.result as { sessionId?: string }).sessionId;
    const interrupted = await op("session.interrupt", { as: ADA, sessionId }, "hub:count-stop");
    expect(interrupted.ok, JSON.stringify(interrupted)).toBe(true);
  });

  it("catches a session up after the daemon restarts", async () => {
    sessionsBin();
    const created = await op("session.create", {
      as: ADA, title: "again", cwd: work, engine: "claude", account: "ada", prompt: "remember the note",
    }, "hub:again");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok || !daemon || !fleet) return;
    const sessionId = String((created.result as { sessionId?: string }).sessionId);
    await daemon.restart();
    const listed = await daemon.call("session.list", {}) as { sessions?: { sessionId?: string; title?: string }[] };
    expect(listed.sessions?.some(s => s.sessionId === sessionId && s.title === "again")).toBe(true);
    const got = await op("session.get", { as: ADA, sessionId });
    expect(got.ok, JSON.stringify(got)).toBe(true);
  });
});
