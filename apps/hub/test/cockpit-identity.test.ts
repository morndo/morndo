// The hub proves its identity key to the Mac before anything carries a token (S8 amendment, H50 and H54):
// GET /api/cockpit/identity?nonce= answers a HubIdentityProof, with no cookie, bearer or Origin, and the statement of
// the TLS keys that key signs. Synthetic data only.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { validate } from "@morndo/cockpit-api";
import { afterEach, expect, it } from "vitest";
import { LIMITS } from "../src/adapters/http.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

type Proof = { publicKey: string; fingerprint: string; proof: string; statement: string; statementSignature: string };

let hub: InProcessHub | undefined;
afterEach(async () => { await hub?.close(); });

const ask = (nonce = randomBytes(32)) => fetch(`${hub!.base}/api/cockpit/identity?nonce=${nonce.toString("base64url")}`);
const key = (proof: Proof) => createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: proof.publicKey } });

it("the hub proves its identity key for the caller's nonce, with no cookie, bearer or Origin", async () => {
  // The clock stands still, so the caller's bucket never refills: four looks, then 429.
  hub = await startInProcessHub({ now: () => 10_000, limits: { ...LIMITS, linkPolls: { capacity: 4, refillPerSecond: 1 } } });
  for (const size of [16, 64]) {
    const nonce = randomBytes(size);
    const response = await ask(nonce);
    expect(response.status).toBe(200);
    const proof = await response.json() as Proof;
    expect(validate("HubIdentityProof", proof).ok).toBe(true);
    expect(proof.fingerprint).toBe(hub.identity.fingerprint);
    expect(createHash("sha256").update(Buffer.from(proof.publicKey, "base64url")).digest("hex")).toBe(proof.fingerprint);
    expect(verify(null, Buffer.concat([Buffer.from("morndo-hub-identity:"), nonce]), key(proof), Buffer.from(proof.proof, "base64url"))).toBe(true);
  }
  expect((await ask(randomBytes(15))).status).toBe(400);
  expect((await ask(randomBytes(65))).status).toBe(400);
  let status = 200;
  for (let i = 0; i < 5 && status === 200; i++) status = (await ask()).status;
  expect(status).toBe(429);
});

it("the statement names the hub's origin, version 0 and no TLS key, the same in every answer", async () => {
  hub = await startInProcessHub();
  const first = await ask();
  expect(first.status).toBe(200);
  const a = await first.json() as Proof;
  const cookie = await hub.cookie();
  writeFileSync(join(hub.dir, "hold.json"), JSON.stringify({ since: new Date().toISOString(), services: ["hub"], reason: "drain", version: "0.1.0" }));
  await expect.poll(async () => ((await (await fetch(`${hub!.base}/api/health`, { headers: { cookie: `__Host-morndo=${cookie}` } })).json()) as { held?: unknown }).held, { timeout: 4000 }).toBe(true);
  const second = await ask();
  expect(second.status).toBe(200);
  const b = await second.json() as Proof;
  expect(b.statement).toBe(a.statement);
  const bytes = Buffer.from(a.statement, "base64url");
  expect(JSON.parse(bytes.toString())).toEqual({ origin: new URL(ORIGIN).origin, version: 0, keys: [] });
  expect(verify(null, Buffer.concat([Buffer.from("morndo-hub-tls-keys:"), bytes]), key(a), Buffer.from(a.statementSignature, "base64url"))).toBe(true);
});
