import { createConnection } from "node:net";
import type { ErrorObject, EventEnvelope, Request, Response, ResyncNotice } from "@morndo/session-api";

// sessiond caps requests at MAX_LINE and can emit any one line that fits its outgoing QUEUE_LIMIT.
export const SESSION_REQUEST_LIMIT = 16 * 1024 * 1024;
export const SESSION_OUTPUT_LIMIT = 32 * 1024 * 1024;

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
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private stopped = false;
  private connected = false;
  private readonly onDisconnect: (() => void) | undefined;

  constructor(path: string, onNotice: (notice: SessionNotice, line: string) => void,
    { maxPending = Infinity, onDisconnect }: { maxPending?: number; onDisconnect?: () => void } = {}) {
    this.maxPending = maxPending;
    this.onDisconnect = onDisconnect;
    this.socket = createConnection(path);
    this.socket.once("connect", () => { this.connected = true; });
    this.socket.on("data", (chunk: Buffer) => {
      let start = 0;
      while (start < chunk.length && !this.stopped) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        this.bytes += part.length;
        if (this.bytes > SESSION_OUTPUT_LIMIT) { this.disconnect(); return; }
        this.chunks.push(part);
        if (end < 0) return;

        const line = Buffer.concat(this.chunks, this.bytes).toString("utf8");
        this.chunks.length = 0;
        this.bytes = 0;
        start = end + 1;
        let frame: Response & Partial<SessionNotice>;
        try { frame = JSON.parse(line) as typeof frame; } catch { this.disconnect(); return; }
        if (!frame || frame.jsonrpc !== "2.0") { this.disconnect(); return; }
        if (typeof frame.id === "number") this.pending.get(frame.id)?.(frame);
        else if (frame.method === "session.event" || frame.method === "session.resync") {
          if (typeof frame.params?.sessionId === "string") onNotice(frame as SessionNotice, line);
        }
      }
    });
    this.socket.on("error", () => this.disconnect());
    this.socket.on("close", () => this.disconnect());
  }

  get closed(): boolean {
    return this.stopped || this.socket.destroyed;
  }

  /** Reply callbacks run in wire order, including before subsequent notices in the same socket chunk. */
  call(method: string, params: NonNullable<Request["params"]>, reply: (frame: Response) => void): void {
    if (this.closed) { reply(rpcError(null, NO_HOST)); return; }
    if (this.pending.size >= this.maxPending) {
      reply(rpcError(null, { code: -32603, message: "Too many outstanding session calls." }));
      return;
    }
    const id = ++this.serial;
    const request = { jsonrpc: "2.0", id, method, params } satisfies Request;
    const line = JSON.stringify(request) + "\n";
    if (Buffer.byteLength(line) > SESSION_REQUEST_LIMIT) {
      reply(rpcError(null, { code: -32600, message: "The session request is too large." }));
      return;
    }
    const complete = (frame: Response) => {
      this.pending.delete(id);
      clearTimeout(timer);
      reply(frame);
    };
    const timer = setTimeout(() => complete(rpcError(id, { code: -32603, message: "The session call timed out." })),
      method === "initialize" ? 3000 : 32_000);
    this.pending.set(id, complete);
    this.socket.write(line);
  }

  /** A revoked subscription needs no reply or slot in the pending-call limit. */
  unsubscribe(sessionId: string): void {
    if (this.closed) return;
    this.socket.write(JSON.stringify({ jsonrpc: "2.0", method: "session.unsubscribe", params: { sessionId } }) + "\n");
  }

  async request<T>(method: string, params: NonNullable<Request["params"]>): Promise<T> {
    const reply = await new Promise<Response>(resolve => this.call(method, params, resolve));
    if (reply.error) throw new Error(reply.error.message);
    return reply.result as T;
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.socket.destroy();
    this.chunks.length = 0;
    for (const reply of this.pending.values()) reply(rpcError(null, NO_HOST));
  }

  private disconnect(): void {
    if (this.stopped) return;
    if (this.connected) this.onDisconnect?.();
    this.close();
  }
}
