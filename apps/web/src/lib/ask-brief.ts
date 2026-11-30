// Asking the asker to restate a decision as a brief (ADR-0023): one wording and one error voice for the desktop
// modal and the phone sheet. The surface that calls it brings its own passkey gate (`verify`, null when it has
// nothing to say) and its own queue. A session ask is not restated this way: the lane already shows the ask, and a
// message sent while that ask is open cannot arrive until it is answered. Opening a relay for it also waits forever
// when the relay never comes live.
import { isSessionLaneId } from "@morndo/protocol";
import { explain } from "./api.ts";
import type { AskOutcome } from "./desktop/answer-session.ts";
import type { DecisionItem } from "./desktop/decisions.ts";

// Who the restate goes to, in the shape both surfaces hold: the roster on the panel, the chat list on the phone.
export type AskWorker = { id: string; name: string; waitingOn?: string | null };

export async function askForBrief(
  d: DecisionItem,
  workers: readonly AskWorker[],
  queue: (c: { worker: string; workerName: string; text: string; seen: string }) => Promise<void>,
  verify: () => Promise<string | null>,
): Promise<AskOutcome> {
  const worker = d.asker.workerId;
  if (!worker) return { ok: false, error: "This decision has no one to ask." };
  if (isSessionLaneId(worker)) return { ok: false, error: "Open the lane to read this ask." };
  const refused = await verify();
  if (refused !== null) return { ok: false, error: refused };
  const text = `Please restate ${d.id} as a decision brief: morndo-decide template`;
  const w = workers.find(x => x.id === worker);
  // The command is written for the question that pane is on now, or the hub refuses it as stale (S6).
  try {
    await queue({ worker, workerName: w?.name ?? d.asker.name, text, seen: w?.waitingOn ?? "none" });
  } catch (e) {
    return { ok: false, error: explain(e) };
  }
  return { ok: true };
}
