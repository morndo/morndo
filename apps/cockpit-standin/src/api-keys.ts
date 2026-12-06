// The stand-in the Mac UI tests drive (ADR-0052). It serves the hub's rules and one made-up
// X-Wing key, and it refuses every transfer with the node's untrusted-Mac sentence. It never opens a seal.
import { groupedFingerprint, xwingPublic } from "../../node-agent/src/keys/xwing.ts";
import { done, type Effect } from "./model.ts";
import { Problem } from "./protocol.ts";

export { apiKeyRules } from "../../hub/src/application/api-keys.ts";

const STAND_IN_SEED = Buffer.from("morndo-standin-xwing-seed-000001", "utf8");
if (STAND_IN_SEED.length !== 32) throw new Error("the stand-in X-Wing seed is 32 bytes");

const standInRaw = xwingPublic(STAND_IN_SEED);
/** The stand-in's one key-transport key. The seed is a fixed sample, not a secret. */
export const standInTransportKey = {
  publicKey: standInRaw.toString("base64"),
  fingerprint: groupedFingerprint(standInRaw),
};

/** A transport answer from the contract's command result. `macTrusted` stays false until `/__trust-mac`. */
export function apiKeyTransport(node: string, macTrusted: boolean): Effect {
  return {
    ...done(),
    apiKey: { node, publicKey: standInTransportKey.publicKey, fingerprint: standInTransportKey.fingerprint, macTrusted },
  };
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
