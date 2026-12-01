// A topic the console wrote, from its own process, reaches a running cockpit's feed: the hub sees another connection's
// commit (SQLite's data_version) and publishes topic.changed for the topics that differ.
import { afterEach, beforeEach, expect, it } from "vitest";
import { owner } from "../src/application/cockpit-views/actors.ts";
import { Store } from "../src/adapters/store.ts";
import { WorkModel } from "../src/application/work-model.ts";
import { openFeed, signedCookie, waitUntil } from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let hub: InProcessHub;
let console_: Store;
beforeEach(async () => {
  hub = await startInProcessHub();
  console_ = new Store(hub.dir);                       // the console's own connection to the same database
});
afterEach(async () => { console_.close(); await hub.close(); });

const topicEvents = (messages: string[], id: string) => messages.map(text => JSON.parse(text) as { type: string; topicId?: string })
  .filter(event => event.type === "topic.changed" && event.topicId === id);

it("a topic opened and then renamed in the console reaches the open feed", async () => {
  const work = new WorkModel(console_, Date.now, () => "UTC");
  const cookie = await signedCookie(hub);
  const feed = await openFeed(hub, "/api/cockpit/feed", cookie);
  try {
    const made = work.open({ name: "Web app", module: "dev" }, owner("Sample Owner"));
    expect(made).toMatchObject({ ok: true, id: "web-app" });
    await waitUntil(() => topicEvents(feed.messages, "web-app").length === 1, 3000);
    const renamed = work.rename("web-app", { name: "Web console" }, owner("Sample Owner"));
    expect(renamed.ok).toBe(true);
    await waitUntil(() => topicEvents(feed.messages, "web-app").length === 2, 3000);
    // Nothing changed since: no more frames.
    await new Promise(resolve => setTimeout(resolve, 2500));
    expect(topicEvents(feed.messages, "web-app")).toHaveLength(2);
    expect(feed.invalid).toEqual([]);
  } finally { feed.ws.terminate(); }
}, 20_000);
