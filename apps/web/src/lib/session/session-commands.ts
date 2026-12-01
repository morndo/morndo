import { retryAfterMs } from "../api.ts";
import { stepUp } from "../stepup.ts";
import { record } from "./relay-wire.ts";
import type { SessionRelay } from "./relay.ts";

export function sendToSession(relay: Pick<SessionRelay, "call">, sessionId: string, text: string) {
  return relay.call("session.send", { sessionId, text });
}

export function interruptSession(relay: Pick<SessionRelay, "call">, sessionId: string) {
  return relay.call("session.interrupt", { sessionId });
}

type LifeAction = "stop" | "restart";

class CockpitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// A hub that is updating answers a write 503 `unavailable` and Retry-After (hub RL9): nothing ran, so the same command is
// sent again with the same key after the wait the hub asked for, at most five seconds each and a minute in all.
const UNAVAILABLE_WAIT_CEILING_MS = 5_000;
const UNAVAILABLE_BUDGET_MS = 60_000;

export async function changeSessionLife(laneId: string, act: LifeAction, key: string, request = fetch): Promise<void> {
  const started = Date.now();
  for (;;) {
    const res = await request("/api/cockpit/actions", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ type: "lane.act", laneId, act }),
    });
    const body: unknown = await res.json().catch(() => null);
    if (res.ok && record(body) && body.ok === true) return;
    const code = record(body) && typeof body.code === "string" ? body.code : `http_${res.status}`;
    if (res.status === 503 && code === "unavailable") {
      const wait = Math.min(retryAfterMs(res.headers.get("Retry-After")) ?? 1000, UNAVAILABLE_WAIT_CEILING_MS);
      if (Date.now() - started + wait <= UNAVAILABLE_BUDGET_MS) {
        await new Promise(resolve => setTimeout(resolve, wait));
        continue;
      }
    }
    const detail = record(body) && typeof body.detail === "string" ? body.detail : "The hub did not confirm the command.";
    throw new CockpitError(code, detail);
  }
}

export async function withSessionStepUp<T>(run: () => Promise<T>, verify = stepUp): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!record(error) || error.uncertain === true) throw error;
    const refused = error.code === "step_up_required"
      || (error.code === -32052 && record(error.data) && error.data.code === "step_up_required");
    if (!refused) throw error;
    await verify();
    return run();
  }
}
