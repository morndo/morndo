// S24: stopping a service that is not loaded counts as stopped. launchd's bootout says "No such process"
// and systemd says the unit is not loaded; neither fails the rollback.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LaunchdServices, type Run } from "../src/adapters/services-launchd.ts";
import { SystemdServices } from "../src/adapters/services-systemd.ts";

const scratch = mkdtempSync(join(tmpdir(), "morndo-upd-"));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

describe("a service that is not loaded is already stopped (S24)", () => {
  it("launchd bootout of a job that is not loaded does not throw", async () => {
    const run: Run = async (_file, args) => {
      if (args[0] === "bootout") return { code: 3, stdout: "", stderr: "Boot-out failed: 3: No such process" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const manager = new LaunchdServices({ home: scratch, run, uid: 501, agentsDir: join(scratch, "agents") });
    await expect(manager.stop("node")).resolves.toBeUndefined();
  });

  it("systemd stop of a unit that does not exist does not throw", async () => {
    const run: Run = async (_file, args) => {
      if (args.includes("stop")) {
        return { code: 5, stdout: "", stderr: "Failed to stop morndo-node.service: Unit morndo-node.service not loaded." };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const manager = new SystemdServices({ home: scratch, units: join(scratch, "units"), run });
    await expect(manager.stop("node")).resolves.toBeUndefined();
  });
});
