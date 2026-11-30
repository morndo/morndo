// The hub's port onto the fleet's delivery queue (fleet-clients §4, §8, §9.1; ADR-0014), over @morndo/fleet-client.
// - A refusal (FleetOpFailed with executed "no") queued nothing: its code. One with executed "maybe" is in doubt.
// - A request that never reached the fleet (FleetUnavailable, reached false: no socket, refused) queued nothing either:
//   "node_offline", as the fleet's own refusal while a node is away reads (spec §10: "new ones are refused").
// - One the fleet took and never answered (FleetUnavailable reached, or an answer that isn't the client API's) may have
//   been queued: in doubt. The same id again (spec §4.1) answers what became of it.
// - A cancel of an id the fleet doesn't know (cancelDelivery's null, its 404; ruling 56) is `unknown`, nothing in doubt.
// - Events: the fleet's `delivery` messages, each the latest state of one delivery (spec §4.4); `onOpen` after every
//   (re)subscription, since one sent meanwhile isn't replayed.
import { createHash } from "node:crypto";
import { FleetMismatch, FleetOpFailed, FleetUnavailable, type FleetClient } from "@morndo/fleet-client";
import { ERROR_EXECUTED, LIMITS, parseSessionLaneId, type Delivery, type ErrorCode } from "@morndo/protocol";
import type { CancelAnswer, DeliverAnswer, Deliveries } from "../application/ports.ts";

const STATES = new Set<string>(["queued", "typed", "held", "delivered", "uncertain", "given_up"]);
// The fleet's op error codes a refused session.send can carry (packages/protocol ERROR_EXECUTED), as the port names them.
const REFUSAL_CODES = new Set<string>(Object.keys(ERROR_EXECUTED));
// A delivery's id is the client's own, namespaced ("hub:…"); as a session op's key it must fit the fleet's key rule
// (printable ASCII), so an id that does not is hashed into one that does.
const FLEET_KEY = /^[a-z]{1,16}:[\x21-\x7e]{1,239}$/;
const sessionKey = (id: string) => (FLEET_KEY.test(id) ? id : `hub:h${createHash("sha256").update(id).digest("hex").slice(0, 40)}`);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// A delivery's shape, as far as the hub reads it; anything else in an event is never guessed at.
export const isDelivery = (v: unknown): v is Delivery =>
  isRecord(v) && typeof v.id === "string" && typeof v.node === "string" && typeof v.state === "string" && STATES.has(v.state)
  && typeof v.queuedAt === "number" && typeof v.notAfter === "number";

// What a deliver's or a cancel's failure says: refused (nothing happened), or in doubt.
function failed(e: unknown): DeliverAnswer {
  if (e instanceof FleetOpFailed) return e.error.executed === "no" ? { ok: false, refused: e.error.code } : { ok: false, inDoubt: true };
  if (e instanceof FleetUnavailable) return e.reached ? { ok: false, inDoubt: true } : { ok: false, refused: "node_offline" };
  if (e instanceof FleetMismatch) return { ok: false, inDoubt: true };
  throw e;
}
const answered = (d: unknown): DeliverAnswer => (isDelivery(d) ? { ok: true, delivery: d } : { ok: false, inDoubt: true });

