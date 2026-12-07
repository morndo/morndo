// The plain key a node hands over, for as long as it takes to seal it (ADR-0052). Its bytes stay in here: the application gets
// its last four and its fingerprint, and says which ref it is sealed under. The `receive` command wipes them when it is done.
import type { KeyInHand } from "../application/receive-api-key.ts";
import { fingerprintOf } from "./secret-ref.ts";
import { discardApiKey, sealApiKey } from "./vault-age.ts";

const LAST_FOUR = /^[!-~]{4}$/;

export function receivedKey(dir: string, bytes: Uint8Array): KeyInHand {
  return {
    lastFour: lastFourOf(bytes),
    fingerprint: () => fingerprintOf(bytes),
    seal: ref => sealApiKey(dir, ref, bytes),
    discard: ref => discardApiKey(dir, ref),
  };
}

function lastFourOf(bytes: Uint8Array): string | null {
  if (bytes.length < 4 || bytes.includes(10)) return null;
  const text = Buffer.from(bytes.subarray(bytes.length - 4)).toString("latin1");
  return LAST_FOUR.test(text) ? text : null;
}
