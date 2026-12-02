import type { SettingsView } from "@morndo/cockpit-api";
import type { ModuleId } from "@morndo/cockpit-api";
import type { Preferences } from "../cockpit-prefs.ts";
import { moduleCards } from "./workspace.ts";

// The rules that make an item a decision (the contract's DecisionRule). Until delegation lands the owner decides each one:
// who is you, with no daily limit, nothing used and nothing to reset (H43).
const RULES = [
  { rule: "inYourName" as const, title: "It goes out in your name", detail: "An email, an offer, a post, a release", risky: true },
  { rule: "hardToUndo" as const, title: "It is hard to undo", detail: "A signed term, a published claim, a deleted record", risky: true },
  { rule: "onlyYouKnow" as const, title: "It rests on what only you know", detail: "A call you held, a relationship, a promise", risky: true },
  { rule: "insideGuardrails" as const, title: "It stays inside the guardrails and can be undone", detail: "A paused ad, a list, a draft, a reminder", risky: false },
];

export function settingsView(prefs: Preferences, module: ModuleId): SettingsView {
  return {
    briefsPerDay: prefs.briefsPerDay,
    interruptOnlyUrgent: prefs.interruptOnlyUrgent,
    decisionRights: RULES.map(rule => ({ ...rule, who: "you" as const, dailyLimit: null, personId: null, usedToday: null, resetsAt: null })),
    theme: prefs.theme,
    chatMode: prefs.chatMode,
    layout: prefs.layout,
    modules: moduleCards(module),
  };
}
