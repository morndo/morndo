// A session daemon that answers whatever it is asked, and records the calls. The manager tests use it to see
// whether a create was refused before the daemon, and which arguments a create or a remove actually sent.
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionDaemon } from "../src/sessions/daemon.ts";

export type RpcCall = { method: string; params: Record<string, unknown> };

const dirs: string[] = [];
const stops: (() => Promise<void>)[] = [];
const saved = process.env.MORNDO_SESSIOND_SOCKET;

export function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mgr-")));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

export async function stopScripted(): Promise<void> {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.MORNDO_SESSIOND_SOCKET;
  else process.env.MORNDO_SESSIOND_SOCKET = saved;
}

function reply(socket: Socket, id: number, result: unknown): void {
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

// `protocol`: what the daemon answers initialize with (1.3.0 unless a test needs a later one).
export function scripted(replyFor?: (method: string, params: Record<string, unknown>) => unknown, o: { protocol?: string } = {}): Promise<{ path: string; calls: RpcCall[]; close(): Promise<void> }> {
  const dir = scratch();
  const path = join(dir, "sessiond.sock");
  const calls: RpcCall[] = [];
  const server = createServer(socket => {
    socket.on("error", () => {});
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      let nl = buf.indexOf(0x0a);
      while (nl >= 0) {
        const line = buf.subarray(0, nl).toString("utf8");
        buf = buf.subarray(nl + 1);
        nl = buf.indexOf(0x0a);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown };
        const params = msg.params && typeof msg.params === "object" ? msg.params as Record<string, unknown> : {};
        const id = typeof msg.id === "number" ? msg.id : null;
        if (id === null || typeof msg.method !== "string") continue;
        if (msg.method === "initialize") {
          reply(socket, id, { protocolVersion: o.protocol ?? "1.3.0", server: { version: "9.9.9" } });
          continue;
        }
        calls.push({ method: msg.method, params });
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "11111111-1111-4111-8111-111111111111";
        const custom = replyFor?.(msg.method, params);
        reply(socket, id, custom !== undefined ? custom : { ok: true, sessionId, snapshot: { session: { pendingActions: 0 } } });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve({
      path, calls, close: () => new Promise(r => server.close(() => r())),
    }));
  });
}

export function daemonAt(path: string, extra: { protected?: string[]; windows?: () => readonly string[]; home?: string; stateDir?: string; reads?: boolean } = {}): SessionDaemon {
  process.env.MORNDO_SESSIOND_SOCKET = path;
  const home = extra.home ?? scratch();
  const rest: { protected?: string[]; windows?: () => readonly string[]; reads?: boolean } = {};
  if (extra.protected) rest.protected = extra.protected;
  if (extra.windows) rest.windows = extra.windows;
  if (extra.reads !== undefined) rest.reads = extra.reads;
  const daemon = new SessionDaemon({
    node: "pc", home, stateDir: extra.stateDir ?? join(home, "state"), log: { warn() {} }, ...rest,
  });
  stops.push(async () => { daemon.stop(); });
  return daemon;
}