export function fleetDeliveries(client: FleetClient, now: () => number = Date.now): Deliveries {
  // Ids this port has delivered with session.send, and lane names that send was for, with when. A later put of such an
  // id is already delivered, until the id is older than the fleet keeps a delivery. While a name that was a session
  // is not a single claimant, nothing is pasted into a pane. An id whose last answer stored nothing is unstored.
  const sessionSent = new Map<string, number>();
  const sessionLanes = new Map<string, number>();
  const unstored = new Set<string>();
  // A session.send whose outcome is unknown may already be in the conversation the window resumes. It is not typed again.
  const sessionDoubt = new Set<string>();
  const fresh = (book: Map<string, number>, key: string): boolean => {
    const cutoff = now() - LIMITS.deliveryKeepMs;
    for (const [id, at] of book) if (at < cutoff) book.delete(id);
    return book.has(key);
  };
  return {
    unstored: (id) => unstored.has(id),
    routed: (id) => (fresh(sessionSent, id) ? "session" : null),
    async deliver(d) {
      unstored.delete(d.id);
      if (d.commentRoute?.target === "window-queue") return { ok: false, inDoubt: true };
      // A session lane is not a tmux window. The text goes to that session. A name the registry does not
      // have, or a lane whose worker id is a pane, stays on the delivery queue. A name more than one lane has, or that
      // the registry has in conflict, is refused lane_conflict, as the queue refuses it, and reaches no session
      // (round 07): its first row is not the lane meant.
      let workerId: string | null = null;
      let named: { name: string; node: string; workerId: string | null; conflict: boolean }[] = [];
      try {
        const lanes = await client.lanes().catch(() => client.lanes());
        named = lanes.filter(lane => lane.name === d.lane);
        if (named.length > 1 || named.some(lane => lane.conflict)) return { ok: false, refused: "lane_conflict" };
        workerId = named[0]?.workerId ?? null;
      } catch {
        if (d.commentRoute) { unstored.add(d.id); return { ok: false, inDoubt: true }; }
        workerId = null;
      }
      const session = workerId === null ? null : parseSessionLaneId(workerId);
      if (fresh(sessionSent, d.id)) {
        const at = now();
        return answered({
          id: d.id, node: session?.node ?? named[0]?.node ?? "held", target: { lane: d.lane },
          state: "delivered", queuedAt: at, notAfter: at,
        });
      }
      const heldOf = (client as { managerHeld?: (lane: string) => Promise<boolean> }).managerHeld;
      if (typeof heldOf === "function") {
        try {
          if (await heldOf.call(client, d.lane)) { unstored.add(d.id); return { ok: false, inDoubt: true }; }
        } catch (e) {
          if (!(e instanceof FleetMismatch)) return failed(e);
        }
      }
      if (d.commentRoute) {
        // A session send and a queued window delivery use separate idempotency stores. Keep retries on
        // the first transport, including across hub restarts and Manager moves.
        const target = session && workerId ? workerId : "window-queue";
        const previous = d.commentRoute.target;
        if (previous !== "unbound" && previous !== target) return { ok: false, inDoubt: true };
        if (previous === "unbound") d.commentRoute.bind(target);
        // Keep the Manager's lane name on the queue so a comment never follows a renamed pane. The fleet may see a
        // session claimant by the time this request arrives. After an ambiguous reply, the queue can only read its status.
        if (!session) {
          try { return answered(await client.deliver({ id: d.id, lane: d.lane, text: d.text, ...(d.ttlMs === undefined ? {} : { ttlMs: d.ttlMs }) })); }
          catch (e) {
            const result = failed(e);
            if (!result.ok && "refused" in result && previous === "unbound") d.commentRoute.release(target);
            return result;
          }
        }
      }
      if (session) {
        try {
          const value = await client.sessionOp({ node: session.node }, "session.send", {
            sessionId: session.sessionId, text: d.text,
          }, { personId: "owner", key: sessionKey(d.id) });
          // R8a: a send the node may have made (executed "maybe": a dropped daemon link, a lost answer) is in doubt,
          // never refused; the same id again answers what became of it. A session that is not running is the same:
          // the row stays sending and a repeat tries again after it is restarted. Only another "no" says nothing reached it.
          if (!isRecord(value) || value.ok !== true) {
            const error = isRecord(value) && isRecord(value.error) ? value.error : null;
            const detail = error !== null && isRecord(error.detail) ? error.detail : null;
            const notRunning = detail?.rpcCode === -32003;
            if (error?.executed === "no" && d.commentRoute?.target === "unbound" && workerId) d.commentRoute.release(workerId);
            if (notRunning) { unstored.add(d.id); return { ok: false, inDoubt: true }; }
            if (!error || error.executed !== "no") { sessionDoubt.add(d.id); return { ok: false, inDoubt: true }; }
            return { ok: false, refused: REFUSAL_CODES.has(String(error.code)) ? error.code as ErrorCode : "bad_args" };
          }
          const at = now();
          sessionSent.set(d.id, at);
          sessionLanes.set(d.lane, at);
          return answered({ id: d.id, node: session.node, target: { lane: d.lane }, state: "delivered", queuedAt: at, notAfter: at });
        } catch (e) {
          const result = failed(e);
          if (!result.ok && "refused" in result && d.commentRoute?.target === "unbound" && workerId) d.commentRoute.release(workerId);
          return result;
        }
      }
      // The name was a session and is not one claimant now (gone, or not a single pane). Hold the row. A single
      // pane is the window again: a new id is pasted, an id already delivered above is not.
      const singlePane = named.length === 1 && named[0]?.conflict !== true && workerId !== null;
      if (fresh(sessionLanes, d.lane) && !singlePane) { unstored.add(d.id); return { ok: false, inDoubt: true }; }
      if (sessionDoubt.has(d.id)) {
        const at = now();
        sessionSent.set(d.id, at);
        return answered({ id: d.id, node: named[0]?.node ?? "session", target: { lane: d.lane }, state: "delivered", queuedAt: at, notAfter: at });
      }
      try { return answered(await client.deliver({ id: d.id, lane: d.lane, text: d.text, ...(d.ttlMs === undefined ? {} : { ttlMs: d.ttlMs }) })); }
      catch (e) { return failed(e); }
    },
    async cancel(id): Promise<CancelAnswer> {
      try {
        const d = await client.cancelDelivery(id);
        return d === null ? { ok: false, unknown: true } : answered(d);
      } catch (e) { return failed(e); }
    },
    // One answer that isn't a delivery's (FleetMismatch, or a body of another shape) is about this delivery only:
    // "unreadable". The fleet not answering at all is "unavailable" (review #5).
    async get(id) {
      try {
        const d = await client.delivery(id);
        return d === null ? null : isDelivery(d) ? d : "unreadable";
      } catch (e) { return e instanceof FleetMismatch ? "unreadable" : "unavailable"; }
    },
    subscribe(on, onOpen) {
      return client.events(e => { if (e.t === "delivery" && isDelivery(e.body)) on(e.body); }, { onOpen });
    },
    async stickyLanes() {
      try { return (await client.caps()).stickyLanes; } catch { return null; }
    },
    async laneNodeOnline(lane) {
      try {
        const [lanes, nodes] = await Promise.all([client.lanes(), client.nodes()]);
        const name = lanes.find(l => l.name === lane)?.node;
        if (!name) return null;
        const node = nodes.find(n => n.name === name);
        return node ? node.status === "online" : null;
      } catch { return null; }
    },
  };
}
