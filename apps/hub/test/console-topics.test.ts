import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { Store } from "../src/adapters/store.ts";

it("the console opens, lists and renames topics as the owner", () => {
  const dir = mkdtempSync(join(tmpdir(), "morndo-console-topics-"));
  const home = join(dir, "hub");
  const keys = join(dir, "record-keys.json");
  try {
    const keyring = openKeyring({ path: keys });
    const main = join(import.meta.dirname, "../src/main.ts");
    const morndo = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", main, "topics", ...args], {
      env: { PATH: process.env.PATH, HOME: dir, MORNDO_HOME: home, MORNDO_RECORD_KEYS: keys },
      encoding: "utf8", timeout: 10_000,
    });
    const added = morndo("add", "Web app", "--module", "dev");
    expect(added.status, added.stderr).toBe(0);
    expect(added.stdout.trim()).toBe("web-app");
    expect(morndo("list").stdout).toContain("Web app");
    expect(morndo("rename", "web-app", "Web console").status).toBe(0);
    expect(morndo("list").stdout).toContain("Web console");
    const store = new Store(home, { keys: keyring });
    try {
      expect(store.db.prepare("SELECT kind, actor_kind, actor_id FROM record_entries WHERE topic = 'web-app' ORDER BY seq").all()).toEqual([
        { kind: "topic.opened", actor_kind: "person", actor_id: "owner" },
        { kind: "topic.renamed", actor_kind: "person", actor_id: "owner" },
      ]);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
