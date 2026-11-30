// On the protected name, session.restart brings an exited session back with --resume and the same id.
// stop, remove and the setters stay denied. One keyed remove with release is accepted once, and the name is free.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AS, resumed, sessionIds, startOffice, stateOf, untilRuns, type Office } from "./manager-office.ts";

describe("a protected manager session", () => {
  let office: Office;
  beforeAll(async () => { office = await startOffice(); });
  afterAll(async () => { await office?.stop(); });

  it("restarts with --resume, refuses stop and the setters, and one release frees the name", async () => {
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    note(office.home, office.work, first);
    const created = await office.ask("session.create", {
      as: AS, title: "manager", cwd: office.work, engine: "claude", resume: first,
    }, "hub:manager");
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const sessionId = String((created.result as { sessionId?: string } | undefined)?.sessionId ?? "");
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const crashed = await office.ask("session.send", { as: AS, sessionId, text: "SCENARIO crash 3" }, "hub:crash");
    expect(crashed.ok, JSON.stringify(crashed)).toBe(true);
    const end = Date.now() + 12_000;
    let state = "";
    while (Date.now() < end && state !== "exited") {
      state = stateOf(await office.ask("session.get", { as: AS, sessionId }));
      if (state !== "exited") await delay(100);
    }
    expect(state).toBe("exited");
    const restarted = await office.ask("session.restart", { as: AS, sessionId }, "hub:restart");
    expect(restarted.ok, JSON.stringify(restarted)).toBe(true);
    const runs = await untilRuns(office.daemon.logDir, sessionId, 2);
    expect(resumed(runs[1]?.argv, sessionId), JSON.stringify(runs[1]?.argv)).toBe(true);
    for (const [op, args] of [
      ["session.stop", { sessionId, force: true }],
      ["session.remove", { sessionId }],
      ["session.setModel", { sessionId, model: "sonnet" }],
      ["session.setPermissionMode", { sessionId, mode: "default" }],
    ] as const) {
      const denied = await office.ask(op, { as: AS, ...args }, `hub:${op}`);
      expect(denied.ok, `${op} ${JSON.stringify(denied)}`).toBe(false);
      expect((denied.error as { code?: string } | undefined)?.code).toBe("denied");
    }
    const key = "hub:release";
    const released = await office.ask("session.remove", { as: AS, sessionId, release: true }, key);
    expect(released.ok, JSON.stringify(released)).toBe(true);
    const again = await office.ask("session.remove", { as: AS, sessionId, release: true }, key);
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(again.result).toEqual(released.result);
    const listed = sessionIds(await office.ask("session.list", { as: AS }));
    expect(listed).not.toContain(sessionId);
    note(office.home, office.work, second);
    const freed = await office.ask("session.create", {
      as: AS, title: "manager", cwd: office.work, engine: "claude", resume: second,
    }, "hub:manager-free");
    expect(freed.ok, JSON.stringify(freed)).toBe(true);
    const next = String((freed.result as { sessionId?: string } | undefined)?.sessionId ?? "");
    expect(next).not.toBe(sessionId);
  });
});

function note(home: string, cwd: string, resume: string): void {
  const dir = join(home, ".local", "state", "morndo-node");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "manager-switch.json"), JSON.stringify({
    name: "manager", cwd, sessionId: resume, next: "create", trip: "trip-1",
  }), { mode: 0o600 });
}
