// A node still on an agent from before account emails (ADR-0039 §9) answers signin.accounts without `email`. The fleet
// checks every node's answer against OP_RESULTS, so that answer must still pass, with no email, while nodes update one
// by one.
import { describe, expect, it } from "vitest";
import { OP_RESULTS } from "../src/fleet.ts";
import { AccountsViewSchema } from "../src/signin.ts";

const olderRow = { name: "a1", signedIn: "ok", retired: false, plan: "max" };

describe("account rows from a node that predates emails", () => {
  it("passes the fleet's check of the node's answer, with no email", () => {
    expect(OP_RESULTS["signin.accounts"].parse({ accounts: [olderRow] })).toEqual({ accounts: [{ ...olderRow, email: null }] });
  });

  it("passes the hub's view to the app the same way", () => {
    expect(AccountsViewSchema.parse({ node: "n1", runtime: "claude", accounts: [olderRow] }).accounts[0]?.email).toBeNull();
  });

  it("still takes an email, and still refuses one of the wrong shape", () => {
    expect(OP_RESULTS["signin.accounts"].parse({ accounts: [{ ...olderRow, email: "person@example.com" }] }).accounts[0]?.email)
      .toBe("person@example.com");
    expect(() => OP_RESULTS["signin.accounts"].parse({ accounts: [{ ...olderRow, email: 7 }] })).toThrow();
  });
});

it("a node's account answer stays capped at 64 rows for every kind", () => {
  for (const runtime of ["claude", "cursor", "codex", "mistral", "apiKey"] as const) {
    const row = runtime === "apiKey" ? { ...olderRow, plan: null, kind: "apiKey", provider: "OpenAI", hint: "1111" } : olderRow;
    const accounts = Array.from({ length: 64 }, (_, i) => ({ ...row, name: `sample-${i}` }));
    const oversized = [...accounts, { ...row, name: "sample-extra" }];
    expect(OP_RESULTS["signin.accounts"].safeParse({ accounts }).success, runtime).toBe(true);
    expect(AccountsViewSchema.safeParse({ node: "n1", runtime, accounts }).success, runtime).toBe(true);
    expect.soft(OP_RESULTS["signin.accounts"].safeParse({ accounts: oversized }).success, `node answer for ${runtime}`).toBe(false);
    expect.soft(AccountsViewSchema.safeParse({ node: "n1", runtime, accounts: oversized }).success, `app view for ${runtime}`).toBe(false);
  }
});
