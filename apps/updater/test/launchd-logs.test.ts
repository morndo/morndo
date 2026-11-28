// S18: every Morndo launchd job writes its output to ~/Library/Logs/Morndo/<service>.log, and the
// updater creates that folder at 0700 when it renders the plists.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LaunchdServices } from "../src/adapters/services-launchd.ts";

const UNITS = join(import.meta.dirname, "../units/launchd");
const scratch = mkdtempSync(join(tmpdir(), "morndo-upd-"));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

const serviceOf = (file: string): string => file.slice("com.morndo.".length, -".plist".length);

describe("launchd logs (S18)", () => {
  it("every plist names StandardOutPath and StandardErrorPath under ~/Library/Logs/Morndo", () => {
    const files = readdirSync(UNITS).filter(name => name.endsWith(".plist"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(join(UNITS, file), "utf8");
      const service = serviceOf(file);
      const log = `@HOME@/Library/Logs/Morndo/${service}.log`;
      expect(text, file).toContain("<key>StandardOutPath</key>");
      expect(text, file).toContain("<key>StandardErrorPath</key>");
      expect(text, file).toContain(`<string>${log}</string>`);
    }
  });

  it("rendering the plists creates ~/Library/Logs/Morndo at mode 0700", async () => {
    const home = join(scratch, "home");
    const agents = join(home, "Library/LaunchAgents");
    mkdirSync(agents, { recursive: true });
    const from = join(home, ".local/share/morndo-releases/0.2.0/units/launchd");
    mkdirSync(from, { recursive: true });
    for (const name of readdirSync(UNITS)) writeFileSync(join(from, name), readFileSync(join(UNITS, name), "utf8"));
    const manager = new LaunchdServices({
      home, agentsDir: agents, uid: 501,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    await manager.renderUnits("0.2.0", { services: ["hub", "fleet", "node", "sessions"] });
    const logs = join(home, "Library/Logs/Morndo");
    expect((statSync(logs).mode & 0o777)).toBe(0o700);
  });
});
