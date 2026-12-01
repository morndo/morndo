// The record's keyring is missing (H36, ADR-0047): at every start while sealed values name a key the keyring lacks, one alert
// in the app (and a push: urgent), naming the keyring's file (its name, never the host's path: the alert reaches every
// connected device, view-only ones included) and the command that adds the old keys. The hub logs the full path itself, in the
// store's start.
import { basename } from "node:path";
import type { Store } from "../adapters/store.ts";
import type { AlertsService } from "./alerts-service.ts";

/** The alert itself: a write that needed the record's key and could not have it raises it too, not only a start. */
export function raiseRecordKeyMissing(alerts: AlertsService, store: Pick<Store, "keyringPath">, at: number): void {
  alerts.raise("record_keyring_missing", { file: store.keyringPath ? basename(store.keyringPath) : "" }, at);
}

/** Raises the alert when this start has lost the keyring; true when it did. */
export function raiseKeyringMissing(alerts: AlertsService, store: Pick<Store, "keyringLost" | "keyringPath">, at: number): boolean {
  if (!store.keyringLost) return false;
  raiseRecordKeyMissing(alerts, store, at);
  return true;
}
