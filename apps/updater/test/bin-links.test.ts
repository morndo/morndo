// S20: a swap re-points a link in the bin folder only when it points into a Morndo releases folder or
// points nowhere. A person's own symlink stays. `morndo doctor` names every bin/ name whose link is
// missing or points elsewhere.
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { TreeFile } from "../../../scripts/release/archive.ts";
import { DirsInstaller } from "../src/adapters/installer-dirs.ts";
import { openUpdateStore } from "../src/adapters/store-sqlite.ts";
import { doctor } from "../src/application/doctor-service.ts";
import { buildRelease } from "./helpers/tar-fixtures.ts";
import { wipe } from "./helpers/fakes.ts";

const VERSION = "0.2.0";
const scratch = mkdtempSync(join(tmpdir(), "morndo-upd-"));
afterAll(() => { wipe(scratch); });

const TREE = (): TreeFile[] => [
  { path: "README.md", mode: "0444", bytes: Buffer.from("morndo 0.2.0\n") },
  { path: "app/run.sh", mode: "0555", bytes: Buffer.from("#!/bin/sh\necho 0.2.0\n") },
  { path: "bin/morndo", mode: "0555", link: "../app/run.sh" },
  { path: "bin/morndo-session", mode: "0555", bytes: Buffer.from("#!/bin/sh\necho 0.2.0\n") },
  { path: "units", mode: "0555", directory: true },
];

describe("bin links (S20)", () => {
  it("leaves a person's own symlink in place, replaces a dangling one, and the doctor names what is missing or elsewhere", async () => {
    const releases = join(scratch, "morndo-releases");
    const bin = join(scratch, "bin");
    const built = buildRelease(TREE());
    const archive = join(scratch, "links.tar.gz");
    writeFileSync(archive, built.gz);
    const installer = new DirsInstaller({ releases, binDir: bin });
    expect(await installer.unpack(archive, VERSION, { filesSha256: built.filesSha256, maxBytes: 1 << 20 })).toEqual({ ok: true });
    installer.promote(VERSION, { manifestSha256: "a".repeat(64), filesSha256: built.filesSha256, at: 1_761_000_000_000 });

    const own = join(scratch, "own-morndo");
    mkdirSync(bin, { recursive: true });
    writeFileSync(own, "#!/bin/sh\necho own\n", { mode: 0o755 });
    symlinkSync(own, join(bin, "morndo"));
    symlinkSync(join(scratch, "gone-session"), join(bin, "morndo-session"));
    installer.swap({ current: VERSION, previous: null });

    expect(readlinkSync(join(bin, "morndo")), "a link to a person's own build stays").toBe(own);
    const replaced = readlinkSync(join(bin, "morndo-session"));
    expect(replaced, "a dangling link is pointed at the Version").toContain("current");

    rmSync(join(bin, "morndo-session"));
    const store = openUpdateStore({ db: join(scratch, "update.db"), lock: join(scratch, "apply.lock") });
    const report = await doctor({ installer, store, clock: { now: () => 1_761_000_000_000 } });
    store.close();
    const layout = report.findings.filter(f => f.area === "layout").map(f => f.detail);
    expect(layout).toEqual(expect.arrayContaining([
      expect.stringMatching(/^morndo: /),
      expect.stringMatching(/^morndo-session: /),
    ]));
  });
});
