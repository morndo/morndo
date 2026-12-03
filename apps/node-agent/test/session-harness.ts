// A node agent, a scripted fleet and an in-process session daemon. The agent's HOME, PATH and session socket are the
// test's; restoreSessionEnv() puts the process environment back. The socket is always a path this test created.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { ClaudeReadiness } from "@morndo/protocol";
import { loadConfig, type AgentConfig } from "../src/config.ts";
import { agentPaths } from "../src/paths.ts";
import { runAgent, joinedConfig } from "./agent-harness.ts";
import { startFakeFleet, type FakeFleet } from "./fake-fleet.ts";
import { startFakeSessiond, type FakeSessiond } from "./fake-sessiond.ts";

// The job socket is <home>/.local/state/morndo-node/job.sock, and a Unix socket path is at most 104 bytes on macOS.
// os.tmpdir() here is a long per-user folder, so the home is a short directory under /tmp.
function shortHome(): { home: string; cleanup: () => void } {
  const home = realpathSync(mkdtempSync(join("/tmp", "ns-")));
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

export type SessionWorld = {
  home: string;
  work: string;
  fleet: FakeFleet;
  daemon: FakeSessiond | null;
  agent: Awaited<ReturnType<typeof runAgent>>["agent"];
  stop(): Promise<void>;
};

const saved = new Map<string, string | undefined>();

function setEnv(key: string, value: string) {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  process.env[key] = value;
}

export function restoreSessionEnv() {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
}

// `installed`: morndo-sessiond is on PATH and under the node home's .local/bin, which is what "a daemon is installed"
// means here. Absent is neither, and PATH is the caller's with any directory that already contains the binary removed
// so a copy elsewhere on the machine is not what this test calls installed.
export async function startSessionAgent(o: {
  installed?: boolean; refuse?: boolean; caps?: string[]; ops?: AgentConfig["policy"]["ops"];
  engineStatus?: () => ClaudeReadiness; healthMs?: number;
} = {}): Promise<SessionWorld> {
  const { home, cleanup } = shortHome();
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  setEnv("HOME", home);
  let daemon: FakeSessiond | null = null;
  let fleet: FakeFleet | null = null;
  let running: Awaited<ReturnType<typeof runAgent>> | null = null;
  const stop = async () => {
    await running?.agent.stop().catch(() => {});
    await fleet?.close().catch(() => {});
    await daemon?.close().catch(() => {});
    cleanup();
  };
  try {
    if (o.installed === false) {
      const path = (process.env.PATH ?? "").split(delimiter).filter(dir => dir && !existsSync(join(dir, "morndo-sessiond"))).join(delimiter);
      setEnv("PATH", path);
      setEnv("MORNDO_SESSIOND_SOCKET", join(home, "missing", "sessiond.sock"));
    } else {
      const bin = join(home, ".local", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      setEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
      daemon = await startFakeSessiond(join("/tmp", `sd-${randomBytes(3).toString("hex")}`, "s.sock"), {
        refuse: o.refuse === true, ...(o.engineStatus ? { engineStatus: o.engineStatus } : {}),
      });
      setEnv("MORNDO_SESSIOND_SOCKET", daemon.socketPath);
    }
    fleet = await startFakeFleet();
    fleet.script.autoAck = true;
    if (o.caps && fleet.script.welcome && typeof fleet.script.welcome === "object") Object.assign(fleet.script.welcome, { caps: o.caps });
    const tmuxName = `s${randomBytes(3).toString("hex")}`;
    let config = await joinedConfig(home, fleet, tmuxName);
    if (o.ops) {
      writeFileSync(agentPaths(home).policyFile, JSON.stringify({ tmuxSocket: tmuxName, ops: o.ops }), { mode: 0o600 });
      config = loadConfig(home);
    }
    running = await runAgent(config, { healthMs: o.healthMs ?? 100, pollMs: 100 });
    await fleet.waitFor(m => m.t === "ev.health" || m.t === "ev.inventory");
    return { home, work, fleet, daemon, agent: running.agent, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
