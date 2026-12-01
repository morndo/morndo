// The review of the first cockpit routes. Each case is an input the locked suite does not send.
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type ClientOptions } from "ws";
import { workerId, type RosterEntry } from "@morndo/domain";
import { COCKPIT_SOCKETS_PER_DEVICE, CockpitFeed } from "../src/application/cockpit-feed.ts";
import { laneState, sidebarView } from "../src/application/cockpit.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import {
  expectApiError, expectContract, openFeed, pane, readCockpit, signedCookie, startRosterHub, waitUntil, IDLE_PANE,
} from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

const AT = Date.parse("2026-06-01T12:00:00.000Z");

function lane(name: string, needsYou = false, state: "active" | "quiet" = "quiet", offline = false): RosterEntry {
  return {
    id: workerId(`local.${name}`), name, location: name, node: "local",
    title: null, lastMessageAt: null, needsYou, waitingOn: null, state, changedAt: 1, offline,
  };
}

function lastSeen(hub: InProcessHub): number {
  const row = hub.store.db.prepare("SELECT last_seen_at FROM sessions").get() as { last_seen_at: number };
  return row.last_seen_at;
}

function upgrade(
  hub: InProcessHub, path: string, cookie: string, headers: Record<string, string> = {}, options: ClientOptions = {},
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(hub.base.replace(/^http/, "ws") + path, {
      ...options,
      headers: { cookie: `__Host-morndo=${cookie}`, ...headers },
    });
    ws.on("open", () => resolve(ws));
    ws.on("unexpected-response", (_req, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
    ws.on("error", () => {});
  });
}

const closedWithin = (ws: WebSocket, ms: number) => new Promise<number | null>(resolve => {
  const timer = setTimeout(() => resolve(null), ms);
  ws.on("close", code => { clearTimeout(timer); resolve(code); });
});

describe("a lane that needs the owner", () => {
  it("is warn, which is the mark the Mac app draws for waiting", () => {
    expect(laneState({ offline: false, needsYou: true, state: "quiet" })).toBe("warn");
    expect(laneState({ offline: false, needsYou: true, state: "active" })).toBe("warn");
    expect(laneState({ offline: false, needsYou: false, state: "active" })).toBe("ok");
    expect(laneState({ offline: true, needsYou: true, state: "active" })).toBe("parked");
    expect(laneState({ offline: false, needsYou: false, state: "quiet" })).toBe("idle");
  });

  it("sends warn on the sidebar and on the lane", async () => {
    const opened = await startRosterHub();
    close = () => opened.close();
    const cookie = await signedCookie(opened.hub);
    const sidebar = await readCockpit(opened.hub, "/api/cockpit/sidebar", cookie);
    const view = expectContract<{ managerLanes: { id: string; title: string; state: string }[] }>("SidebarView", sidebar.status, sidebar.body);
    const keeper = view.managerLanes.find(item => item.title === "keeper");
    expect(keeper?.state).toBe("warn");
    expect(view.managerLanes.find(item => item.title === "builder")?.state).toBe("ok");
    expect(view.managerLanes.find(item => item.title === "sleeper")?.state).toBe("parked");
    expect(view.managerLanes.find(item => item.title === "Alpha")?.state).toBe("idle");
    const laneGot = await readCockpit(opened.hub, `/api/cockpit/lanes/${keeper?.id ?? "missing"}`, cookie);
    const one = expectContract<{ state: string }>("LaneView", laneGot.status, laneGot.body);
    expect(one.state).toBe("warn");
  });
});

