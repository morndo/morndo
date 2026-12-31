import type { KeyObject } from "node:crypto";
import {
  report,
  moneyReason,
  question,
  answer,
  sign,
  check,
  fields,
  sha,
  natural,
  talkId,
  encoded,
  zero,
  type Envelope,
} from "@morndo/relay";

type RecallReason = "gap" | "restart" | "drop";

export type Control = {
  cursor: number;
  mark: string;
  stop: number;
  running: boolean;
  confirmed: boolean;
  pendingStop: boolean;
  old: boolean;
  recover: boolean;
  since: number;
  by: string;
  last: number;
  readIssued: number;
  lease: number;
  renew: number;
  granted: number;
  lastLease: number;
  gap: "none" | "gap" | "drop";
  recall: number;
  probe: boolean;
  ready: boolean;
  // Relay checks the document deadline when it opens. The next read can
  // be much later, so remember issuance until that read or another stop.
  starting: number;
};
export function initial(): Control {
  return {
    cursor: 0,
    mark: zero,
    stop: 0,
    running: false,
    confirmed: false,
    pendingStop: false,
    old: false,
    recover: false,
    since: 0,
    by: "",
    last: 0,
    readIssued: 0,
    lease: 0,
    renew: 0,
    granted: 0,
    lastLease: 0,
    gap: "none",
    recall: 0,
    probe: false,
    ready: false,
    starting: 0,
  };
}
type Form = ReturnType<typeof question>["body"];
type Pending = {
  form: Form;
  hash: string;
  report: string;
  stop: number;
  until: number;
  state: "waiting" | "approved" | "dropped";
  reason?: string;
  recallReason?: RecallReason;
  awaitingRecall?: boolean;
  approval?: Envelope;
  signed?: boolean;
  review?: number;
  resend?: boolean;
};
type Entry<T> = { time: number; body?: T; hash?: string; fetched?: number; confirmed?: number; unreadable?: boolean };
export type Talk = {
  talk: string;
  report?: Entry<ReturnType<typeof report>["body"]>;
  question?: Entry<Form>;
  answer?: Entry<{ text: string }>;
  pending?: Pending;
  omitted?: { time: number; reason: "asks_for_money" };
  useful?: boolean;
  closed?: boolean;
};
type Row = Record<string, unknown> & { row: number; time: number; mark: string };
export type Home = {
  control: Control;
  talks: Map<string, Talk>;
  charge: (talk: string) => boolean;
  called: (talk: string) => boolean;
};
export interface RelayStore {
  control(): Control;
  update(fn: (control: Control) => void): void;
  change<T>(now: number, fn: (h: Home) => T): T;
  rotate(hash: string): void;
  accepts(hash: string): boolean;
}
export type Request = (op: string, envelope: Envelope) => Promise<unknown>;
const day = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export function slot(talk: string) {
  check(talkId(talk));
  const date = talk.slice(0, 10);
  const utc = Date.parse(date + "T12:00Z");
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(utc),
  );
  const opens = utc / 1000 + ((talk.endsWith("am") ? 7.5 : 15) - hour) * 3600;
  return { opens, report: opens + 3600, question: opens + 12600, end: opens + 14400 };
}
function knowsReport(t: Talk | undefined, deadline: number) {
  return !!t?.report?.body && t.report.time <= deadline;
}
function live(c: Control, now: number) {
  return fresh(c, now) && c.granted > now;
}
function fresh(c: Control, now: number) {
  return c.running && !c.old && !c.recover && c.last > 0 && now >= c.last && now - c.last < 30;
}
function questionReachedGrok(t: Talk) {
  return t.question?.fetched !== undefined || t.question?.confirmed !== undefined || !!t.answer;
}
function sent(t: Talk, q: Pending) {
  return q.state === "approved" && !!t.question?.body && !q.resend;
}
function drop(h: Home, reason: string) {
  for (const t of h.talks.values()) {
    const q = t.pending;
    if (q && q.state !== "dropped" && !questionReachedGrok(t)) {
      q.state = "dropped";
      q.reason = reason;
      delete q.approval;
      delete q.awaitingRecall;
    }
  }
}
function recallQuestions(h: Home, reason: RecallReason, fromRelay: boolean, now: number) {
  let changed = false;
  for (const t of h.talks.values()) {
    const q = t.pending;
    if (!q || questionReachedGrok(t)) continue;
    if (t.closed || now >= slot(t.talk).end) continue;
    if (q.state === "approved") {
      q.state = "waiting";
      q.review = (q.review ?? 0) + 1;
      delete q.approval;
      changed = true;
    } else if (!fromRelay || !q.awaitingRecall || (q.state !== "waiting" && q.reason !== "expired")) continue;
    if (q.state === "waiting") q.reason = reason;
    q.recallReason = reason;
    q.awaitingRecall = !fromRelay;
    q.resend = true;
  }
  return changed;
}
function record(v: unknown): asserts v is Record<string, unknown> {
  check(v && typeof v === "object" && !Array.isArray(v));
}
function isRecallReason(v: unknown): v is RecallReason {
  return v === "gap" || v === "restart" || v === "drop";
}
function observeRecall(h: Home, recall: number, reason: RecallReason, now: number) {
  h.control.recall = recall;
  h.control.gap = "none";
  recallQuestions(h, reason, true, now);
}
function acknowledgeSend(q: Pending) {
  if (q.state === "approved") q.resend = false;
}
function decodeRow(h: Home, r: Row, now: number) {
  if (r.time > now + 30 && r.event !== "message") return;
  if (r.event === "closed" && r.reason === "asker" && typeof r.talk === "string" && talkId(r.talk)) {
    const t = h.talks.get(r.talk);
    if (t) t.closed = true;
    return;
  }
  if (r.event !== "message" && r.event !== "fetched" && r.event !== "confirmed" && r.event !== "reapproved") return;
  check(typeof r.id === "string");
  const talk = r.id.slice(0, 13);
  const kind = r.id.slice(14);
  check(r.id[13] === "/" && talkId(talk) && (kind === "report" || kind === "question" || kind === "answer"));
  const t: Talk = h.talks.get(talk) ?? { talk };
  if (r.event === "reapproved") {
    const q = t.pending;
    if (kind === "question" && r.recall === h.control.recall && q?.state === "approved") {
      if (q.resend && t.question?.body) t.question.time = r.time;
      acknowledgeSend(q);
    }
    return;
  }
  if (r.event === "fetched") {
    const entry = t[kind];
    if (entry && r.by === (kind === "question" ? "grok" : "asker")) entry.fetched ??= r.time;
    return;
  }
  if (r.event === "confirmed") {
    if (kind === "report" && t.report && r.by === "asker") t.report.confirmed ??= r.time;
    if (kind === "question" && t.question && (r.by === "grok" || r.by === "answer")) t.question.confirmed ??= r.time;
    return;
  }
  if (t[kind]) {
    // A replay cannot replace the first copy, even with a valid new digest.
    return;
  }
  h.talks.set(talk, t);
  t[kind] = { time: Math.min(now, r.time), unreadable: true };
  check(r.time <= now + 30);
  check(r.kind === kind && r.from === (kind === "question" ? "asker" : "grok"));
  const window = slot(talk);
  check(r.time >= window.opens && r.time < window.end);
  if (kind === "report") {
    const m = report(r.body);
    check(m.hash === r.hash);
    t.report = { time: r.time, body: m.body, hash: m.hash };
  } else if (kind === "question") {
    check(t.report?.body && t.report.time <= window.report && r.time <= window.question && r.time >= t.report.time);
    const b = r.body;
    record(b);
    if (b.class === "list") fields(b, "class table item post text");
    const { text, ...form } = b;
    const m = question(b.class === "list" ? form : b, t.report.body.posts.length);
    check(m.body.text === text && m.hash === r.hash);
    // Revoking delivery cannot undo a signature already used by the asker.
    const q = t.pending;
    check(q?.signed && q.report === t.report.hash && JSON.stringify(q.form) === JSON.stringify(m.body));
    t.question = { time: r.time, body: m.body, hash: m.hash };
    if (r.recall === h.control.recall) acknowledgeSend(q);
  } else {
    const m = answer(r.body);
    check(m.hash === r.hash && t.question?.body && r.time >= t.question.time);
    t.answer = { time: r.time, body: m.body, hash: m.hash };
  }
}
function page(h: Home, data: Record<string, unknown>, now: number, quarantine: boolean) {
  const c = h.control;
  check(
    (data.state === "open" || data.state === "closed") &&
      natural(data.stop) &&
      data.stop > 0 &&
      data.stop < Number.MAX_SAFE_INTEGER &&
      natural(data.highest) &&
      data.highest >= c.cursor &&
      natural(data.recall) &&
      data.recall >= c.recall &&
      (data.recall === 0 ? data.recall_reason === null : isRecallReason(data.recall_reason)),
  );
  check(data.lease_end === null || natural(data.lease_end));
  check(Array.isArray(data.rows) && data.rows.length <= 4096 && Array.isArray(data.refused));
  let cursor = c.cursor;
  const rows: Row[] = [];
  for (const raw of data.rows as unknown[]) {
    record(raw);
    check(
      natural(raw.row) &&
        raw.row > cursor &&
        raw.row <= data.highest &&
        natural(raw.time) &&
        typeof raw.mark === "string",
    );
    encoded(raw.mark, 16);
    if (raw.time <= now + 30 && raw.event === "stopped" && natural(raw.stop)) check(raw.stop <= data.stop);
    rows.push({ ...raw, row: raw.row, time: raw.time, mark: raw.mark });
    cursor = raw.row;
  }
  check(cursor === data.highest || rows.length);
  for (const r of rows) {
    if (quarantine || r.time < now - 90 * 86400) continue;
    // A bad body consumes its row, never its successor.
    try {
      decodeRow(h, r, now);
    } catch {
      /* retain the unreadable entry */
    }
  }
  if (cursor === data.highest && data.recall > c.recall && isRecallReason(data.recall_reason)) {
    observeRecall(h, data.recall, data.recall_reason, now);
  }
  const end = rows.at(-1);
  if (end && !c.old) {
    c.cursor = end.row;
    c.mark = end.mark;
  }
  return { stop: data.stop, open: data.state === "open", more: cursor < data.highest };
}

