import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const generator = "packages/session-api/scripts/generate.ts";
const schema = "crates/session-api/schema/session.schema.json";

it("generates the checked-in session types from the runtime schema", () => {
  const result = spawnSync(process.execPath, [generator, "--check"], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
});

it("refuses stale generated types without overwriting them", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-types-"));
  try {
    for (const path of ["packages/session-api/src", "packages/session-api/scripts", "crates/session-api/schema"]) {
      mkdirSync(join(dir, path), { recursive: true });
    }
    symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "dir");
    copyFileSync(generator, join(dir, generator));
    copyFileSync(schema, join(dir, schema));
    copyFileSync("packages/session-api/package.json", join(dir, "packages/session-api/package.json"));
    const stale = join(dir, "packages/session-api/src/generated.ts");
    const oldTypes = "export type OldSession = string;\n";
    writeFileSync(stale, oldTypes);
    const check = () => spawnSync(process.execPath, [generator, "--check"], { cwd: dir, encoding: "utf8" });
    const result = check();
    expect(result.stderr).toContain("src/generated.ts is out of date");
    expect(result.status).toBe(1);
    expect(readFileSync(stale, "utf8")).toBe(oldTypes);
    expect(spawnSync(process.execPath, [generator], { cwd: dir }).status).toBe(0);
    expect(check().status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
