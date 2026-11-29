// A second node beside the hub relay rig's own (hub-relay-rig.ts), for what only two nodes show: a node that went
// offline beside a live one, and one name that lanes on two nodes claim. It joins the rig's fleet with a tmux server of
// its own and the in-process stand-in daemon (apps/node-agent/test/fake-sessiond.ts), installed as the real one would
// be, so closing the stand-in reads as the daemon down. Synthetic data only.
import { join } from "node:path";
import { startFakeSessiond, type FakeSessiond } from "../../apps/node-agent/test/fake-sessiond.ts";
import { joinAgent, shellLane, tempDir, tmuxServer, until, type Agent, type TmuxServer } from "../fleet-harness.ts";
import { pathWithSessiond } from "./daemon.ts";
import type { Rig } from "./hub-relay-rig.ts";

export type SecondNode = {
  name: string;
  agent: Agent;
  tmux: TmuxServer;
  fake: FakeSessiond;
  /** A plain shell window on this node: a tmux lane of that name. */
  window(name: string): void;
  /** This node's session daemon state as the fleet has it now (up, down, absent), or null. */
  sessiond(): Promise<string | null>;
  close(): Promise<void>;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export async function startSecondNode(rig: Rig, name = "pc2"): Promise<SecondNode> {
  const tmux = tmuxServer();
  const agent = await joinAgent(rig.fleet, name, { tmux });
  const fake = await startFakeSessiond(join(tempDir("fsd2-", "/tmp"), "sessiond.sock"));
  await agent.run(undefined, { env: { MORNDO_SESSIOND_SOCKET: fake.socketPath, PATH: pathWithSessiond(agent.home) } });
  await agent.waitOnline();
  const sessiond = async () => {
    const node = (await rig.direct.nodes()).find(n => n.name === name);
    return isRecord(node?.health) && isRecord(node.health.sessiond) && typeof node.health.sessiond.state === "string" ? node.health.sessiond.state : null;
  };
  await until(`${name}'s session daemon up`, async () => (await sessiond()) === "up", 20_000);
  return {
    name, agent, tmux, fake, sessiond,
    window(window) { shellLane(tmux, { window }); },
    async close() {
      await agent.stop().catch(() => {});
      await fake.close().catch(() => {});
    },
  };
}
