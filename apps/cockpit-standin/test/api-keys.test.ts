// The stand-in the Mac's API-key sheet talks to: the rules, one made-up transport key, the node's
// refusal before trust, and an accepted sample key once `/__trust-mac` has been used.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { AccountsView, Command } from "@morndo/cockpit-api";
import { groupedFingerprint, xwingPublic } from "../../node-agent/src/keys/xwing.ts";
import { acceptedLastFour, apiKeyRules, standInTransportKey } from "../src/api-keys.ts";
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

// The stand-in imports no app, so its key and fingerprint are typed in. They are what a node with this sample seed would give.
it("the made-up transport key is a node's key with its own fingerprint", () => {
  const key = xwingPublic(Buffer.from("morndo-standin-xwing-seed-000001", "utf8"));
  expect(standInTransportKey).toEqual({ publicKey: key.toString("base64"), fingerprint: groupedFingerprint(key) });
});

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

    const transport = await post(url, {
      type: "account.apiKey.transport", node: "finch-bay",
      mldsaPublic: "YWdl", p256Public: "YWdl", mldsaSignature: "YWdl", p256Signature: "YWdl",
    });
    expect(transport.status).toBe(200);
    const answered = await transport.json() as { apiKey?: { node?: string; publicKey?: string; fingerprint?: string; macTrusted?: boolean } };
    expect(answered.apiKey).toEqual({ node: "finch-bay", ...standInTransportKey, macTrusted: false });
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

it("the rules carry each provider's terms revision from the catalog", async () => {
  await withCockpit("dev", async url => {
    const rules = await (await fetch(url + "/api-keys")).json() as { providers: { id: string; termsRevision?: string }[] };
    expect(rules.providers.find(provider => provider.id === "anthropic")?.termsRevision).toBe("2026-10-25");
    expect(rules.providers.find(provider => provider.id === "openai")?.termsRevision).toBe("2023-03-01");
  });
});

it("a trusted Mac's transfer is accepted and the key is listed on that node", async () => {
  await withCockpit("dev", async url => {
    const origin = url.slice(0, url.indexOf("/api/cockpit"));
    const mldsa = Buffer.alloc(1952, 7);
    const p256 = Buffer.alloc(65, 8);
    p256[0] = 4;
    const trusted = await fetch(origin + "/__trust-mac", { method: "POST" });
    expect(trusted.status).toBe(200);
    const accepted = await post(url, transfer(mldsa, p256));
    expect(accepted.status).toBe(200);
    const body = await accepted.json() as { apiKey?: { node?: string; outcome?: string; lastFour?: string } };
    expect(body.apiKey).toEqual({ node: "finch-bay", outcome: "accepted", lastFour: acceptedLastFour });
    const text = JSON.stringify(body);
    expect(text).not.toContain(MARKER.toString("base64"));
    expect(text).not.toContain("sample-seal-not-a-key");
    const accounts = await (await fetch(url + "/accounts")).json() as AccountsView;
    const row = accounts.accounts.find(account => account.id === `finch-bay/apiKey/sample-${acceptedLastFour}`);
    expect(row).toMatchObject({
      kind: "apiKey", node: "finch-bay", name: `sample-${acceptedLastFour}`, hint: acceptedLastFour, provider: "Anthropic",
    });
    const cleared = await fetch(origin + "/__trust-mac", { method: "DELETE" });
    expect(cleared.status).toBe(200);
    const refused = await post(url, transfer(mldsa, p256));
    expect(refused.status).toBe(409);
    const problem = await refused.json() as { code?: string; detail?: string };
    expect(problem.code).toBe("conflict");
    expect(problem.detail).toContain("This Mac is not trusted on this machine.");
  });
});

it("trust-mac makes transport answer that the Mac is trusted, and deleting it clears that", async () => {
  await withCockpit("dev", async url => {
    const origin = url.slice(0, url.indexOf("/api/cockpit"));
    const command = {
      type: "account.apiKey.transport" as const, node: "finch-bay",
      mldsaPublic: "YWdl", p256Public: "YWdl", mldsaSignature: "YWdl", p256Signature: "YWdl",
    };
    const before = await post(url, command);
    expect(before.status).toBe(200);
    const first = await before.json() as { apiKey?: { macTrusted?: boolean } };
    expect(first.apiKey?.macTrusted).toBe(false);
    const trusted = await fetch(origin + "/__trust-mac", { method: "POST" });
    expect(trusted.status).toBe(200);
    expect(await trusted.json()).toEqual({});
    const after = await post(url, command);
    const second = await after.json() as { apiKey?: { macTrusted?: boolean } };
    expect(second.apiKey?.macTrusted).toBe(true);
    const cleared = await fetch(origin + "/__trust-mac", { method: "DELETE" });
    expect(cleared.status).toBe(200);
    const again = await post(url, command);
    const third = await again.json() as { apiKey?: { macTrusted?: boolean } };
    expect(third.apiKey?.macTrusted).toBe(false);
  });
});
