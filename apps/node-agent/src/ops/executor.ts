// Every op the fleet asks of this node (spec §5.3), through one place that applies the rules they share:
// - the op must be known (`unknown_op`) and allowed by the node's policy (`denied`), its arguments must fit
//   (`bad_args`, args.ts: OP_ARGS first, as the fleet checked them), a keyed op (KEYED_OPS) must carry a key, and any
//   other op must carry none (`bad_args`, as at the fleet);
// - reads run at once and never wait for side effects;
// - side effects run one at a time per queue key (pane, lane, upload, repository), in arrival order, under a deadline
//   that starts when the request arrives (deadline.ts); when it passes before the side effect starts, the answer is
//   `timeout`, not executed;
// - keyed side effects use two-phase done keys (done-keys.ts): looked up first inside the queue (so a duplicate waits
//   for the original and gets its outcome), `started` before the side effect, `done` after it, released on any
//   refusal that says `executed: "no"`, kept `started` when the outcome is unknown. The key's hash covers only what
//   decides the effect (done-keys.ts, EFFECT_FIELDS); a repeat whose hash differs is `uncertain`: that key's op may
//   have run. A store that fails before `started` is committed answers internal with executed "no": nothing ran.
// - a repeat of a key still `started` is `uncertain`, unless the op can say what became of the first try (`settle`,
//   session.create's since hub relay round 07): it acted (its outcome is the repeat's, and `done` once it is ok), it
//   never did (the key is released and the repeat runs the op), or it cannot tell (uncertain).
// Each op's own module calls `ctx.ready()` immediately before its side effect: the deadline's last check.
// `afterStarted` runs right after a keyed op's `started` is committed (the test hook dropAfterStarted cuts the connection
// there); when it answers true, the op runs on and its reply says `discarded`, for agent.ts never to send.
// `afterEffect` runs right after a keyed op acted, before its `done` is written (the test hook killAfterEffect kills the
// agent there: a typing whose key stays `started`, fleet clients Task 16's drill).
import { ERROR_EXECUTED, KEYED_OPS, type ErrorCode, type OpArgs, type OpError, type OpName, type OpResult } from "@morndo/protocol";
import { Flight } from "@morndo/service-kit";
import { isOpName } from "../config.ts";
import type { Logger } from "../log.ts";
import { CHECK, validKey } from "./args.ts";
import { startDeadline, type Deadline } from "./deadline.ts";
import { argsHash, type DoneKeys, type Prior } from "./done-keys.ts";
import { SerialQueue } from "./serial-queue.ts";

export type Failure = { ok: false; error: OpError };
export type Outcome<O extends OpName> = { ok: true; result: OpResult[O] } | Failure;
// `key`: the op's done key, for a keyed op. lane.start makes its first prompt's delivery id from it (promptId,
// RECONCILIATION.md ruling 7), and lane.stop types /exit under `<key>:exit` (fleet clients spec §5).
export type EffectContext = { ready(): OpError | null; remainingMs(): number; key?: string };
// A read that asks something else on the machine (the session daemon) waits inside its op's deadline.
export type ReadContext = { remainingMs(): number };
export type ReadOp<O extends OpName> = { kind: "read"; run(args: OpArgs[O], ctx?: ReadContext): Promise<Outcome<O>> };
// What became of a first try whose outcome was in doubt: it acted, with this outcome, or it never did.
export type Settled<O extends OpName> = { state: "made"; outcome: Outcome<O> } | { state: "none" };
export type EffectOp<O extends OpName> = {
  kind: "effect"; queue(args: OpArgs[O]): string; run(args: OpArgs[O], ctx: EffectContext): Promise<Outcome<O>>;
  /** A repeat of a key whose first try is in doubt: what became of it, or null when that is not known. */
  settle?(args: OpArgs[O], key: string): Promise<Settled<O> | null>;
};
export type OpTable = { [O in OpName]?: ReadOp<O> | EffectOp<O> };
export type Request = { id: string; op: string; args: unknown; timeoutMs: number; key?: string };
export type Reply = { id: string; invVersion: number; discarded?: true } & ({ ok: true; result: unknown } | { ok: false; error: OpError });

