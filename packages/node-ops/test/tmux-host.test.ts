import { describe, expect, it } from "vitest";
import { hostTmuxServer, tmuxHostCommand } from "../src/tmux-host.ts";

const UNIT = "0::/user.slice/user-1001.slice/user@1001.service/app.slice/morndo-node.service\n";
const SCOPE = "0::/user.slice/user-1001.slice/user@1001.service/app.slice/run-p41-i42.scope\n";
const SYSTEM = "0::/system.slice/morndo-node.service\n";
const ENV = { XDG_RUNTIME_DIR: "/run/user/1001" };

describe("tmux host", () => {
  it("starts the server in a user scope, outside the caller's unit", () => {
    expect(tmuxHostCommand("sock", true)).toEqual({
      command: "systemd-run",
      args: ["--user", "--scope", "--quiet", "--collect", "tmux", "-u", "-L", "sock", "start-server", ";", "set-option", "-s", "exit-empty", "off"],
    });
  });
  it("starts tmux in this process when there is no user manager", () => {
    expect(tmuxHostCommand(null, false)).toEqual({
      command: "tmux",
      args: ["-u", "start-server", ";", "set-option", "-s", "exit-empty", "off"],
    });
  });
  it("starts tmux in this process when the user manager does not answer", async () => {
    const ran: { command: string }[] = [];
    const how = await hostTmuxServer({
      socket: null,
      env: { XDG_RUNTIME_DIR: "/run/user/1" },
      cgroup: () => SYSTEM,
      serverCgroup: async () => SYSTEM,
      usable: async () => false,
      exec: async command => { ran.push({ command }); },
    });
    expect(how).toBe("in-unit");
    expect(ran).toEqual([{ command: "tmux" }]);
  });
  it("does not call systemd-run from a test", async () => {
    let called = false;
    const how = await hostTmuxServer({
      socket: "sock",
      env: { NODE_ENV: "test", XDG_RUNTIME_DIR: "/run/user/1" },
      exec: async () => { called = true; },
    });
    expect(how).toBe("skipped");
    expect(called).toBe(false);
  });
  it("starts the server with systemd-run --user --scope and turns exit-empty off", async () => {
    const ran: { command: string; args: string[] }[] = [];
    const exec = async (command: string, args: string[]) => { ran.push({ command, args }); };
    const how = await hostTmuxServer({
      socket: "sock",
      env: { XDG_RUNTIME_DIR: "/run/user/1" },
      cgroup: () => SYSTEM,
      serverCgroup: async () => SCOPE,
      usable: async () => true,
      exec,
    });
    expect(how).toBe("scoped");
    expect(ran).toEqual([{
      command: "systemd-run",
      args: ["--user", "--scope", "--quiet", "--collect", "tmux", "-u", "-L", "sock", "start-server", ";", "set-option", "-s", "exit-empty", "off"],
    }]);
  });
  it("stays in this process when MORNDO_TMUX_NO_SCOPE is set, still with exit-empty off", async () => {
    const ran: { command: string; args: string[] }[] = [];
    const how = await hostTmuxServer({
      socket: "sock",
      env: { XDG_RUNTIME_DIR: "/run/user/1", MORNDO_TMUX_NO_SCOPE: "1" },
      cgroup: () => UNIT, uid: 1001,
      serverCgroup: async () => UNIT,
      usable: async () => true,
      exec: async (command, args) => { ran.push({ command, args }); },
    });
    expect(how).toBe("in-unit");
    expect(ran).toEqual([{
      command: "tmux",
      args: ["-u", "-L", "sock", "start-server", ";", "set-option", "-s", "exit-empty", "off"],
    }]);
  });

  // Seen on a node on 2026-12-01: at a boot the agent starts before default.target is up. Asked then, the machine said "no
  // user manager", and the server went into the agent's unit for good.
  it("uses a scope whenever it runs under the user's systemd, without asking whether that is ready", async () => {
    const ran: string[] = [];
    let asked = false;
    const how = await hostTmuxServer({
      socket: "sock", env: ENV, uid: 1001, cgroup: () => UNIT, serverCgroup: async () => SCOPE,
      usable: async () => { asked = true; return false; },
      exec: async command => { ran.push(command); },
    });
    expect(how).toBe("scoped");
    expect(ran).toEqual(["systemd-run"]);
    expect(asked).toBe(false);
  });
  it("fails rather than start the server in the agent's unit when the scope is refused", async () => {
    const ran: string[] = [];
    await expect(hostTmuxServer({
      socket: "sock", env: ENV, uid: 1001, cgroup: () => UNIT, serverCgroup: async () => null,
      exec: async command => { ran.push(command); throw new Error("refused"); },
    })).rejects.toThrow("refused");
    expect(ran).toEqual(["systemd-run"]);
  });
  it("says in-unit when a server that ran already sits in the agent's unit", async () => {
    for (const at of [UNIT, UNIT.replace("\n", "/lanes\n")]) {
      expect(await hostTmuxServer({ socket: "sock", env: ENV, uid: 1001, cgroup: () => UNIT, serverCgroup: async () => at, exec: async () => {} })).toBe("in-unit");
    }
    const beside = UNIT.replace("morndo-node.service", "morndo-node.service-lanes.scope");
    expect(await hostTmuxServer({ socket: "sock", env: ENV, uid: 1001, cgroup: () => UNIT, serverCgroup: async () => beside, exec: async () => {} })).toBe("scoped");
  });
  // "in-unit" is a warning that lanes end with the agent, so it must be true: no unit, no such danger.
  it("says unscoped where the agent is no unit, or the server runs elsewhere", async () => {
    const host = (cgroup: string | null, server: string | null) => hostTmuxServer({
      socket: "sock", env: ENV, uid: 1001, cgroup: () => cgroup, serverCgroup: async () => server, usable: async () => false, exec: async () => {},
    });
    expect(await host(null, null)).toBe("unscoped");          // macOS
    expect(await host(SCOPE, SCOPE)).toBe("unscoped");        // a terminal, with a server started from it
    expect(await host(SYSTEM, SCOPE)).toBe("unscoped");
    expect(await host(SYSTEM, SYSTEM)).toBe("in-unit");
    expect(await host(SYSTEM, null)).toBe("in-unit");         // just started without a scope, and not found: the safe side
  });
  it("asks for a user manager unless it is a unit of its own user's", async () => {
    for (const [cgroup, uid] of [[SCOPE, 1001], [UNIT, 1002]] as const) {
      const ran: string[] = [];
      await hostTmuxServer({
        socket: "sock", env: ENV, uid, cgroup: () => cgroup, serverCgroup: async () => null,
        usable: async () => false, exec: async command => { ran.push(command); },
      });
      expect(ran).toEqual(["tmux"]);
    }
  });
});
