import { expect, it } from "vitest";
import type { BriefView, DecisionQueueView, DecisionView } from "@morndo/cockpit-api";
import { World } from "../../cockpit-standin/src/world.ts";

const option = { key: "A", label: "Keep blue", recommended: true };
const block = { kind: "example" as const, text: "Sample cover" };
const rule = "overWeeklyCap" as const;

// Main gives ruled Brief rows a generic button and uses the detailed rule in Decide.
it.each([
  ["plain", {}, "Keep blue", "Keep blue"],
  ["ruled", { rule }, "Approve", "Keep blue"],
  ["blocked", { blocks: [block] }, "", ""],
  ["ruled and blocked", { rule, blocks: [block] }, "Approve", ""],
  ["words only", { approveLabel: "", options: [] }, "", ""],
  ["ruled words only", { rule, approveLabel: "", options: [] }, "Approve", ""],
  ["task", { need: "task", doneLabel: "Called", options: [], blocks: [block] }, "Called", "Called"],
  ["ruled task", { rule, need: "task", doneLabel: "Called", options: [] }, "Approve", "Called"],
  ["task with options", { need: "task", doneLabel: "Called" }, "Keep blue", "Keep blue"],
  ["letter", { letterDelivery: { state: "open", reason: null, accepted_at: null } }, "", ""],
] satisfies [string, Partial<DecisionView>, string, string][])(
  "preserves main's Brief and Decide labels for a %s decision",
  (_kind, patch, briefLabel, queueLabel) => {
    const world = new World("gtm", undefined, undefined, undefined, decision => decision.id === "d1"
      ? { ...decision, state: "open", laterUntil: null, need: "decision", rule: null,
        approveLabel: "Keep blue", options: [option], blocks: [], ...patch }
      : decision);
    const query = new URLSearchParams();
    const brief = world.read("BriefView", "", query, world.owner) as BriefView;
    const queue = world.read("DecisionQueueView", "", query, world.owner) as DecisionQueueView;
    expect({ brief: brief.decisions.find(row => row.id === "d1")?.approveLabel,
      decide: queue.items.find(row => row.id === "d1")?.approveLabel }).toEqual({ brief: briefLabel, decide: queueLabel });
  },
);
