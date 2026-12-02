// Who may read and do what in a workspace's topics (H20 to H22, ADR-0049). Pure: the hub's views, its commands, its feed's
// audiences, its replays and its session relay all ask this module, so no one of them restates a rule.
// - A workspace has an owner and members. A member holds a grant on each topic: `all` (works it), `view` (sees its status) or
//   `none`. An invited person, who has not accepted yet, holds at most `view` of whatever they were invited to.
// - The owner may do everything. A record the reader has no role on is not found (404), so no id reveals what exists; a
//   record the reader may read but not use is forbidden (403). Decisions stay the owner's until their own slice (H24).
// - Stages are not part of phase 1: a topic has none, so `stages` is not a grant here.

/** What a member holds of one topic. */
export type TopicGrant = "all" | "view" | "none";
/** What a reader is on one topic: the owner, or what their grant makes of it. */
export type TopicRole = "owner" | "all" | "view" | "none";
/** Who is asking: the owner, or a member who has accepted (`invited: false`) or has not. */
export type RightsReader = { kind: "owner" } | { kind: "member"; invited: boolean };

/** The role a grant makes for a reader. An invited person never holds more than `view`. */
export function topicRole(reader: RightsReader, grant: TopicGrant | null | undefined): TopicRole {
  if (reader.kind === "owner") return "owner";
  if (grant == null || grant === "none") return "none";
  return reader.invited ? "view" : grant;
}

/** Whether the role can open the topic at all. */
export const readsTopic = (role: TopicRole): boolean => role !== "none";
/** Whether the role works the topic's lanes: the owner, and a member with all of it. */
export const worksTopic = (role: TopicRole): boolean => role === "owner" || role === "all";

/** A view or a command of phase 1, as the rights table names it. */
export type RightsSubject =
  | "own"               // /workspace, /settings, /recent: the reader's own
  | "sidebar.topic"     // a topic in the sidebar's list
  | "sidebar.manager"   // the Manager's lanes and the Manager ref in the sidebar
  | "topic"             // /topics/{id}
  | "topic.history"     // /topics/{id}/history
  | "owner.view"        // /topics/{id}/access, /members, /manager, /usage, /skills, /pulls, /comments*
  | "lane.placed"       // /lanes/{id} of a lane in a topic
  | "lane.unplaced"     // /lanes/{id} of a lane in no topic
  | "queue"             // /brief, /decisions
  | "drafts"            // /drafts, /models
  | "lane.command"      // lane.file into a topic, lane.move (each topic), lane.act, lane.undoFile of a placed lane
  | "lane.file.bare"    // lane.file with no topic
  | "topic.seen"
  | "state.own"         // prefs.set, pin.*, recent.visit, module.switch
  | "access.admin"      // access.set, access.invite, access.revoke, comment.*
  | "access.accept"
  | "relay.placed"      // the session relay, on a placed lane
  | "relay.unplaced";   // the session relay, on a lane in no topic

/**
 * What the reader gets of a subject:
 * - `full`: all of it; `own`: the reader's own data; `cut`: the view with its lanes, tasks and history taken out;
 * - `listed`: the topic is in the list and has no lanes; `hidden`: it is not listed; `empty`: the view, with nothing in it;
 * - `forbidden` (403) and `notFound` (404); `n/a`: the subject is not the reader's to have.
 */
export type RightsVerdict = "full" | "own" | "cut" | "listed" | "hidden" | "empty" | "forbidden" | "notFound" | "n/a";

/** The table. `role` is the reader's role on the topic the subject sits in (`none` when it sits in none). */
export function rightFor(reader: RightsReader, role: TopicRole, subject: RightsSubject): RightsVerdict {
  const owner = reader.kind === "owner";
  const invited = reader.kind === "member" && reader.invited;
  const works = worksTopic(role);
  switch (subject) {
    case "own": return owner ? "full" : "own";
    case "sidebar.topic": return works ? "full" : readsTopic(role) ? "listed" : "hidden";
    case "sidebar.manager": return owner ? "full" : "hidden";
    case "topic": return works ? "full" : readsTopic(role) ? "cut" : "notFound";
    case "topic.history": return works ? "full" : readsTopic(role) ? "forbidden" : "notFound";
    case "owner.view": return owner ? "full" : "forbidden";
    case "lane.placed":
    case "lane.command": return works ? "full" : readsTopic(role) ? "forbidden" : "notFound";
    case "lane.unplaced": return owner ? "full" : "notFound";
    case "queue": return owner ? "full" : "empty";
    case "drafts": return "empty";
    case "lane.file.bare": return owner ? "full" : "forbidden";
    case "topic.seen": return invited ? "forbidden" : readsTopic(role) ? "full" : "notFound";
    case "state.own": return invited ? "forbidden" : "full";
    case "access.admin": return owner ? "full" : "forbidden";
    case "access.accept": return owner ? "n/a" : "own";
    case "relay.placed": return works ? "full" : "forbidden";
    case "relay.unplaced": return owner ? "full" : "forbidden";
  }
}

/** What a frame is about, for who may hear it. */
export type FrameKind = "lane" | "topic" | "access" | "private" | "owner";

const LANE_FRAMES = new Set(["lane.changed", "lane.filed", "lane.removed"]);
const PRIVATE_FRAMES = new Set(["prefs.changed", "pins.changed", "module.changed", "drafts.changed"]);

/** The kind of a frame: a lane's, a topic's (its thread `topic:<id>` too), a person's access, one reader's own, or the owner's. */
export function frameKind(event: { type: string; threadId?: string | null }): FrameKind {
  if (LANE_FRAMES.has(event.type)) return "lane";
  if (event.type === "topic.changed") return "topic";
  if (event.type === "thread.changed") return typeof event.threadId === "string" && event.threadId.startsWith("topic:") ? "topic" : "owner";
  if (event.type === "access.changed") return "access";
  if (PRIVATE_FRAMES.has(event.type)) return "private";
  return "owner";
}

/**
 * Whether the reader may hear a frame. `role` is their role on the frame's topic (null for a lane in none). The owner hears all.
 * A member hears the lanes of a topic they hold all of, the topics they read, `access.changed` about themselves whatever they
 * hold now, and their own private events (who is told of those is the frame's audience).
 */
export function mayHear(reader: RightsReader, frame: { kind: FrameKind; role: TopicRole | null; aboutSelf: boolean }): boolean {
  if (reader.kind === "owner") return true;
  switch (frame.kind) {
    case "lane": return frame.role !== null && worksTopic(frame.role);
    case "topic": return frame.role !== null && readsTopic(frame.role);
    case "access": return frame.aboutSelf;
    case "private": return true;
    case "owner": return false;
  }
}
