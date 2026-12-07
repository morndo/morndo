// The key's bytes inside the document a Mac seals (src/keys/key-bytes.ts). It stands in for JSON.parse, which would put
// the key in a string, so JSON.parse is what it is compared with: on random documents, and on damaged ones.
import { isUtf8 } from "node:buffer";
import { expect, it } from "vitest";
import { splitKey } from "../src/keys/key-bytes.ts";

type Read = { key: string; rest: unknown } | null;

const decode = (bytes: Uint8Array): string => new TextDecoder("utf8", { fatal: true }).decode(bytes);

function withJsonParse(bytes: Buffer): Read {
  let value: unknown;
  try { value = JSON.parse(decode(bytes)); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { key } = value as { key?: unknown };
  return typeof key === "string" && key.isWellFormed() ? { key, rest: { ...value, key: "" } } : null;
}

function withSplitKey(bytes: Buffer): Read {
  const split = splitKey(bytes);
  if (!split || !isUtf8(split.key)) return null;
  try { return { key: split.key.toString("utf8"), rest: JSON.parse(decode(split.rest)) }; }
  catch { return null; }
}

// mulberry32: the same documents on every run.
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function writer(next: () => number) {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const CHARS = [...Array.from("sk-Az09_/+=\"\\{}[]:, é€\u0001\n\t\u007f"), "😀", "\u{10ffff}", "key", "\":\""];
  const SHORT: Record<string, string> = { "\"": "\\\"", "\\": "\\\\", "/": "\\/", "\n": "\\n", "\t": "\\t" };
  const space = (): string => pick(["", "", "", " ", "\n", "\t ", "\r\n"]);
  const escaped = (unit: string): string => {
    const hex = unit.charCodeAt(0).toString(16).padStart(4, "0");
    return `\\u${next() < 0.5 ? hex : hex.toUpperCase()}`;
  };
  // Each character as itself, as its short escape or as \u escapes, whichever JSON allows.
  const text = (value: string): string => `"${Array.from(value, char => {
    const short = SHORT[char];
    if (short && next() < 0.7) return short;
    const raw = char !== "\"" && char !== "\\" && char >= " ";
    return raw && next() < 0.8 ? char : char.split("").map(escaped).join("");
  }).join("")}"`;
  const words = (length: number): string => Array.from({ length }, () => pick(CHARS)).join("");
  const value = (depth: number): string => {
    const kind = pick(depth > 2 ? ["text", "bare"] : ["text", "bare", "object", "list"]);
    if (kind === "text") return text(words(Math.floor(next() * 6)));
    if (kind === "bare") return pick(["0", "-1.5e3", "17.25", "true", "false", "null"]);
    const items = Array.from({ length: Math.floor(next() * 3) }, () => value(depth + 1));
    if (kind === "list") return `[${space()}${items.join(`${space()},${space()}`)}${space()}]`;
    return `{${space()}${items.map(item => `${text(pick(["key", "v", words(2)]))}${space()}:${space()}${item}`).join(",")}${space()}}`;
  };
  return {
    pick,
    document: (): Buffer => {
      const members = Array.from({ length: Math.floor(next() * 4) }, () => [pick(["v", "cap", "termsBy", words(3)]), value(0)] as const);
      const keys = pick([1, 1, 1, 1, 0, 2]);
      for (let n = 0; n < keys; n++) {
        members.splice(Math.floor(next() * (members.length + 1)), 0, ["key", next() < 0.9 ? text(words(Math.floor(next() * 12))) : value(1)]);
      }
      const body = members.map(([name, item]) => `${space()}${text(name)}${space()}:${space()}${item}${space()}`).join(",");
      return Buffer.from(`${space()}{${body}}${space()}`, "utf8");
    },
  };
}

it("the key's bytes and the rest of the document are what JSON.parse reads", () => {
  const { document } = writer(random(1));
  let read = 0;
  for (let n = 0; n < 4000; n++) {
    const bytes = document();
    const expected = withJsonParse(bytes);
    expect(withSplitKey(bytes), bytes.toString("utf8")).toEqual(expected);
    if (expected) read++;
  }
  // Most documents have a readable key, or the comparison would prove little.
  expect(read).toBeGreaterThan(2500);
});

it("a damaged document is read as JSON.parse reads it, or not at all", () => {
  const next = random(2);
  const { document, pick } = writer(next);
  const BYTES = [...Buffer.from("\"\\{}[]:,u09dD key"), 0x00, 0x1f, 0x80, 0xc3, 0xff];
  let refused = 0;
  for (let n = 0; n < 4000; n++) {
    const bytes = [...document()];
    for (let edits = 1 + Math.floor(next() * 3); edits > 0; edits--) {
      const at = Math.floor(next() * bytes.length);
      bytes.splice(at, pick([0, 1, 1, 4]), ...(next() < 0.7 ? [pick(BYTES)] : []));
    }
    const damaged = Buffer.from(bytes);
    const expected = withJsonParse(damaged);
    expect(withSplitKey(damaged), damaged.toString("latin1")).toEqual(expected);
    if (!expected) refused++;
  }
  expect(refused).toBeGreaterThan(1500);
});
