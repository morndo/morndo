import { createHash, randomUUID } from "node:crypto";
import { endpointId, sessionId } from "@morndo/domain";
import {
  commentPageKey, commentTargetLabel, commentWordsText, compareComments, validCommentSelection,
  type Actor, type CommentCommand, type CommentMessage, type CommentPage, type CommentPageView, type CommentTarget,
  type CommentView, type CommentsView, type ErrorCode, type Event,
} from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import { openHead, openMessage, sealHead, sealMessage } from "../adapters/comment-seal.ts";
import { log } from "../adapters/log.ts";
import type { Authenticated } from "./access-service.ts";
import { owner } from "./cockpit-views/actors.ts";
import { parseSessionLaneId } from "@morndo/protocol";
import { sameDigest } from "./digest.ts";
import { stableCommand } from "./session-commands.ts";

/** The comment as stored. `managerLane` is the lane a Manager comment was sent to (never served): only a session lane
 * with that id may answer it as the Manager. */
type StoredComment = Omit<CommentView, "state" | "wordsChanged" | "messages"> & {
  managerLane?: string;
  /** The messages written while the decision they are about was open: each is delivered as a question (never served). */
  questions?: string[];
};
type CommentRow = {
  id: string; body: string; worker_id: string | null; worker_name: string | null; source_hash: string | null; resolved: number; words_changed: number;
};
type SavedCommand = { fingerprint: string; comment_id: string; position: number; resolved: number; words_changed: number };
type StoredMessage = { id: string; position: number; body: string };
type OutgoingRow = StoredMessage & { comment_id: string; endpoint_id: string; session_id: string; created_at: number; direct_manager_id: string | null };

export type CommentDestination = { actor: Actor; worker: { id: string; name: string } | null };
export type CommentDelivery = {
  id: string; worker: CommentDestination["worker"]; text: string; endpointId: string; sessionId: string; createdAt: number;
  directManagerId: string | null; bindManager: (id: string | null) => void;
  /** After this time the outbox only settles a send it already attempted. */
  expiresAt: number;
};
/** What a delivery answers: delivered (true, or the lane that has it), handed to the fleet's queue which now owns it ("handed"),
 * or not delivered (false: the outbox tries again, until its day passes). */
// "handed": the fleet's queue holds it. "unconfirmed": past its day, with a send that may have arrived and cannot be
// confirmed or withdrawn; the thread says so.
export type CommentDelivered = boolean | { workerId: string } | "handed" | "unconfirmed";
export type CommentEvent = Extract<Event, { type: "comment.changed" }>;
type Refused = { ok: false; status: number; code: ErrorCode; detail: string };
type Options = {
  store: Store;
  now: () => number;
  author: Actor;
  page: (page: CommentPage) => CommentPageView | undefined;
  anchorsReady?: () => boolean;
  /** Whether this comment is about a decision that is still open. */
  openDecision?: (page: CommentPage, target: CommentTarget) => boolean;
  /** A page as a client names it now: a decision's id moves with each restatement. Stored rows keep their own. */
  currentPage?: (page: CommentPage) => CommentPage;
  recipient: (page: CommentPage, target: CommentTarget, override?: string | null) => CommentDestination | undefined;
  deliver: (delivery: CommentDelivery) => Promise<CommentDelivered>;
  startDelivery?: () => (() => void) | null;
  publish: (event: CommentEvent) => void;
};

const replyLine = /^\[reply ([a-z0-9][a-z0-9-]{0,199})\][ \t]+(\S.*)$/u;
const replyTo = /^\[to (cm-[a-z0-9-]+)\](?:[ \t]+|$)/u;
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const refused = (status: number, code: ErrorCode, detail: string): Refused => ({ ok: false, status, code, detail });
// Match the maximum lifetime of a queued message. This is shorter than the fleet's retention of its delivery keys.
const DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
const HUB_AUTHOR: Actor = { ...owner("Hub"), id: "hub", shortName: "Hub", kind: "agent" };
const CLOSE_WAIT_MS = 3000;                       // how long stopping waits for a delivery in flight
// An agent's answer is no longer than a person's comment (the contract's 4000 characters). A longer one is cut, with a
// marker that says how long it was: the person sees the start of the answer and knows it is not whole; refusing it would
// drop an answer the agent has already given and will not repeat.
const MESSAGE_LIMIT = 4000;
function capAnswer(body: string): string {
  if (body.length <= MESSAGE_LIMIT) return body;
  const marker = ` [cut: the answer was ${body.length} characters]`;
  let end = MESSAGE_LIMIT - marker.length;
  if (/[\ud800-\udbff]/.test(body[end - 1] ?? "")) end -= 1;                       // never split a surrogate pair
  return body.slice(0, end) + marker;
}

