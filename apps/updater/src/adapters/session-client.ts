// The updater's talk with the session daemon: one JSON-RPC connection on the runtime's socket, closed
// afterwards. A missing socket, a late answer or anything that is not the daemon's own reply is "did not
// answer" — the caller says so, and does not guess that no session is running.
import { createConnection } from "node:net";

export type SessionTalk = { answered: false } | { answered: true; ids: string[] };

const REASON = "the update is removing the session runtime";

/** The running sessions the daemon reports (not the ended ones). Does not stop any. */
export function listSessions(socketPath: string, timeoutMs: number): Promise<SessionTalk> {
  return talk(socketPath, timeoutMs, false);
}

/** Asks the daemon to stop every session, each one's history saying why, within the one bound. */
export function stopSessions(socketPath: string, timeoutMs: number): Promise<SessionTalk> {
  return talk(socketPath, timeoutMs, true);
}

function talk(socketPath: string, timeoutMs: number, stop: boolean): Promise<SessionTalk> {
  return new Promise(resolve => {
    let settled = false;
    let buffer = "";
    const waiters: Array<(line: string) => void> = [];
    const socket = createConnection(socketPath);
    const finish = (answer: SessionTalk): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => finish({ answered: false }), timeoutMs);
    const take = (): Promise<string> => new Promise(ok => {
      const nl = buffer.indexOf("\n");
      if (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        ok(line);
        return;
      }
      waiters.push(ok);
    });
    socket.on("error", () => finish({ answered: false }));
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      while (waiters.length > 0) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const waiter = waiters.shift();
        if (waiter !== undefined) waiter(line);
      }
    });
    socket.on("connect", () => {
      void (async () => {
        try {
          let id = 1;
          const call = async (method: string, params: unknown): Promise<unknown> => {
            const mine = id++;
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: mine, method, params })}\n`);
            const line = await take();
            const message = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
            if (message.id !== mine || message.error !== undefined) throw new Error("no answer");
            return message.result;
          };
          const hello = await call("initialize", {
            protocolVersion: "1.0", client: { name: "morndo-update", version: "1" },
          }) as { server?: { name?: unknown } };
          if (hello.server?.name !== "morndo-sessiond") { finish({ answered: false }); return; }
          // The list holds the sessions that ended too (the daemon keeps their record, and refuses to stop one). Only
          // a running one would end with the runtime: the others are passed over.
          const listed = await call("session.list", {}) as { sessions?: { sessionId?: unknown; state?: unknown }[] };
          const ids = (listed.sessions ?? [])
            .filter(row => row.state !== "exited" && row.state !== "failed")
            .map(row => row.sessionId)
            .filter((value): value is string => typeof value === "string");
          if (stop) {
            for (const sessionId of ids) await call("session.stop", { sessionId, reason: REASON });
          }
          finish({ answered: true, ids });
        } catch {
          finish({ answered: false });
        }
      })();
    });
  });
}
