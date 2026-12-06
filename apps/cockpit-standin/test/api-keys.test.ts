// The stand-in the Mac's API-key sheet talks to: the rules, one made-up transport key, and the node's refusal.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { Command } from "@morndo/cockpit-api";
import { groupedFingerprint } from "../../node-agent/src/keys/xwing.ts";
import { apiKeyRules, standInTransportKey } from "../src/api-keys.ts";
import { start } from "../src/main.ts";
import type { Module } from "../src/world.ts";

async function withCockpit(module: Module, run: (url: string) => Promise<void>) {
  const server = await start(module, 0);
  try {
    await run(`http://127.0.0.1:${server.port}/api/cockpit`);
  } finally {
    await server.close();
  }
}

const MARKER = Buffer.from("sample-seal-not-a-key");

function transfer(mldsa: Buffer, p256: Buffer): Command {
  const seal = MARKER.toString("base64");
  return {
    type: "account.apiKey.transfer",
    node: "finch-bay",
    transfer: {
      id: "kt-sample-transfer",
      enc: seal,
      ciphertext: seal,
      context: seal,
      mldsaPublic: mldsa.toString("base64"),
      p256Public: p256.toString("base64"),
      mldsaSignature: seal,
      p256Signature: seal,
    },
  };
}

async function post(url: string, command: Command) {
  return await fetch(url + "/actions", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify(command),
  });
}

it("serves the API key rules and a made-up transport key, and refuses an untrusted Mac", async () => {
  await withCockpit("dev", async url => {
    const rules = await fetch(url + "/api-keys");
    expect(rules.status).toBe(200);
    expect(await rules.json()).toEqual(apiKeyRules());
    const anthropic = apiKeyRules().providers.find(provider => provider.id === "anthropic");
    expect(anthropic?.pool).toBe(true);
    expect(anthropic?.terms.startsWith("A key pool rotates between your own API keys.")).toBe(true);
    expect(apiKeyRules().providers.find(provider => provider.id === "openai")?.pool).toBe(false);
    expect(apiKeyRules().providers.some(provider => provider.id === "custom-anthropic")).toBe(false);
    expect(apiKeyRules().cap).toEqual({ greaterThan: 0, finite: true });
    expect("sample-pool").toMatch(new RegExp(apiKeyRules().poolName));

    const other = await fetch(url + "/api-keys", { method: "POST" });
    expect(other.status).toBe(405);

    const transport = await post(url, { type: "account.apiKey.transport", node: "finch-bay" });
    expect(transport.status).toBe(200);
    const answered = await transport.json() as { apiKey?: { node?: string; publicKey?: string; fingerprint?: string } };
    expect(answered.apiKey).toEqual({ node: "finch-bay", ...standInTransportKey });
    expect(Buffer.from(standInTransportKey.publicKey, "base64")).toHaveLength(1216);

    const mldsa = Buffer.alloc(1952, 7);
    const p256 = Buffer.alloc(65, 8);
    p256[0] = 4;
    const fingerprint = groupedFingerprint(Buffer.concat([mldsa, p256]));
    const refused = await post(url, transfer(mldsa, p256));
    expect(refused.status).toBe(409);
    const problem = await refused.json() as { code?: string; detail?: string };
    expect(problem.code).toBe("conflict");
    expect(problem.detail).toBe(`This Mac is not trusted on this machine. Compare its fingerprint, then run morndo-node keys trust-mac ${fingerprint}`);
    const body = JSON.stringify(problem);
    expect(body).not.toContain(MARKER.toString("base64"));
    expect(body).not.toContain("sample-seal-not-a-key");

    const unread = await post(url, transfer(Buffer.alloc(3), p256));
    expect(unread.status).toBe(400);
    expect(await unread.json()).toMatchObject({ detail: "The transfer could not be read." });
  });
});
