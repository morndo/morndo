// POST /actions (H4.9). The comments and session suites exercise the supported commands.
// Each unsupported command is refused with ApiError and leaves the hub's state alone.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { commandErrors, validate } from "@morndo/cockpit-api";
import { readCockpit, signedCookie, startRosterHub, type RosterHub } from "./helpers/cockpit.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

type CommandVariant = { properties?: { type?: { const?: unknown } } };

function commandTypes(): string[] {
  const schema = JSON.parse(readFileSync(new URL("../../../packages/cockpit-api/schema/cockpit.schema.json", import.meta.url), "utf8")) as {
    $defs?: { Command?: { oneOf?: CommandVariant[] } };
  };
  return (schema.$defs?.Command?.oneOf ?? []).flatMap(variant => {
    const type = variant.properties?.type?.const;
    return typeof type === "string" ? [type] : [];
  });
}

const commands: Record<string, unknown> = {
  "comment.create": {
    type: "comment.create", page: { kind: "brief" },
    target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample.",
  },
  "comment.reply": { type: "comment.reply", commentId: "comment-1", text: "Also check the edge case." },
  "comment.resolve": { type: "comment.resolve", commentId: "comment-1" },
  "comment.reopen": { type: "comment.reopen", commentId: "comment-1" },
  "decision.approve": { type: "decision.approve", decisionId: "decision-1" },
  "decision.decline": { type: "decision.decline", decisionId: "decision-1" },
  "decision.undo": { type: "decision.undo", decisionId: "decision-1" },
  "decision.change": { type: "decision.change", decisionId: "decision-1", text: "Hold the rename." },
  "agentAction.undo": { type: "agentAction.undo", actionId: "action-1" },
  "agentAction.redo": { type: "agentAction.redo", actionId: "action-1" },
  "lane.file": { type: "lane.file", text: "Look at the logs." },
  "lane.move": { type: "lane.move", laneId: "lane-1", topicId: "topic-1" },
  "lane.undoFile": { type: "lane.undoFile", laneId: "lane-1" },
  "lane.act": { type: "lane.act", laneId: "lane-1", act: "look" },
  "person.remind": { type: "person.remind", laneId: "lane-1", personId: "owner" },
  "goal.ask": { type: "goal.ask", topicId: "topic-1" },
  "message.send": { type: "message.send", threadId: "manager", text: "Noted." },
  "message.relabel": { type: "message.relabel", messageId: "m1", label: "question" },
  "since.edit": { type: "since.edit", threadId: "general", lines: ["Noted."] },
  "pin.add": { type: "pin.add", pinId: "pin-1" },
  "pin.remove": { type: "pin.remove", pinId: "pin-1" },
  "prefs.set": { type: "prefs.set" },
  "decisionRight.set": { type: "decisionRight.set", rule: "inYourName", who: "you" },
  "skill.run": { type: "skill.run", skill: "skill-1" },
  "access.set": { type: "access.set", topicId: "topic-1", personId: "owner", access: { kind: "view" } },
  "access.invite": { type: "access.invite", topicId: "topic-1", nameOrEmail: "ada@north-annex.test" },
  "pin.move": { type: "pin.move", pinId: "pin-1", to: 0 },
  "topic.seen": { type: "topic.seen", topicId: "topic-1" },
  "stage.assign": { type: "stage.assign", topicId: "topic-1", stage: "build", personId: "owner" },
  "access.revoke": { type: "access.revoke", invitationId: "invite-1" },
  "access.accept": { type: "access.accept", invitationId: "invite-1" },
  "access.statusLink": { type: "access.statusLink", topicId: "topic-1" },
  "skill.create": { type: "skill.create", description: "Summarise the lane." },
  "guardrail.set": { type: "guardrail.set", name: "Quiet hours", on: false },
  "pull.hold": { type: "pull.hold", pullId: "pull-1" },
  "pull.unhold": { type: "pull.unhold", pullId: "pull-1" },
  "connection.connect": { type: "connection.connect", connectionId: "mail" },
  "module.switch": { type: "module.switch", moduleId: "dev" },
  "handover.confirm": { type: "handover.confirm", laneId: "lane-1" },
  "recent.visit": { type: "recent.visit", target: { kind: "lane", id: "lane-1" } },
};

function footprint(opened: RosterHub) {
  const settings = opened.hub.store.db.prepare("SELECT key, value FROM settings ORDER BY key").all();
  const audit = opened.hub.store.db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number };
  const screens = (panes: RosterHub["online"]["panes"]) => Object.fromEntries(Object.entries(panes).map(([id, p]) => [id, p.screen]));
  return {
    workers: opened.observation.snapshot().workers.map(w => [w.id, w.name, w.state, w.needsYou, w.offline]),
    open: opened.hub.escalations.board().items.filter(item => item.status === "open").map(item => item.id),
    typed: opened.online.typed.map(row => ({ ...row })),
    edgeTyped: opened.edge.typed.map(row => ({ ...row })),
    keys: opened.online.keysTyped.map(row => ({ ...row })),
    edgeKeys: opened.edge.keysTyped.map(row => ({ ...row })),
    keyNames: opened.online.keyNamesTyped.map(row => ({ pane: row.pane, names: [...row.names] })),
    edgeKeyNames: opened.edge.keyNamesTyped.map(row => ({ pane: row.pane, names: [...row.names] })),
    screens: screens(opened.online.panes),
    edgeScreens: screens(opened.edge.panes),
    settings,
    audit: audit.n,
  };
}

function refusal(status: number, body: unknown): string | null {
  if (body !== null && typeof body === "object" && "error" in body) return `${status} ${JSON.stringify(body)}`;
  const parsed = validate<{ status: number }>("ApiError", body);
  if (!parsed.ok) return `${status} not ApiError (${parsed.errors.join("; ")}) ${JSON.stringify(body)}`;
  if (status < 400 || parsed.value.status !== status) return `${status} ${JSON.stringify(body)}`;
  return null;
}

const SUPPORTED = new Set(["lane.file", "lane.act", "lane.undoFile", "comment.create", "comment.reply", "comment.resolve", "comment.reopen"]);

describe("cockpit actions", () => {
  it("refuses every unsupported command without changing hub state", async () => {
    expect(Object.keys(commands).sort()).toEqual(commandTypes().sort());
    for (const [type, command] of Object.entries(commands)) expect(commandErrors(command), type).toEqual([]);
    const opened = await startRosterHub();
    close = () => opened.close();
    const cookie = await signedCookie(opened.hub);
    const before = footprint(opened);
    const failures: string[] = [];
    for (const [type, command] of Object.entries(commands)) {
      if (SUPPORTED.has(type)) continue;
      const got = await readCockpit(opened.hub, "/api/cockpit/actions", cookie, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": `cmd-${type}` },
        body: JSON.stringify(command),
      });
      const problem = refusal(got.status, got.body);
      if (problem) failures.push(`${type} ${problem}`);
    }
    expect(footprint(opened)).toEqual(before);
    expect(failures).toEqual([]);
  });
});
