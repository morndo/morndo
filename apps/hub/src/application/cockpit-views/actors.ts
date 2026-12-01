import type { SessionLaneListing } from "../ports.ts";

/** The person id of the hub's owner, the one person until members come. */
export const OWNER_ID = "owner";

export function owner(name: string) {
  return {
    id: OWNER_ID,
    name,
    shortName: "You",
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

export function leadOf(session: SessionLaneListing | null, ownerName: string) {
  return leadForEngine(session?.engine ?? null, ownerName);
}

/** Who leads a lane that runs on this engine: Claude on a Claude Code lane, the owner on a terminal or a window. */
export function leadForEngine(engine: "claude" | "pty" | null, ownerName: string) {
  return engine === "claude" ? claudeAgent() : owner(ownerName);
}

export function managerActor() {
  return { ...owner("Manager"), id: "manager", name: "Manager", shortName: "Manager", kind: "agent" as const };
}
