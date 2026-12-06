// The owner's two API-key commands (ADR-0052 decisions 1 and 9). Each needs a passkey from the last five minutes.
// The hub asks one node, returns that node's answer, and keeps only the outcome and the last four. The sealed
// transfer is forwarded and then dropped: it is not written here, and a failure is not sent again by this call.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTION_NAME, SIGNIN_FRESH_MS } from "@morndo/domain";
import { parseKeyPoolCatalog, parseVendorCatalog } from "@morndo/protocol";
import type { ApiKeyAnswer, ApiKeyRules, Command } from "@morndo/cockpit-api";

export const API_KEY_OWNER = "Only the owner can add an API key.";
export const API_KEY_FRESH = "This command needs a fresh passkey.";
export const API_KEY_LOST = "This transfer did not reach the node, so it was not sent again.";
const MAYBE_STORED = "The node may have stored this key, but its answer was lost. Check the node's accounts before sending it again.";

const LOST_CODES = new Set(["timeout", "uncertain", "node_offline", "internal", "unavailable"]);
const FINGERPRINT = /^[0-9a-f]{8}( [0-9a-f]{8}){4}$/;
const PUBLIC_KEY = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const LAST_FOUR = /^[!-~]{4}$/;

export type ApiKeyCommand = Extract<Command, { type: "account.apiKey.transport" | "account.apiKey.transfer" }>;
type TransportCommand = Extract<ApiKeyCommand, { type: "account.apiKey.transport" }>;
type Transfer = Extract<ApiKeyCommand, { type: "account.apiKey.transfer" }>["transfer"];
type Introduction = Pick<TransportCommand, "mldsaPublic" | "p256Public" | "mldsaSignature" | "p256Signature">;

export function isApiKeyCommand(command: { type: string }): command is ApiKeyCommand {
  return command.type === "account.apiKey.transport" || command.type === "account.apiKey.transfer";
}

/** A passkey verified within five minutes, the same window as a CLI sign-in. Exactly five minutes is still fresh. */
export function apiKeyPasskeyFresh(verifiedAt: number, now: number): boolean {
  return verifiedAt >= now - SIGNIN_FRESH_MS;
}

type KeyError = { code: string; executed: string; message: string };
type KeyReply = { ok: true; result: unknown } | { ok: false; error: KeyError };

export type ApiKeyFleet = {
  transport(node: string, introduction: Introduction): Promise<KeyReply>;
  accept(node: string, transfer: Transfer): Promise<KeyReply>;
};

export type ApiKeyOutcome =
  | { ok: true; apiKey: ApiKeyAnswer }
  | { ok: false; detail: string };

/** Providers that can be added, the pool-name rule, the cap's bounds, and each provider's terms revision. */
export function apiKeyRules(): ApiKeyRules {
  const dir = join(import.meta.dirname, "../../../../packages/protocol/catalog");
  const vendors = parseVendorCatalog(JSON.parse(readFileSync(join(dir, "vendors.json"), "utf8")));
  const pools = parseKeyPoolCatalog(JSON.parse(readFileSync(join(dir, "key-pools.json"), "utf8")));
  if (!vendors || !pools) throw new Error("the provider catalog could not be read");
  const byVendor = new Map(pools.map(pool => [pool.vendor, pool]));
  const providers = vendors
    .filter(vendor => vendor.kinds.includes("api-key") && vendor.terms.revision !== "unknown")
    .map(vendor => {
      const pool = byVendor.get(vendor.id);
      return {
        id: vendor.id,
        label: vendor.label,
        pool: pool !== undefined,
        terms: pool?.termsLine ?? vendor.terms.summary,
        termsRevision: pool?.termsRevision ?? vendor.terms.revision,
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { providers, poolName: CONNECTION_NAME.source, cap: { greaterThan: 0, finite: true } };
}

export async function runApiKey(fleet: ApiKeyFleet | null, command: ApiKeyCommand): Promise<ApiKeyOutcome> {
  if (command.type === "account.apiKey.transport") return transport(fleet, command);
  return accept(fleet, command.node, command.transfer);
}

async function transport(fleet: ApiKeyFleet | null, command: TransportCommand): Promise<ApiKeyOutcome> {
  if (!fleet) return { ok: false, detail: "This node could not be asked." };
  const answer = await fleet.transport(command.node, {
    mldsaPublic: command.mldsaPublic, p256Public: command.p256Public,
    mldsaSignature: command.mldsaSignature, p256Signature: command.p256Signature,
  });
  if (!answer.ok) return { ok: false, detail: wordsOf(answer.error, "This node could not be asked.", null) };
  const read = readTransport(answer.result);
  if (!read) return { ok: false, detail: "This node did not answer with a key." };
  return { ok: true, apiKey: { node: command.node, ...read } };
}

async function accept(fleet: ApiKeyFleet | null, node: string, transfer: Transfer): Promise<ApiKeyOutcome> {
  if (!fleet) return { ok: false, detail: API_KEY_LOST };
  const answer = await fleet.accept(node, transfer);
  if (!answer.ok) return { ok: false, detail: wordsOf(answer.error, API_KEY_LOST, MAYBE_STORED) };
  const lastFour = readLastFour(answer.result);
  if (!lastFour) return { ok: false, detail: API_KEY_LOST };
  return { ok: true, apiKey: { node, outcome: "accepted", lastFour } };
}

function wordsOf(error: KeyError, lost: string, maybe: string | null): string {
  if (maybe !== null && (error.executed === "maybe" || error.code === "uncertain")) return maybe;
  if (error.executed === "maybe" || LOST_CODES.has(error.code)) return lost;
  if (error.message.length > 0 && error.message.length <= 500 && !error.message.includes("\n") && !/^[a-z][a-z0-9_]*$/.test(error.message)) {
    return error.message;
  }
  return lost;
}

function readTransport(result: unknown): { publicKey: string; fingerprint: string; macTrusted: boolean } | null {
  if (!isRecord(result) || typeof result.publicKey !== "string" || typeof result.fingerprint !== "string" || typeof result.macTrusted !== "boolean") return null;
  if (result.publicKey.length > 8192 || !PUBLIC_KEY.test(result.publicKey) || !FINGERPRINT.test(result.fingerprint)) return null;
  return { publicKey: result.publicKey, fingerprint: result.fingerprint, macTrusted: result.macTrusted };
}

function readLastFour(result: unknown): string | null {
  if (!isRecord(result) || typeof result.lastFour !== "string" || !LAST_FOUR.test(result.lastFour)) return null;
  return result.lastFour;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
