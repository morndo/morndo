// Application service for Notifications (ADR-0008 phase F; N1–N5 in docs/domain.md): it hears a Decision start
// waiting, a worker start needing the principal and a device being linked, waits a second per kind (the latest
// wins), and then, unless he is attending on any device, sends the counts, numbers only, to every Push subscription.
// B19 (ADR-0040) adds one notice of its own, outside the counts: a board decision gone overdue.
// A push service answering 404 or 410 drops that subscription (N4). It grants and starts nothing (N5): it reads the
// board and the roster and writes only push_subscriptions and the audit's Notification rows.
import { DECISION_SETTLE_MS, NotificationQueue, PUSH_TOPICS, anyAttending, payloadOf, raises, reasonCode, suppressedWhileAttending, type AttendingReport, type Counts, type NotificationEvent, type NotificationKind } from "@morndo/domain";
import { UNUSABLE_KEY, isP256Point, isPushService, type PushOptions, type PushResult, type PushSender, type PushSubscription } from "../adapters/webpush.ts";
import { log } from "../adapters/log.ts";

export type PushStore = {
  pushSubscriptions(): ({ endpointId: string } & PushSubscription)[];
  savePushSubscription(endpointId: string, s: PushSubscription, at: number): void;
  deletePushSubscription(endpointId: string): boolean;
  record(events: NotificationEvent[]): void;
};
export type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void };

// How long a push service keeps it for an offline device, and how urgently it delivers (RFC 8030 sections 5.2, 5.3).
// The Topic is the kind's own (N6, PUSH_TOPICS): a newer one of the same kind replaces one still waiting there (section
// 5.4). The domain holds the rule a Topic must meet, because Apple refused "alert" (2026-10-12) and "usage"
// (2026-10-25) with 400 BadWebPushTopic, each only after it shipped.
const OPTIONS: Record<NotificationKind, PushOptions> = {
  decision: { ttlSeconds: 12 * 3600, topic: PUSH_TOPICS.decision, urgency: "high" },
  worker: { ttlSeconds: 3600, topic: PUSH_TOPICS.worker, urgency: "normal" },
  linked: { ttlSeconds: 3600, topic: PUSH_TOPICS.linked, urgency: "high" },
  alert: { ttlSeconds: 6 * 3600, topic: PUSH_TOPICS.alert, urgency: "high" },
  usage: { ttlSeconds: 6 * 3600, topic: PUSH_TOPICS.usage, urgency: "normal" },
};
const delivered = (status: number) => status >= 200 && status < 300;

export class NotificationService {
  #store: PushStore;
  #send: PushSender;
  #now: () => number;
  #timers: Timers;
  #muted: (workerId: string) => boolean;
  #alerts: () => number;                               // urgent fleet alerts he hasn't seen
  #extraOrigins: readonly string[];
  #queue = new NotificationQueue();
  #reports = new Map<string, AttendingReport>();       // per feed connection
  #waiting: Set<string> | null = null;                 // the Decisions waiting, by id; null until the first board
  #needing = new Map<string, boolean>();               // per worker: whether it needs him with something that isn't an Ask
  #linked = 0;                                         // devices linked since the last such Notification went
  #usageNotices = 0;                                   // usage notices the hub wrote since the last such Notification went (S4)
  #timer: unknown = null;
  #settleMs: number;                                   // N2: how long a Decision waits, unbroken, before it raises
  #since = new Map<string, number>();                  // per Decision waiting: when its current unbroken stretch began
  #settling = new Map<string, unknown>();              // per Decision still settling: its timer
  #sending: Promise<void> = Promise.resolve();

  // `extraOrigins`: push services a test runs, besides the browsers' own (never set in production).
  constructor(d: { store: PushStore; send: PushSender; now?: () => number; timers?: Timers; muted?: (workerId: string) => boolean; extraOrigins?: readonly string[]; alerts?: () => number; decisionSettleMs?: number }) {
    this.#store = d.store;
    this.#send = d.send;
    this.#now = d.now ?? Date.now;
    this.#timers = d.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>) };
    this.#muted = d.muted ?? (() => false);
    this.#alerts = d.alerts ?? (() => 0);
    this.#extraOrigins = d.extraOrigins ?? [];
    this.#settleMs = d.decisionSettleMs ?? DECISION_SETTLE_MS;
  }