export const fail = (code: ErrorCode, message: string): Failure => ({ ok: false, error: { code, executed: ERROR_EXECUTED[code], message } });
export const ok = <O extends OpName>(result: OpResult[O]): Outcome<O> => ({ ok: true, result });
export const read = <O extends OpName>(run: (args: OpArgs[O], ctx?: ReadContext) => Promise<Outcome<O>>): ReadOp<O> => ({ kind: "read", run });
export const effect = <O extends OpName>(
  queue: (args: OpArgs[O]) => string, run: (args: OpArgs[O], ctx: EffectContext) => Promise<Outcome<O>>,
  settle?: (args: OpArgs[O], key: string, startedAt?: number) => Promise<Settled<O> | null>,
): EffectOp<O> => ({ kind: "effect", queue, run, ...(settle ? { settle } : {}) });

// These reduce what a caller can do. A hold still lets them through.
const ALLOWED_WHILE_HELD = new Set<OpName>(["connections.revoke", "connections.narrow", "lane.stop", "job.cancel", "delivery.cancel"]);

type AnyOutcome = { ok: true; result: unknown } | Failure;
type Answered = AnyOutcome & { discarded?: true };
type AnySettled = { state: "made"; outcome: AnyOutcome } | { state: "none" };
type AnyOp = { kind: "read"; run(args: unknown, ctx?: ReadContext): Promise<AnyOutcome> }
  | { kind: "effect"; queue(args: unknown): string; run(args: unknown, ctx: EffectContext): Promise<AnyOutcome>; settle?(args: unknown, key: string, startedAt?: number): Promise<AnySettled | null> };

export type ExecutorDeps = {
  ops: OpTable;
  allowed: ReadonlySet<OpName>;
  doneKeys: DoneKeys;
  invVersion: () => number;
  log: Logger;
  now?: () => number;
  afterStarted?: (key: string) => boolean;
  held?: () => boolean;
  flight?: Flight;
  afterEffect?: (key: string) => void;
};

// A replay answers with what was stored. session.action is a read, so nothing is stored for it: a retry runs it
// again and the answer still holds `input`.
export function storedOutcome(_op: OpName, result: unknown): unknown {
  return result;
}

export class OpExecutor {
  #d: ExecutorDeps;
  #queue = new SerialQueue();

