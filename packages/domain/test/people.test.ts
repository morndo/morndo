import { expect, it } from "vitest";
import * as access from "../src/access.ts";
import { endpointId, pairingTokenId, sessionId } from "../src/shared.ts";

it("an invitation token is single use, bound to one person, 7 days, needs its code; the cap counts per person; a removed person's device starts no session", () => {
  const now = 5000;
  const personId = "p-a1b2c3d4e5f6";
  const tokenId = pairingTokenId("test-invitation");
  const codeHash = "test-code-digest";
  const issue = access.issuePairingToken as (input: Parameters<typeof access.issuePairingToken>[0] & {
    invitation: { personId: string; codeHash: string };
  }) => ReturnType<typeof access.issuePairingToken>;
  const { token } = issue({ id: tokenId, secretHash: "test-link-digest", issuedBy: { kind: "console" }, now, invitation: { personId, codeHash } });
  expect(token).toMatchObject({ personId, code: null, codeHash, expiresAt: now + 7 * 24 * 60 * 60_000 });
  const input = {
    token, activeEndpoints: 0, id: endpointId("device-a"), name: "Field phone",
    credential: { id: "test-passkey", publicKey: new Uint8Array([1]), counter: 1, transports: [] },
    userVerified: true, typedCode: null, now,
  };
  const pair = access.pairEndpoint as (input: Parameters<typeof access.pairEndpoint>[0] & { presentedCodeHash?: string }) => ReturnType<typeof access.pairEndpoint>;
  expect(pair(input)).toMatchObject({ ok: false, error: "wrong_code" });
  expect(pair({ ...input, presentedCodeHash: "other-digest" })).toMatchObject({ ok: false, error: "wrong_code" });
  expect(pair({ ...input, presentedCodeHash: codeHash, activeEndpoints: 6 })).toMatchObject({ ok: false, error: "too_many_endpoints" });
  const paired = pair({ ...input, presentedCodeHash: codeHash });
  expect(paired).toMatchObject({ ok: true, value: { endpoint: { personId }, token: { redeemedAt: now } } });
  if (!paired.ok) throw new Error(paired.error);
  expect(pair({ ...input, presentedCodeHash: codeHash, token: paired.value.token })).toMatchObject({ ok: false, error: "used" });
  const start = access.startSession as (input: Parameters<typeof access.startSession>[0] & {
    personState: "removed";
  }) => ReturnType<typeof access.startSession>;
  expect(start({
    endpoint: paired.value.endpoint, id: sessionId("session-a"), now, personState: "removed",
    proof: { kind: "assertion", userVerified: true, newCounter: 2 },
  })).toMatchObject({ ok: false, error: "revoked" });
});
