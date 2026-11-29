// The pure parts of the hub's session lanes (hub relay R1a, R1c, R6a, R7a): a board ask and its answer by the action's
// kind, a lane's title, the fleet keys of lane commands and relay writes, and the relay's redaction. Synthetic data only.
import { describe, expect, it } from "vitest";
import { relayKey, requestPart } from "../src/adapters/session-relay.ts";
import { redactSessionFrame } from "../src/adapters/view-redact.ts";
import { sessionAnswerOf, sessionAskOf, sessionAskView } from "../src/application/session-asks.ts";
import { cockpitKey, laneTitle, numberedTitle } from "../src/application/session-commands.ts";
import { lifeOf, opOutcome } from "../src/application/session-lanes.ts";

const FLEET_KEY = /^[a-z]{1,16}:[\x21-\x7e]{1,239}$/;
const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
// An API-key shape, built here so no key-like literal sits in the tree.
const SECRET = `sk-ant-api03-${"q".repeat(24)}`;

const permission = sessionAskOf({ actionId: "a1", kind: "permission", title: "Write", toolName: "Write", description: "notes/hello.txt", input: {}, requestedAt: "2026-11-29T06:00:00.000Z" });
const plan = sessionAskOf({ actionId: "a2", kind: "plan", title: "ExitPlanMode", toolName: "ExitPlanMode", plan: "# Plan\n\n- One step.", input: {}, requestedAt: "2026-11-29T06:00:00.000Z" });
const questions = sessionAskOf({
  actionId: "a3", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", input: {}, requestedAt: "2026-11-29T06:00:00.000Z",
  questions: [
    { question: "Which file name should I use?", options: [{ label: "alpha.txt", description: "The first" }, { label: "beta.txt" }], multiSelect: false },
    { question: "Which sections?", options: [{ label: "Intro" }], multiSelect: true },
  ],
});
const multi = sessionAskOf({
  actionId: "a4", kind: "question", title: "AskUserQuestion", toolName: "AskUserQuestion", input: {}, requestedAt: "2026-11-29T06:00:00.000Z",
  questions: [{ question: "Which sections?", options: [{ label: "Intro" }, { label: "Links" }], multiSelect: true }],
});

describe("a session lane's ask on the board", () => {
  it("shows each kind with the choices its answer takes", () => {
    if (!permission || !plan || !questions) throw new Error("an action did not read");
    expect([sessionAskView(permission), sessionAskView(plan), sessionAskView(questions)]).toEqual([
      { title: "Write: notes/hello.txt", context: null, options: [{ key: "allow", label: "Allow", detail: null }, { key: "deny", label: "Deny", detail: null }] },
      { title: "Approve the plan?", context: "# Plan\n\n- One step.", options: [{ key: "approve", label: "Approve", detail: null }, { key: "reject", label: "Reject", detail: null }] },
      { title: "Which file name should I use?", context: "- Which sections?", options: [{ key: "1", label: "alpha.txt", detail: "The first" }, { key: "2", label: "beta.txt", detail: null }] },
    ]);
  });

  it("answers each kind as the session takes it, and refuses a choice the ask does not offer", () => {
    if (!permission || !plan || !questions || !multi) throw new Error("an action did not read");
    expect([
      sessionAnswerOf(permission, { kind: "option", key: "allow" }),
      sessionAnswerOf(permission, { kind: "option", key: "deny" })?.kind,
      sessionAnswerOf(permission, { kind: "words", text: "Not that file." }),
      sessionAnswerOf(plan, { kind: "option", key: "approve" }),
      sessionAnswerOf(plan, { kind: "words", text: "Two steps." }),
      sessionAnswerOf(questions, { kind: "option", key: "2" }),
      sessionAnswerOf(questions, { kind: "words", text: "gamma.txt" }),
      sessionAnswerOf(multi, { kind: "option", key: "1" }),
      sessionAnswerOf(questions, { kind: "option", key: "9" }),
      sessionAnswerOf(permission, { kind: "option", key: "1" }),
    ]).toEqual([
      { kind: "allow" },
      "deny",
      { kind: "deny", message: "Not that file." },
      { kind: "approvePlan" },
      { kind: "rejectPlan", feedback: "Two steps." },
      { kind: "answers", answers: { "Which file name should I use?": "beta.txt" } },
      { kind: "answers", answers: { "Which file name should I use?": "gamma.txt" } },
      { kind: "answers", answers: { "Which sections?": ["Intro"] } },
      null,
      null,
    ]);
  });

  it("reads no action of a kind it does not know", () => {
    expect(sessionAskOf({ actionId: "a5", kind: "later", input: {} })).toBeNull();
    expect(sessionAskOf({ kind: "permission" })).toBeNull();
  });
});

