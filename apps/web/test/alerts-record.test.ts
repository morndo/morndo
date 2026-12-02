// The lost record keyring in words (ADR-0047): it names the file and the command that adds the old keys, never the general
// words of an unknown kind, never a host path, and never tells anyone to replace the file.
import { describe, expect, it } from "vitest";
import { alertWords } from "../src/lib/alerts.ts";

describe("record_keyring_missing in words", () => {
  it("names the keyring's file, what reads as sealed and the command that adds the old keys, and is urgent", () => {
    const w = alertWords({ id: 1, at: 1, node: null, kind: "record_keyring_missing", detail: { file: "record-keys.json" } });
    expect(w.title).toBe("The hub's record keyring is missing");
    expect(w.detail).toContain("record-keys.json");
    expect(w.detail).toContain("morndo keyring add");
    expect(w.detail).not.toMatch(/put (the old file )?back|replace|copy/i);
    expect(w.detail).not.toBe("A newer fleet raised this alert.");
    expect(w.urgent).toBe(true);
  });
  it("still reads without a path", () => {
    const w = alertWords({ id: 2, at: 1, node: null, kind: "record_keyring_missing", detail: {} });
    expect(w.detail).toMatch(/keyring/);
  });
});
