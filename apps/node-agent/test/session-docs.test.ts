import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("what the agent says about sessions", () => {
  it("names sessions because it speaks the protocol, and runs one when health says the daemon is up", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain("the agent speaks the session protocol");
    expect(readme).toContain("health");
    expect(readme).toMatch(/sessiond/);
  });

  it("points the sessions job at an absolute binary path", () => {
    const yml = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const block = yml.split("Session lanes against the built daemon")[1]?.slice(0, 500) ?? "";
    expect(block).toMatch(/MORNDO_SESSIONS_BIN:\s+\$\{\{\s*github\.workspace\s*\}\}\/target\/release/);
  });
});
