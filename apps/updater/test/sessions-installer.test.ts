// Ship slice S5 and S7, the installer's half. S5: every bin/ name of the Version a swap makes current has its link in
// ~/.local/bin through `current` (a name a later Version adds too); a file of a person's own in that folder is left
// alone. S7: keepers run from the `current` link, so a Version stays installed (prune keeps it) for as long as a
// keeper started from it still runs: a keeper's executable is a file of that Version, and removing the tree under a
// running keeper would leave sessions whose process cannot be adopted by the next daemon.
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DirsInstaller } from "../src/adapters/installer-dirs.ts";

let scratch = "";
beforeAll(() => { scratch = mkdtempSync(join(tmpdir(), "morndo-upd-")); });
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

let count = 0;
// A machine's folders: <home>/.local/share/morndo-releases and <home>/.local/bin, the shapes the install writes.
const machine = () => {
  const home = join(scratch, `home-${(count += 1)}`);
  const releases = join(home, ".local/share/morndo-releases");
  const binDir = join(home, ".local/bin");
  mkdirSync(releases, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const version = (name: string, bins: Record<string, string>): void => {
    for (const [bin, text] of Object.entries(bins)) {
      mkdirSync(join(releases, name, "bin"), { recursive: true });
      writeFileSync(join(releases, name, "bin", bin), text, { mode: 0o555 });
    }
  };
  return { home, releases, binDir, version, installer: new DirsInstaller({ releases, binDir }) };
};

describe("swap links every bin/ name of the Version it makes current (S5)", () => {
  it("links each name through current, and a later Version's new names appear at its swap", () => {
    const m = machine();
    m.version("1.0.0", { morndo: "#!/bin/sh\necho one\n", "morndo-update": "#!/bin/sh\n" });
    m.version("2.0.0", { morndo: "#!/bin/sh\necho two\n", "morndo-update": "#!/bin/sh\n", "morndo-sessiond": "sessiond 2\n", "morndo-keeper": "keeper 2\n", "morndo-session": "session 2\n" });
    m.installer.swap({ current: "1.0.0", previous: null });
    expect(lstatSync(join(m.binDir, "morndo")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(m.binDir, "morndo-sessiond"))).toBe(false);
    m.installer.swap({ current: "2.0.0", previous: "1.0.0" });
    for (const name of ["morndo", "morndo-update", "morndo-sessiond", "morndo-keeper", "morndo-session"]) {
      expect(readlinkSync(join(m.binDir, name)), name).toBe(`../share/morndo-releases/current/bin/${name}`);
    }
    expect(readFileSync(join(m.binDir, "morndo-sessiond"), "utf8")).toBe("sessiond 2\n");
    expect(realpathSync(join(m.binDir, "morndo-keeper"))).toBe(realpathSync(join(m.releases, "2.0.0/bin/morndo-keeper")));
  });

  it("leaves a file of a person's own alone and still moves current", () => {
    const m = machine();
    m.version("1.0.0", { morndo: "one\n" });
    m.version("2.0.0", { morndo: "two\n", "morndo-keeper": "keeper\n" });
    writeFileSync(join(m.binDir, "morndo-keeper"), "# a person's own\n", { mode: 0o755 });
    m.installer.swap({ current: "1.0.0", previous: null });
    expect(() => m.installer.swap({ current: "2.0.0", previous: "1.0.0" })).not.toThrow();
    expect(readlinkSync(join(m.releases, "current"))).toBe("2.0.0");
    expect(lstatSync(join(m.binDir, "morndo-keeper")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(m.binDir, "morndo-keeper"), "utf8")).toBe("# a person's own\n");
  });

  it("repairs a link of ours that points nowhere, and a swap with no bin/ at all changes nothing there", () => {
    const m = machine();
    m.version("1.0.0", { morndo: "one\n" });
    symlinkSync("../share/morndo-releases/gone/bin/morndo", join(m.binDir, "morndo"));    // a leftover of a removed install
    m.installer.swap({ current: "1.0.0", previous: null });
    expect(readlinkSync(join(m.binDir, "morndo"))).toBe("../share/morndo-releases/current/bin/morndo");
    mkdirSync(join(m.releases, "3.0.0"), { recursive: true });
    expect(() => m.installer.swap({ current: "3.0.0", previous: "1.0.0" })).not.toThrow();
  });

  it("an installer built without a link folder (a test's, a checkout's) links nothing and still swaps", () => {
    const m = machine();
    m.version("1.0.0", { morndo: "one\n" });
    new DirsInstaller({ releases: m.releases }).swap({ current: "1.0.0", previous: null });
    expect(existsSync(join(m.binDir, "morndo"))).toBe(false);
    expect(readlinkSync(join(m.releases, "current"))).toBe("1.0.0");
  });
});

// Linux only: what a process runs is read from /proc/<pid>/exe. macOS keeps no such file, and the macOS runtime
// detaches its keepers with setsid from the same `current` path; the Linux nodes are where lanes outlive updates by
// systemd units, and where a removed tree under a running keeper would be found out.
describe.skipIf(process.platform !== "linux")("prune keeps a Version while a keeper runs from it (S7)", () => {
  const started: ChildProcess[] = [];
  afterEach(() => { for (const child of started.splice(0)) child.kill("SIGKILL"); });

  // A stand-in keeper: a copy of this test's own Node named morndo-keeper, run through the `current` link the way a
  // daemon does, so the process's executable is that copy in the Version's folder. Not a copy of `sleep`: where the
  // coreutils are one multicall program (uutils, as on Ubuntu 26.04), a copy under another name exits at once.
  const runKeeperFrom = (m: ReturnType<typeof machine>, version: string): ChildProcess => {
    mkdirSync(join(m.releases, version, "bin"), { recursive: true });
    copyFileSync(realpathSync(process.execPath), join(m.releases, version, "bin", "morndo-keeper"));
    const child = spawn(join(m.releases, "current/bin/morndo-keeper"), ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    started.push(child);
    return child;
  };
  const exited = (child: ChildProcess): Promise<void> => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once("exit", () => resolve());
  });
  const spawned = (child: ChildProcess): Promise<void> => new Promise((resolve, reject) => {
    if (child.pid !== undefined) { resolve(); return; }
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });

  it("a Version no link names stays installed while its keeper runs, and goes once the keeper has ended", async () => {
    const m = machine();
    m.version("1.0.0", { morndo: "one\n" });
    m.version("2.0.0", { morndo: "two\n" });
    m.installer.swap({ current: "1.0.0", previous: null });
    const keeper = runKeeperFrom(m, "1.0.0");                       // started from `current` while it named 1.0.0
    await spawned(keeper);
    m.installer.swap({ current: "2.0.0", previous: null });        // the update: nothing names 1.0.0 now
    m.installer.prune([]);
    expect(existsSync(join(m.releases, "1.0.0")), "1.0.0 is kept for its keeper").toBe(true);
    expect(existsSync(join(m.releases, "1.0.0/bin/morndo-keeper"))).toBe(true);
    keeper.kill("SIGKILL");
    await exited(keeper);
    m.installer.prune([]);
    expect(existsSync(join(m.releases, "1.0.0")), "the keeper has ended: the Version goes").toBe(false);
    expect(existsSync(join(m.releases, "2.0.0"))).toBe(true);
  });

  it("a Version with no keeper behind it is pruned as before, with another Version's keeper running", async () => {
    const m = machine();
    m.version("1.0.0", { morndo: "one\n" });
    m.version("2.0.0", { morndo: "two\n" });
    m.installer.swap({ current: "1.0.0", previous: null });
    const keeper = runKeeperFrom(m, "1.0.0");
    await spawned(keeper);
    m.version("0.9.0", { morndo: "old\n" });
    m.installer.swap({ current: "2.0.0", previous: null });
    m.installer.prune([]);
    expect(existsSync(join(m.releases, "0.9.0")), "a Version nothing runs from goes").toBe(false);
    expect(existsSync(join(m.releases, "1.0.0")), "the keeper's stays").toBe(true);
  });
});
