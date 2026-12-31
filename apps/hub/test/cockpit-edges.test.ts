// Inputs the locked cockpit tests do not send: a blank time zone, one open ask, a dotted worker id,
// a missing thread, a feed cursor of 0, and a command the schema would not accept.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@morndo/domain";
import type { SidebarView, WorkspaceView } from "@morndo/cockpit-api";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { expectApiError, expectContract, openFeed, readCockpit, signedCookie, startRosterHub } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { machineZone } from "./helpers/time-zone.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; vi.restoreAllMocks(); });

function question(): Message {
  return {
    id: "q-1", at: Date.now(), author: { kind: "agent", name: "manager" }, kind: "question", text: "Question 1?",
    questionId: "qid-1",
    questions: [{ question: "Question 1?", header: "Ask", options: [{ label: "Yes", description: null }], multiSelect: false }],
  };
}

function auditCount(hub: InProcessHub): number {
  const row = hub.store.db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number };
  return row.n;
}

describe("cockpit edges", () => {
  it("refuses a cockpit POST that carries a cookie and no Origin", async () => {
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/workspace", cookie, { method: "POST" });
    expect(got.status).toBe(403);
    expectApiError(403, got.body);
  });

  it("uses the machine zone for a blank time zone", async () => {
    machineZone("Asia/Tokyo");
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    started.store.saveSetting("time_zone", "   ");
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/workspace", cookie);
    const view = expectContract<WorkspaceView>("WorkspaceView", got.status, got.body);
    expect(view.timezone).toBe("Asia/Tokyo");
  });

  it("keeps a very long worker id inside the cockpit id length", async () => {
    const workerId = `${"a".repeat(240)}.box`;
    const observation = new ObservationService({
      listWorkers: async () => [{ id: workerId, name: "Long", location: "here", node: "local", offline: false }],
      captureMany: async ids => new Map(ids.map(id => [id, "$ "])),
    }, 60_000);
    await observation.poll();
    const started = await startInProcessHub({ observation, officeName: "North Annex" });
    close = () => started.close();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/sidebar", cookie);
    const view = expectContract<SidebarView>("SidebarView", got.status, got.body);
    expect(view.managerLanes).toHaveLength(1);
    const id = view.managerLanes[0]?.id ?? "";
    expect(id.length).toBeLessThanOrEqual(200);
    expect(id).toBe(cockpitLaneId(workerId));
  });

  it("answers 404 when the path is a roster worker id, which still has dots", async () => {
    const opened = await startRosterHub();
    close = () => opened.close();
    const worker = opened.observation.snapshot().workers.find(entry => entry.id.includes("."));
    if (!worker) throw new Error("roster worker id had no dot");
    const cookie = await signedCookie(opened.hub);
    const got = await readCockpit(opened.hub, `/api/cockpit/lanes/${encodeURIComponent(worker.id)}`, cookie);
    expect(got.status).toBe(404);
    expectApiError(404, got.body);
  });

  it("counts a single open ask in the singular", async () => {
    const started = await startInProcessHub({
      watch: {
        workers: () => [{ id: "%0", name: "manager" }],
        history: () => [],
        openQuestions: id => id === "%0" ? [question()] : [],
        screen: () => undefined,
      },
    });
    close = () => started.close();
    started.escalations.poll();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/brief", cookie);
    const view = expectContract<{ lede: string }>("BriefView", got.status, got.body);
    expect(view.lede).toBe("1 question waits for you.");
  });

  it("answers 404 for a second missing decision and for an unsupported thread", async () => {
    const started = await startInProcessHub();
    close = () => started.close();
    const cookie = await signedCookie(started);
    const decision = await readCockpit(started, "/api/cockpit/decisions/also-missing", cookie);
    expect(decision.status).toBe(404);
    expectApiError(404, decision.body);
    const thread = await readCockpit(started, "/api/cockpit/threads/topic:orchard", cookie);
    expect(thread.status).toBe(404);
    expectApiError(404, thread.body);
  });

  it("refuses ?as= on the feed and stays quiet for after=0", async () => {
    const started = await startInProcessHub();
    close = () => started.close();
    const cookie = await signedCookie(started);
    await expect(openFeed(started, "/api/cockpit/feed?as=lea", cookie)).rejects.toThrow("upgrade refused: 400");
    const feed = await openFeed(started, "/api/cockpit/feed?after=0", cookie);
    try {
      await new Promise(resolve => { setTimeout(resolve, 200); });
      expect(feed.messages).toEqual([]);
    } finally {
      feed.ws.close();
    }
  });

  it("refuses a command body the schema would not accept and writes no audit row", async () => {
    const started = await startInProcessHub();
    close = () => started.close();
    const cookie = await signedCookie(started);
    const before = auditCount(started);
    const got = await readCockpit(started, "/api/cockpit/actions", cookie, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "cmd-empty" },
      body: "{}",
    });
    expect(got.status).toBe(400);
    expectApiError(400, got.body);
    const asSomeone = await readCockpit(started, "/api/cockpit/actions?as=lea", cookie, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "cmd-as" },
      body: JSON.stringify({ type: "lane.file", text: "Look at the logs." }),
    });
    expect(asSomeone.status).toBe(400);
    expectApiError(400, asSomeone.body);
    expect(auditCount(started)).toBe(before);
  });
});
