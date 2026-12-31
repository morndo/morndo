// The cockpit mapping the route tests do not reach: id derivation, state-word precedence, and the lede's count.
import { describe, expect, it } from "vitest";
import { escalationId, workerId } from "@morndo/domain";
import { validate } from "@morndo/cockpit-api";
import { CockpitFeed, sidebarWorkerIds } from "../src/application/cockpit-feed.ts";
import { cockpitLaneId, cockpitProblem, lede, stateWord, timeZoneOf } from "../src/application/cockpit.ts";
import { briefView } from "../src/application/cockpit-views/brief.ts";
import type { EscalationView } from "../src/application/escalation-service.ts";

const COCKPIT_ID = /^[a-z0-9][a-z0-9-]{0,199}$/;

describe("cockpit lane ids", () => {
  it("keeps a stable id and separates worker ids that slug the same way", () => {
    const upper = cockpitLaneId("PC.Box_1");
    const lower = cockpitLaneId("pc.box-1");
    expect(upper).toBe(cockpitLaneId("PC.Box_1"));
    expect(lower).toBe(cockpitLaneId("pc.box-1"));
    expect(upper).toMatch(COCKPIT_ID);
    expect(lower).toMatch(COCKPIT_ID);
    expect(upper).not.toBe(lower);
    expect(upper.startsWith("pc-box-1-")).toBe(true);
    expect(lower.startsWith("pc-box-1-")).toBe(true);
  });

  it("stays within 200 characters when the worker id is longer, and still differs", () => {
    const stem = "a".repeat(250);
    const one = cockpitLaneId(`${stem}.tail`);
    const two = cockpitLaneId(`${stem}.tail2`);
    expect(one.length).toBeLessThanOrEqual(200);
    expect(two.length).toBeLessThanOrEqual(200);
    expect(one).toMatch(COCKPIT_ID);
    expect(two).toMatch(COCKPIT_ID);
    expect(one).toBe(cockpitLaneId(`${stem}.tail`));
    expect(one).not.toBe(two);
  });
});

describe("cockpit state words", () => {
  const quiet = { offline: false, needsYou: false, state: "quiet" as const };

  it("lets offline win, then needs you, then working", () => {
    expect(stateWord({ offline: true, needsYou: true, state: "active" })).toBe("offline");
    expect(stateWord({ ...quiet, needsYou: true, state: "active" })).toBe("needs you");
    expect(stateWord({ ...quiet, state: "active" })).toBe("working");
    expect(stateWord(quiet)).toBe("idle");
  });
});

describe("cockpit lede", () => {
  it("counts one question in the singular and none as nothing waiting", () => {
    expect(lede(0)).toBe("Nothing waits for you.");
    expect(lede(1)).toBe("1 question waits for you.");
    expect(lede(3)).toBe("3 questions wait for you.");
  });

  it.each([
    [4, 1, "4 questions and 1 task wait for you."],
    [0, 1, "1 task waits for you."],
    [1, 1, "1 question and 1 task wait for you."],
    [0, 2, "2 tasks wait for you."],
  ])("counts %i questions and %i tasks from the cards in the brief", (questions, tasks, expected) => {
    const ask = (id: string, need: EscalationView["need"]): EscalationView => ({
      id: escalationId(id), need, asker: { kind: "manager", name: "Sample manager", workerId: null },
      title: "Check the sample order", shortTitle: null, summary: null, minutes: 3, link: null, details: null,
      context: null, contextKind: "markdown", options: [], answerBy: "words", recommendation: null,
      ifNoAnswer: null, deadline: null, blocking: false, project: null, askedAt: 1, messageId: null,
      tracking: "hub", status: "open", source: "open", decision: null, resolution: null, settledAt: null,
      askedAgain: false, answerable: null, version: "v1", brief: null, briefVersion: 0, draftedBy: null,
    });
    const asks = [
      ...Array.from({ length: questions }, (_, i) => ask(`sample-question-${i}`, "decision")),
      ...Array.from({ length: tasks }, (_, i) => ask(`sample-task-${i}`, "time")),
      ask("sample-task-later", "time"),
    ];
    expect(briefView(asks, 2, undefined, item => item.id === "sample-task-later" ? 3 : null))
      .toMatchObject({ lede: expected, openCount: questions + tasks });
  });
});

describe("cockpit feed mapping", () => {
  it("counts one lane when one poll reports two sidebar changes for it", () => {
    const ids = sidebarWorkerIds([
      { body: { type: "WorkerBecameActive", workerId: workerId("node.server.1"), changedAt: 2 } },
      { body: { type: "WorkerNeedsYouChanged", workerId: workerId("node.server.1"), needsYou: false, waitingOn: null } },
      { body: { type: "WorkerMoved", workerId: workerId("node.server.2"), location: "other" } },
      { body: { type: "WorkerSpoke", workerId: workerId("node.server.2"), at: 3 } },
    ]);
    expect(ids).toEqual(["node.server.1"]);
  });

  it("resets an unknown cursor and numbers each published lane once", () => {
    const feed = new CockpitFeed(() => Date.parse("2026-01-15T12:00:00.000Z"));
    expect(feed.resume(999999, undefined, "owner")).toBe("reset");
    expect(feed.resume(0, undefined, "owner")).toEqual([]);
    const first = feed.lanes(["PC.Box_1"], ["owner"]);
    expect(first).toHaveLength(1);
    expect(first[0]?.seq).toBe(1);
    expect(validate("FeedEvent", first[0]).ok).toBe(true);
    const again = feed.lanes(["PC.Box_1", "PC.Box_1"], ["owner"]);
    expect(again).toHaveLength(1);
    expect(again[0]?.seq).toBe(2);
    expect((again[0]?.seq ?? 0) > (first[0]?.seq ?? 0)).toBe(true);
    expect(feed.resume(1, feed.epoch, "owner")).toEqual(again);
    expect(feed.resume(2, feed.epoch, "owner")).toEqual([]);
    expect(feed.resume(1, undefined, "owner")).toBe("reset");
  });
});

describe("cockpit problems and time zone", () => {
  it("builds an ApiError and reads a blank time zone as UTC", () => {
    const problem = cockpitProblem(401, "forbidden", "Sign in again to open the cockpit.");
    expect(problem).not.toHaveProperty("error");
    expect(problem.status).toBe(401);
    const parsed = validate("ApiError", problem);
    if (!parsed.ok) expect.fail(parsed.errors.join("; "));
    expect(timeZoneOf("  ")).toBe("UTC");
    expect(timeZoneOf(null)).toBe("UTC");
    expect(timeZoneOf(" Europe/Berlin ")).toBe("Europe/Berlin");
  });
});