export function rotateToken(store: RelayStore, nonce: () => string) {
  const token = nonce() + nonce();
  store.rotate(sha(token));
  return token;
}

function fence(h: Home, by: string, now: number) {
  const c = h.control;
  check(c.stop < Number.MAX_SAFE_INTEGER);
  c.stop++;
  c.probe = false;
  c.granted = 0;
  c.running = false;
  c.since = now;
  c.by = by;
  c.confirmed = false;
  c.pendingStop = true;
  c.old ||= c.recover;
  c.recover = false;
  c.starting = 0;
  c.last = 0;
  c.lastLease = 0;
  drop(h, "stopped");
}

const omission = "One question was left out: it seemed to ask Grok to buy, book, order or pay.";
const refusal = { state: "dropped", reason: "asks_for_money" } as const;
function omit(t: Talk, time: number) {
  t.omitted = { time, reason: refusal.reason };
  delete t.pending;
  return refusal;
}

export class Relay {
  private held = () => false;
  private begin: () => () => void = () => () => {};
  private first = true;
  attach(held: () => boolean, begin: () => () => void) {
    this.held = held;
    this.begin = begin;
  }

  private store: RelayStore;
  private keys: { work: KeyObject; stop: KeyObject };
  private request: Request;
  private now: () => number;
  private nonce: () => string;
  private active: Promise<void> | null = null;
  constructor(
    store: RelayStore,
    keys: { work: KeyObject; stop: KeyObject },
    request: Request,
    now: () => number,
    nonce: () => string,
  ) {
    this.store = store;
    this.keys = keys;
    this.request = request;
    this.now = now;
    this.nonce = nonce;
  }
  private change<T>(fn: (h: Home, now: number) => T) {
    const now = this.now();
    return this.store.change(now, (h) => {
      const c = h.control;
      if (c.running && c.lastLease && now - c.lastLease > 600) {
        if (recallQuestions(h, "gap", false, now) && c.gap === "none") c.gap = "gap";
      }
      for (const t of h.talks.values()) {
        const q = t.pending;
        // A signed send may have reached Relay before its message row reaches us.
        // A read issued past the clock tolerance can rule out a late receipt.
        const expired = q && q.until < now && !sent(t, q) &&
          (q.state !== "approved" || c.readIssued > q.until + 30);
        // A refusal from an earlier build may still carry the whole form.
        if (q?.reason === refusal.reason) omit(t, t.report?.time ?? now);
        else if (q && ((t.closed && !sent(t, q)) || expired) && q.state !== "dropped" && !questionReachedGrok(t)) {
          q.state = "dropped";
          q.reason = t.closed ? "closed" : "expired";
          delete q.approval;
          if (t.closed) delete q.awaitingRecall;
        }
      }
      return fn(h, now);
    });
  }
  rotate() {
    return rotateToken(this.store, this.nonce);
  }
  accepts(token: string) {
    return !!token && this.store.accepts(sha(token));
  }
  view() {
    return this.change(({ control: c, talks }, now) => {
      const today = day.format(now * 1000);
      const current = ["am", "pm"]
        .map((s) => today + "/" + s)
        .find((id) => now >= slot(id).opens && now < slot(id).end);
      return {
        ...c,
        gap: c.gap !== "none",
        today,
        current: current ?? null,
        reachable: c.last > 0 && now - c.last < 30,
        talks: [...talks.values()].reverse().map((t) => {
          const { pending, ...rest } = t;
          const reached = questionReachedGrok(t);
          const wasSent = !!pending && sent(t, pending);
          return {
            ...rest,
            ...(t.omitted ? { omitted: { ...t.omitted, message: omission } } : {}),
            ...(pending?.reason === "owner" && t.question?.fetched !== undefined ? { fetchedAfterDrop: true } : {}),
            ...(pending && !reached
              ? {
                  pending: {
                    state: pending.state,
                    text: pending.form.text,
                    post: pending.form.post,
                    hash: pending.hash,
                    until: pending.until,
                    reason: pending.reason,
                    recallReason: pending.recallReason,
                    sent: wasSent,
                    checkingReceipt: pending.state === "approved" && !wasSent && now > pending.until,
                    stop: pending.stop,
                    recall: c.recall,
                    review: pending.review ?? 0,
                    checking: !!pending.awaitingRecall && c.gap !== "none",
                  },
                }
              : {}),
          };
        }),
      };
    });
  }
  may(talk: string, step: string) {
    return this.change((h, now) => {
      const w = slot(talk);
      if (this.first || !live(h.control, now) || now < w.opens || now >= w.end || h.talks.get(talk)?.closed)
        return false;
      if (step === "call") {
        const t = h.talks.get(talk);
        return (
          now <= w.question &&
          knowsReport(t, w.report) &&
          !t?.question &&
          !t?.pending &&
          !t?.omitted &&
          h.charge(talk)
        );
      }
      return step === "fetch" || (step === "send" && h.control.gap === "none");
    });
  }
  submit(talk: string, form: unknown) {
    return this.change(({ control: c, talks }, now) => {
      const t = talks.get(talk),
        w = slot(talk);
      check(
        live(c, now) &&
          now >= w.opens &&
          now <= w.question &&
          t?.report?.body &&
          t.report.time <= w.report &&
          !t.closed,
      );
      const m = question(form, t.report.body.posts.length);
      if (t.omitted) check(m.body.class === "list");
      if (t.pending) check(JSON.stringify(m.body) === JSON.stringify(t.pending.form));
      else {
        check(!t.question);
        if (moneyReason(m.body.text)) return omit(t, now);
        t.pending = {
          state: "waiting",
          form: m.body,
          hash: sha(m.body.text),
          report: t.report.hash!,
          stop: c.stop,
          until: w.question,
        };
      }
      const { state, reason } = t.pending;
      return reason ? { state, reason } : { state };
    });
  }
  status(talk: string): {
    state: string;
    next: "send" | "fetch" | "nothing";
    reason?: string | undefined;
    approval?: Envelope;
    report?: boolean;
    called?: boolean;
  } {
    return this.change(({ control: c, talks, called }, now) => {
      const w = slot(talk);
      const t = talks.get(talk);
      const q = t?.pending;
      const available = !this.first && live(c, now) && now >= w.opens && now < w.end && !t?.closed;
      const fetch = available && t?.report && t.report.confirmed === undefined ? "fetch" : "nothing";
      if (t?.omitted && !q) return { ...refusal, next: fetch };
      if (!q) return { state: "none", report: knowsReport(t, w.report), called: called(talk), next: fetch };
      if (q.state === "dropped") return { state: q.state, reason: q.reason, next: fetch };
      if (questionReachedGrok(t))
        return { state: "dropped", reason: "fetched", next: fetch };
      if (q.state === "approved" && available && c.gap === "none" && q.approval && q.stop === c.stop && now <= q.until) {
        return { state: q.state, approval: q.approval, next: t.question && !q.resend ? fetch : "send" };
      }
      return { state: q.state, next: fetch };
    });
  }
  async refreshForTap() {
    if (this.active) await this.active;
    await this.tick();
    return !this.held() && live(this.store.control(), this.now());
  }
  tap(input: unknown) {
    fields(input, "talk action hash stop recall review");
    const { talk, action, hash, stop, recall, review } = input;
    check(typeof talk === "string" && (action === "send" || action === "drop"));
    return this.change(({ control: c, talks }, issued) => {
      const t = talks.get(talk),
        q = t?.pending;
      check(q && q.stop === stop && q.hash === hash && c.stop === stop &&
        c.recall === recall && (q.review ?? 0) === review && !questionReachedGrok(t));
      if (action === "drop") {
        check(q.state !== "dropped");
        if (q.signed && c.gap === "none") c.gap = "drop";
        q.state = "dropped";
        q.reason = "owner";
        delete q.recallReason;
        delete q.awaitingRecall;
        delete q.approval;
        return;
      }
      if (q.reason === "expired") return "question_expired";
      check(q.state === "waiting" && c.gap === "none" && !this.first && !this.held() &&
        live(c, issued) && !t.closed && issued <= q.until);
      const { text, post } = q.form;
      // Older waiting questions may predate the current vocabulary.
      // Return the refusal so the transaction commits the reason.
      const reason = moneyReason(text);
      if (reason) {
        omit(t, issued);
        return reason;
      }
      check(sha(text) === hash);
      q.approval = sign(
        "relay-approve/1",
        {
          action: "send-question",
          to: "grok",
          talk,
          report: q.report,
          post,
          class: q.form.class,
          table: q.form.class === "list" ? 1 : 0,
          item: "item" in q.form && natural(q.form.item) ? q.form.item : 0,
          text: Buffer.from(text).toString("base64url"),
          text_sha256: q.hash,
          stop: c.stop,
          recall: c.recall,
          issued,
          until: q.until,
          nonce: this.nonce(),
        },
        this.keys.work,
      );
      q.signed = true;
      q.state = "approved";
      q.review = (q.review ?? 0) + 1;
      delete q.reason;
      delete q.recallReason;
      delete q.awaitingRecall;
    });
  }
  rate(talk: string, useful: unknown) {
    this.change((h) => {
      const t = h.talks.get(talk);
      check(t?.answer?.body && typeof useful === "boolean");
      t.useful = useful;
    });
  }
  stop(by: string) {
    this.change((h, now) => {
      fence(h, by, now);
    });
  }
  start(stop: unknown) {
    return this.change(({ control: c }, issued) => {
      check(
        c.ready && !c.running && c.confirmed && c.stop === stop && c.last && issued >= c.last && issued - c.last < 30,
      );
      c.starting = issued + 600;
      return sign("relay-start/1", { stop: c.stop, issued, until: c.starting, nonce: this.nonce() }, this.keys.stop);
    });
  }
  idle() {
    return this.active ?? Promise.resolve();
  }
  tick() {
    if (this.active) return this.active;
    const finish = this.begin();
    this.active = this.poll()
      .catch(() => {
        if (!this.held())
          this.change(({ control }) => {
            control.last = 0;
          });
      })
      .finally(() => {
        this.active = null;
        finish();
      });
    return this.active;
  }
  private async post(op: string, args: Record<string, string | number>) {
    const key = op === "stop" ? this.keys.stop : this.keys.work;
    const result = await this.request(op, sign("relay-" + op + "/1", args, key));
    record(result);
    return result;
  }
  private async deliverStop(saved: Control) {
    const r = await this.post("stop", { stop: saved.stop, issued: this.now() });
    const number = r.stop;
    check(typeof r.changed === "boolean" && natural(number) && number < Number.MAX_SAFE_INTEGER);
    this.store.update((c) => {
      if (!c.pendingStop || c.stop !== saved.stop) return;
      if (r.changed === true && number === saved.stop) {
        c.confirmed = true;
        c.pendingStop = false;
        c.last = 0;
      } else {
        // Equal numbers can refer to an open machine, including after a lost reply.
        c.stop = Math.max(c.stop, number) + 1;
      }
    });
  }
  private async poll() {
    const saved = this.store.control();
    if (saved.pendingStop) return this.deliverStop(saved);
    if (this.held()) return;
    if (this.first) {
      this.store.update((c) => {
        c.last = 0;
        c.renew = 0;
        c.granted = 0;
      });
      this.first = false;
    }
    if (saved.probe) return this.lease(saved);
    const issued = this.now();
    const data = await this.post("read", { after: saved.cursor, issued, nonce: this.nonce() });
    if (this.held()) return;
    check(Object.hasOwn(data, "after_mark"));
    if (data.after_mark !== null) {
      check(typeof data.after_mark === "string");
      encoded(data.after_mark, 16);
    }
    const mismatch = data.after_mark !== saved.mark || (natural(data.recall) && data.recall < saved.recall);
    if (saved.old) {
      // Only the number is needed to fence off the restored database.
      check(natural(data.stop) && data.stop > 0 && (data.state === "open" || data.state === "closed"));
      this.change(({ control: c }, now) => {
        if (c.stop !== saved.stop || c.pendingStop) return;
        if (natural(data.stop) && data.stop > c.stop) {
          c.stop = data.stop;
          c.confirmed = false;
          c.starting = 0;
        }
        c.ready = true;
        c.last = now;
        if (c.confirmed && c.starting && data.state === "open" && data.stop === saved.stop) {
          // A replacement may have an unrelated row at our old number.
          c.cursor = 0;
          c.mark = zero;
          c.recall = 0;
          c.recover = true;
          c.old = false;
          c.running = true;
          c.starting = 0;
          c.confirmed = false;
          c.renew = 0;
          c.last = 0;
        }
      });
      return;
    }
    if (mismatch) {
      // Persist the rollback probe before sending it.
      // No response field from this page can authorize a step or advance history.
      this.change((h) => {
        const c = h.control;
        if (c.stop !== saved.stop || c.pendingStop) return;
        drop(h, "old_state");
        c.last = 0;
        c.old = true;
        c.probe = saved.running;
        c.recover = false;
        c.granted = 0;
        c.since = this.now();
        c.by = "Relay";
        c.running = false;
        c.confirmed = false;
        c.starting = 0;
      });
      if (saved.running) await this.lease(saved);
      return;
    }
    const renew = this.change((h, now) => {
      const c = h.control;
      if (c.stop !== saved.stop || c.pendingStop) return;
      if (natural(data.stop) && data.state === "open" && (data.stop !== c.stop || (!c.running && !c.starting))) {
        check(data.stop < Number.MAX_SAFE_INTEGER);
        c.ready = true;
        c.stop = Math.max(c.stop, data.stop);
        if (natural(data.lease_end)) c.lease = Math.max(c.lease, Math.min(now + 150, data.lease_end));
        fence(h, "Morndo", now);
        return;
      }
      if (natural(data.stop) && data.stop < c.stop) {
        c.last = 0;
        return;
      }
      const pageInfo = page(h, data, now, c.old || c.recover);
      const { stop, open, more } = pageInfo;
      if (natural(data.lease_end)) c.lease = Math.max(c.lease, Math.min(now + 150, data.lease_end));
      if (!c.ready) {
        c.ready = true;
        c.stop = stop;
        c.running = false;
        c.confirmed = !open;
      }

      if (stop > c.stop || !open) {
        if (c.running || stop > c.stop) {
          c.by = "Relay";
          c.since = now;
          drop(h, "stopped");
          c.starting = 0;
        }
        c.running = false;
        c.granted = 0;
        c.lastLease = 0;
        c.stop = stop;
        c.confirmed = !open;
      } else if (c.starting && stop === c.stop) {
        c.running = true;
        c.renew = 0;
        c.starting = 0;
        c.confirmed = false;
      }
      if (c.recover && !more) {
        c.recover = false;
        c.renew = 0;
      }
      c.last = more ? 0 : now;
      if (!more) c.readIssued = issued;
      if (fresh(c, now) && (c.gap !== "none" || now >= c.renew)) return c;
    });
    if (renew && !this.held()) await this.lease(renew);
  }
  private async lease(saved: Control) {
    const issued = this.now(),
      until = issued + 120;
    if (this.held()) return;
    const send = this.change(({ control: c }) => {
      if (c.stop !== saved.stop || c.pendingStop || !(c.probe || fresh(c, issued))) return false;
      c.lease = Math.max(c.lease, until);
      // A timeout may still have extended the peer's deadline. It cannot
      // postpone our retry or extend a permission at home.
      c.renew = 0;
      return { recall: c.recall, gap: c.gap };
    });
    if (!send) return;
    const r = await this.post("lease", {
      stop: saved.stop, seen: saved.cursor, mark: saved.mark, ...send, issued, until,
    });
    if (this.held()) return;
    this.change((h, now) => {
      const c = h.control;
      if (c.stop !== saved.stop || c.pendingStop) return;
      // Even a refusal acknowledges receipt of the rollback probe.
      if (c.probe && typeof r.error === "string" && r.error !== "old_state") {
        c.probe = false;
        return;
      }
      check(r.error === "old_state" || (r.lease_end === until && natural(r.recall) && r.recall >= c.recall));
      c.probe = false;
      if (r.error === "old_state") {
        c.since = issued;
        c.by = "Relay";
        c.confirmed = false;
        c.old = true;
        c.running = false;
        c.last = 0;
        c.granted = 0;
        c.lastLease = 0;
        drop(h, "old_state");
      } else if (c.running) {
        c.renew = issued + 60;
        c.granted = until;
        c.lastLease = now;
        // A lease can recall approvals after our read. Wait for a complete read.
        if (r.recall !== c.recall) c.last = 0;
      }
    });
  }
}