describe("the manager window", () => {
  it("is left out of managerLanes, including when that window is not named manager", async () => {
    const view = sidebarView([lane("manager"), lane("scribe")], "manager");
    expect(view.managerLanes.map(item => item.title)).toEqual(["scribe"]);
    const tmux = {
      listWorkers: async () => [
        { id: "w-manager", name: "manager", location: "manager", node: "local", offline: false },
        { id: "w-scribe", name: "scribe", location: "scribe", node: "local", offline: false },
      ],
      captureMany: async (ids: string[]) => new Map(ids.map(id => [id, "$ "])),
    };
    const observation = new ObservationService(tmux, 60_000);
    await observation.poll();
    const started = await startInProcessHub({ observation, officeName: "North Annex", managerWindow: "scribe" });
    close = () => started.close();
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/sidebar", cookie);
    const sidebar = expectContract<{ managerLanes: { title: string }[] }>("SidebarView", got.status, got.body);
    expect(sidebar.managerLanes.map(item => item.title)).toEqual(["manager"]);
  });
});

describe("a background cockpit read", () => {
  it("does not move the session, and a person's own read does", async () => {
    let now = AT;
    const started = await startInProcessHub({ now: () => now, officeName: "North Annex" });
    close = () => started.close();
    const cookie = await signedCookie(started);
    const before = lastSeen(started);
    now += 61_000;
    const background = await readCockpit(started, "/api/cockpit/workspace", cookie, { headers: { "x-morndo-background": "1" } });
    expect(background.status).toBe(200);
    expect(lastSeen(started)).toBe(before);
    const feed = await upgrade(started, "/api/cockpit/feed?after=0", cookie, { "x-morndo-background": "1" });
    feed.close();
    expect(lastSeen(started)).toBe(before);
    const own = await readCockpit(started, "/api/cockpit/workspace", cookie);
    expect(own.status).toBe(200);
    expect(lastSeen(started)).toBe(now);
  });
});

describe("a cookie is an ambient credential", () => {
  it("requires the hub Origin on a cockpit write and on a feed whose Origin is someone else's", async () => {
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    const cookie = await signedCookie(started);
    const post = (origin?: string) => readCockpit(started, "/api/cockpit/actions", cookie, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": origin ?? "none",
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify({ type: "lane.file", text: "Look at the logs." }),
    });
    const foreign = await post("https://other.example");
    expect(foreign.status).toBe(403);
    expectApiError(403, foreign.body);
    const missing = await post();
    expect(missing.status).toBe(403);
    expectApiError(403, missing.body);
    const ours = await post(ORIGIN);
    expect(ours.status).toBe(400);
    expectApiError(400, ours.body);
    await expect(upgrade(started, "/api/cockpit/feed?after=0", cookie, { origin: "https://other.example" })).rejects.toThrow("upgrade refused: 403");
    const allowed = await upgrade(started, "/api/cockpit/feed?after=0", cookie, { origin: ORIGIN });
    allowed.close();
  });
});

describe("the proxy identity gate", () => {
  it("answers a cockpit path with ApiError", async () => {
    const started = await startInProcessHub({
      officeName: "North Annex",
      requireProxyIdentity: true,
      principalLogin: "ada@north-annex.test",
    });
    close = () => started.close();
    const cookie = await started.cookie();
    const blocked = await readCockpit(started, "/api/cockpit/workspace", cookie);
    expect(blocked.status).toBe(403);
    expectApiError(403, blocked.body);
    const wrong = await readCockpit(started, "/api/cockpit/workspace", cookie, {
      headers: { "tailscale-user-login": "someone@other.example" },
    });
    expect(wrong.status).toBe(403);
    expectApiError(403, wrong.body);
    const allowed = await readCockpit(started, "/api/cockpit/workspace", cookie, {
      headers: { "tailscale-user-login": "ada@north-annex.test" },
    });
    expect(allowed.status).toBe(200);
    await expect(upgrade(started, "/api/cockpit/feed?after=0", cookie)).rejects.toThrow("upgrade refused: 403");
  });
});

