// A released package is the compiled copy, and that copy used to omit schema/. validate.ts reads the schema as it is
// imported, so the staged hub died with ENOENT before any of its own code ran. This compiles @morndo/cockpit-api the
// way the release does and imports validate from that copy.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { compilePackage } from "./compile.ts";

const repo = join(import.meta.dirname, "../..");
const roots: string[] = [];
// The version the contract's own source declares, so the next minor never breaks this test.
const sourceVersion = /CONTRACT_VERSION: &str = "([^"]+)"/.exec(readFileSync(join(repo, "crates/cockpit-api/src/wire.rs"), "utf8"))?.[1];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("a compiled @morndo/cockpit-api", () => {
  it("imports validate from the compiled copy, schema and all", async () => {
    const dest = mkdtempSync(join(repo, "node_modules/.cockpit-compile-"));
    roots.push(dest);
    compilePackage(repo, join(repo, "packages/cockpit-api"), dest, join(dest, "tsconfig.compiled.json"));
    const mod = await import(pathToFileURL(join(dest, "src/validate.js")).href) as {
      contractVersion: string;
      validate: (def: string, value: unknown) => { ok: boolean };
    };
    expect(sourceVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(mod.contractVersion).toBe(sourceVersion);
    expect(mod.validate("FeedResetSignal", { type: "feed.reset" }).ok).toBe(true);
  }, 60_000);
});