function deliveryText(comment: StoredComment, message: CommentMessage): string {
  const label = JSON.stringify(commentTargetLabel(comment.target));
  const anchor = comment.target.kind === "words" ? `${label}, words ${JSON.stringify(comment.target.words.quote)}` : label;
  // A comment under an open decision must not be taken for its answer: the agent replies, and settles nothing.
  const question = comment.questions?.includes(message.id) ? "\nThis is a question about an open decision, not an answer to it." : "";
  return `Comment on ${anchor} (page ${commentPageKey(comment.page)}).${question}\n\n${message.author.name}:\n${message.text}\n\nTo answer in the comment thread, include this line in your own reply, followed by your answer on the same line:\n[reply ${comment.id}] [to ${message.id}]`;
}

// A comment as served under `page`. A decision's id ends in the version of its ask, so a target item that names another
// version of that same decision is named as the page is: a client matches a comment on both.
const decisionStem = (id: string) => id.replace(/--v[0-9a-f]+$/, "");
function onPage(view: CommentView, page: CommentPage): CommentView {
  const { target } = view;
  if (page.kind !== "decision" || target.kind === "section" || target.item.kind !== "decision"
    || decisionStem(target.item.id) !== decisionStem(page.id)) return { ...view, page };
  return { ...view, page, target: { ...target, item: { ...target.item, id: page.id } } };
}

export class CockpitComments {
  readonly #options: Options;
  #flushing: Promise<void> | undefined;
  #stopped = false;

  constructor(options: Options) {
    this.#options = options;
  }

  // The stored JSON has its text fields sealed (H37); these give the comment and the message as they read.
  #comment(row: CommentRow): StoredComment { return JSON.parse(openHead(row.body, row.id, this.#options.store.seals)) as StoredComment; }
  #message(row: StoredMessage): CommentMessage { return JSON.parse(openMessage(row.body, row.id, this.#options.store.seals)) as CommentMessage; }

