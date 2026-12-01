// The effect of a session lane command with its create-in-doubt kept in memory, for the tests of SessionCommands alone (the
// pipeline keeps it in the command store). Synthetic data only.
import { cockpitKey, commandFingerprint, type CommandOutcome, type Placed, type PlacedState, type SessionCommands } from "../../src/application/session-commands.ts";

/** A create in doubt, kept in memory for one key. */
export function memoryPlaced(): PlacedState {
  let kept: Placed | undefined;
  return { get: () => kept, set: placed => { kept = placed; }, clear: () => { kept = undefined; } };
}

/** `commands.execute` under the cockpit's key for `idempotencyKey`, with `placed` (one per key, kept across calls by the caller). */
export function carryOut(commands: SessionCommands, body: Record<string, unknown>, idempotencyKey: string | null, placed: PlacedState = memoryPlaced()): Promise<CommandOutcome> {
  return commands.execute(body, cockpitKey(idempotencyKey), commandFingerprint(body), placed);
}
