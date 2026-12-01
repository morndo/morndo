// The hub's own alert for a lost record keyring (ADR-0047): a kind the protocol knows, so it is pushed and the apps name it.
import { describe, expect, it } from "vitest";
import { ALERT_KINDS, urgentAlert } from "../src/index.ts";

describe("record_keyring_missing", () => {
  it("is an alert kind, and an urgent one: the text it guards reads as sealed until the keyring is put back", () => {
    expect(ALERT_KINDS).toContain("record_keyring_missing");
    expect(urgentAlert({ kind: "record_keyring_missing", detail: { path: "/home/sample/.config/morndo/record-keys.json" } })).toBe(true);
  });
});
