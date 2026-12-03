import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandResult, SignInState } from "@morndo/cockpit-api";
import { OWNER_ID, STEP_UP_CHOICES } from "@morndo/domain";
import type { OpArgs, OpError, OpResult } from "@morndo/protocol";
import type { SignInAudit } from "../src/adapters/store.ts";
import { CockpitCommands } from "../src/application/cockpit-commands.ts";
import { CommandStore } from "../src/application/command-store.ts";
import { SignInService, type SignInFleet } from "../src/application/signin-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { expectApiError, expectContract, readCockpit, signedCookie, waitUntil } from "./helpers/cockpit.ts";
import { makeFixtureMember } from "./helpers/people.ts";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const EXPIRES_AT = "2026-06-01T12:10:30.000Z";
const TARGET = { node: "sample-node", runtime: "claude", account: "main" } as const;
const ID = "si-sample";
const LINK = "https://example.com/cli/approve?request=sample";
const USER_CODE = "SAMPLE-DEVICE";
const RECIPIENT = `age1${"q".repeat(58)}`;
const SEALED = Buffer.from("age-encryption.org/v1\n-> X25519 sample\n--- sample\nfixture").toString("base64");
const WAITING = {
  ...TARGET, id: ID, phase: "waiting", link: LINK, userCode: USER_CODE, needsCode: true, recipient: RECIPIENT, problem: null,
};
const START = { type: "account.signIn.start", ...TARGET };
const SEND_CODE = { type: "account.signIn.code", signInId: ID, sealed: SEALED };
const CANCEL = { type: "account.signIn.cancel", signInId: ID };

type SignInOp = Parameters<SignInFleet["op"]>[1];
type Call = { node: string; op: SignInOp; args: OpArgs[SignInOp] };
type Reply = Awaited<ReturnType<typeof readCockpit>>;

let hub: InProcessHub | undefined;
afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

async function start({ noFleet = false, refusal, holdStart }: { noFleet?: boolean; refusal?: string; holdStart?: Promise<void> } = {}) {
  let now = NOW;
  let phase: OpResult["signin.status"]["phase"] = "waiting";
  const calls: Call[] = [];
  const nodes = vi.fn(async () => [TARGET.node]);
  const fleet: SignInFleet = {
    nodes,
    async op<O extends SignInOp>(node: string, op: O, args: OpArgs[O]) {
      calls.push({ node, op, args });
      if (op === "signin.start" && holdStart) await holdStart;
      if (op === "signin.start" && refusal) {
        const error: OpError = { code: "not_allowed", executed: "no", message: refusal };
        return { ok: false, error };
      }
      if (op === "signin.code") phase = "checking";
      if (op === "signin.cancel") phase = "cancelled";
      const answers: { [O in SignInOp]: OpResult[O] } = {
        "signin.start": { link: LINK, userCode: USER_CODE, needsCode: true, recipient: RECIPIENT, expiresAt: now + 600_000 },
        "signin.code": { accepted: true },
        "signin.status": { phase, problem: null, identity: phase === "done" ? { email: "sample@example.com", plan: null } : null },
        "signin.cancel": { cancelled: true },
        "signin.accounts": { accounts: [] },
      };
      return { ok: true, result: answers[op] as OpResult[O] };
    },
  };
  const signin = noFleet ? null : new SignInService({
    fleet, now: () => now, newId: () => ID,
    audit: entry => hub!.store.record([entry as SignInAudit]),
  });
  hub = await startInProcessHub({ now: () => now, signin, officeName: "Sample Annex" });
  const cookie = await signedCookie(hub);
  return {
    hub, cookie, calls, nodes,
    advanceTime: (ms: number) => { now += ms; },
    finishOnNode: () => { phase = "done"; },
  };
}

const post = (h: InProcessHub, cookie: string, body: unknown, key: string) =>
  readCockpit(h, "/api/cockpit/actions", cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });

const readSignIn = (h: InProcessHub, cookie: string, id = ID) =>
  readCockpit(h, `/api/cockpit/signins/${id}`, cookie);

