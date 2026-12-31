import { isUtf8 } from "node:buffer";
import { createHash, sign as signature, verify, type KeyObject } from "node:crypto";

export { moneyReason } from "./money.ts";
export function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid relay data");
}
export function fields(value: unknown, names: string): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  const keys = names.split(" ");
  check(Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)));
}
export const sha = (text: string) => createHash("sha256").update(text).digest("hex");
export const zero = Buffer.alloc(16).toString("base64url");
export function natural(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}
export function encoded(s: string, size?: number) {
  const bytes = Buffer.from(s, "base64url");
  check(s && bytes.toString("base64url") === s && (size === undefined || bytes.length === size));
  return bytes;
}
export function talkId(s: string) {
  return /^\d{4}-\d\d-\d\d\/[ap]m$/.test(s) && new Date(s.slice(0, 10)).toISOString().slice(0, 10) === s.slice(0, 10);
}
const layouts = new Map([
  ["relay-lease/1", "stop seen mark recall gap issued until"],
  ["relay-read/1", "after issued nonce"],
  ["relay-approve/1", "action to talk report post class table item text text_sha256 stop recall issued until nonce"],
  ["relay-stop/1", "stop issued"],
  ["relay-start/1", "stop issued until nonce"],
]);
export type Envelope = { document: string; signature: string };
type Values = Record<string, string | number>;
function build(kind: string, values: Values) {
  const layout = layouts.get(kind);
  check(layout);
  fields(values, layout);
  const lines = [kind];
  for (const name of layout.split(" ")) {
    const v = values[name];
    check(typeof v === "number" || typeof v === "string");
    const s = String(v);
    switch (name) {
      case "gap":
        check(s === "none" || s === "gap" || s === "drop");
        break;
      case "nonce":
        encoded(s, 16);
        break;
      case "mark":
        encoded(s, 16);
        check(Number(values.seen) !== 0 || s === zero);
        break;
      case "text":
        check(isUtf8(encoded(s)));
        break;
      case "report":
      case "text_sha256":
        check(/^[a-f0-9]{64}$/.test(s));
        break;
      case "action":
        check(s === "send-question");
        break;
      case "to":
        check(s === "grok");
        break;
      case "class":
        check(s === "list" || s === "free");
        break;
      case "talk":
        check(talkId(s));
        break;
      default:
        check(natural(Number(s)) && String(Number(s)) === s);
    }
    lines.push(name + "=" + s);
  }
  const document = lines.join("\n") + "\n";
  check(Buffer.byteLength(document) <= 4096);
  return document;
}
export function sign(kind: string, values: Values, key: KeyObject): Envelope {
  const document = build(kind, values);
  check(key.asymmetricKeyType === "ed25519");
  return { document, signature: signature(null, Buffer.from(document), key).toString("base64url") };
}
export function parse(kind: string, e: Envelope, key: KeyObject): Record<string, string> {
  fields(e, "document signature");
  check(typeof e.document === "string" && typeof e.signature === "string" && e.document.length <= 4096);
  const values = Object.fromEntries(
    e.document
      .split("\n")
      .slice(1, -1)
      .map((l) => l.split("=")),
  );
  check(
    build(kind, values) === e.document &&
      key.asymmetricKeyType === "ed25519" &&
      verify(null, Buffer.from(e.document), key, encoded(e.signature, 64)),
  );
  return values;
}

export const sentences = [
  "how many people agree in the replies?",
  "which product do they name?",
  "did the maker answer in public?",
  "what did you see yourself, and what do you conclude?",
  "when was it posted?",
  "is it one person, or several with the same wish?",
  "what do they say they use today?",
  "is there a second public source?",
  "is it still there, and unchanged?",
  "what do they say they tried before?",
] as const;
function words(s: unknown, max: number): asserts s is string {
  check(
    typeof s === "string" &&
      s.length &&
      Buffer.byteLength(s) <= max &&
      !/[\p{Cs}\p{Cc}]/u.test(s.replace(/[\n\t]/g, "")),
  );
}
function address(s: unknown): asserts s is string {
  check(
    typeof s === "string" && s.startsWith("https://") && Buffer.byteLength(s) <= 500 && !/[#\\\s\p{Cc}\p{Cs}]/u.test(s),
  );
  if (s.startsWith("https://x.com/i/status/")) return check(/^https:\/\/x\.com\/i\/status\/\d{1,25}$/.test(s));
  const host = s.slice(8).split(/[/?]/)[0]!.replace(/\.$/, "");
  const labels = host.split(".");
  check(
    host.length <= 253 &&
      labels.length > 1 &&
      /^(?:[a-z]+|xn--.*)$/i.test(labels.at(-1)!) &&
      labels.every((l) => /^[a-z0-9-]{1,63}$/i.test(l) && !l.startsWith("-") && !l.endsWith("-")),
  );
}
function message<T>(body: T, canonical = JSON.stringify(body)) {
  return { body, canonical, hash: sha(canonical) };
}
export function report(input: unknown) {
  fields(input, "summary posts");
  words(input.summary, 1000);
  check(Array.isArray(input.posts) && input.posts.length >= 1 && input.posts.length <= 10);
  const posts = input.posts.map((p: unknown) => {
    fields(p, "url words");
    address(p.url);
    words(p.words, 600);
    return { url: p.url, words: p.words };
  });
  const result = message({ summary: input.summary, posts });
  check(Buffer.byteLength(result.canonical) <= 8000);
  return result;
}
export function question(input: unknown, count: number) {
  check(input && typeof input === "object" && "class" in input);
  const list = input.class === "list";
  fields(input, list ? "class table item post" : "class post text");
  const { post, item, text, table } = input as Record<string, unknown>;
  check(natural(post) && post <= 10 && post <= count);
  if (list) {
    check(post && table === 1 && natural(item) && item >= 1 && item <= 10);
    const form = { class: "list", table: 1, item, post } as const;
    return message({ ...form, text: "Post " + post + ": " + sentences[item - 1] }, JSON.stringify(form));
  }
  check(
    input.class === "free" &&
      typeof text === "string" &&
      text.length &&
      Array.from(text).length <= 300 &&
      !/:\/\/|www\.|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/iu.test(text),
  );
  return message({ class: "free", post, text });
}
export function answer(input: unknown) {
  fields(input, "text");
  words(input.text, 8000);
  return message({ text: input.text });
}
