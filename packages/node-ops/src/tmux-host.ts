// The tmux server must not live in the node agent's service cgroup. systemd's default KillMode=control-group kills
// every process in that cgroup when the unit stops (systemd.kill(5)). systemd-run --user --scope runs the server in a
// transient scope of the user manager, in the user root slice, not inside the calling service (systemd-run(1), local
// systemd, --help checked 2026-10-11: --user, --scope, --quiet, --collect). The client exits; the server stays in the
// scope. A later tmux command is only a client.
//
// start-server alone does not stay. exit-empty defaults to on (tmux(1)), so a server with no session exits and --collect
// drops the scope; the next new-session then becomes the server inside the caller. The same client turns exit-empty off
// before it disconnects (";" is tmux's command separator, passed as its own argument; seen on tmux 3.4, 2026-10-11).
//
// Whether to use a scope is read from the caller's own cgroup, not asked. A unit of the user's systemd has a user manager
// by definition, also while that manager is still starting. Asking "is default.target active?" said no at every boot,
// where the agent starts before that target is up, and the server then went into the agent's unit and stayed there
// (seen on a node, 2026-12-01).
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { tmuxArgv } from "./tmux-cli.ts";

const run = promisify(execFile);

export function tmuxHostCommand(socket: string | null, scope: boolean): { command: string; args: string[] } {
  const tmuxArgs = tmuxArgv(socket, ["start-server", ";", "set-option", "-s", "exit-empty", "off"]);
  if (!scope) return { command: "tmux", args: tmuxArgs };
  // The command is `tmux`; its -u is an argument, not a systemd-run option (systemd-run takes options only before the command).
  return { command: "systemd-run", args: ["--user", "--scope", "--quiet", "--collect", "tmux", ...tmuxArgs] };
}

// Whether a user manager answers, for a caller that is no unit of one (a login shell, a system service). Its version is
// the question because it needs nothing to have finished starting.
export async function userManagerUsable(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!env.XDG_RUNTIME_DIR) return false;
  try {
    await run("systemctl", ["--user", "show", "--property=Version"], { timeout: 2000, env });
    return true;
  } catch {
    return false;
  }
}

// /proc/<pid>/cgroup (cgroups(7)); null on a machine without it, or once the process is gone.
function cgroupOf(pid: number | "self"): string | null {
  try { return readFileSync(`/proc/${pid}/cgroup`, "utf8"); } catch { return null; }
}

// Version 2's line is "0::<path>".
const cgroupPath = (text: string | null): string | null => /^0::(\/.*)$/m.exec(text ?? "")?.[1] ?? null;

// A unit, not a terminal's or a tmux pane's scope: those sit under the user manager too, but say nothing about whether
// this process can reach it, and stopping the agent does not stop them.
const IN_SERVICE = /\.service$/;
const userUnit = (path: string, uid: number | undefined): boolean =>
  uid !== undefined && path.includes(`/user@${uid}.service/`) && IN_SERVICE.test(path);

async function tmuxServerCgroup(socket: string | null): Promise<string | null> {
  try {
    const { stdout } = await run("tmux", tmuxArgv(socket, ["display-message", "-p", "#{pid}"]), { timeout: 5000 });
    const pid = Number(stdout.trim());
    return Number.isInteger(pid) && pid > 0 ? cgroupOf(pid) : null;
  } catch {
    return null;
  }
}

// "in-unit": the server sits in the unit the caller is, so stopping that unit ends every lane. "unscoped": no scope was
// used, and the caller is no unit that could take the server with it (macOS, a login shell).
export type TmuxHost = "scoped" | "unscoped" | "in-unit" | "skipped";

// Skipped under a test runner, so a suite on a shared machine never calls systemd-run --user.
// Throws when the scope is refused: a server inside the caller's unit is never the fallback for that.
export async function hostTmuxServer(opts: {
  socket: string | null;
  env?: NodeJS.ProcessEnv;
  usable?: () => Promise<boolean>;
  exec?: (command: string, args: string[]) => Promise<void>;
  cgroup?: () => string | null;
  serverCgroup?: () => Promise<string | null>;
  uid?: number;
}): Promise<TmuxHost> {
  const env = opts.env ?? process.env;
  if (env.NODE_ENV === "test" || env.VITEST) return "skipped";
  const own = cgroupPath((opts.cgroup ?? (() => cgroupOf("self")))());
  // The control run sets this so the server stays in the caller's cgroup and a stop kills it.
  const scope = env.MORNDO_TMUX_NO_SCOPE === "1" ? false
    : (own !== null && userUnit(own, opts.uid ?? process.getuid?.())) || await (opts.usable ?? (() => userManagerUsable(env)))();
  const cmd = tmuxHostCommand(opts.socket, scope);
  const exec = opts.exec ?? (async (command, args) => { await run(command, args, { timeout: 15_000, env }); });
  await exec(cmd.command, cmd.args);
  // A server that ran already keeps its place: start-server is then only a client of it.
  if (own !== null && IN_SERVICE.test(own)) {
    const at = cgroupPath(await (opts.serverCgroup ?? (() => tmuxServerCgroup(opts.socket)))());
    if (at === null ? !scope : at === own || at.startsWith(`${own}/`)) return "in-unit";
  }
  return scope ? "scoped" : "unscoped";
}
