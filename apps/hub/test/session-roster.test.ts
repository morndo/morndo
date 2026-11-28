// A session lane is not a pane. Listing workers must not ask the node for its inventory because one appeared.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatSessionLaneId } from "@morndo/protocol";
import type { FleetClient } from "@morndo/fleet-client";
import { fleetPorts } from "../src/adapters/fleet-adapters.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("the hub roster", () => {
  it("does not refresh a node's inventory because a session lane is listed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-roster-"));
    dirs.push(dir);
    let gets = 0;
    const client = {
      async lanes() {
        return [
          { name: "alpha", node: "pc", workerId: "pc.aaaaaaaa.1", conflict: false },
          { name: "notes", node: "pc", workerId: formatSessionLaneId("pc", SID), conflict: false },
        ];
      },
      async nodes() {
        return [{ name: "pc", status: "online" as const, health: null, agent: "0.0.0", commit: null, proto: [1], update: null }];
      },
      async op() {
        gets += 1;
        return {
          ok: true as const,
          result: { panes: [{ workerId: "pc.aaaaaaaa.1", window: "alpha", cwd: "/work/alpha" }], invVersion: 1 },
          invVersion: 1, store: null, storeSeq: null,
        };
      },
    };
    const ports = fleetPorts(client as unknown as FleetClient, { files: null, stagingDir: dir });
    await ports.tmux.listWorkers();
    expect(gets).toBe(1);
    gets = 0;
    await ports.tmux.listWorkers();
    expect(gets).toBe(0);
  });
});
