// The stand-in the Mac UI tests drive (ADR-0052). It serves the hub's rules and one made-up
// X-Wing key. Until `/__trust-mac`, a transfer is refused with the node's untrusted-Mac sentence.
// After that, the transfer is accepted and a sample key is listed. The seal is never opened.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { apiKeyRules as rulesFrom, type ApiKeyRules } from "@morndo/cockpit-api";
import { done, type Effect } from "./model.ts";
import { Problem } from "./protocol.ts";

const CATALOG = join(import.meta.dirname, "../../../packages/protocol/catalog");
export const apiKeyRules = (): ApiKeyRules => rulesFrom(CATALOG);

/** The stand-in's one key-transport key. The seed is a fixed sample, not a secret. */
export const standInTransportKey = {
  publicKey: "/0xmKeMr1+K+OTNZFVopSrQphNQZAXZcx3tvxPjCQau/wLwxCtisaLpsgdyGIvKiV8Y/zpGHYuZZ+GEK6JJEWAKAqdV/XDeJzOwWB/dEEtyfp4Gmqexy6xeJzNFeceheQyUDSFTMXhlVOChvKgmWMSaZNipTocJAndesAlqELooGQgSN7JURzyIojGWTJXhHyTl1MXmVOrxSKOsF7TzEdsG5OXrFZgAveQYO1zi9M8YeKRVAdgIWI1A2wqcGR1c8D8tCIJBETlAVZGE1t+VR6fOuDzIQdGQQHHxtlTAhIGPPpvwYT7Rh3gkNEPV8Z2eEI3J9ZTnIWMyVmbOxGcgifvqvbNw5JVVox4qoM1Sdeoo4NmaYdjcPSwin3ZEkvOdquVERv7ho3koNdliUytAVZJlQJkfM5iCl8Jq3Tosb3KiSs/Va6OssGZONrWpMaFYON0eM9HSDprW9GHQ1m7Uc7hdbLTd3l2lPTAurDjbPHvUAF+mmPak3RhuC/ACfUBExfYtGdPrG2uS7AsUtn7xo6vJdz7JSe2uAPoqZNXE/nhO46DWmiNoamsVRxIXObAIX41B/muN21jsEJBAJx3xV/9qD15RRw6kEz3yZ+IgJJpc7y1OkC2CkCUgIQIBAGnsZMuyEzdS+9bFmJEgbp9JBrbpmt7NlBqnOmXWN/CCiPsJQ9jqdD4nAmFIqOBQBc4JgW5fCNypZ13tfKTSOfpvC+pvEncwJvaguvPND9ag93VRzkfpdCwU1FaUPNDJcetGiPMEEH5G3McQAkftRhMyfPLUsIkys/XSuQuMJGidjcqAturq4gRyjAwUrZ5iQY0pY6dlU0oe+LgY+jnxP4IgLRopkCWO6ZuNRsoJqd9jHEngRxmh0p8QFHKZWKHCLXUlyFcmF8lyuorK/d0nHVYenenJk6YVXv8kp8jkQOLtEyrMq0lZHwmxgXetf4XitDOpZyeEefgGcxZwRf7IeOxU3z4hL9eVIXGuc99piXqVH3qeOcTNnzRRyLqWGbHGWzPZvZKcEKUoBLtMEDmSbCsKzWDAccuOPg8J1eDKGMxM5HFus3pEbwvomKBKaNdK+cfBExcZiZApegyO+9mE/+hDPjhiYmsGgBxBxVFYFsDZlkhknevMFVQQomwe4jtRrPuzDW7YZ2RNqWHrEoYiHSSyaFrKektwiNoEx0DrNc8TP9aq6HjS8KHuOlHckShIppRmkTcIuWMts8etFMbdTdJN0QDYfjTlckFkby5qH5NICczizYDgSQrNIYrC7xlIoF5kc8xF3aAPNKdaME/pXgFyziVt3rfBBx5EJClt7ObVNtzFUlzklgGtQRoC9o+IEqcFPPzCPc6NGYVjJIPF/5oqfD3LOWalYMhg2v+GiWFoa80dmJtdxoPkNFEgtNJANxabCUWt2clYNSgIWE7ia9pQJJep6vycwzjQPpum/7cFeczZDDgZblrQPUvCT4smuDHnK+oxQSLNGEaUuyBldlZZ55JBTx3svoINeujI4UVNqg8xkUDgO6/EWB/yOrbWKD+wt72ZvUsTz0fcm9E7JICwWLRdu+IpLIVXFXJeGZiKklJq9pUR2rcqFeICDohv0EPsfDp/NOwBw9cGHLSfg8K5GMA==",
  fingerprint: "6d6c4c02 0e0f315a 3e7e96ac 9dfa8711 6638efbc",
};

function groupedFingerprint(bytes: Uint8Array): string {
  const hex = createHash("sha256").update(bytes).digest().subarray(0, 20).toString("hex");
  const groups = hex.match(/.{8}/g);
  if (!groups || groups.length !== 5) throw new Error("fingerprint");
  return groups.join(" ");
}

/** A transport answer from the contract's command result. `macTrusted` stays false until `/__trust-mac`. */
export function apiKeyTransport(node: string, macTrusted: boolean): Effect {
  return {
    ...done(),
    apiKey: { node, publicKey: standInTransportKey.publicKey, fingerprint: standInTransportKey.fingerprint, macTrusted },
  };
}

/** Last four of the sample key the Mac's sheet test types (`sk-sample-0000aaaa1111`). Not read from a seal. */
export const acceptedLastFour = "1111";

/** The Mac's two public keys, or a refusal when the transfer is not those sizes. The seal stays closed. */
export function macKeysOf(transfer: { mldsaPublic: string; p256Public: string }): { mldsa: Buffer; p256: Buffer } {
  const mldsa = Buffer.from(transfer.mldsaPublic, "base64");
  const p256 = Buffer.from(transfer.p256Public, "base64");
  if (mldsa.length !== 1952 || p256.length !== 65 || p256[0] !== 0x04) {
    throw new Problem("badRequest", "The transfer could not be read.");
  }
  return { mldsa, p256 };
}

/** The node's sentence for a Mac it has not been told to trust (`untrusted` in the node module). */
export function refuseUntrustedMac(transfer: { mldsaPublic: string; p256Public: string }): never {
  const { mldsa, p256 } = macKeysOf(transfer);
  const fingerprint = groupedFingerprint(Buffer.concat([mldsa, p256]));
  throw new Problem("conflict", `This Mac is not trusted on this machine. Compare its fingerprint, then run morndo-node keys trust-mac ${fingerprint}`);
}

/** An accepted transfer. The last four is the sample above, never a decrypted key. */
export function acceptTransfer(node: string): Effect {
  return { ...done(), apiKey: { node, outcome: "accepted", lastFour: acceptedLastFour } };
}
