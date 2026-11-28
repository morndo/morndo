// S10: an update brings the session runtime onto a machine that does not have its unit yet, when the
// target Version ships morndo-sessiond. S11: a Version that does not ship it is not asked for health or a
// safe point, and a rollback removes the unit.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { A, B, buildApplyWorld } from "./helpers/apply-fakes.ts";
import { wipe } from "./helpers/fakes.ts";

let scratch = "";
beforeAll(() => { scratch = mkdtempSync(join(tmpdir(), "morndo-upd-")); });
afterAll(() => { wipe(scratch); });

// The promoted tree is read-only. Soften it, put the runtime's executable in bin/, and lock it again.
function plantSessiond(releases: string, version: string): void {
  const root = join(releases, version);
  const bin = join(root, "bin");
  chmodSync(root, 0o755);
  chmodSync(bin, 0o755);
  writeFileSync(join(bin, "morndo-sessiond"), "", { mode: 0o755 });
  chmodSync(bin, 0o555);
  chmodSync(root, 0o555);
}

describe("an update brings the services its Version ships (S10, S11)", () => {
  it("a node that has no sessions unit gains one when the target ships morndo-sessiond", async () => {
    const w = await buildApplyWorld(scratch, { running: ["node"] });
    plantSessiond(w.releases, B);
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "committed", version: B });
    const rendered = w.tape.filter(t => t.startsWith(`renderUnits:${B}`));
    expect(rendered.some(line => line.includes("node") && line.includes("sessions")), rendered.join(" | ")).toBe(true);
    expect(w.tape).toContain("start:sessions");
    expect(w.tape.some(line => line.startsWith("enable:") && line.includes("morndo-sessions.service"))).toBe(true);
  });

  it("a node that is installed and not started is not asked, and is not started by the update", async () => {
    const w = await buildApplyWorld(scratch, { running: ["hub", "fleet", "node"], active: ["hub", "fleet"] });
    plantSessiond(w.releases, B);
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "committed", version: B });
    expect(w.tape.filter(t => t.startsWith("safe:node"))).toEqual([]);
    expect(w.tape.filter(t => t.startsWith("start:"))).not.toContain("start:node");
    expect(w.tape).toContain("start:hub");
    expect(w.tape).toContain("start:fleet");
    expect(w.tape).toContain("start:sessions");
  });

  it("a control plane that has no sessions unit gains one the same way", async () => {
    const w = await buildApplyWorld(scratch, { running: ["hub", "fleet", "node"] });
    plantSessiond(w.releases, B);
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "committed", version: B });
    expect(w.tape.filter(t => t.startsWith("start:"))).toContain("start:sessions");
    expect(w.tape.some(line => line.startsWith("enable:") && line.includes("morndo-sessions.service"))).toBe(true);
  });

  it("a Version that does not ship the runtime is not asked for a safe point or health, and the unit is retired", async () => {
    const w = await buildApplyWorld(scratch, { running: ["node", "sessions"] });
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "committed", version: B });
    expect(w.tape.filter(t => t.startsWith("safe:sessions"))).toEqual([]);
    expect(w.tape.filter(t => t.startsWith("health:sessions"))).toEqual([]);
    expect(w.tape).toContain("retire:sessions");
    expect(w.tape.filter(t => t.startsWith("start:"))).not.toContain("start:sessions");
  });

  it("a rollback to a Version that does not ship the runtime retires the sessions unit", async () => {
    const w = await buildApplyWorld(scratch, { running: ["node", "sessions"] });
    plantSessiond(w.releases, B);
    const applied = await w.apply().apply({ now: false });
    expect(applied).toMatchObject({ kind: "committed", version: B });
    expect(w.current()).toBe(B);
    w.tape.length = 0;
    const back = await w.apply().rollback();
    expect(back).toMatchObject({ kind: "rolled_back", version: A });
    const rendered = w.tape.filter(t => t.startsWith("renderUnits:"));
    expect(rendered.length).toBeGreaterThan(0);
    for (const line of rendered) expect(line, line).not.toContain("sessions");
    expect(w.tape).toContain("retire:sessions");
    expect(w.tape.filter(t => t.startsWith("start:"))).not.toContain("start:sessions");
  });
});
