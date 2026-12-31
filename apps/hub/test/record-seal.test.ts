// Sealing text (H35): AES-256-GCM, a fresh nonce for every value, the table, row, column and key id bound in.
import { describe, expect, it } from "vitest";
import { Keyring } from "../src/adapters/record-keys.ts";
import { isSealed, Sealer, SealError } from "../src/adapters/record-seal.ts";

const ring = Keyring.inMemory();
const sealer = new Sealer(ring);
const ctx = { table: "record_entries", row: "h7", column: "text" };

describe("sealing", () => {
  it("opens what it sealed, and two seals of one text differ", () => {
    const text = "Moved Fix login to Web app. \u{1F512} naive café";
    const a = sealer.seal(text, ctx);
    const b = sealer.seal(text, ctx);
    expect(a).toMatch(/^s1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);   // s1.<keyId>.<96-bit nonce>.<ciphertext and tag>
    expect(a.split(".")[1]).toBe(ring.current);
    expect(a).not.toBe(b);                                                            // a fresh nonce each time
    expect(a.split(".")[2]).not.toBe(b.split(".")[2]);
    expect(a).not.toContain("naive");
    expect(sealer.open(a, ctx)).toBe(text);
    expect(sealer.open(b, ctx)).toBe(text);
    expect(sealer.open(sealer.seal("", ctx), ctx)).toBe("");
    expect(isSealed(a)).toBe(true);
    expect(isSealed("s1.plain text")).toBe(false);
  });

  it("refuses a value moved to another row, column or table", () => {
    const value = sealer.seal("one row's words", ctx);
    for (const moved of [{ ...ctx, row: "h8" }, { ...ctx, column: "samples" }, { ...ctx, table: "cockpit_comment_messages" }]) {
      expect(() => sealer.open(value, moved)).toThrow(SealError);
    }
    const [s1, , nonce, body] = value.split(".");
    const otherId = ring.rotate();
    expect(() => sealer.open([s1, otherId, nonce, body].join("."), ctx)).toThrow(SealError);   // the key id is bound too
  });

  it("refuses a value with one changed byte", () => {
    const value = sealer.seal("do not change me", ctx);
    const [s1, id, nonce, body = ""] = value.split(".");
    const raw = Buffer.from(body, "base64url");
    for (const at of [0, raw.length - 1]) {                                          // the text and the tag
      const copy = Buffer.from(raw);
      copy[at] = (copy[at] ?? 0) ^ 1;
      expect(() => sealer.open([s1, id, nonce, copy.toString("base64url")].join("."), ctx)).toThrow(SealError);
    }
    const n = Buffer.from(nonce ?? "", "base64url");
    n[0] = (n[0] ?? 0) ^ 1;
    expect(() => sealer.open([s1, id, n.toString("base64url"), body].join("."), ctx)).toThrow(SealError);
  });

  it("seals and opens 10,000 values in under 2 seconds", () => {
    const started = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      const c = { table: "record_entries", row: `h${i}`, column: "text" };
      if (sealer.open(sealer.seal(`Moved task ${i} to Web app.`, c), c) !== `Moved task ${i} to Web app.`) throw new Error("round trip");
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("the stored envelope", () => {
  const words = "ok";
  const sealed = sealer.seal(words, ctx);
  const parts = sealed.split(".");
  const join = (at: number, part: string) => parts.map((value, i) => i === at ? part : value).join(".");

  it.each([sealed, sealed + "A", sealer.seal("", ctx)])("opens the previously accepted forms", value => {
    expect(isSealed(value)).toBe(true);
    expect(sealer.open(value, ctx)).toBe(value === sealed || value === sealed + "A" ? words : "");
  });

  it.each([
    ["missing part", parts.slice(0, -1).join(".")],
    ["extra part", sealed + ".extra"],
    ["wrong prefix", join(0, "s2")],
    ["short nonce", join(2, parts[2]!.slice(0, -1))],
    ["long nonce", join(2, parts[2]! + "A")],
    ["short body", join(3, parts[3]!.slice(0, 21))],
    ["trailing newline", sealed + "\n"],
    ...parts.flatMap((part, at) => [
      [`empty part ${at}`, join(at, "")],
      ...[0, Math.floor(part.length / 2), part.length - 1].map((pos, i) =>
        [`foreign character ${i} in part ${at}`, join(at, part.slice(0, pos) + "é" + part.slice(pos + 1))]),
    ]),
  ] as [string, string][])("refuses %s as unsealed", (_label, value) => {
    expect(isSealed(value)).toBe(false);
    expect(() => sealer.open(value, ctx)).toThrow(expect.objectContaining({ name: "SealError", reason: "changed", message: "not a sealed value" }));
  });

  it("still distinguishes an unknown id from a well-formed seal that fails authentication", () => {
    expect(() => sealer.open(join(1, "sample-missing"), ctx)).toThrow(expect.objectContaining({ name: "SealError", reason: "no-key" }));
    expect(() => sealer.open(join(3, "A".repeat(24)), ctx)).toThrow(expect.objectContaining({
      name: "SealError", reason: "changed", message: "a sealed value did not open: it was changed or moved",
    }));
  });

  it("opens a full-size sealed value", () => {
    const full = Buffer.alloc(4 * 1024 * 1024, 97);
    const value = sealer.sealBytes(full, ctx);
    expect(sealer.openBytes(value, ctx).equals(full)).toBe(true);
  });
});
