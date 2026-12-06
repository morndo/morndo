// The fleet's check of a key transfer's proof (ADR-0052). keys.transport and keys.accept are forwarded only with the
// hub's signed assertion for exactly that node, and keys.accept also for that transfer id. A process on the owner
// socket without that approval does not reach the node. keys.accept is a side effect, so a lost answer is never read
// as not having run.
import { generateKeyPairSync, randomBytes, sign as signEd } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PRINCIPAL_HEADER, PRINCIPAL_SIGN_PREFIX, encodePrincipalHeader, principalPayloadText, type PrincipalAssertion } from "@morndo/protocol";
import { SIDE_EFFECT_OPS } from "../src/application/requests.ts";
import { startTestFleet } from "./helpers/fleet.ts";
import { client } from "./helpers/socket-client.ts";

describe("a key transfer's proof at the fleet", () => {
  const hub = generateKeyPairSync("ed25519");
  const principalKey = (hub.publicKey.export({ format: "jwk" }) as { x: string }).x;
  // The signed bytes spell `transfer` where a sign-in spells its id: op, then that id, then the node, exp and nonce.
  const payload = (fields: readonly (readonly [string, string])[]) =>
    `{${fields.map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(",")}}`;
  const headerFor = (text: string): Record<string, string> => ({
    [PRINCIPAL_HEADER]: encodePrincipalHeader(text, new Uint8Array(signEd(null, Buffer.from(PRINCIPAL_SIGN_PREFIX + text), hub.privateKey))),
  });

  it("the fleet refuses the two node operations without the hub's signed approval", async () => {
    const now = Date.UTC(2026, 10, 2);
    const fleet = await startTestFleet({ config: { principalKey }, now: () => now });
    const n1 = await fleet.online("n1");
    const exp = now + 30_000;
    const nonce = () => randomBytes(16).toString("base64url");
    const b64 = (text: string) => Buffer.from(text).toString("base64");
    const transportProof = (node = "n1") => headerFor(payload([
      ["op", JSON.stringify("keys.transport")],
      ["node", JSON.stringify(node)],
      ["exp", String(exp)],
      ["nonce", JSON.stringify(nonce())],
    ]));
    const acceptProof = (transfer = "kt-one", node = "n1") => headerFor(payload([
      ["op", JSON.stringify("keys.accept")],
      ["transfer", JSON.stringify(transfer)],
      ["node", JSON.stringify(node)],
      ["exp", String(exp)],
      ["nonce", JSON.stringify(nonce())],
    ]));
    const post = (body: unknown, headers: Record<string, string> = {}) => client(fleet.config.socketPath, headers).post("/v1/op", body);
    const transportBody = {
      node: "n1", op: "keys.transport",
      args: {
        mldsaPublic: b64("sample-mldsa-public"), p256Public: b64("sample-p256-public"),
        mldsaSignature: b64("sample-mldsa-signature"), p256Signature: b64("sample-p256-signature"),
      },
    };
    const acceptBody = {
      node: "n1", op: "keys.accept",
      args: {
        id: "kt-one",
        enc: b64("sample-enc"), ciphertext: b64("sample-ciphertext"), context: b64("sample-context"),
        mldsaPublic: b64("sample-mldsa-public"), p256Public: b64("sample-p256-public"),
        mldsaSignature: b64("sample-mldsa-signature"), p256Signature: b64("sample-p256-signature"),
      },
    };
    const refused = { ok: false, error: { code: "not_allowed", executed: "no" } };
    const signIn: PrincipalAssertion = { op: "signin.start", node: "n1", signin: "si-one", exp, nonce: nonce() };
    expect((await post(transportBody))?.body, "keys.transport without the hub's signed approval").toMatchObject(refused);
    expect((await post(acceptBody))?.body, "keys.accept without the hub's signed approval").toMatchObject(refused);
    expect((await post(transportBody, transportProof("n2")))?.body, "a proof for another node").toMatchObject(refused);
    expect((await post(acceptBody, acceptProof("kt-two")))?.body, "a proof for another transfer").toMatchObject(refused);
    expect((await post(acceptBody, transportProof()))?.body, "a transport proof does not accept a transfer").toMatchObject(refused);
    expect((await post(transportBody, headerFor(principalPayloadText(signIn))))?.body, "a sign-in proof does not approve a key").toMatchObject(refused);
    expect(n1.reqs.filter(req => req.op.startsWith("keys.")), "the node is not asked without approval").toHaveLength(0);
    expect((await post(transportBody, transportProof()))?.body).toMatchObject({ ok: true });
    expect((await post(acceptBody, acceptProof()))?.body).toMatchObject({ ok: true });
    expect(n1.reqs.map(req => req.op).filter(op => op.startsWith("keys."))).toEqual(["keys.transport", "keys.accept"]);
    expect(new Set<string>(SIDE_EFFECT_OPS).has("keys.accept"), "keys.accept is a side effect").toBe(true);
  });
});
