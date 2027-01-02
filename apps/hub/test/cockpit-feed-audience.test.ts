// The feed has an audience per frame (S3, H6): a frame reaches only the people it is for, a private event only the person
// who acted, and a replay only a caller's own frames. The unit tests use CockpitFeed with two made-up people; the last test
// is the hub's feed over two sockets. Every frame is validated against the contract. Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import { validate, type FeedEvent, type SidebarView } from "@morndo/cockpit-api";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { IDLE_PANE, delay, openFeed, pane, readCockpit, signedCookie, startRosterHub, waitUntil, type RosterHub } from "./helpers/cockpit.ts";

const A = "p-ada";
const B = "p-ben";
let at = Date.parse("2026-11-30T12:00:00Z");
const feed = (cap?: number) => new CockpitFeed(() => at, "epoch-north", cap);

// What each person's listener heard, in order.
function listening(f: CockpitFeed) {
  const heard: Record<string, FeedEvent[]> = { [A]: [], [B]: [] };
  for (const person of [A, B]) f.listen(person, frame => { heard[person]!.push(frame); });
  return heard;
}
const valid = (frames: readonly unknown[]) => { for (const frame of frames) { const v = validate("FeedEvent", frame); if (!v.ok) expect.fail(`${JSON.stringify(frame)}: ${v.errors.join("; ")}`); } };

describe("a frame's audience", () => {
  it("a frame reaches only its audience", () => {
    const f = feed();
    const heard = listening(f);
    const sent = f.publish([{ type: "lane.changed", laneId: "lane-1" }], { actor: A, audience: [A] });
    f.publish([{ type: "lane.changed", laneId: "lane-2" }], { actor: A, audience: [A, B] });
    expect(heard[A]!.map(e => e.type === "lane.changed" && e.laneId)).toEqual(["lane-1", "lane-2"]);
    expect(heard[B]!.map(e => e.type === "lane.changed" && e.laneId)).toEqual(["lane-2"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "lane.changed", laneId: "lane-1", seq: 1 });
    valid([...heard[A]!, ...heard[B]!]);
    expect(heard[B]![0]!.seq, "the sequence is the feed's: b misses seq 1").toBe(2);
  });

  it("a private event reaches only the person who acted", () => {
    const f = feed();
    const heard = listening(f);
    for (const type of ["prefs.changed", "pins.changed", "module.changed", "drafts.changed"] as const) {
      const event = type === "pins.changed" ? { type, pinId: null } : type === "module.changed" ? { type, moduleId: "dev" } : { type };
      f.publish([event as never], { actor: A, audience: [A, B] });
    }
    // topic.seen's own frames are private too, though their types are not: the command says so.
    f.publish([{ type: "topic.changed", topicId: "topic-1" }, { type: "thread.changed", threadId: "topic:topic-1" }], { actor: A, audience: [A, B], private: true });
    f.publish([{ type: "topic.changed", topicId: "topic-1" }], { actor: A, audience: [A, B] });
    expect(heard[A]!.map(e => e.type)).toEqual(["prefs.changed", "pins.changed", "module.changed", "drafts.changed", "topic.changed", "thread.changed", "topic.changed"]);
    expect(heard[B]!.map(e => e.type), "b hears only the one that is not private").toEqual(["topic.changed"]);
    valid(heard[A]!);
  });

  it("a resume replays only the caller's frames; a cursor older than the log is feed.reset", () => {
    const f = feed(4);
    f.publish([{ type: "lane.changed", laneId: "lane-1" }], { actor: A, audience: [A] });          // seq 1
    f.publish([{ type: "lane.changed", laneId: "lane-2" }], { actor: A, audience: [A, B] });       // 2
    f.publish([{ type: "prefs.changed" }], { actor: A, audience: [A, B] });                         // 3, private to a
    f.publish([{ type: "lane.changed", laneId: "lane-3" }], { actor: B, audience: [B] });          // 4
    const kinds = (r: ReturnType<CockpitFeed["resume"]>) => (r === "reset" ? r : r.map(e => e.seq));
    expect(kinds(f.resume(0, "epoch-north", A))).toEqual([1, 2, 3]);
    expect(kinds(f.resume(0, "epoch-north", B))).toEqual([2, 4]);
    expect(kinds(f.resume(2, "epoch-north", B))).toEqual([4]);
    expect(kinds(f.resume(4, "epoch-north", A))).toEqual([]);
    expect(kinds(f.resume(1, "epoch-north", A)), "a cursor in the middle replays what is after it").toEqual([2, 3]);
    expect(kinds(f.resume(0, "another-epoch", A)), "another process").toBe("reset");
    expect(kinds(f.resume(9, "epoch-north", A)), "from the future").toBe("reset");
    f.publish([{ type: "lane.changed", laneId: "lane-4" }], { actor: A, audience: [A] });          // 5: seq 1 leaves a log of 4
    expect(kinds(f.resume(0, "epoch-north", A)), "a frame after the cursor is gone").toBe("reset");
    expect(kinds(f.resume(1, "epoch-north", A))).toEqual([2, 3, 5]);
  });

  it("rechecks an overview frame's scoped audience on replay", () => {
    const f = feed();
    const eligible = new Set([A, B]);
    const audience = { actor: A, audience: [A, B], recheck: (person: string) => eligible.has(person) };
    const [frame] = f.publish([{ type: "overview.changed" }], audience);
    expect(f.resume(0, "epoch-north", B)).toEqual([frame]);
    eligible.delete(B);
    expect(f.resume(0, "epoch-north", B)).toEqual([]);
    expect(f.resume(0, "epoch-north", A)).toEqual([frame]);
  });

  it("keeps the last 1,000 frames", () => {
    const f = new CockpitFeed(() => at, "epoch-north");
    for (let i = 0; i < 1_200; i++) f.publish([{ type: "lane.changed", laneId: `lane-${i}` }], { actor: A, audience: [A] });
    const kept = f.resume(200, "epoch-north", A);
    expect(kept).not.toBe("reset");
    expect(kept === "reset" ? 0 : kept.length).toBe(1_000);
    expect(f.resume(199, "epoch-north", A)).toBe("reset");
  });
});

