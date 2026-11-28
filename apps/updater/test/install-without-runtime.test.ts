// S11: `morndo install` renders and enables the sessions unit only when the tree's bin/ has morndo-sessiond.
// A tree staged without the runtime installs the role's other services and no sessions unit.
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TreeFile } from "../../../scripts/release/archive.ts";
import { listFiles } from "../../../scripts/release/files.ts";
import { DirsInstaller } from "../src/adapters/installer-dirs.ts";
import { updaterPaths } from "../src/adapters/paths.ts";
import { runUpdater } from "../src/cli.ts";
import { FetchFailed } from "../src/application/ports.ts";
import { Die, FakeProbe, FakeServices, NOW } from "./helpers/apply-fakes.ts";
import { FakeArtifacts, FakeFeed, wipe } from "./helpers/fakes.ts";
import { keySetDocument, makeKeys } from "./helpers/release-fixtures.ts";

const VERSION = "0.2.0";
const YEAR = 365 * 24 * 3600_000;
const UPDATE_UNITS = ["morndo-update.timer", "morndo-update-boot.service", "morndo-update-recover.service", "morndo-update-recover.timer"];

let scratch = "";
beforeAll(() => { scratch = mkdtempSync(join(tmpdir(), "morndo-upd-")); });
afterAll(() => { wipe(scratch); });

let n = 0;
function treeWithoutRuntime(): string {
  const keys = makeKeys();
  const keySet = keySetDocument(keys, { version: 1, expiresAt: NOW + 20 * YEAR });
  const files: TreeFile[] = [
    { path: "app/VERSION", mode: "0444", bytes: Buffer.from(`${VERSION}\n`) },
    { path: "app/run.sh", mode: "0555", bytes: Buffer.from(`#!/bin/sh\necho ${VERSION}\n`) },
    { path: "bin/morndo", mode: "0555", link: "../app/run.sh" },
    { path: "bin/morndo-update", mode: "0555", link: "../app/run.sh" },
    { path: "units/morndo-hub.service", mode: "0444", bytes: Buffer.from("[Unit]\nDescription=the hub\n") },
    { path: "units/morndo-fleet.service", mode: "0444", bytes: Buffer.from("[Unit]\nDescription=the fleet\n") },
    { path: "units/morndo-node.service", mode: "0444", bytes: Buffer.from("[Unit]\nDescription=the agent\n") },
    { path: "units/morndo-sessions.service", mode: "0444", bytes: Buffer.from("[Unit]\nDescription=the session runtime\n") },
    { path: "trust/keys.json", mode: "0444", bytes: keySet.bytes },
  ];
  const tree = join(scratch, `tree-${(n += 1)}`);
  mkdirSync(tree, { recursive: true, mode: 0o755 });
  for (const file of files) {
    const to = join(tree, file.path);
    mkdirSync(dirname(to), { recursive: true, mode: 0o755 });
    if ("link" in file) symlinkSync(file.link, to);
    else if (!("directory" in file)) {
      writeFileSync(to, file.bytes, { mode: 0o644 });
      chmodSync(to, parseInt(file.mode, 8));
    }
  }
  writeFileSync(join(tree, "files.json"), listFiles(files).json, { mode: 0o644 });
  chmodSync(join(tree, "files.json"), 0o444);
  return tree;
}

async function install(role: "control-plane" | "node"): Promise<{ tape: string[]; enables: string[][]; code: number; err: string }> {
  const home = join(scratch, `home-${(n += 1)}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const paths = updaterPaths(home);
  const tree = treeWithoutRuntime();
  const feed = new FakeFeed();
  feed.fail = { op: "channel", error: new FetchFailed("network", "getaddrinfo ENOTFOUND feed.example.invalid") };
  const tape: string[] = [];
  const services = new FakeServices({ tape, die: new Die(), currentOf: () => new DirsInstaller({ releases: paths.releases }).layout().current });
  const probe = new FakeProbe({ tape, die: new Die(), currentOf: () => null });
  const err: string[] = [];
  const code = await runUpdater(["install", "--role", role], { HOME: home, PATH: process.env.PATH }, {
    out: () => {}, err: s => err.push(s),
  }, { services, probe, tree, feed, artifacts: new FakeArtifacts(paths.downloads) });
  return { tape, enables: services.enables, code, err: err.join("") };
}

describe("install without the session runtime (S11)", () => {
  it("a control plane gets hub, fleet and node, and no sessions unit", async () => {
    const w = await install("control-plane");
    expect(w.code, w.err).toBe(0);
    expect(w.tape.filter(line => line.startsWith("renderUnits:"))).toEqual([`renderUnits:${VERSION} (hub,fleet,node)`]);
    // The agent waits for a join, so its unit is rendered and not enabled. Sessions is neither.
    expect(w.enables[0]).toEqual([...UPDATE_UNITS, "morndo-hub.service", "morndo-fleet.service"]);
  });

  it("a node that has not joined yet gets no sessions unit either", async () => {
    const w = await install("node");
    expect(w.code, w.err).toBe(0);
    expect(w.tape.filter(line => line.startsWith("renderUnits:"))).toEqual([`renderUnits:${VERSION} (node)`]);
    expect(w.enables[0]).toEqual(UPDATE_UNITS);
  });
});
