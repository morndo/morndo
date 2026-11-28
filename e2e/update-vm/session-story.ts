// The session story's doors to the runtime (ship slice S8): one short connection per call to the daemon's socket,
// speaking the session protocol's JSON-RPC lines. scenario.ts uses them inside the throwaway machine; session-story.test.ts
// runs them against a real daemon and the scripted CLI, so the story's own code is proven before the story runs.
import { createConnection } from "node:net";

// What the updater's probe reads (S6): `initialize` on the socket, the version the daemon says.
export type Rpc = { result?: Record<string, any>; error?: { code?: number; message?: string } };   // eslint-disable-line @typescript-eslint/no-explicit-any
export function sessionsRpc(socketPath: string, method: string | null, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<{ init: Rpc | null; answer: Rpc | null }> {
  return new Promise(resolve => {
    let init: Rpc | null = null, settled = false, buffered = "";
    const socket = createConnection(socketPath);
    const done = (answer: Rpc | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ init, answer });
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.on("error", () => done(null));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1.0", client: { name: "e2e", version: "1" } } })}\n`);
      if (method !== null) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method, params })}\n`);
    });
    socket.on("data", chunk => {
      buffered += chunk.toString("utf8");
      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        try {
          const message = JSON.parse(line) as Rpc & { id?: number };
          if (message.id === 1) { init = message; if (method === null) done(message); }
          else if (message.id === 2) done(message);
        } catch { /* not a line of ours */ }
      }
    });
  });
}

export async function sessionsVersion(socketPath: string): Promise<string | null> {
  const { init } = await sessionsRpc(socketPath, null, {}, 3000);
  const server = init?.result?.server as { name?: unknown; version?: unknown } | undefined;
  return server?.name === "morndo-sessiond" && typeof server.version === "string" ? server.version : null;
}


const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

type SessionFacts = { state: string; pid: number | null; lastSeq: number };
export async function sessionFacts(socketPath: string, sid: string): Promise<SessionFacts | null> {
  const { answer } = await sessionsRpc(socketPath, "session.get", { sessionId: sid });
  const info = answer?.result?.session as { state?: unknown; pid?: unknown; lastSeq?: unknown } | undefined;
  if (info === undefined || typeof info.state !== "string" || typeof info.lastSeq !== "number") return null;
  return { state: info.state, pid: typeof info.pid === "number" ? info.pid : null, lastSeq: info.lastSeq };
}
export async function waitSession(socketPath: string, sid: string, state: string, timeoutMs: number): Promise<SessionFacts | null> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const facts = await sessionFacts(socketPath, sid);
    if (facts?.state === state || Date.now() >= end) return facts?.state === state ? facts : null;
    await sleep(500);
  }
}
// What a client that was subscribed from `fromSeq` sees while one message is sent and answered: the sequence numbers of
// the events it is given, and whether the conversation's history then holds the scripted CLI's echo of the message.
export async function sendAndWatch(socketPath: string, sid: string, text: string, fromSeq: number): Promise<{ seqs: number[]; answered: boolean }> {
  const seqs: number[] = [];
  const watcher = createConnection(socketPath);
  let buffered = "";
  watcher.on("error", () => { /* the story's checks say what is missing */ });
  watcher.on("data", chunk => {
    buffered += chunk.toString("utf8");
    for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      try {
        const m = JSON.parse(line) as { method?: string; params?: { seq?: unknown } };
        if (m.method === "session.event" && typeof m.params?.seq === "number") seqs.push(m.params.seq);
      } catch { /* not a line of ours */ }
    }
  });
  await new Promise<void>(resolve => watcher.once("connect", () => resolve()));
  watcher.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1.0", client: { name: "e2e-watch", version: "1" } } })}\n`);
  watcher.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.subscribe", params: { sessionId: sid, fromSeq } })}\n`);
  await sleep(500);
  const sent = await sessionsRpc(socketPath, "session.send", { sessionId: sid, text });
  const idle = sent.answer?.error === undefined ? await waitSession(socketPath, sid, "idle", 30_000) : null;
  await sleep(500);
  watcher.destroy();
  const history = await sessionsRpc(socketPath, "session.history", { sessionId: sid, limit: 20 });
  const answered = idle !== null && JSON.stringify(history.answer?.result ?? {}).includes(`echo: ${text}`);
  return { seqs, answered };
}
