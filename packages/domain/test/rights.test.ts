// Who may read and do what in a workspace's topics (S9, H20 to H22, ADR-0049). One pure module restates the rules: the
// hub's views, commands, feed audiences, replays and the session relay all call it. The table below is the plan's table,
// one row per view or command of phase 1, one column per reader. Synthetic data only.
import { expect, it } from "vitest";
import {
  frameKind, mayHear, rightFor, topicRole,
  type RightsReader, type RightsSubject, type RightsVerdict, type TopicGrant, type TopicRole,
} from "../src/rights.ts";

const owner: RightsReader = { kind: "owner" };
const active: RightsReader = { kind: "member", invited: false };
const invited: RightsReader = { kind: "member", invited: true };

// The five readers of the table: the owner; a member with all; a member with view; a member with no grant; an invited person
// with a view grant. The role is what the reader's grant makes of it on the topic in question.
const READERS: { name: string; reader: RightsReader; grant: TopicGrant | null; role: TopicRole }[] = [
  { name: "owner", reader: owner, grant: null, role: "owner" },
  { name: "all", reader: active, grant: "all", role: "all" },
  { name: "view", reader: active, grant: "view", role: "view" },
  { name: "none", reader: active, grant: null, role: "none" },
  { name: "invited", reader: invited, grant: "view", role: "view" },
];

const TABLE: Record<RightsSubject, readonly [RightsVerdict, RightsVerdict, RightsVerdict, RightsVerdict, RightsVerdict]> = {
  // /workspace, /settings, /recent
  own: ["full", "own", "own", "own", "own"],
  // /sidebar: a topic in the list, and the Manager's lanes and ref
  "sidebar.topic": ["full", "full", "listed", "hidden", "listed"],
  "sidebar.manager": ["full", "hidden", "hidden", "hidden", "hidden"],
  topic: ["full", "full", "cut", "notFound", "cut"],
  "topic.history": ["full", "full", "forbidden", "notFound", "forbidden"],
  // /topics/{id}/access, /members, /manager, /usage, /skills, /pulls, /comments*
  "owner.view": ["full", "forbidden", "forbidden", "forbidden", "forbidden"],
  "lane.placed": ["full", "full", "forbidden", "notFound", "forbidden"],
  "lane.unplaced": ["full", "notFound", "notFound", "notFound", "notFound"],
  // /brief, /decisions
  queue: ["full", "empty", "empty", "empty", "empty"],
  // /drafts, /models
  drafts: ["empty", "empty", "empty", "empty", "empty"],
  // lane.file into the topic, lane.move (each topic), lane.act, lane.undoFile
  "lane.command": ["full", "full", "forbidden", "notFound", "forbidden"],
  "lane.file.bare": ["full", "forbidden", "forbidden", "forbidden", "forbidden"],
  "topic.seen": ["full", "full", "full", "notFound", "forbidden"],
  // prefs.set, pin.*, recent.visit, module.switch
  "state.own": ["full", "full", "full", "full", "forbidden"],
  // access.set, invite, revoke; comment.*
  "access.admin": ["full", "forbidden", "forbidden", "forbidden", "forbidden"],
  "access.accept": ["n/a", "own", "own", "own", "own"],
  "relay.placed": ["full", "full", "forbidden", "forbidden", "forbidden"],
  "relay.unplaced": ["full", "forbidden", "forbidden", "forbidden", "forbidden"],
};

it("the rights table for every reader, view and command of phase 1", () => {
  const cells: string[] = [];
  for (const [subject, row] of Object.entries(TABLE) as [RightsSubject, (typeof TABLE)[RightsSubject]][]) {
    READERS.forEach(({ name, reader, grant, role }, column) => {
      expect(topicRole(reader, grant), `${name}'s role`).toBe(role);
      const verdict = rightFor(reader, topicRole(reader, grant), subject);
      if (verdict !== row[column]) cells.push(`${subject} for ${name}: ${verdict}, the table says ${row[column]}`);
    });
  }
  expect(cells).toEqual([]);
});

it("an invited person never holds more than view, and a grant of none is none", () => {
  for (const grant of ["all", "view"] as const) expect(topicRole(invited, grant)).toBe("view");
  expect(topicRole(invited, "none")).toBe("none");
  expect(topicRole(invited, null)).toBe("none");
  expect(topicRole(active, "none")).toBe("none");
  expect(topicRole(owner, "none")).toBe("owner");
});

// The frames row: the owner hears everything; a member hears lanes of topics they hold all of, topics they read, access.changed
// about themselves and their own private events.
it("who may hear a frame", () => {
  const kinds = {
    lane: frameKind({ type: "lane.changed" }),
    filed: frameKind({ type: "lane.filed" }),
    removed: frameKind({ type: "lane.removed" }),
    topic: frameKind({ type: "topic.changed" }),
    thread: frameKind({ type: "thread.changed", threadId: "topic:sample-project" }),
    otherThread: frameKind({ type: "thread.changed", threadId: "manager" }),
    access: frameKind({ type: "access.changed" }),
    members: frameKind({ type: "members.changed" }),
    prefs: frameKind({ type: "prefs.changed" }),
    pins: frameKind({ type: "pins.changed" }),
    module: frameKind({ type: "module.changed" }),
    drafts: frameKind({ type: "drafts.changed" }),
    brief: frameKind({ type: "brief.changed" }),
  };
  expect(kinds).toEqual({
    lane: "lane", filed: "lane", removed: "lane", topic: "topic", thread: "topic", otherThread: "owner", access: "access",
    members: "owner", prefs: "private", pins: "private", module: "private", drafts: "private", brief: "owner",
  });
  const hears = (reader: RightsReader, role: TopicRole | null, kind: ReturnType<typeof frameKind>, aboutSelf = false) =>
    mayHear(reader, { kind, role, aboutSelf });
  for (const kind of ["lane", "topic", "access", "private", "owner"] as const) expect(hears(owner, "owner", kind), `owner hears ${kind}`).toBe(true);
  // a lane frame: only the topic's `all`; an unplaced lane (no role) is the owner's
  expect([hears(active, "all", "lane"), hears(active, "view", "lane"), hears(active, "none", "lane"), hears(active, null, "lane")]).toEqual([true, false, false, false]);
  // a topic frame: whoever reads the topic
  expect([hears(active, "all", "topic"), hears(active, "view", "topic"), hears(invited, "view", "topic"), hears(active, "none", "topic")]).toEqual([true, true, true, false]);
  // access.changed: about themselves, whatever they now hold
  expect([hears(active, "none", "access", true), hears(active, "all", "access", false), hears(invited, "view", "access", true)]).toEqual([true, false, true]);
  // their own private events, and nothing the owner alone is told
  expect([hears(active, null, "private"), hears(invited, null, "private"), hears(active, null, "owner")]).toEqual([true, true, false]);
});
