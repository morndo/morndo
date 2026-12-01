// The lost record keyring in words (ADR-0047): it names the file to put back, never the general words of an unknown kind.
import { describe, expect, it } from "vitest";
import { alertWords } from "../src/lib/alerts.ts";

describe("record_keyring_missing in words", () => {
  it("names the keyring's path and what reads as sealed, and is urgent", () => {
    const w = alertWords({ id: 1, at: 1, node: null, kind: "record_keyring_missing", detail: { path: "/home/sample/.config/morndo/record-keys.json" } });
    expect(w.title).toBe("The hub's record keyring is missing");
    expect(w.detail).toContain("/home/sample/.config/morndo/record-keys.json");
    expect(w.detail).not.toBe("A newer fleet raised this alert.");
    expect(w.urgent).toBe(true);
  });
  it("still reads without a path", () => {
    const w = alertWords({ id: 2, at: 1, node: null, kind: "record_keyring_missing", detail: {} });
    expect(w.detail).toMatch(/keyring/);
  });
});
