import { readFileSync } from "node:fs";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { expect, test } from "vitest";
import { parse, sign, report, question, answer, sentences, sha } from "../src/index.ts";

const rust = (path: string) => readFileSync(new URL("../../../crates/relay/" + path, import.meta.url), "utf8");
const vectors = JSON.parse(rust("contract/vectors.json"));
for (const { kind, key, valid, broken } of vectors.documents) {
  const wish = kind === "relay-lease/1" ? valid.bytes.match(/^gap=(.*)$/m)?.[1] : undefined;
  test(wish ? kind + " " + wish : kind, () => {
    const privateKey = createPrivateKey({
      format: "der",
      type: "pkcs8",
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        Buffer.from(vectors.keys[key - 1].testSeed, "base64url"),
      ]),
    });
    const publicKey = createPublicKey(privateKey);
    const envelope = { document: valid.bytes, signature: valid.signature };
    const fields = parse(kind, envelope, publicKey);
    if (kind === "relay-approve/1") expect(fields.recall, "approval vector binds its recall counter").toBe("7");
    expect(sign(kind, fields, privateKey)).toEqual(envelope);
    for (const { reason, signed } of broken) {
      expect(() => parse(kind, { document: signed.bytes, signature: signed.signature }, publicKey), reason).toThrow();
    }
  });
}
test("every list sentence matches Rust", () => {
  expect(sentences).toHaveLength(10);
  expect(sentences).toEqual(
    [
      ...rust("src/forms.rs")
        .split("const TABLE:")[1]!
        .matchAll(/"([^"]+\?)"/g),
    ].map((m) => m[1]),
  );
  expect(question({ item: 1, post: 2, table: 1, class: "list" }, 2).canonical).toBe(
    '{"class":"list","table":1,"item":1,"post":2}',
  );
});
test("canonical bytes and strict message limits", () => {
  const post = { words: "🌐", url: "https://post.example/a" };
  const r = report({ posts: [post], summary: "a" });
  expect(r.hash).toBe(sha('{"summary":"a","posts":[{"url":"https://post.example/a","words":"🌐"}]}'));
  for (const url of [
    "https://x.com/i/status/a",
    "http://post.example",
    "https://u@post.example",
    "https://post.example:443",
    "https://post.example/#a",
    "https://127.0.0.1",
  ])
    expect(() => report({ summary: "a", posts: [{ ...post, url }] })).toThrow();
  for (const posts of [
    [],
    Array(11).fill(post),
    Array(10).fill({ ...post, words: "a".repeat(600), url: post.url + "a".repeat(400) }),
    [{ ...post, words: "é".repeat(301) }],
  ])
    expect(() => report({ summary: "a", posts })).toThrow();
  expect(answer({ text: "🌐".repeat(2000) }).body.text.length).toBe(4000);
  for (const text of ["", "a\r", "a".repeat(8001), "\ud800"]) expect(() => answer({ text })).toThrow();
  expect(question({ class: "free", post: 0, text: "🌐".repeat(300) }, 1).body.post).toBe(0);
  for (const text of ["WWW.a", "a://b", "a\u200d", "a\n", "a".repeat(301)])
    expect(() => question({ class: "free", post: 0, text }, 1)).toThrow();
  expect(() => question({ class: "free", post: 0, text: "a", item: 0 }, 1)).toThrow();
});