  list(page: CommentPage): CommentsView {
    const key = commentPageKey(page);
    // A decision's id ends in the version of its ask. Its comments stay with it through every restatement, so they are
    // read by the part before the version.
    const stem = page.kind === "decision" ? /^(.+--)v[0-9a-f]+$/.exec(key)?.[1] : undefined;
    const rows = (stem === undefined
      ? this.#options.store.db.prepare("SELECT * FROM cockpit_comments WHERE page_key = ? ORDER BY rowid DESC").all(key)
      : (this.#options.store.db.prepare("SELECT * FROM cockpit_comments WHERE substr(page_key, 1, @length) = @stem ORDER BY rowid DESC")
        .all({ length: stem.length, stem }) as (CommentRow & { page_key: string })[])
        .filter(row => /^v[0-9a-f]+$/.test(row.page_key.slice(stem.length)))) as CommentRow[];
    return { page, items: rows.map(row => onPage(this.#view(row), page)).sort(compareComments) };
  }

  read(id: string): CommentView | null {
    const row = this.#row(id);
    return row ? this.#view(row) : null;
  }

  command(command: CommentCommand, key: string | null, caller: Authenticated): { ok: true; comment: CommentView } | Refused {
    if (!key || key.length > 200) return refused(400, "badRequest", "A comment command needs an Idempotency-Key of up to 200 characters.");
    const store = this.#options.store;
    const { fingerprint, earlier } = this.#fingerprints(command);
    const outcome = store.transaction(() => {
      const saved = store.db.prepare("SELECT * FROM cockpit_comment_commands WHERE key = ?").get(key) as SavedCommand | undefined;
      if (saved) {
        if (!sameDigest(saved.fingerprint, fingerprint) && !sameDigest(saved.fingerprint, earlier)) return refused(422, "idempotencyKeyReused", "This Idempotency-Key was used for another comment command.");
        const row = this.#row(saved.comment_id);
        if (!row) throw new Error("A saved comment command has no comment");
        return { ok: true as const, changed: false, comment: this.#view(row, saved) };
      }
      if ("text" in command && (!command.text.trim() || !command.text.isWellFormed())) {
        return refused(400, "badRequest", "A comment message needs valid text.");
      }
      const row = command.type === "comment.create" ? this.#create(command) : this.#row(command.commentId);
      if (!row) return refused(404, "notFound", "No such comment, selected item, or recipient.");
      if ("ok" in row) return row;
      const at = this.#options.now();
      let changed = false;
      if (command.type === "comment.create" || command.type === "comment.reply") {
        if (row.resolved) return refused(409, "conflict", "Reopen the comment before replying.");
        const message = this.#append(row.id, this.#options.author, at, command.text);
        const { page, target, questions = [] } = this.#comment(row);
        if (this.#options.openDecision?.(page, target)) {
          store.db.prepare("UPDATE cockpit_comments SET body = json_set(body, '$.questions', json(?)) WHERE id = ?")
            .run(JSON.stringify([...questions, message.id]), row.id);
        }
        store.db.prepare("INSERT INTO cockpit_comment_outbox (message_id, endpoint_id, session_id, created_at) VALUES (?, ?, ?, ?)")
          .run(message.id, caller.endpoint.id, caller.session.id, at);
        changed = true;
      } else {
        const resolved = Number(command.type === "comment.resolve");
        changed = row.resolved !== resolved;
        if (changed) store.db.prepare("UPDATE cockpit_comments SET resolved = ? WHERE id = ?").run(resolved, row.id);
        row.resolved = resolved;
      }
      const comment = this.#view(row);
      const last = store.db.prepare("SELECT max(position) AS position FROM cockpit_comment_messages WHERE comment_id = ?")
        .get(row.id) as { position: number };
      store.db.prepare("INSERT INTO cockpit_comment_commands VALUES (?, ?, ?, ?, ?, ?)")
        .run(key, fingerprint, row.id, last.position, row.resolved, Number(comment.wordsChanged));
      return { ok: true as const, changed, comment };
    });
    if (!outcome.ok) return outcome;
    if (outcome.changed) this.#changed(outcome.comment);
    void this.flush();
    return { ok: true, comment: outcome.comment };
  }

  /** Only call with agent-authored text and the verified source lane (null is the Manager role). */
  ingest(workerId: string | null, text: string, at: number, sourceId?: string, laneId?: string, requireWindowDelivery = false): void {
    if (!text.includes("[reply ")) return;
    const store = this.#options.store;
    const changes = store.transaction(() => {
      const changed = new Map<string, StoredComment>();
      for (const line of text.split(/\r\n|\r|\n/)) {
        const match = replyLine.exec(line);
        if (!match) continue;
        const [, id = "", answer = ""] = match;
        const marker = replyTo.exec(answer);
        const to = marker?.[1];
        const full = answer.slice(marker?.[0].length ?? 0).trim();
        if (!full) continue;
        const body = capAnswer(full);
        const row = this.#row(id);
        if (!row || workerId !== row.worker_id) continue;
        // A session lane is the Manager for this comment only when the comment went to it (its id), whatever its title.
        if (workerId === null && laneId !== undefined) {
          if (requireWindowDelivery && !this.#sentTo(row, laneId, "window-queue", to)) continue;
          if (parseSessionLaneId(laneId) && !this.#sentTo(row, laneId, laneId, to)) continue;
        }
        if (to && !store.db.prepare("SELECT 1 FROM cockpit_comment_messages WHERE id = ? AND comment_id = ? AND json_extract(body, '$.author.kind') = 'person'").get(to, id)) continue;
        // An answer is kept on its thread at once, resolved or not (the thread view shows a resolved thread's messages).
        if (this.#seenReply(id, body, to, sourceId)) continue;
        const comment = this.#comment(row);
        this.#append(id, comment.recipient, at, body);
        changed.set(id, comment);
      }
      return changed;
    });
    for (const comment of changes.values()) this.#changed(comment);
  }

  /** Match the direct lane binding or the queue route kept for the original message. */
  #sentTo(row: CommentRow, laneId: string, route: string, messageId: string | undefined): boolean {
    if (this.#comment(row).managerLane === laneId) return true;
    return this.#options.store.db.prepare(`
      SELECT 1 FROM manager_deliveries d JOIN cockpit_comment_messages m ON m.comment_id = @comment
      WHERE d.comment_target = @route AND (@message IS NULL OR m.id = @message)
        AND (@route != 'window-queue' OR d.state IN ('typed', 'delivered', 'uncertain'))
        AND (d.delivery_id = 'hub:comment:' || m.id OR d.delivery_id LIKE 'hub:comment:' || m.id || '~%') LIMIT 1
    `).get({ comment: row.id, route, message: messageId ?? null }) !== undefined;
  }

  /** What a repeat of a command is compared by: HMAC-SHA256 of the command under the keyring's key, so a copy of the database
   * cannot confirm a guessed text (H37). `earlier` is how the one-time pass keeps an earlier build's plain sha256 (it is
   * of that hash, not of the text), so a command it saved still replays. */
  #fingerprints(command: CommentCommand): { fingerprint: string; earlier: string } {
    const { seals } = this.#options.store;
    const stable = stableCommand(command as unknown as Record<string, unknown>);
    return { fingerprint: `m1:${seals.hmac(stable, "comment-command")}`, earlier: seals.earlier(createHash("sha256").update(stable).digest("hex")) };
  }

  #seenReply(id: string, body: string, to: string | undefined, sourceId: string | undefined): boolean {
    const { db, seals } = this.#options.store;
    const insert = db.prepare("INSERT OR IGNORE INTO cockpit_comment_replies VALUES (?, ?)");
    const known = db.prepare("SELECT 1 FROM cockpit_comment_replies WHERE comment_id = ? AND fingerprint = ?");
    // HMAC-SHA256 under a key from the keyring, so a copy of the database cannot confirm a guessed reply (H37). A reply an
    // earlier build took is kept as the HMAC of its plain sha256 (Sealer.earlier), which is how it stays recognised in whatever form it came in.
    const seen = (...claim: (string | null)[]) => {
      const text = JSON.stringify(claim);
      const before = known.get(id, seals.earlier(createHash("sha256").update(text).digest("hex"))) !== undefined;
      return insert.run(id, `m1:${seals.hmac(text)}`).changes === 0 || before;
    };
    if (to || !sourceId) return seen(to ?? null, body);
    if (seen("source", sourceId, body)) return true;
    const anotherSource = seen("sourced", body);
    const knownBody = seen(null, body);
    // The first transcript can repeat a bare reply already posted by the agent. Later source IDs name new turns.
    return !anotherSource && knownBody;
  }

  refreshAnchors(): void {
    if (this.#options.anchorsReady?.() === false) return;
    const db = this.#options.store.db;
    const rows = db.prepare("SELECT * FROM cockpit_comments WHERE source_hash IS NOT NULL AND words_changed = 0").all() as CommentRow[];
    for (const row of rows) {
      const comment = this.#comment(row);
      if (!this.#wordsChanged(comment, row.source_hash)) continue;
      db.prepare("UPDATE cockpit_comments SET words_changed = 1 WHERE id = ?").run(row.id);
      this.#changed(comment);
    }
  }

  flush(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#flushing) return this.#flushing;
    const end = this.#options.startDelivery ? this.#options.startDelivery() : () => {};
    if (end === null) return Promise.resolve();
    this.#flushing = this.#drain().catch(error => log.error("cockpit comment delivery failed", error))
      .finally(() => { this.#flushing = undefined; end(); });
    return this.#flushing;
  }

  /** Stops delivering and waits for the delivery in flight, but not for ever: a fleet that never answers must not keep
   * the hub from stopping (the outbox keeps the row, and the next start tries again). */
  async close(): Promise<void> {
    this.#stopped = true;
    const flushing = this.#flushing;
    if (!flushing) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([flushing, new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_WAIT_MS); })]);
    clearTimeout(timer);
  }

  async #drain(): Promise<void> {
    const db = this.#options.store.db;
    const rows = db.prepare(`
      SELECT m.*, o.endpoint_id, o.session_id, o.created_at, o.direct_manager_id
      FROM cockpit_comment_outbox o JOIN cockpit_comment_messages m ON m.id = o.message_id
      ORDER BY m.position
    `).all() as OutgoingRow[];
    const blocked = new Set<string>();
    for (const pending of rows) {
      if (this.#stopped) return;
      const row = this.#row(pending.comment_id);
      if (!row || blocked.has(row.id)) continue;
      const message = this.#message(pending);
      const worker = row.worker_id && row.worker_name ? { id: row.worker_id, name: row.worker_name } : null;
      const { store } = this.#options;
      const text = deliveryText(this.#comment(row), message);
      const expiresAt = pending.created_at + DELIVERY_WINDOW_MS;
      const expired = this.#options.now() >= expiresAt;
      let delivered: CommentDelivered = false;
      try {
        delivered = await this.#options.deliver({
          id: `hub:comment:${message.id}`, worker, text,
          endpointId: pending.endpoint_id, sessionId: pending.session_id, createdAt: pending.created_at,
          directManagerId: pending.direct_manager_id, expiresAt,
          bindManager: id => {
            db.prepare("UPDATE cockpit_comment_outbox SET direct_manager_id = ? WHERE message_id = ?").run(id, message.id);
            db.prepare(id === null ? "UPDATE cockpit_comments SET body = json_remove(body, '$.managerLane') WHERE id = ?" : "UPDATE cockpit_comments SET body = json_set(body, '$.managerLane', ?) WHERE id = ?")
              .run(...(id === null ? [row.id] : [id, row.id]));
          },
        });
      } catch (error) {
        log.error("could not deliver a cockpit comment", error);
        blocked.add(row.id);
        continue;
      }
      // The fleet's queue holds it and keeps its order: the next message of the thread may go behind it. The outbox row
      // stays until the queue says it was delivered, so a row the fleet gives up is put again.
      if (delivered === "handed") continue;
      if (!delivered || delivered === "unconfirmed") {
        if (!expired) { blocked.add(row.id); continue; }
        // The outbox's day has passed: say it in the thread, once, and stop.
        const comment = this.#comment(row);
        const notice = delivered === "unconfirmed"
          ? `This comment may not have been delivered to ${comment.recipient.name}: the hub could not confirm within a day that it arrived, and has stopped trying. It may have arrived; send it again if it still matters.`
          : `This comment was not delivered to ${comment.recipient.name}: the hub could not reach them within a day and has stopped trying. Send it again if it still matters.`;
        store.transaction(() => {
          if (!db.prepare("DELETE FROM cockpit_comment_outbox WHERE message_id = ?").run(message.id).changes) return;
          this.#append(row.id, HUB_AUTHOR, this.#options.now(), notice, true);
        });
        this.#changed(comment);
        continue;
      }
      store.transaction(() => {
        const deleted = db.prepare("DELETE FROM cockpit_comment_outbox WHERE message_id = ?").run(message.id).changes;
        if (deleted && typeof delivered === "object") store.record([{
          type: "CommandSent", endpointId: endpointId(pending.endpoint_id), sessionId: sessionId(pending.session_id),
          workerId: delivered.workerId, length: text.length, digest: store.seals.hmac(text, "sent").slice(0, 16), at: this.#options.now(),
        }]);
      });
    }
  }

  #row(id: string): CommentRow | undefined {
    return this.#options.store.db.prepare("SELECT * FROM cockpit_comments WHERE id = ?").get(id) as CommentRow | undefined;
  }

  #create(command: Extract<CommentCommand, { type: "comment.create" }>): CommentRow | Refused | undefined {
    const { page, target, recipientId } = command;
    if (!validCommentSelection(target)) return refused(400, "badRequest", "The word selection must match its UTF-16 range.");
    const source = commentWordsText(this.#options.page(page), target);
    if (target.kind === "words") {
      if (source === undefined) return refused(404, "notFound", "The selected field could not be found.");
      if (source.slice(target.words.start, target.words.end) !== target.words.quote) {
        return refused(409, "conflict", "The selected words changed. Select them again.");
      }
    }
    const recipient = this.#options.recipient(page, target, recipientId);
    if (!recipient) return;
    const comment: StoredComment = {
      id: `c-${randomUUID()}`, page, target, author: this.#options.author,
      at: new Date(this.#options.now()).toISOString(), recipient: recipient.actor,
    };
    const row: CommentRow = {
      id: comment.id, body: sealHead(JSON.stringify(comment), comment.id, this.#options.store.seals), resolved: 0, words_changed: 0,
      worker_id: recipient.worker?.id ?? null, worker_name: recipient.worker?.name ?? null,
      source_hash: source === undefined ? null : this.#digest(source),
    };
    this.#options.store.db.prepare(`
      INSERT INTO cockpit_comments (id, page_key, body, worker_id, worker_name, source_hash, sealed)
      VALUES (@id, @page_key, @body, @worker_id, @worker_name, @source_hash, 1)
    `).run({ ...row, page_key: commentPageKey(page) });
    return row;
  }

  #append(id: string, author: Actor, at: number, text: string, system?: true): CommentMessage {
    const message: CommentMessage = { id: `cm-${randomUUID()}`, author, at: new Date(at).toISOString(), text, ...(system ? { system } : {}) };
    this.#options.store.db.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body, sealed) VALUES (?, ?, ?, 1)")
      .run(message.id, id, sealMessage(JSON.stringify(message), message.id, this.#options.store.seals));
    return message;
  }

  #view(row: CommentRow, saved?: SavedCommand): CommentView {
    const { managerLane: _lane, questions: _questions, ...record } = this.#comment(row);
    const messages = this.#options.store.db.prepare(`
      SELECT * FROM cockpit_comment_messages WHERE comment_id = ? AND position <= ? ORDER BY position
    `).all(row.id, saved?.position ?? Number.MAX_SAFE_INTEGER) as StoredMessage[];
    const view: CommentView = {
      ...record, messages: messages.map(m => this.#message(m)),
      state: (saved?.resolved ?? row.resolved) ? "resolved" : "open",
      wordsChanged: saved ? Boolean(saved.words_changed) : Boolean(row.words_changed) || this.#wordsChanged(record, row.source_hash),
    };
    return onPage(view, this.#current(record.page));
  }

  /** The digest kept of the field the words came from: keyed by the record key (a plain hash of short sealed text can be guessed),
   * tagged `k1:` with the key's id so it still checks after the keyring changes. */
  #digest(text: string): string {
    const seals = this.#options.store.seals;
    const keyId = seals.hmacKeyId;
    return `k1:${keyId}:${seals.hmacUnder(keyId, text, "comment-source")}`;
  }

  /** Whether `text` is what `stored` digests. A row from before the keyed digest holds a plain sha256; one whose key this hub
   * no longer has cannot be told, so it reads as unchanged. */
  #sameSource(text: string, stored: string): boolean {
    if (!stored.startsWith("k1:")) return hash(text) === stored;
    const [, keyId = "", mac = ""] = stored.split(":");
    try { return sameDigest(this.#options.store.seals.hmacUnder(keyId, text, "comment-source"), mac); }
    catch { return true; }
  }

  #wordsChanged(comment: StoredComment, sourceHash: string | null): boolean {
    if (comment.target.kind !== "words" || this.#options.anchorsReady?.() === false) return false;
    const source = commentWordsText(this.#options.page(comment.page), comment.target);
    if (sourceHash !== null) return source === undefined || !this.#sameSource(source, sourceHash);
    const { start, end, quote } = comment.target.words;
    return source !== undefined && source.slice(start, end) !== quote;
  }

  #current(page: CommentPage): CommentPage { return this.#options.currentPage?.(page) ?? page; }

  #changed(comment: StoredComment): void {
    this.#options.publish({ type: "comment.changed", commentId: comment.id, page: this.#current(comment.page) });
  }
}
