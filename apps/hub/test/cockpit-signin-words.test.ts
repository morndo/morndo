// The cockpit's sign-in layer gives the Mac words, not the hub's problem codes. The error `code` stays.
import { afterEach, describe, expect, it } from "vitest";
import type { SignInState } from "@morndo/cockpit-api";
import { problemWords } from "@morndo/domain";
import type { OpArgs, OpResult } from "@morndo/protocol";
import { SignInService, type SignInFleet } from "../src/application/signin-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const TARGET = { node: "sample-node", runtime: "claude", account: "main" } as const;
const ID = "si-sample";
const RECIPIENT = `age1${"q".repeat(58)}`;
const SEALED = Buffer.from("age-encryption.org/v1\n-> X25519 sample\n--- sample\nfixture").toString("base64");

type SignInOp = Parameters<SignInFleet["op"]>[1];

let hub: InProcessHub | undefined;
afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

async function begin(nodeProblem: string | null) {
  let phase: OpResult["signin.status"]["phase"] = "waiting";
  const fleet: SignInFleet = {
    nodes: async () => [TARGET.node],
    async op<O extends SignInOp>(_node: string, op: O, _args: OpArgs[O]) {
      if (op === "signin.code") phase = "checking";
      if (op === "signin.status" && nodeProblem) phase = "failed";
      const answers: { [O in SignInOp]: OpResult[O] } = {
        "signin.start": { link: "https://example.com/cli/approve?request=sample", userCode: "SAMPLE-DEVICE", needsCode: true, recipient: RECIPIENT, expiresAt: NOW + 600_000 },
        "signin.code": { accepted: true },
        "signin.status": { phase, problem: phase === "failed" ? nodeProblem : null, identity: null },
        "signin.cancel": { cancelled: true },
        "signin.accounts": { accounts: [] },
      };
      return { ok: true, result: answers[op] as OpResult[O] };
    },
  };
  const signin = new SignInService({ fleet, now: () => NOW, newId: () => ID, audit: () => {} });
  hub = await startInProcessHub({ now: () => NOW, signin, officeName: "Sample Annex" });
  const cookie = await signedCookie(hub);
  const post = (body: unknown, key: string) => readCockpit(hub!, "/api/cockpit/actions", cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
  await post({ type: "account.signIn.start", ...TARGET }, "words-start");
  return { post, read: () => readCockpit(hub!, `/api/cockpit/signins/${ID}`, cookie) };
}

describe("the cockpit's sign-in words", () => {
  it("W1 a node that refused the code gives a state whose problem is a sentence", async () => {
    const s = await begin("code_refused");
    const reply = await s.read();
    const state = expectContract<SignInState>("SignInState", reply.status, reply.body);
    expect(state.phase).toBe("failed");
    expect(state.problem).toBe("The sign-in page's code was not accepted.");
    expect(state.problem).toBe(problemWords("code_refused", "failed"));
  });

  it("W2 a node that restarted gives its sentence, not node_lost", async () => {
    const s = await begin("node_lost");
    const reply = await s.read();
    expect(reply.body).toMatchObject({ problem: "The node lost this sign-in (it restarted). Try again." });
  });

  it("W3 a code sent while the sign-in is checking answers 409 conflict with the not-waiting sentence", async () => {
    const s = await begin(null);
    const code = { type: "account.signIn.code", signInId: ID, sealed: SEALED };
    expect((await s.post(code, "words-code-1")).status).toBe(200);
    const second = await s.post(code, "words-code-2");
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ code: "conflict", detail: "This sign-in is not waiting for a code right now." });
  });
});
