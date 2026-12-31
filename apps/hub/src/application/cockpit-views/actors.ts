import { OWNER_ID, type Person } from "@morndo/domain";
import type { SessionLaneListing } from "../ports.ts";

export { OWNER_ID };

/** The owner as a reader sees them: "You" to the owner, and the owner's name to anyone else (`self` false). */
export function owner(name: string, self = true) {
  return {
    id: OWNER_ID,
    name,
    shortName: self ? "You" : name,
    kind: "person" as const,
    avatar: null,
    role: null,
    state: null,
    word: null,
    text: null,
    skill: null,
    engine: null,
    record: null,
  };
}

export function memberActor(person: Person, self = false) {
  return {
    ...owner(person.name), id: person.id, shortName: self ? "You" : person.shortName, role: person.role,
    membershipState: person.state === "removed" ? null : person.state,
  };
}

// A Claude Code lane is led by the agent. A PTY lane and a tmux lane stay the owner's.
function claudeAgent() {
  return {
    id: "claude",
    name: "Claude",
    shortName: "Claude",
    kind: "agent" as const,
    avatar: null,
    role: null,
    state: null,
    word: null,
    text: null,
    skill: null,
    engine: "Claude Code",
    record: null,
  };
}

export function leadOf(session: SessionLaneListing | null, ownerName: string, self = true) {
  return leadForEngine(session?.engine ?? null, ownerName, self);
}

/** Who leads a lane that runs on this engine: Claude on a Claude Code lane, the owner on a terminal or a window. */
export function leadForEngine(engine: "claude" | "pty" | null, ownerName: string, self = true) {
  return engine === "claude" ? claudeAgent() : owner(ownerName, self);
}

export function laneActor(id: string, name: string) {
  return { ...owner(name), id, name, shortName: name, kind: "agent" as const };
}

export function managerActor() {
  return laneActor("manager", "Manager");
}
