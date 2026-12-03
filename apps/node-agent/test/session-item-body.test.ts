// A large session.item travels as part frames. A client that reads the res when one is already there, and the parts
// otherwise, must see the daemon's toolUse (its input included) and a toolResult with every field.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { joinedConfig, runAgent } from "./agent-harness.ts";
import { startFakeFleet, type Msg } from "./fake-fleet.ts";
import { claudeStubPath } from "./helpers.ts";

const AS = { personId: "ada-lane" };
const CONTENT = "y".repeat(600_000);
const TOOL_USE = {
  itemId: "result:toolu_01TabcDEF",
  kind: "toolUse",
  toolName: "Write",
  toolUseId: "toolu_01TabcDEF",
  parentToolUseId: null,
  truncated: false,
  input: { path: "/tmp/note.txt", content: CONTENT },
};
const TOOL_RESULT = {
  itemId: "user:1-109646",
  kind: "toolResult",
  toolUseId: "toolu_01TabcDEF",
  parentToolUseId: null,
  text: "wrote it",
  isError: false,
  truncated: false,
};

const stops: (() => Promise<void> | void)[] = [];
const saved = new Map<string, string | undefined>();

function setEnv(key: string, value: string) {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  process.env[key] = value;
}

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

function reassemble(msgs: Msg[], id: string): Msg | null {
  const parts = msgs.filter(m => m.t === "part" && m.id === id);
  if (parts.length === 0) return null;
  const of = Number(parts[0]?.of);
  if (!Number.isInteger(of) || of < 1 || parts.length < of) return null;
  const ordered = [...parts].sort((a, b) => Number(a.n) - Number(b.n));
  for (let i = 0; i < of; i++) if (Number(ordered[i]?.n) !== i) return null;
  const text = ordered.slice(0, of).map(p => typeof p.data === "string" ? p.data : "").join("");
  return JSON.parse(text) as Msg;
}

describe("session.item as the node sends it", () => {
  it("comes back with a toolUse's large input and a toolResult's fields", async () => {
    const home = realpathSync(mkdtempSync(join("/tmp", "ns-")));
    const sock = join("/tmp", `si-${randomBytes(3).toString("hex")}`, "s.sock");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    mkdirSync(sock.slice(0, sock.lastIndexOf("/")), { recursive: true });
    writeFileSync(join(home, ".local", "bin", "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    setEnv("HOME", home);
    setEnv("PATH", claudeStubPath(join(home, ".local", "bin")));
    setEnv("MORNDO_SESSIOND_SOCKET", sock);
    const items = new Map<string, unknown>([[TOOL_USE.itemId, TOOL_USE], [TOOL_RESULT.itemId, TOOL_RESULT]]);
    const conns: Socket[] = [];
    const server = createServer(socket => {
      conns.push(socket);
      // The agent may hang up while an answer is on its way (the test ends); that write's EPIPE is the peer gone, not a
      // fault of the agent, and must not reach the run as an uncaught error.
      socket.on("error", () => {});
      let buf = "";
      socket.on("data", chunk => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: { itemId?: string } };
          if (typeof msg.id === "number") {
            let result: unknown = {};
            if (msg.method === "initialize") result = { protocolVersion: "1.3.0", server: { name: "probe", version: "9.9.9-test" } };
            else if (msg.method === "session.list") result = { sessions: [] };
            else if (msg.method === "session.item") result = { item: items.get(msg.params?.itemId ?? "") };
            if (socket.writable) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
          }
          nl = buf.indexOf("\n");
        }
      });
    });
    const fleet = await startFakeFleet();
    fleet.script.autoAck = true;
    if (fleet.script.welcome && typeof fleet.script.welcome === "object") Object.assign(fleet.script.welcome, { caps: ["parts", "sessions"] });
    stops.push(async () => {
      for (const c of conns) c.destroy();
      server.close();
      await fleet.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(sock.slice(0, sock.lastIndexOf("/")), { recursive: true, force: true });
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(sock, () => resolve()); });
    await joinedConfig(home, fleet, `s${randomBytes(3).toString("hex")}`);
    const running = await runAgent(loadConfig(home), { healthMs: 100, pollMs: 100 });
    stops.push(() => running.agent.stop());
    await fleet.waitFor(m => m.t === "ev.health");

    const read = async (itemId: string) => {
      const id = `r-${itemId.slice(0, 12)}`;
      const from = fleet.received.length;
      fleet.send({ t: "req", id, op: "session.item", args: { as: AS, sessionId: "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", itemId }, timeoutMs: 8000 });
      const end = Date.now() + 4_000;
      while (Date.now() < end) {
        const msgs = fleet.received.slice(from).map(r => r.msg);
        const direct = msgs.find(m => m.t === "res" && m.id === id);
        if (direct) return direct;
        const whole = reassemble(msgs, id);
        if (whole) return whole;
        await new Promise(r => setTimeout(r, 20));
      }
      return null;
    };

    const use = await read(TOOL_USE.itemId);
    expect(use?.ok, JSON.stringify({ ok: use?.ok, error: use?.error, t: use?.t })).toBe(true);
    expect((use?.result as { item?: unknown } | undefined)?.item).toEqual(TOOL_USE);
    const result = await read(TOOL_RESULT.itemId);
    expect((result?.result as { item?: unknown } | undefined)?.item).toEqual(TOOL_RESULT);
  });
});