describe("a session lane's title and keys", () => {
  it("titles a lane by its first line, cleaned and cut, and numbers the next of the same words", () => {
    expect([
      laneTitle("Plan the move\nwith two lines"),
      laneTitle("\n\n  Tabs\tand   spaces  \nsecond"),
      laneTitle("x".repeat(300)).length,
      laneTitle(" \n "),
      numberedTitle("Plan the move", 1),
      numberedTitle("Plan the move", 2),
    ]).toEqual(["Plan the move", "Tabs and spaces", 80, "New lane", "Plan the move", "Plan the move 2"]);
  });

  it("keys a lane command cockpit:<Idempotency-Key>, and one that does not fit the fleet's rule by its digest", () => {
    const uuid = "8785F503-1A2B-4C3D-8E9F-0A1B2C3D4E5F";
    const odd = "key with spaces · and more";
    expect({
      uuid: cockpitKey(uuid),
      odd: FLEET_KEY.test(cockpitKey(odd)) && cockpitKey(odd) === cockpitKey(odd),
      none: FLEET_KEY.test(cockpitKey(null)) && cockpitKey(null) !== cockpitKey(null),
    }).toEqual({ uuid: `cockpit:${uuid}`, odd: true, none: true });
  });

  it("keys a relay write relay:<session>:<connection>:<request>, in the fleet's form", () => {
    expect({
      number: relayKey(SID, "a1b2c3d4e5f6", 41),
      text: relayKey(SID, "a1b2c3d4e5f6", "req-7"),
      odd: FLEET_KEY.test(relayKey(SID, "a1b2c3d4e5f6", "with space")),
      none: requestPart(undefined) !== requestPart(undefined),
    }).toEqual({
      number: `relay:${SID}:a1b2c3d4e5f6:41`, text: `relay:${SID}:a1b2c3d4e5f6:req-7`, odd: true, none: true,
    });
  });
});

describe("the relay's redaction and the fleet's answers", () => {
  it("blanks key shapes in session content and leaves a terminal's own bytes alone", () => {
    const vt = Buffer.from(`echo ${SECRET}`).toString("base64");
    const frame = {
      jsonrpc: "2.0", method: "session.event",
      params: { sessionId: SID, seq: 3, at: "2026-11-29T06:00:00.000Z", event: { type: "item.completed", item: { kind: "user", itemId: "i1", text: `Keep ${SECRET}` } } },
    };
    const output = { type: "output", data: vt };
    const screen = { cols: 80, rows: 24, vt, text: `$ echo ${SECRET}`, cursor: { row: 0, col: 0 }, alternate: false };
    expect([JSON.stringify(redactSessionFrame(frame)).includes(SECRET), redactSessionFrame(output), redactSessionFrame(screen)]).toEqual([
      false, output, { ...screen, text: "$ echo [redacted]" },
    ]);
  });

  it("reads the fleet's op envelope: a result, a refusal with the daemon's code, and in doubt when it does not read", () => {
    expect([
      opOutcome({ ok: true, result: { ok: true } }),
      opOutcome({ ok: false, error: { code: "rejected", executed: "no", message: "stop it first", detail: { rpcCode: -32004 } } }),
      opOutcome({ ok: false, error: { code: "internal", executed: "maybe", message: "dropped" } }),
      opOutcome("a page of HTML"),
    ]).toEqual([
      { ok: true, result: { ok: true } },
      { ok: false, code: "rejected", executed: "no", message: "stop it first", rpcCode: -32004 },
      { ok: false, code: "internal", executed: "maybe", message: "dropped", rpcCode: null },
      { ok: false, code: "internal", executed: "maybe", message: "The fleet's answer did not read.", rpcCode: null },
    ]);
  });

  it("reads one of the lane view's six states, waiting while an action is open", () => {
    expect([lifeOf("running", 0), lifeOf("idle", 1), lifeOf("exited", 0), lifeOf("stuck", 0), lifeOf("stuck", 2)]).toEqual([
      "running", "waiting", "exited", "idle", "waiting",
    ]);
  });
});
