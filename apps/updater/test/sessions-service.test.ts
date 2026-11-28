// Ship slice S4, the updater's half: `sessions` is a fourth service. The apply stops it after the node agent and starts
// it before (so the agent never runs without the runtime it talks to), the manager adapters know its unit and its
// launchd job, a role narrows the rendered units to it, health and probation treat it like the others, and the install
// puts it on every role. Its socket's place is the same one the runtime's own default names.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UNIT_MARK, SystemdServices, type Run as SystemdRun } from "../src/adapters/services-systemd.ts";
import { LaunchdServices, PLIST_MARK, type Run as LaunchdRun } from "../src/adapters/services-launchd.ts";
import { sessionsSocket } from "../src/adapters/paths.ts";
import { A, B, buildApplyWorld } from "./helpers/apply-fakes.ts";
import { wipe } from "./helpers/fakes.ts";

let scratch = "";
beforeAll(() => { scratch = mkdtempSync(join(tmpdir(), "morndo-upd-")); });
afterAll(() => { wipe(scratch); });

const ALL = ["hub", "node", "fleet", "sessions"] as const;

// The versions these tests walk already run sessions, so their trees ship the runtime the unit execs.
function shipRuntime(releases: string): void {
  for (const version of [A, B]) {
    const root = join(releases, version);
    const bin = join(root, "bin");
    chmodSync(root, 0o755);
    chmodSync(bin, 0o755);
    writeFileSync(join(bin, "morndo-sessiond"), "", { mode: 0o755 });
    chmodSync(bin, 0o555);
    chmodSync(root, 0o555);
  }
}

describe("the apply walks the sessions service (S4, S6)", () => {
  it("stops it after the node agent and starts it before, the hub first out and last in", async () => {
    const w = await buildApplyWorld(scratch, { running: [...ALL] });
    shipRuntime(w.releases);
    expect(await w.apply().apply({ now: false })).toEqual({ kind: "committed", version: B });
    const stops = w.tape.filter(t => t.startsWith("stop:"));
    const starts = w.tape.filter(t => t.startsWith("start:"));
    expect(stops.sort()).toEqual(["stop:fleet", "stop:hub", "stop:node", "stop:sessions"]);
    const order = w.tape.filter(t => t.startsWith("stop:"));
    expect(order[0]).toBe("stop:hub");
    expect(order.indexOf("stop:node")).toBeLessThan(order.indexOf("stop:sessions"));
    const startOrder = w.tape.filter(t => t.startsWith("start:"));
    expect(starts).toHaveLength(4);
    expect(startOrder.at(-1)).toBe("start:hub");
    expect(startOrder.indexOf("start:sessions")).toBeLessThan(startOrder.indexOf("start:node"));
  });

  it("a machine without the runtime walks exactly the three services as before", async () => {
    const w = await buildApplyWorld(scratch);
    expect(await w.apply().apply({ now: false })).toEqual({ kind: "committed", version: B });
    expect(w.tape.filter(t => t.startsWith("stop:"))).toEqual(["stop:hub", "stop:node", "stop:fleet"]);
    expect(w.tape.filter(t => t.startsWith("start:"))).toEqual(["start:fleet", "start:node", "start:hub"]);
  });

  it("a runtime that still reports the old Version after the swap rolls the update back, naming it", async () => {
    const w = await buildApplyWorld(scratch, { running: [...ALL] });
    shipRuntime(w.releases);
    w.probe.healthScript = s =>
      s === "sessions" && w.current() === B
        ? { service: s, version: A, checks: { ready: true } }
        : { service: s, version: w.current() ?? A, checks: { ready: true, database: true } };
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "rolled_back", version: A });
    if (out.kind !== "rolled_back") throw new Error("unreachable");
    expect(out.reason).toContain("sessions");
    expect(w.current()).toBe(A);
    expect(w.store.badVersions()).toContain(B);
    expect(w.tape.filter(t => t.startsWith("start:")).slice(-4), "all four come back on the old Version").toHaveLength(4);
  });

  it("a runtime that restarted during probation rolls the update back", async () => {
    const w = await buildApplyWorld(scratch, { running: [...ALL] });
    shipRuntime(w.releases);
    w.services.restartCounts = { sessions: 1 };
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "rolled_back", version: A });
    if (out.kind !== "rolled_back") throw new Error("unreachable");
    expect(out.reason).toContain("restarted");
  });

  it("a runtime that does not answer its health is no_report, and an update does not commit past it", async () => {
    const w = await buildApplyWorld(scratch, { running: [...ALL] });
    shipRuntime(w.releases);
    w.probe.healthScript = s =>
      s === "sessions" && w.current() === B ? null : { service: s, version: w.current() ?? A, checks: { ready: true, database: true } };
    const out = await w.apply().apply({ now: false });
    expect(out).toMatchObject({ kind: "rolled_back" });
    if (out.kind !== "rolled_back") throw new Error("unreachable");
    expect(out.reason).toMatch(/sessions/);
  });
});

