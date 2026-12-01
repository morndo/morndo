// Shared by the preference tests (S7): a hub with the owner paired, commands posted the way the Mac posts them, a
// topic opened through the Manager's door, and the frames the owner's feed carried. Synthetic data only.
import type { FeedEvent } from "@morndo/cockpit-api";
import { ORIGIN, startInProcessHub, type InProcessHub } from "../inprocess-hub.ts";
import { openFeed, readCockpit, signedCookie, waitUntil, type OpenFeed } from "./cockpit.ts";

export type Owner = { hub: InProcessHub; cookie: string };

export async function startOwner(o: { now?: () => number } = {}): Promise<Owner> {
  const hub = await startInProcessHub({ officeName: "North Annex", ...(o.now ? { now: o.now } : {}) });
  return { hub, cookie: await signedCookie(hub) };
}

export const send = (who: Owner, body: unknown, key: string | null = null) =>
  readCockpit(who.hub, "/api/cockpit/actions", who.cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...(key === null ? {} : { "idempotency-key": key }) },
    body: JSON.stringify(body),
  });

export const get = (who: Owner, path: string) => readCockpit(who.hub, `/api/cockpit${path}`, who.cookie);

/** The Manager opens a topic in a module; its id is the slug of the name. */
export async function openTopic(who: Owner, name: string, module: "dev" | "gtm"): Promise<void> {
  const token = who.hub.agents.issue("sample-manager", "manager").secret;
  const made = await who.hub.post("/api/agent/topics", { name, module }, { authorization: `Bearer ${token}` });
  if (made.status !== 201) throw new Error(`topic ${name} was refused: ${made.status}`);
}

export const frames = (feed: OpenFeed): FeedEvent[] => feed.messages.map(raw => JSON.parse(raw) as FeedEvent);

/** The owner's feed, opened before the commands run (a cursor of 0 on a feed that published nothing). */
export const watch = (who: Owner) => openFeed(who.hub, "/api/cockpit/feed?after=0", who.cookie);

/** The frames of these types the feed has carried, once there are `count` of them (a topic opened before also tells the feed). */
export async function heard(feed: OpenFeed, count: number, types?: readonly string[]): Promise<FeedEvent[]> {
  const mine = () => frames(feed).filter(frame => types === undefined || types.includes(frame.type));
  await waitUntil(() => mine().length >= count, 2_000);
  return mine();
}