  constructor(d: ExecutorDeps) { this.#d = d; }

  async handle(req: Request): Promise<Reply> {
    const deadline = startDeadline(req.timeoutMs, this.#d.now);
    let out: Answered;
    try { out = await this.#outcome(req, deadline); }
    catch (e) {
      this.#d.log.error(`op ${isOpName(req.op) ? req.op : "?"} failed`, e);
      out = fail("internal", "the node failed while running the op");
    }
    return { id: req.id, invVersion: this.#d.invVersion(), ...out };
  }

  async #outcome(req: Request, deadline: Deadline): Promise<Answered> {
    if (!isOpName(req.op)) return fail("unknown_op", `this node has no op ${JSON.stringify(String(req.op).slice(0, 40))}`);
    const op = req.op;
    if (!this.#d.allowed.has(op)) return fail("denied", `this node's policy does not allow ${op}`);
    const entry = this.#d.ops[op] as AnyOp | undefined;
    if (!entry) return fail("unknown_op", `this node has no ${op}`);
    const args = (CHECK[op] as (a: unknown) => unknown)(req.args);
    if (args === null) return fail("bad_args", `arguments that don't fit ${op}`);
    const keyed = KEYED_OPS.has(op);
    if (keyed && !validKey(req.key)) return fail("bad_args", `${op} needs a key`);
    // session.item and session.action are reads. A key on either is ignored, so a caller that always sends a key still gets the answer.
    if (!keyed && req.key !== undefined && op !== "session.item" && op !== "session.action") return fail("bad_args", `${op} takes no key`);
    if (entry.kind === "read") return entry.run(args, deadline);
    return this.#effect(op, entry, args, keyed ? req.key : undefined, deadline);
  }

  #effect(op: OpName, entry: Extract<AnyOp, { kind: "effect" }>, args: unknown, key: string | undefined, deadline: Deadline): Promise<Answered> {
    const keys = this.#d.doneKeys;
    const hash = key === undefined ? "" : argsHash(op, args);
    return this.#queue.run(entry.queue(args), async () => {
      let inDoubt = false;
      let prior: Prior | undefined;
      if (key !== undefined) {
        try { prior = keys.lookup(key, hash); }
        catch (e) { return this.#keysFailed(op, e); }
        // ADR-0039: signin.start's record keeps no result (no sign-in link on disk), so a replay asks the runner again, unkeyed.
        if (prior.state === "done" && op === "signin.start") key = undefined;
        else if (prior.state === "done") return { ok: true, result: prior.outcome };
        if (prior.state === "started" && !entry.settle) return fail("uncertain", "an earlier attempt with this key started, and its outcome is not known");
        if (prior.state === "mismatch") return fail("uncertain", "this key was used with other arguments: its op may have run");
        inDoubt = prior.state === "started";
      }
      if (this.#d.held?.() && !ALLOWED_WHILE_HELD.has(op)) return fail("updating", "this node is not taking new work while it updates");
      if (deadline.expired()) return fail("timeout", "the deadline passed before the op could start");
      // In flight from here, in the same tick as the hold check above: the sync below is off the loop (T-532), and a
      // stop or an updater's safe point must count the op while it waits on the disk, not only once it acts.
      const end = (this.#d.flight ?? new Flight()).begin({ kind: op, id: key ?? op });
      try {
        if (key !== undefined && inDoubt) {
          // The first try's outcome is in doubt: the op says what became of it, when it can.
          let settled: AnySettled | null;
          try { settled = await entry.settle?.(args, key, prior?.state === "started" ? keys.startedAt(key) ?? undefined : undefined) ?? null; }
          catch (e) { this.#d.log.error(`op ${op}: an earlier attempt could not be settled`, e); settled = null; }
          if (settled === null) return fail("uncertain", "an earlier attempt with this key started, and its outcome is not known");
          if (settled.state === "made") {
            if (settled.outcome.ok) keys.finish(key, storedOutcome(op, settled.outcome.result));
            return settled.outcome;
          }
          keys.release(key);                                // it never acted: as if the key never came
        }
        if (key !== undefined) {
          let started: boolean;
          try { started = await keys.start(key, hash); }   // durable before the side effect
          catch (e) { return this.#keysFailed(op, e); }
          if (!started) return fail("uncertain", "an attempt with this key is already recorded");
        }
        const discarded = key !== undefined && this.#d.afterStarted?.(key) === true;
        const ctx: EffectContext = {
          ready: () => (deadline.expired() ? fail("timeout", "the deadline passed before the side effect").error : null),
          remainingMs: () => deadline.remainingMs(),
          ...(key !== undefined ? { key } : {}),
        };
        let out: AnyOutcome;
        try { out = await entry.run(args, ctx); }
        catch (e) {
          this.#d.log.error(`op ${op} failed while acting`, e);
          out = fail("internal", "the node failed while running the op; it may have acted");    // "maybe": the key stays started
        }
        if (key !== undefined && out.ok) this.#d.afterEffect?.(key);
        if (key !== undefined) {
          if (out.ok) keys.finish(key, op === "signin.start" ? null : storedOutcome(op, out.result));
          else if (out.error.executed === "no") keys.release(key);
        }
        return discarded ? { ...out, discarded } : out;
      } finally { end(); }
    });
  }

  // The done-keys store failed before `started` was committed (a full disk, an I/O error): the side effect never began,
  // so the answer is internal with executed "no", and the caller may release the send instead of holding it in doubt.
  #keysFailed(op: OpName, e: unknown): Failure {
    this.#d.log.error(`op ${op}: the done keys could not be read or written; nothing was run`, e);
    return { ok: false, error: { code: "internal", executed: "no", message: "the node could not record the op's key (a full disk?); nothing was run" } };
  }
}
