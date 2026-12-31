import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { contractVersion, validate } from "../src/index.ts";

const openapi = JSON.parse(readFileSync(new URL("../schema/cockpit.openapi.json", import.meta.url), "utf8"));
const paths = openapi.paths;
const page = { slug: "sample-inventory", title: "Juniper shed inventory", by: "Sample Workshop", updatedAt: "2026-12-01T10:00:00Z" };

it("adds separate owner list and detail routes in contract 1.24", () => {
  expect(contractVersion).toBe("1.24.0");
  expect(openapi.info.version).toBe(contractVersion);
  expect(paths["/api/cockpit/pages"].get.responses["200"].content["application/json"].schema.$ref)
    .toBe("#/components/schemas/PagesView");
  const detail = paths["/api/cockpit/pages/{slug}"].get;
  expect(detail.parameters).toContainEqual(expect.objectContaining({ name: "slug", in: "path", required: true }));
  expect(detail.responses["200"].content["application/json"].schema.$ref).toBe("#/components/schemas/PageView");
  expect(detail.responses).toHaveProperty("404");
  expect(detail.responses).toHaveProperty("403");
});

it("validates page summaries, HTML detail and sequenced changes independently", () => {
  expect(validate("PagesView", { items: [page] }).ok).toBe(true);
  expect(validate("PageView", { ...page, html: "<p>Four boards</p>" }).ok).toBe(true);
  expect(validate("PageView", page).ok).toBe(false);
  expect(validate("FeedEvent", { type: "page.changed", slug: page.slug, seq: 3, at: page.updatedAt }).ok).toBe(true);
  expect(validate("FeedEvent", { type: "page.changed", seq: 3, at: page.updatedAt }).ok).toBe(false);
});

it("keeps the previous wire contract and exports the new version for both readers", () => {
  const base = spawnSync("git", ["log", "--format=%H", "--reverse", "-S", 'CONTRACT_VERSION: &str = "1.23.0"', "--", "crates/cockpit-api/src/wire.rs"], { encoding: "utf8" }).stdout.trim().split("\n")[0];
  const next = spawnSync("git", ["log", "--format=%H", "--reverse", "-S", 'CONTRACT_VERSION: &str = "1.24.0"', "--", "crates/cockpit-api/src/wire.rs"], { encoding: "utf8" }).stdout.trim().split("\n")[0];
  expect(base).toBeTruthy();
  const previous = next ? `${next}^` : "HEAD";
  const old = spawnSync("git", ["show", `${previous}:packages/cockpit-api/schema/cockpit.openapi.json`], { encoding: "utf8" });
  expect(old.status, old.stderr).toBe(0);
  const older = JSON.parse(old.stdout);
  expect(older.info.version).toBe("1.23.0");
  expect(older.paths["/api/cockpit/pages"]).toBeUndefined();
  expect(paths["/api/cockpit/pages"]).toBeDefined();
  expect(paths["/api/cockpit/workspace"]).toEqual(older.paths["/api/cockpit/workspace"]);
  for (const args of [
    ["compat.ts", "--base-ref", previous], ["generate.ts", "--check"], ["generate-swift.ts", "--check"],
  ]) {
    const result = spawnSync(process.execPath, [`packages/cockpit-api/scripts/${args[0]}`, ...args.slice(1)], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }
  expect(validate("WorkspaceView", JSON.parse(readFileSync(new URL("../fixtures/dev/workspace.json", import.meta.url), "utf8"))).ok).toBe(true);
});
