import { createConnection } from "node:net";
import type { ErrorObject, EventEnvelope, Request, Response, ResyncNotice } from "@morndo/session-api";

const MAX_MESSAGE = 16 * 1024 * 1024;

export const NO_HOST: ErrorObject = { code: -32051, message: "No session host is connected." };

export type SessionNotice =
  | { method: "session.event"; params: EventEnvelope }
  | { method: "session.resync"; params: ResyncNotice };

export function rpcError(id: Response["id"], error: ErrorObject): Response {
  return { jsonrpc: "2.0", id: id ?? null, error };
}

/** One newline-delimited JSON-RPC connection with its own request IDs. */
export class SessionRpc {
  private readonly socket;
  private readonly maxPending: number;
  private readonly pending = new Map<number, (reply: Response) => void>();
  private serial = 0;
  private buffer = "";

  constructor(path: string, onNotice: (notice: SessionNotice, line: string) => void, maxPending = Infinity) {
    this.maxPending = maxPending;
    this.socket = createConnection(path);
    this.socket.setEncoding("utf8");
    this.socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let end: number;
      while ((end = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (line.length > MAX_MESSAGE) { this.close(); return; }
        let frame: Response & Partial<SessionNotice>;
        try { frame = JSON.parse(line) as typeof frame; } catch { this.close(); return; }
        if (!frame || frame.jsonrpc !== "2.0") { this.close(); return; }
        if (typeof frame.id === "number") this.pending.get(frame.id)?.(frame);
        else if (frame.method === "session.event" || frame.method === "session.resync") {
          if (typeof frame.params?.sessionId === "string") onNotice(frame as SessionNotice, line);
        }
      }
      if (this.buffer.length > MAX_MESSAGE) this.close();
    });
    this.socket.on("error", () => this.close());
    this.socket.on("close", () => this.close());
  }

  get closed(): boolean {
    return this.socket.destroyed;
  }

  /** Reply callbacks run in wire order, including before subsequent notices in the same socket chunk. */
  call(method: string, params: NonNullable<Request["params"]>, reply: (frame: Response) => void): void {
    if (this.closed) { reply(rpcError(null, NO_HOST)); return; }
    if (this.pending.size >= this.maxPending) {
      reply(rpcError(null, { code: -32603, message: "Too many outstanding session calls." }));
      return;
    }
    const id = ++this.serial;
    const timer = setTimeout(() => this.close(), method === "initialize" ? 3000 : 32_000);
    this.pending.set(id, frame => {
      this.pending.delete(id);
      clearTimeout(timer);
      reply(frame);
    });
    const request = { jsonrpc: "2.0", id, method, params } satisfies Request;
    this.socket.write(JSON.stringify(request) + "\n");
  }

  async request<T>(method: string, params: NonNullable<Request["params"]>): Promise<T> {
    const reply = await new Promise<Response>(resolve => this.call(method, params, resolve));
    if (reply.error) throw new Error(reply.error.message);
    return reply.result as T;
  }

  close(): void {
    this.socket.destroy();
    for (const reply of this.pending.values()) reply(rpcError(null, NO_HOST));
  }
}