  // N4: one subscription per Endpoint, replaced by a new one; only a browser vendor's push service, so a session can't
  // make the hub post to an address of its choosing. The keys must have the sizes RFC 8291 gives them.
  subscribe(endpointId: string, s: PushSubscription): { ok: true } | { refused: "not_a_push_service" | "bad_keys" } {
    if (!isPushService(s.endpoint, this.#extraOrigins)) return { refused: "not_a_push_service" };
    if (!isP256Point(Buffer.from(s.p256dh, "base64url")) || Buffer.from(s.auth, "base64url").length !== 16) return { refused: "bad_keys" };
    const at = this.#now();
    this.#store.savePushSubscription(endpointId, s, at);
    this.#store.record([{ type: "PushSubscribed", endpointId, at }]);
    return { ok: true };
  }
  unsubscribe(endpointId: string) {
    if (this.#store.deletePushSubscription(endpointId)) this.#store.record([{ type: "PushUnsubscribed", endpointId, reason: "device", at: this.#now() }]);
  }
  subscribed(endpointId: string) { return this.#store.pushSubscriptions().some(s => s.endpointId === endpointId); }

  // The board, whole, each time it changes. The first board seeds what already waits. When the first list read
  // failed, button asks shown as unreadable start waiting like new Decisions.
  board(items: readonly { id: string; status: string; need: string; source?: string }[], ledgerUnreadable = false) {
    const waiting = items.filter(i => i.status === "open" && i.need === "decision");
    const now = new Set(waiting.map(i => i.id));
    const previous = this.#waiting;
    this.#waiting = now;
    for (const id of [...this.#since.keys()]) {          // one that stopped waiting loses its stretch and its timer
      if (now.has(id)) continue;
      this.#since.delete(id);
      this.#unsettle(id);
    }
    const fresh = previous === null
      ? waiting.filter(i => ledgerUnreadable && i.source === "unreadable").map(i => i.id)
      : [...now].filter(id => !previous.has(id));
    if (previous === null) for (const id of now) this.#since.set(id, this.#now());
    for (const id of fresh) {
      const at = this.#now();
      this.#since.set(id, at);
      if (this.#settleMs === 0) continue;
      this.#settling.set(id, this.#timers.setTimeout(() => {
        this.#settling.delete(id);
        if (this.#since.get(id) === at && this.#waiting?.has(id) && raises({ kind: "decision", waiting: this.#waiting.size })) this.#raise("decision");
      }, this.#settleMs));
    }
    if (this.#settleMs === 0 && fresh.length && raises({ kind: "decision", waiting: now.size })) this.#raise("decision");
  }

  #unsettle(id: string) {
    const t = this.#settling.get(id);
    if (t === undefined) return;
    this.#timers.clearTimeout(t);
    this.#settling.delete(id);
  }

  // A worker's needs-you state: the roster at start (`initial`), then each change. `waitingOn`: the question or menu it
  // waits on, which is an Ask on the board and raises a Decision there; null: a need that isn't an Ask.
  worker(workerId: string, needsYou: boolean, waitingOn: string | null, initial = false) {
    const isAsk = waitingOn !== null && waitingOn !== "none";
    const was = this.#needing.get(workerId) ?? false;
    this.#needing.set(workerId, needsYou && !isAsk);
    if (!initial && raises({ kind: "worker", needsYou, was, muted: this.#muted(workerId), isAsk })) this.#raise("worker");
  }
  workerGone(workerId: string) { this.#needing.delete(workerId); }

  linked() {
    this.#linked++;
    if (raises({ kind: "linked" })) this.#raise("linked");
  }

  // A fleet alert came in (AlertsService): an urgent one raises a Notification, counts only (N1).
  alert(urgent: boolean) {
    if (raises({ kind: "alert", urgent })) this.#raise("alert");
  }

  // A usage notice the hub itself wrote (S4, plan 4.4): one more is counted, and one Notification is raised — the
  // debounce and the reset-on-send work as `linked` does.
  usage() {
    this.#usageNotices++;
    if (raises({ kind: "usage" })) this.#raise("usage");
  }

  // B19 (ADR-0040): a board decision went overdue, and the principal hears of it once — one push of the decision kind,
  // counts only like every other (N1: the payload's schema is strict and refuses text). The line naming the task goes
  // to the manager's lane, which has the whole list hourly; the push says only that a decision waits.
  boardOverdue() {
    this.#sending = this.#sending.then(() => this.#boardNotice()).catch((e: unknown) => log.error("sending notifications failed", e));
  }
  async #boardNotice(): Promise<void> {
    const now = this.#now();
    if (anyAttending(this.#reports.values(), now)) return;      // N3: he is looking at it
    const counts: Counts = { decisions: 1, workers: 0, linked: 0, alerts: 0, usage: 0 };
    const sent = await this.#toAll("decision", Buffer.from(JSON.stringify(payloadOf("decision", counts))), OPTIONS.decision);
    if (sent) this.#store.record([{ type: "NotificationSent", kind: "decision", counts, devices: sent, at: this.#now() }]);
  }

  // What each device's app says about the principal using it (N3); a connection that closes says nothing any more.
  attending(connection: string, attending: boolean) { this.#reports.set(connection, { attending, at: this.#now() }); }
  left(connection: string) { this.#reports.delete(connection); }

  counts(): Counts {
    const workers = [...this.#needing].filter(([id, needs]) => needs && !this.#muted(id)).length;
    return { decisions: this.#waiting?.size ?? 0, workers, linked: this.#linked, alerts: this.#alerts(), usage: this.#usageNotices };
  }

  // Resolves once everything due has been sent (for tests and an orderly stop).
  settled(): Promise<void> { return this.#sending; }

  stop() {
    if (this.#timer !== null) this.#timers.clearTimeout(this.#timer);
    this.#timer = null;
    for (const t of this.#settling.values()) this.#timers.clearTimeout(t);
    this.#settling.clear();
  }

  #raise(kind: NotificationKind) {
    this.#queue.raise(kind, this.counts(), this.#now());
    this.#arm();
  }

  #arm() {
    if (this.#timer !== null) this.#timers.clearTimeout(this.#timer);
    const next = this.#queue.next;
    this.#timer = next === null ? null : this.#timers.setTimeout(() => {
      this.#timer = null;
      // Whatever one round throws is logged, never left to end the hub or stop every later round (review H1).
      this.#sending = this.#sending.then(() => this.#flush()).catch((e: unknown) => log.error("sending notifications failed", e));
    }, Math.max(0, next - this.#now()));
  }

  async #flush() {
    const now = this.#now();
    const due = this.#queue.due(now);
    this.#arm();
    if (!due.length) return;
    const attending = anyAttending(this.#reports.values(), now);       // he is looking at it: nothing goes (N3)…
    for (const p of due) {
      if (attending && suppressedWhileAttending(p.kind)) continue;     // …but a device linked always does (review M2)
      const counts = this.counts();                                  // as things are now, not as they were a second ago
      const relevant = p.kind === "decision" ? counts.decisions : p.kind === "worker" ? counts.workers : p.kind === "alert" ? counts.alerts : p.kind === "usage" ? counts.usage : counts.linked;
      if (p.kind === "linked") this.#linked = 0;
      if (p.kind === "usage") this.#usageNotices = 0;
      if (relevant === 0) continue;                                  // answered meanwhile: nothing to say
      const sent = await this.#toAll(p.kind, Buffer.from(JSON.stringify(payloadOf(p.kind, counts))), OPTIONS[p.kind]);
      if (sent) this.#store.record([{ type: "NotificationSent", kind: p.kind, counts, devices: sent, at: this.#now() }]);
    }
  }

  // One payload to every subscription: how many it reached. A subscription the service dropped (404, 410, an unusable
  // key) is deleted with its record (N4); any other failure is kept and said, and whatever the sender returned, only a
  // code gets this far (N1).
  async #toAll(kind: NotificationKind, payload: Buffer, options: PushOptions): Promise<number> {
    let sent = 0;
    for (const s of this.#store.pushSubscriptions()) {
      const r = await this.#send(s, payload, options).catch((): PushResult => ({ status: 0 }));
      const at = this.#now();
      if (delivered(r.status)) sent++;
      else if (r.status === 404 || r.status === 410 || r.status === UNUSABLE_KEY) {   // gone, or never usable (N4)
        if (this.#store.deletePushSubscription(s.endpointId)) this.#store.record([{ type: "PushUnsubscribed", endpointId: s.endpointId, reason: r.status === UNUSABLE_KEY ? "invalid" : "gone", at }]);
      } else {
        // Kept and said: the status and the service's reason code tell what to fix (a 403 is our token, not his device).
        const reason = reasonCode(r.reason);
        this.#store.record([reason === undefined ? { type: "NotificationFailed", kind, status: r.status, at } : { type: "NotificationFailed", kind, status: r.status, reason, at }]);
        log.warn(r.status === 0 ? `a push service couldn't be reached for a ${kind} notification`
          : `a push service refused a ${kind} notification: ${r.status}${reason === undefined ? "" : ` ${reason}`}`);
      }
    }
    return sent;
  }
}
