// One valid body of every command in the contract, by type. The hub's cockpit tests send them to see what is carried out
// and what is not yet. Synthetic data only.
export const COMMAND_BODIES: Record<string, unknown> = {
  "comment.create": {
    type: "comment.create", page: { kind: "brief" },
    target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample.",
  },
  "comment.reply": { type: "comment.reply", commentId: "comment-1", text: "Also check the edge case." },
  "comment.resolve": { type: "comment.resolve", commentId: "comment-1" },
  "comment.reopen": { type: "comment.reopen", commentId: "comment-1" },
  "decision.approve": { type: "decision.approve", decisionId: "decision-1" },
  "decision.later": { type: "decision.later", decisionId: "sample-ask--v1", choice: { kind: "hour" } },
  "decision.bringBack": { type: "decision.bringBack", decisionId: "sample-ask--v1" },
  "decision.choose": { type: "decision.choose", decisionId: "decision-1", option: "ship" },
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
  "account.signIn.start": { type: "account.signIn.start", node: "sample-node", runtime: "claude", account: "main" },
  "account.signIn.code": { type: "account.signIn.code", signInId: "si-sample", sealed: "YWdl" },
  "account.signIn.cancel": { type: "account.signIn.cancel", signInId: "si-sample" },
  "account.apiKey.transport": {
    type: "account.apiKey.transport", node: "sample-node",
    mldsaPublic: "YWdl", p256Public: "YWdl", mldsaSignature: "YWdl", p256Signature: "YWdl",
  },
  "account.apiKey.transfer": {
    type: "account.apiKey.transfer", node: "sample-node",
    transfer: {
      id: "kt-sample", enc: "YWdl", ciphertext: "YWdl", context: "YWdl",
      mldsaPublic: "YWdl", p256Public: "YWdl", mldsaSignature: "YWdl", p256Signature: "YWdl",
    },
  },
  "module.switch": { type: "module.switch", moduleId: "dev" },
  "handover.confirm": { type: "handover.confirm", laneId: "lane-1" },
  "recent.visit": { type: "recent.visit", target: { kind: "lane", id: "lane-1" } },
};

// The commands the hub carries out: session lane commands and the four comment commands (S3), lane placement and seen marks (S6), a reader's own
// preferences, pins, recent pages and module (S7), topic access (S9), CLI sign-in, and the owner's API-key commands.
export const CARRIED_OUT = new Set([
  "lane.file", "lane.act", "lane.undoFile", "lane.move", "topic.seen", "comment.create", "comment.reply", "comment.resolve", "comment.reopen",
  "prefs.set", "pin.add", "pin.remove", "pin.move", "recent.visit", "module.switch",
  "access.set", "access.invite", "access.revoke", "access.accept",
  "account.signIn.start", "account.signIn.code", "account.signIn.cancel",
  "account.apiKey.transport", "account.apiKey.transfer",
  "decision.later", "decision.bringBack",
]);
// A reader's own view state: a valid session is enough for these, no fresh passkey (H5).
export const VIEW_STATE = ["decision.later", "decision.bringBack", "prefs.set", "pin.add", "pin.remove", "pin.move", "recent.visit", "topic.seen", "since.edit", "module.switch"] as const;
