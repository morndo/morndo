import { check } from "@morndo/relay";

export class Refused extends Error {
  readonly status: number | undefined;

  constructor(status?: number) {
    super();
    this.status = status;
  }
}

export async function boundedBody(response: Response, max: number) {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const bytes = new Uint8Array(max);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      check(length + value.length <= max);
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function jsonPost(base: string, key: string, max: number) {
  return async (path: string, body: object, signal?: AbortSignal, headers?: Record<string, string>): Promise<unknown> => {
    const timeout = AbortSignal.timeout(3000);
    const response = await fetch(new URL(path, base), {
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json", ...headers },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: JSON.stringify(body),
    }).catch(() => undefined);
    if (!response) return undefined;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      // A proxy answers for a peer that is restarting.
      if (response.status >= 500) return undefined;
      throw new Refused(response.status);
    }
    const bytes = await boundedBody(response, max).catch((error: unknown) => {
      // The peer can commit a submission before its HTTP body is lost.
      if (error instanceof TypeError || timeout.aborted || signal?.aborted) return undefined;
      throw error;
    });
    if (!bytes) return undefined;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  };
}

export function connections(settings: { hub: string; hubToken: string; relay: string; relayKey: string }) {
  const hub = jsonPost(settings.hub, settings.hubToken, 16 * 1024);
  const relay = jsonPost(settings.relay, settings.relayKey, 32 * 1024);
  return {
    hub: (op: string, args: object, signal?: AbortSignal) => hub("/api/agent/relay/" + op, args, signal),
    relay: async (name: string, args: object) => {
      const version = "2026-07-28";
      const rpc = await relay("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name, arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientInfo": { name: "morndo-relay-asker", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }, undefined, {
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": version,
        "mcp-method": "tools/call",
        "mcp-name": name,
      });
      check(rpc && typeof rpc === "object" && "id" in rpc && rpc.id === 1 && "result" in rpc);
      const result = rpc.result;
      check(result && typeof result === "object");
      if ("isError" in result && result.isError) throw new Refused();
      check("structuredContent" in result);
      return result.structuredContent;
    },
  };
}
