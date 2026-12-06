// The cockpit starts a Codex sign-in the way it starts a Claude one: a passkey from the last few minutes, then the
// node's sign-in. A new name is created on the node. This fails until Codex is a sign-in the cockpit will start.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandResult, SignInState } from "@morndo/cockpit-api";
import { STEP_UP_CHOICES } from "@morndo/domain";
import type { OpArgs, OpResult } from "@morndo/protocol";
import type { SignInAudit } from "../src/adapters/store.ts";
import { SignInService, type SignInFleet } from "../src/application/signin-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { expectApiError, expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const EXPIRES_AT = "2026-06-01T12:10:30.000Z";
const TARGET = { node: "sample-node", runtime: "codex", account: "north-wind" } as const;
const ID = "si-sample";
const LINK = "https://auth.openai.com/codex/device";
const USER_CODE = "WIND-4CODE";
const WAITING = {
  ...TARGET, id: ID, phase: "waiting", link: LINK, userCode: USER_CODE, needsCode: false, recipient: null, problem: null,
};
const START = { type: "account.signIn.start", ...TARGET };

type SignInOp = Parameters<SignInFleet["op"]>[1];
type Call = { node: string; op: SignInOp; args: OpArgs[SignInOp] };
type Reply = Awaited<ReturnType<typeof readCockpit>>;

let hub: InProcessHub | undefined;
afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

async function start() {
  let now = NOW;
  let phase: OpResult["signin.status"]["phase"] = "waiting";
  const calls: Call[] = [];
  const nodes = vi.fn(async () => [TARGET.node]);
  const fleet: SignInFleet = {
    nodes,
    async op<O extends SignInOp>(node: string, op: O, args: OpArgs[O]) {
      calls.push({ node, op, args });
      if (op === "signin.cancel") phase = "cancelled";
      const answers: { [O in SignInOp]: OpResult[O] } = {
        "signin.start": { link: LINK, userCode: USER_CODE, needsCode: false, recipient: null, expiresAt: now + 600_000 },
        "signin.code": { accepted: true },
        "signin.status": { phase, problem: null, identity: phase === "done" ? { email: "north-wind@example.com", plan: "plus" } : null },
        "signin.cancel": { cancelled: true },
        "signin.accounts": { accounts: [] },
      };
      return { ok: true, result: answers[op] as OpResult[O] };
    },
  };
  const signin = new SignInService({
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

describe("Codex sign-in through the cockpit", () => {
  it("the cockpit starts and finishes a Codex sign-in like a Claude one, behind the passkey step-up", async () => {
    const s = await start();
    const reply = await post(s.hub, s.cookie, START, "sample-codex-start");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    if (reply.status !== 200) return;
    const state = signInOf(reply);
    expect(state).toEqual({ ...WAITING, expiresAt: EXPIRES_AT });
    expect(s.calls.filter(call => call.op === "signin.start")).toEqual([
      { node: TARGET.node, op: "signin.start", args: { id: state.id, runtime: "codex", account: "north-wind", create: true } },
    ]);
    s.finishOnNode();
    const read = await readCockpit(s.hub, `/api/cockpit/signins/${state.id}`, s.cookie);
    const done = expectContract<SignInState>("SignInState", read.status, read.body);
    expect(done).toMatchObject({ phase: "done", runtime: "codex", account: "north-wind", node: "sample-node" });

    await s.hub.close();
    hub = undefined;
    const stale = await start();
    expect(stale.hub.access.policy().stepUp).toBe("1h");
    stale.advanceTime(STEP_UP_CHOICES["10m"]);
    expectProblem(await post(stale.hub, stale.cookie, START, "sample-codex-stale"), 403, "step_up_required");
    expect(stale.calls).toEqual([]);
    expect(stale.nodes).not.toHaveBeenCalled();
  });
});
