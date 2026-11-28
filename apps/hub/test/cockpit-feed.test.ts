// The cockpit feed (H4.8). An unknown cursor resets. A roster change counts. A ping arrives within 30s.
// Revoking the device closes 4401. No cookie is refused.
import { afterEach, describe, expect, it } from "vitest";
import { validate } from "@morndo/cockpit-api";
import {
  IDLE_PANE, MENU_PANE, delay, openFeed, pane, signedCookie, startRosterHub, waitUntil, type OpenFeed, type RosterHub,
} from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function plain(): Promise<InProcessHub> {
  const started = await startInProcessHub();
  close = () => started.close();
  return started;
}

async function connect(hub: InProcessHub, path: string, cookie: string | null): Promise<OpenFeed> {
  try {
    return await openFeed(hub, path, cookie);
  } catch (error) {
    expect.fail(`the feed did not open: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function seqs(messages: readonly string[]): number[] {
  const out: number[] = [];
  for (const raw of messages) {
    const parsed = validate<{ seq: number }>("FeedEvent", JSON.parse(raw) as unknown);
    if (parsed.ok) out.push(parsed.value.seq);
  }
  return out;
}

function increasing(values: readonly number[]): boolean {
  for (let i = 1; i < values.length; i++) {
    const prev = values[i - 1];
    const curr = values[i];
    if (prev === undefined || curr === undefined || curr <= prev) return false;
  }
  return values.length > 0;
}

describe("cockpit feed", () => {
  it("sends feed.reset first for an unknown after", async () => {
    const hub = await plain();
    const cookie = await signedCookie(hub);
    const feed = await connect(hub, "/api/cockpit/feed?after=999999", cookie);
    try {
      await waitUntil(() => feed.messages.length > 0, 2_000);
      await delay(200);
      const frames = feed.messages.map(raw => JSON.parse(raw) as unknown);
      expect(frames).toEqual([{ type: "feed.reset" }]);
      const parsed = validate("FeedResetSignal", frames[0]);
      if (!parsed.ok) expect.fail(parsed.errors.join("; "));
    } finally {
      feed.ws.close();
    }
  });

  it("counts a FeedEvent with a strictly increasing seq only when the roster changes a lane", async () => {
    const opened: RosterHub = await startRosterHub();
    close = () => opened.close();
    const cookie = await signedCookie(opened.hub);
    const feed = await connect(opened.hub, "/api/cockpit/feed?after=999999", cookie);
    try {
      await waitUntil(() => feed.messages.length > 0, 2_000);
      await delay(200);
      expect(JSON.parse(feed.messages[0] ?? "null")).toMatchObject({ type: "feed.reset" });
      const settled = feed.messages.length;
      await opened.observation.poll();
      await delay(200);
      expect(feed.messages.length).toBe(settled);
      pane(opened.online, IDLE_PANE).screen = "$ rebuilt\n";
      await opened.observation.poll();
      await waitUntil(() => feed.messages.length === settled + 1, 2_000);
      const mid = seqs(feed.messages);
      expect(mid).toHaveLength(1);
      expect(increasing(mid)).toBe(true);
      pane(opened.online, MENU_PANE).screen = "$ ";
      await opened.observation.poll();
      await waitUntil(() => feed.messages.length === settled + 2, 2_000);
      const after = seqs(feed.messages);
      expect(after).toHaveLength(2);
      expect(increasing(after)).toBe(true);
    } finally {
      feed.ws.close();
    }
  });

  it("pings within 30 seconds", async () => {
    const hub = await plain();
    const cookie = await signedCookie(hub);
    const feed = await connect(hub, "/api/cockpit/feed?after=1", cookie);
    try {
      const start = Date.now();
      while (feed.pings.n < 1 && Date.now() - start < 30_000) await delay(200);
      expect(feed.pings.n).toBeGreaterThan(0);
    } finally {
      feed.ws.close();
    }
  }, 35_000);

  it("closes 4401 when the device is revoked", async () => {
    const hub = await plain();
    const cookie = await signedCookie(hub);
    const feed = await connect(hub, "/api/cockpit/feed?after=1", cookie);
    try {
      const closed = new Promise<number>(resolve => { feed.ws.once("close", code => resolve(code)); });
      const who = hub.access.authenticate(cookie, false);
      if (!who) throw new Error("paired cookie did not authenticate");
      hub.access.revoke(who.endpoint.id);
      expect(await Promise.race([closed, delay(2_000).then(() => -1)])).toBe(4401);
    } finally {
      feed.ws.close();
    }
  });

  it("refuses a feed with no cookie", async () => {
    const hub = await plain();
    await expect(openFeed(hub, "/api/cockpit/feed?after=1", null)).rejects.toThrow("upgrade refused: 401");
  });
});