describe("a cockpit feed cursor", () => {
  it("from another process is a reset, even when the number is still in range", () => {
    const older = new CockpitFeed(() => AT);
    const restarted = new CockpitFeed(() => AT);
    const ids = ["lane-a", "lane-b", "lane-c", "lane-d", "lane-e", "lane-f", "lane-g"];
    older.lanes(ids, ["owner"]);
    restarted.lanes(ids, ["owner"]);
    expect(restarted.resume(5, undefined, "owner")).toBe("reset");
    expect(restarted.resume(7, undefined, "owner")).toBe("reset");
    expect(restarted.resume(5, "other-process", "owner")).toBe("reset");
    expect(restarted.resume(5, restarted.epoch, "owner")).toHaveLength(2);
    expect(restarted.resume(7, restarted.epoch, "owner")).toEqual([]);
    expect(older.epoch).not.toBe(restarted.epoch);
  });

  it("resets a cursor this process cannot prove, including one equal to the current head", async () => {
    const opened = await startRosterHub();
    close = () => opened.close();
    const cookie = await signedCookie(opened.hub);
    const first = await openFeed(opened.hub, "/api/cockpit/feed?after=999999", cookie);
    try {
      await waitUntil(() => first.messages.length > 0, 2_000);
      pane(opened.online, IDLE_PANE).screen = "$ rebuilt\n";
      await opened.observation.poll();
      await waitUntil(() => first.messages.some(raw => raw.includes("lane.changed")), 2_000);
      const event = JSON.parse(first.messages.find(raw => raw.includes("lane.changed")) ?? "null") as { seq: number };
      expect(event.seq).toBeGreaterThan(0);
      first.ws.close();
      const again = await openFeed(opened.hub, `/api/cockpit/feed?after=${event.seq}`, cookie);
      try {
        await waitUntil(() => again.messages.length > 0, 2_000);
        expect(JSON.parse(again.messages[0] ?? "null")).toEqual({ type: "feed.reset" });
      } finally {
        again.ws.close();
      }
    } finally {
      first.ws.close();
    }
  });
});

describe("cockpit sockets", () => {
  it("terminates one that misses its pings and keeps one that answers", async () => {
    const started = await startInProcessHub({ cockpitPingMs: 80 });
    close = () => started.close();
    const cookie = await signedCookie(started);
    const dead = await upgrade(started, "/api/cockpit/feed?after=0", cookie, {}, { autoPong: false });
    expect(await closedWithin(dead, 1000)).toBe(1006);
    const live = await upgrade(started, "/api/cockpit/feed?after=0", cookie);
    expect(await closedWithin(live, 400)).toBeNull();
    live.close();
  });

  it("caps sockets per device", async () => {
    const started = await startInProcessHub();
    close = () => started.close();
    const cookie = await signedCookie(started);
    const open: WebSocket[] = [];
    try {
      for (let i = 0; i < COCKPIT_SOCKETS_PER_DEVICE; i++) open.push(await upgrade(started, "/api/cockpit/feed?after=0", cookie));
      await expect(upgrade(started, "/api/cockpit/feed?after=0", cookie)).rejects.toThrow("upgrade refused: 429");
    } finally {
      for (const ws of open) ws.close();
    }
  });

  it("closes a socket whose buffered amount passes the bound", async () => {
    const mod = await import("../src/application/cockpit-feed.ts") as {
      offerCockpitFrame?: (ws: { bufferedAmount: number; readyState: number; OPEN: number; send(data: string): void; close(code: number, reason?: string): void }, text: string) => void;
    };
    expect(typeof mod.offerCockpitFrame).toBe("function");
    const offer = mod.offerCockpitFrame;
    if (!offer) return;
    const sent: string[] = [];
    const closed: { code: number; reason: string }[] = [];
    const behind = {
      bufferedAmount: 2 * 1024 * 1024,
      readyState: 1,
      OPEN: 1,
      send: (data: string) => { sent.push(data); },
      close: (code: number, reason?: string) => { closed.push({ code, reason: reason ?? "" }); },
    };
    offer(behind, "{\"type\":\"lane.changed\"}");
    expect(closed).toEqual([{ code: 1013, reason: "Reconnect to resume" }]);
    expect(sent).toEqual([]);
    const room = { ...behind, bufferedAmount: 0, send: (data: string) => { sent.push(data); }, close: behind.close };
    offer(room, "{\"type\":\"feed.reset\"}");
    expect(sent).toEqual(["{\"type\":\"feed.reset\"}"]);
  });
});
