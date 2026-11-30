// The updater's talk with the session daemon (S25, S30): retiring the runtime stops every running session and passes
// over the ones that already ended (the daemon lists them, and refuses to stop one with -32003); the count of sessions
// that would end is of the running ones only. A fake daemon on a socket; made-up ids.
import { rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { listSessions, stopSessions } from "../src/adapters/session-client.ts";

type Row = { sessionId: string; state: string };
let closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); closers = []; });
let n = 0;

function daemon(rows: Row[]): Promise<{ socket: string; stopped: string[] }> {
  const socket = `/tmp/m06c-${process.pid}-${(n += 1)}.sock`;
  rmSync(socket, { force: true });
  const stopped: string[] = [];
  const server: Server = createServer(conn => {
    let buf = "";
    conn.on("data", chunk => {
      buf += String(chunk);
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const msg = JSON.parse(buf.slice(0, nl)) as { id: number; method: string; params?: { sessionId?: string } };
        buf = buf.slice(nl + 1);
        let reply: Record<string, unknown>;
        if (msg.method === "session.list") reply = { result: { sessions: rows } };
        else if (msg.method === "session.stop") {
          const row = rows.find(r => r.sessionId === msg.params?.sessionId);
          stopped.push(msg.params?.sessionId ?? "");
          reply = row?.state === "exited" ? { error: { code: -32003, message: "the session has ended" } } : { result: {} };
        } else reply = { result: { protocolVersion: "1.0", server: { name: "morndo-sessiond", version: "0.1.0" }, engines: ["claude"] } };
        conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...reply })}\n`);
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      closers.push(() => new Promise(done => { server.close(() => { rmSync(socket, { force: true }); done(); }); }));
      resolve({ socket, stopped });
    });
  });
}

describe("retiring the session runtime", () => {
  it("stops every running session and passes over the exited ones, in whatever order they are listed", async () => {
    const d = await daemon([
      { sessionId: "old-gone", state: "exited" },
      { sessionId: "run-a", state: "running" },
      { sessionId: "never-started", state: "failed" },
      { sessionId: "run-b", state: "idle" },
    ]);
    const talk = await stopSessions(d.socket, 5_000);
    expect(talk).toEqual({ answered: true, ids: ["run-a", "run-b"] });
    expect(d.stopped).toEqual(["run-a", "run-b"]);
  });
  it("counts only the running sessions", async () => {
    const d = await daemon([{ sessionId: "old-gone", state: "exited" }, { sessionId: "run-a", state: "waiting" }]);
    expect(await listSessions(d.socket, 5_000)).toEqual({ answered: true, ids: ["run-a"] });
  });
});
