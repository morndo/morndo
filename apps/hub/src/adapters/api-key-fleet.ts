// The hub's ask to one node for an API key (ADR-0052). The sealed transfer is the op's arguments and the principal's
// header names its id. Nothing here is logged, and no fleet key is sent, so a record of the call cannot hold the seal.
import type { FleetClient } from "@morndo/fleet-client";
import type { PrincipalAsk } from "@morndo/protocol";
import type { ApiKeyFleet } from "../application/api-keys.ts";

const OFFLINE = { ok: false as const, error: { code: "node_offline", executed: "no" as const, message: "fleet unreachable" } };

export function apiKeyFleet(client: FleetClient, sign: (ask: PrincipalAsk) => string): ApiKeyFleet {
  return {
    async transport(node, introduction) {
      try {
        const answer = await client.op({ node }, "keys.transport", introduction, { principal: sign({ op: "keys.transport", node }) });
        return answer.ok ? { ok: true, result: answer.result } : { ok: false, error: answer.error };
      } catch {
        return OFFLINE;
      }
    },
    async accept(node, transfer) {
      try {
        const answer = await client.op({ node }, "keys.accept", transfer, {
          principal: sign({ op: "keys.accept", node, transfer: transfer.id }),
        });
        return answer.ok ? { ok: true, result: answer.result } : { ok: false, error: answer.error };
      } catch {
        return OFFLINE;
      }
    },
  };
}