// ---- the manager adapters

type Answer = { code?: number; stdout?: string; stderr?: string };
const tapeOf = (): { calls: { file: string; args: string[] }[]; run: SystemdRun & LaunchdRun } => {
  const calls: { file: string; args: string[] }[] = [];
  const run = async (file: string, args: string[]): Promise<Required<Answer>> => { calls.push({ file, args }); return { code: 0, stdout: "", stderr: "" }; };
  return { calls, run };
};
let homes = 0;
const home = (): string => {
  const dir = join(scratch, `h-${(homes += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const writeUnits = (dir: string, files: Record<string, string>): void => {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};

describe("the systemd adapter knows morndo-sessions.service (S4)", () => {
  it("lists it among the installed services after the node agent, stops and starts it by that unit", async () => {
    const h = home();
    const units = join(h, ".config/systemd/user");
    writeUnits(units, { "morndo-node.service": `${UNIT_MARK}\n`, "morndo-sessions.service": `${UNIT_MARK}\n` });
    const t = tapeOf();
    const m = new SystemdServices({ home: h, units, run: t.run });
    expect(m.services()).toEqual(["node", "sessions"]);
    await m.stop("sessions");
    await m.start("sessions");
    expect(t.calls.slice(0, 2)).toEqual([
      { file: "systemctl", args: ["--user", "stop", "morndo-sessions.service"] },
      { file: "systemctl", args: ["--user", "start", "morndo-sessions.service"] },
    ]);
  });

  it("a role narrows the rendered units to its services: the runtime comes with the node and the control plane, never uninvited", async () => {
    const h = home();
    const units = join(h, ".config/systemd/user");
    mkdirSync(units, { recursive: true });
    writeUnits(join(h, ".local/share/morndo-releases/0.2.0/units"), {
      "morndo-hub.service": "[Unit]\n", "morndo-fleet.service": "[Unit]\n", "morndo-node.service": "[Unit]\n",
      "morndo-sessions.service": "[Unit]\nDescription=sessions\n", "morndo-update.timer": "[Timer]\n",
    });
    const render = async (services: readonly ("hub" | "fleet" | "node" | "sessions")[]): Promise<string[]> => {
      rmSync2(units);
      mkdirSync(units, { recursive: true });
      await new SystemdServices({ home: h, units, run: tapeOf().run }).renderUnits("0.2.0", { services });
      return readdirSync(units).sort();
    };
    expect(await render(["node", "sessions"])).toEqual(["morndo-node.service", "morndo-sessions.service", "morndo-update.timer"]);
    expect(await render(["node"])).toEqual(["morndo-node.service", "morndo-update.timer"]);
    expect(await render(["hub", "fleet", "node", "sessions"])).toEqual(["morndo-fleet.service", "morndo-hub.service", "morndo-node.service", "morndo-sessions.service", "morndo-update.timer"]);
    expect(readFileSync(join(units, "morndo-sessions.service"), "utf8")).toBe(`${UNIT_MARK}\n[Unit]\nDescription=sessions\n`);
  });
});

const rmSync2 = (path: string): void => rmSync(path, { recursive: true, force: true });

describe("the launchd adapter knows com.morndo.sessions (S4)", () => {
  it("lists it, stops it with bootout and starts it by its plist", async () => {
    const h = home();
    const agents = join(h, "Library/LaunchAgents");
    writeUnits(agents, { "com.morndo.node.plist": `<?xml version="1.0"?>\n${PLIST_MARK}\n<plist version="1.0"/>\n`, "com.morndo.sessions.plist": `<?xml version="1.0"?>\n${PLIST_MARK}\n<plist version="1.0"/>\n` });
    const calls: { file: string; args: string[] }[] = [];
    const run: LaunchdRun = async (file, args) => { calls.push({ file, args }); return { code: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" }; };
    const m = new LaunchdServices({ home: h, run, uid: 501, agentsDir: agents });
    expect(m.services()).toEqual(["node", "sessions"]);
    await m.stop("sessions");
    await m.start("sessions");
    expect(calls[0]).toEqual({ file: "launchctl", args: ["bootout", "gui/501/com.morndo.sessions"] });
    expect(calls.some(c => c.args[0] === "bootstrap" && c.args.includes(join(agents, "com.morndo.sessions.plist")))).toBe(true);
  });

  it("enable maps morndo-sessions.service to its plist, and a role narrows the rendered plists", async () => {
    const h = home();
    const agents = join(h, "Library/LaunchAgents");
    writeUnits(join(h, ".local/share/morndo-releases/0.2.0/units/launchd"), {
      "com.morndo.node.plist": "<plist version=\"1.0\"/>\n", "com.morndo.sessions.plist": "<plist version=\"1.0\"><!-- @HOME@ --></plist>\n",
      "com.morndo.update.plist": "<plist version=\"1.0\"/>\n",
    });
    const calls: { file: string; args: string[] }[] = [];
    const run: LaunchdRun = async (file, args) => { calls.push({ file, args }); return { code: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" }; };
    const m = new LaunchdServices({ home: h, run, uid: 501, agentsDir: agents });
    await m.renderUnits("0.2.0", { services: ["node"] });
    expect(readdirSync(agents).sort()).toEqual(["com.morndo.node.plist", "com.morndo.update.plist"]);
    await m.renderUnits("0.2.0", { services: ["node", "sessions"] });
    expect(readdirSync(agents).sort()).toEqual(["com.morndo.node.plist", "com.morndo.sessions.plist", "com.morndo.update.plist"]);
    expect(readFileSync(join(agents, "com.morndo.sessions.plist"), "utf8")).toContain(h);          // @HOME@ written in
    calls.length = 0;
    await m.enable(["morndo-sessions.service"]);
    expect(calls.some(c => c.args.includes(join(agents, "com.morndo.sessions.plist")) || c.args.some(a => a.endsWith("com.morndo.sessions")))).toBe(true);
  });
});

// ---- where the runtime's socket is

describe("sessionsSocket mirrors the runtime's own default (S6)", () => {
  it("MORNDO_SESSIOND_SOCKET wins; else the private per-user folder: XDG_RUNTIME_DIR on Linux, TMPDIR on macOS, /tmp/morndo-<uid>", () => {
    expect(sessionsSocket({ MORNDO_SESSIOND_SOCKET: "/run/example/s.sock", XDG_RUNTIME_DIR: "/run/user/1000" }, "linux", 1000)).toBe("/run/example/s.sock");
    expect(sessionsSocket({ XDG_RUNTIME_DIR: "/run/user/1000" }, "linux", 1000)).toBe("/run/user/1000/morndo-sessions/sessiond.sock");
    expect(sessionsSocket({ TMPDIR: "/var/folders/xx/T/" }, "darwin", 501)).toBe("/var/folders/xx/T/morndo-sessions/sessiond.sock");
    expect(sessionsSocket({ TMPDIR: "/tmp/ignored-on-linux" }, "linux", 1000)).toBe("/tmp/morndo-1000/sessiond.sock");
    expect(sessionsSocket({}, "darwin", 501)).toBe("/tmp/morndo-501/sessiond.sock");
    expect(sessionsSocket({ XDG_RUNTIME_DIR: "" }, "linux", 7)).toBe("/tmp/morndo-7/sessiond.sock");          // set but empty is not set
  });
});
