// The stand-in the Mac UI tests drive (ADR-0052). It serves the same rules as the hub and one made-up
// X-Wing key, and it refuses every transfer with the node's untrusted-Mac sentence. It never opens a seal.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTION_NAME } from "@morndo/domain";
import { parseKeyPoolCatalog, parseVendorCatalog } from "@morndo/protocol";
import { groupedFingerprint, xwingPublic } from "../../node-agent/src/keys/xwing.ts";
import { done, type Effect } from "./model.ts";
import { Problem } from "./protocol.ts";

const STAND_IN_SEED = Buffer.from("morndo-standin-xwing-seed-000001", "utf8");
if (STAND_IN_SEED.length !== 32) throw new Error("the stand-in X-Wing seed is 32 bytes");

const standInRaw = xwingPublic(STAND_IN_SEED);
/** The stand-in's one key-transport key. The seed is a fixed sample, not a secret. */
export const standInTransportKey = {
  publicKey: standInRaw.toString("base64"),
  fingerprint: groupedFingerprint(standInRaw),
};

export type ApiKeyRules = {
  providers: { id: string; label: string; pool: boolean; terms: string }[];
  poolName: string;
  cap: { greaterThan: 0; finite: true };
};

/** The same rules the hub serves at `GET /api/cockpit/api-keys` (`apiKeyRules` in the hub). */
export function apiKeyRules(): ApiKeyRules {
  const dir = join(import.meta.dirname, "../../../packages/protocol/catalog");
  const vendors = parseVendorCatalog(JSON.parse(readFileSync(join(dir, "vendors.json"), "utf8")));
  const pools = parseKeyPoolCatalog(JSON.parse(readFileSync(join(dir, "key-pools.json"), "utf8")));
  if (!vendors || !pools) throw new Error("the provider catalog could not be read");
  const termsLine = new Map(pools.map(pool => [pool.vendor, pool.termsLine]));
  const providers = vendors
    .filter(vendor => vendor.kinds.includes("api-key") && vendor.terms.revision !== "unknown")
    .map(vendor => ({
      id: vendor.id,
      label: vendor.label,
      pool: termsLine.has(vendor.id),
      terms: termsLine.get(vendor.id) ?? vendor.terms.summary,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { providers, poolName: CONNECTION_NAME.source, cap: { greaterThan: 0, finite: true } };
}

/** A transport answer: the command result, plus the key the generated result type does not decode. */
export function apiKeyTransport(node: string): Effect {
  const answer = {
    ...done(),
    apiKey: { node, publicKey: standInTransportKey.publicKey, fingerprint: standInTransportKey.fingerprint },
  };
  return answer;
}

/** The node's sentence for a Mac it has not been told to trust (`untrusted` in the node module). */
export function refuseUntrustedMac(transfer: { mldsaPublic: string; p256Public: string }): never {
  const mldsa = Buffer.from(transfer.mldsaPublic, "base64");
  const p256 = Buffer.from(transfer.p256Public, "base64");
  if (mldsa.length !== 1952 || p256.length !== 65 || p256[0] !== 0x04) {
    throw new Problem("badRequest", "The transfer could not be read.");
  }
  const fingerprint = groupedFingerprint(Buffer.concat([mldsa, p256]));
  throw new Problem("conflict", `This Mac is not trusted on this machine. Compare its fingerprint, then run morndo-node keys trust-mac ${fingerprint}`);
}