describe("the hub's feed over two sockets", () => {
  let opened: RosterHub | null = null;
  afterEach(async () => { await opened?.close(); opened = null; });

  it("publishes a title change to the owner while a lane stays active", async () => {
    const title = (aiTitle: string) => JSON.stringify({ type: "ai-title", aiTitle }) + "\n";
    const transcripts = { "s-builder": new TextEncoder().encode(title("Folding")) };
    opened = await startRosterHub(null, { builderTranscript: transcripts });
    const { hub, observation } = opened;
    const cookie = await signedCookie(hub);
    const builder = async () => {
      const result = await readCockpit(hub, "/api/cockpit/sidebar", cookie);
      return (result.body as SidebarView).managerLanes.find(row => row.title === "builder");
    };
    const before = await builder();
    expect(before).toMatchObject({ stateWord: "working", doing: "Folding" });
    const socket = await openFeed(hub, "/api/cockpit/feed?after=999999", cookie);
    try {
      await waitUntil(() => socket.messages.length > 0, 2000);
      const changes = () => socket.messages.map(raw => JSON.parse(raw) as FeedEvent).filter(event => event.type === "lane.changed");
      const update = title("Filing");
      transcripts["s-builder"] = new TextEncoder().encode(title("Folding") + update);
      await observation.poll();
      await waitUntil(() => changes().length > 0, 2000);
      expect(changes()).toEqual([expect.objectContaining({ laneId: before?.id })]);
      expect(await builder()).toMatchObject({ stateWord: "working", doing: "Filing" });
      transcripts["s-builder"] = new TextEncoder().encode(title("Folding") + update + update);
      await observation.poll();
      await delay(100);
      expect(changes()).toHaveLength(1);
      expect(socket.invalid).toEqual([]);
    } finally {
      socket.ws.close();
    }
  });

  it("both of the owner's sockets receive a lane.changed", async () => {
    opened = await startRosterHub();
    const cookie = await signedCookie(opened.hub);
    const one = await openFeed(opened.hub, "/api/cockpit/feed?after=999999", cookie);
    const two = await openFeed(opened.hub, "/api/cockpit/feed?after=999999", cookie);
    try {
      await waitUntil(() => one.messages.length > 0 && two.messages.length > 0, 2_000);
      await delay(100);
      const settled = [one.messages.length, two.messages.length];
      pane(opened.online, IDLE_PANE).screen = "$ rebuilt\n";
      await opened.observation.poll();
      await waitUntil(() => one.messages.length > settled[0]! && two.messages.length > settled[1]!, 2_000);
      const last = (o: typeof one) => JSON.parse(o.messages.at(-1) ?? "null") as { type: string; laneId: string; seq: number };
      expect(last(one)).toMatchObject({ type: "lane.changed" });
      expect(last(two)).toEqual(last(one));
      expect(one.invalid).toEqual([]);
      expect(two.invalid).toEqual([]);
    } finally {
      one.ws.close();
      two.ws.close();
    }
  });
});