// Seed through the web route so the code, cancel and read cases reach their own cockpit endpoints on the base.
async function seedSignIn(h: InProcessHub, cookie: string) {
  const reply = await readCockpit(h, "/api/signins", cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(TARGET),
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expect(reply.body).toMatchObject(WAITING);
}

function signInOf(reply: Reply) {
  const result = expectContract<CommandResult>("CommandResult", reply.status, reply.body);
  expect(result.ok).toBe(true);
  expect(result.signIn).toBeTruthy();
  return expectContract<SignInState>("SignInState", reply.status, result.signIn);
}

function expectProblem(reply: Reply, status: number, code: string) {
  expect(reply.status, JSON.stringify(reply.body)).toBe(status);
  expectApiError(status, reply.body);
  expect(reply.body).toMatchObject({ code });
}

function expectStoredAnswer(h: InProcessHub, key: string) {
  // CommandStore opens the sealed columns. Searching ciphertext would miss a value retained inside the answer.
  const row = new CommandStore(h.store).get(OWNER_ID, key, NOW);
  expect(row).toMatchObject({ state: "done", status: 200, unreadable: false });
  expect(row?.answer).toMatchObject({ ok: true, signIn: { id: ID } });
  const recorded = JSON.stringify(row);
  for (const value of [LINK, USER_CODE, SEALED]) expect(recorded).not.toContain(value);
  return row!.answer;
}

describe("sign-in through the cockpit", () => {
  it("S1 starts a Claude sign-in on the requested node after a fresh passkey", async () => {
    const s = await start();
    const state = signInOf(await post(s.hub, s.cookie, START, "sample-start"));
    expect(state).toEqual({ ...WAITING, expiresAt: EXPIRES_AT });
    expect(s.calls.filter(call => call.op === "signin.start")).toEqual([
      { node: TARGET.node, op: "signin.start", args: { id: state.id, runtime: TARGET.runtime, account: TARGET.account, create: false } },
    ]);
  });

  it("S2 requires a fresh passkey before starting a sign-in", async () => {
    const s = await start();
    s.advanceTime(STEP_UP_CHOICES["1h"]);
    expectProblem(await post(s.hub, s.cookie, START, "sample-stale"), 403, "step_up_required");
    expect(s.calls).toEqual([]);
    expect(s.nodes).not.toHaveBeenCalled();
  });

  it("uses the service's fresh-passkey rule within the cockpit step-up window", async () => {
    const s = await start();
    expect(s.hub.access.policy().stepUp).toBe("1h");
    s.advanceTime(STEP_UP_CHOICES["10m"]);
    expectProblem(await post(s.hub, s.cookie, START, "sample-service-stale"), 403, "step_up_required");
    expect(s.calls).toEqual([]);
    expect(s.nodes).not.toHaveBeenCalled();
  });

  it("S3 replays the same sign-in with its link and user code redacted before storage", async () => {
    const s = await start();
    const key = "sample-replay";
    const first = signInOf(await post(s.hub, s.cookie, START, key));
    expect(first).toMatchObject({ link: LINK, userCode: USER_CODE, recipient: RECIPIENT });
    const stored = expectStoredAnswer(s.hub, key);
    const replay = await post(s.hub, s.cookie, START, key);
    expect(signInOf(replay)).toEqual({ ...first, link: null, userCode: null });
    expect(replay.body).toEqual(stored);
    expect(s.calls.filter(call => call.op === "signin.start")).toHaveLength(1);
  });

  it("redacts a same-key retry that arrives while sign-in is in flight", async () => {
    const release = Promise.withResolvers<void>();
    const s = await start({ holdStart: release.promise });
    const run = vi.spyOn(CockpitCommands.prototype, "run");
    const key = "sample-overlap";
    const first = post(s.hub, s.cookie, START, key);
    let second: Promise<Reply> | undefined;
    try {
      await waitUntil(() => s.calls.some(call => call.op === "signin.start"), 3_000);
      second = post(s.hub, s.cookie, START, key);
      // Wait until both requests enter the pipeline before the fleet answers the first.
      await waitUntil(() => run.mock.calls.filter(([, , given]) => given === key).length === 2, 3_000);
    } finally {
      release.resolve();
      await Promise.allSettled([first, second]);
      run.mockRestore();
    }

    const fresh = signInOf(await first);
    expect(fresh).toMatchObject({ link: LINK, userCode: USER_CODE, recipient: RECIPIENT });
    expect(signInOf(await second)).toEqual({ ...fresh, link: null, userCode: null });
    expect(s.calls.filter(call => call.op === "signin.start")).toHaveLength(1);
  });

  it("S4 relays the sealed code and reports checking while keeping it out of the audit and stored answer", async () => {
    const s = await start();
    await seedSignIn(s.hub, s.cookie);
    const key = "sample-code";
    expect(signInOf(await post(s.hub, s.cookie, SEND_CODE, key))).toMatchObject({ id: ID, phase: "checking" });
    expect(s.calls.filter(call => call.op === "signin.code")).toEqual([
      { node: TARGET.node, op: "signin.code", args: { id: ID, sealed: SEALED } },
    ]);
    expect(s.hub.store.auditOf("SignIn", 0)).toContainEqual(expect.objectContaining({ kind: "signin.code", id: ID }));
    expect(JSON.stringify(s.hub.store.db.prepare("SELECT * FROM audit").all())).not.toContain(SEALED);
    expectStoredAnswer(s.hub, key);
  });

  it("S5 cancels the sign-in on its node", async () => {
    const s = await start();
    await seedSignIn(s.hub, s.cookie);
    expect(signInOf(await post(s.hub, s.cookie, CANCEL, "sample-cancel"))).toMatchObject({ id: ID, phase: "cancelled" });
    expect(s.calls.filter(call => call.op === "signin.cancel")).toEqual([
      { node: TARGET.node, op: "signin.cancel", args: { id: ID } },
    ]);
  });

  it("S6 reads the live sign-in without step-up and returns 404 for an unknown id", async () => {
    const s = await start();
    s.advanceTime(STEP_UP_CHOICES["1h"]);
    await seedSignIn(s.hub, await signedCookie(s.hub));
    expectProblem(await readSignIn(s.hub, s.cookie, "si-unknown"), 404, "notFound");
    const waiting = await readSignIn(s.hub, s.cookie);
    expect(expectContract("SignInState", waiting.status, waiting.body)).toEqual({
      ...WAITING, expiresAt: "2026-06-01T13:10:30.000Z",
    });
    s.finishOnNode();
    const done = await readSignIn(s.hub, s.cookie);
    expect(expectContract("SignInState", done.status, done.body)).toMatchObject({ id: ID, phase: "done" });
    expect(s.calls.filter(call => call.op === "signin.status")).toEqual([
      { node: TARGET.node, op: "signin.status", args: { id: ID } },
      { node: TARGET.node, op: "signin.status", args: { id: ID } },
    ]);
  });

  it.each([START, SEND_CODE, CANCEL])("S7 hides the owner's sign-in and refuses $type for an invitee", async body => {
    const s = await start();
    const invitee = await makeFixtureMember(s.hub, "active");
    await seedSignIn(s.hub, s.cookie);
    const before = [...s.calls];
    expectProblem(await readSignIn(s.hub, invitee.cookie), 404, "notFound");
    expectProblem(await post(s.hub, invitee.cookie, body, "sample-invitee"), 403, "forbidden");
    expect(s.calls).toEqual(before);
    expect(s.nodes).not.toHaveBeenCalled();
  });

  it("S8 answers notFound for an unknown sign-in id", async () => {
    const s = await start();
    expectProblem(await post(s.hub, s.cookie, { ...SEND_CODE, signInId: "si-unknown" }, "sample-unknown"), 404, "notFound");
    expect(s.calls).toEqual([]);
  });

  it("S8 answers badRequest for a bad account and conflict with the words of a node refusal", async () => {
    const refusal = "The sample account is unavailable.";
    const s = await start({ refusal });
    const bad = await post(s.hub, s.cookie, { ...START, account: "Bad/Account" }, "sample-bad-account");
    expectProblem(bad, 400, "badRequest");
    expect(s.calls).toEqual([]);
    const refused = await post(s.hub, s.cookie, START, "sample-node-refusal");
    expectProblem(refused, 409, "conflict");
    expect(refused.body).toMatchObject({ detail: refusal });
    expect(s.calls.map(({ node, op }) => ({ node, op }))).toEqual([{ node: TARGET.node, op: "signin.start" }]);
  });

  it("S8 answers notFound if the hub has no sign-in service", async () => {
    const s = await start({ noFleet: true });
    expectProblem(await post(s.hub, s.cookie, START, "sample-no-fleet"), 404, "notFound");
  });
});
