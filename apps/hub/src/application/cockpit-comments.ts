import { createHash, randomUUID } from "node:crypto";
import {
  commentPageKey, commentTargetLabel, commentWordsText, compareComments, validCommentSelection,
  type Actor, type CommentCommand, type CommentMessage, type CommentPage, type CommentPageView, type CommentTarget,
  type CommentView, type CommentsView, type ErrorCode, type Event,
} from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import { log } from "../adapters/log.ts";
import type { Authenticated } from "./access-service.ts";
import { commandFingerprint } from "./session-commands.ts";

type StoredComment = Omit<CommentView, "state" | "wordsChanged" | "messages">;
type CommentRow = {
  id: string; body: string; worker_id: string | null; worker_name: string | null; source_hash: string | null; resolved: number;
};
type SavedCommand = { fingerprint: string; comment_id: string; position: number; resolved: number; words_changed: number };
type StoredMessage = { position: number; body: string };
type OutgoingRow = StoredMessage & { comment_id: string; endpoint_id: string; session_id: string; created_at: number };

export type CommentDestination = { actor: Actor; worker: { id: string; name: string } | null };
export type CommentDelivery = {
  id: string; worker: CommentDestination["worker"]; text: string; endpointId: string; sessionId: string; createdAt: number;
};
export type CommentEvent = Extract<Event, { type: "comment.changed" }>;
type Refused = { ok: false; status: number; code: ErrorCode; detail: string };
type Options = {
  store: Store;
  now: () => number;
  author: Actor;
  page: (page: CommentPage) => CommentPageView | undefined;
  recipient: (page: CommentPage, target: CommentTarget, override?: string | null) => CommentDestination | undefined;
  deliver: (delivery: CommentDelivery) => Promise<boolean>;
  publish: (event: CommentEvent) => void;
};

const replyLine = /^\[reply ([a-z0-9][a-z0-9-]{0,199})\][ \t]+(?:(?:\[to (cm-[a-z0-9-]+)\])[ \t]+)?(\S.*)$/u;
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const refused = (status: number, code: ErrorCode, detail: string): Refused => ({ ok: false, status, code, detail });
const parseComment = (row: CommentRow): StoredComment => JSON.parse(row.body) as StoredComment;
const parseMessage = (row: StoredMessage): CommentMessage => JSON.parse(row.body) as CommentMessage;
// Match the maximum lifetime of a queued message. This is shorter than the fleet's retention of its delivery keys.
const DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

function deliveryText(comment: StoredComment, message: CommentMessage): string {
  const label = JSON.stringify(commentTargetLabel(comment.target));
  const anchor = comment.target.kind === "words" ? `${label}, words ${JSON.stringify(comment.target.words.quote)}` : label;
  return `Comment on ${anchor} (page ${commentPageKey(comment.page)}).\n\n${message.author.name}:\n${message.text}\n\nTo answer in the comment thread, include this line in your own reply, followed by your answer on the same line:\n[reply ${comment.id}] [to ${message.id}]`;
}

export class CockpitComments {
  readonly #options: Options;
  #flushing: Promise<void> | undefined;
  #stopped = false;

  constructor(options: Options) {
    this.#options = options;
  }

  list(page: CommentPage): CommentsView {
    const rows = this.#options.store.db.prepare("SELECT * FROM cockpit_comments WHERE page_key = ? ORDER BY rowid DESC")
      .all(commentPageKey(page)) as CommentRow[];
    return { page, items: rows.map(row => this.#view(row)).sort(compareComments) };
  }

  read(id: string): CommentView | null {
    const row = this.#row(id);
    return row ? this.#view(row) : null;
  }

  command(command: CommentCommand, key: string | null, caller: Authenticated): { ok: true; comment: CommentView } | Refused {
    if (!key || key.length > 200) return refused(400, "badRequest", "A comment command needs an Idempotency-Key of up to 200 characters.");
    const store = this.#options.store;
    const fingerprint = commandFingerprint(command);
    const outcome = store.transaction(() => {
      const saved = store.db.prepare("SELECT * FROM cockpit_comment_commands WHERE key = ?").get(key) as SavedCommand | undefined;
      if (saved) {
        if (saved.fingerprint !== fingerprint) return refused(422, "idempotencyKeyReused", "This Idempotency-Key was used for another comment command.");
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
        store.db.prepare("INSERT INTO cockpit_comment_outbox VALUES (?, ?, ?, ?)")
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
  ingest(workerId: string | null, text: string, at: number): void {
    if (!text.includes("[reply ")) return;
    const store = this.#options.store;
    const changes = store.transaction(() => {
      const changed = new Map<string, StoredComment>();
      for (const line of text.split(/\r\n|\r|\n/)) {
        const match = replyLine.exec(line);
        if (!match) continue;
        const [, id = "", to, answer = ""] = match;
        const row = this.#row(id);
        if (!row || workerId !== row.worker_id) continue;
        if (to && !store.db.prepare("SELECT 1 FROM cockpit_comment_messages WHERE id = ? AND comment_id = ?").get(to, id)) continue;
        const body = answer.trimEnd();
        const fingerprint = hash(JSON.stringify([to ?? null, body]));
        const seen = store.db.prepare("INSERT OR IGNORE INTO cockpit_comment_replies VALUES (?, ?)").run(id, fingerprint);
        if (row.resolved || seen.changes === 0) continue;
        const comment = parseComment(row);
        this.#append(id, comment.recipient, at, body);
        changed.set(id, comment);
      }
      return changed;
    });
    for (const comment of changes.values()) this.#changed(comment);
  }

  flush(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    this.#flushing ??= this.#drain().catch(error => log.error("cockpit comment delivery failed", error))
      .finally(() => { this.#flushing = undefined; });
    return this.#flushing;
  }

  async close(): Promise<void> {
    this.#stopped = true;
    await this.#flushing;
  }

  async #drain(): Promise<void> {
    const db = this.#options.store.db;
    const now = this.#options.now();
    db.prepare("DELETE FROM cockpit_comment_outbox WHERE created_at <= ?").run(now - DELIVERY_WINDOW_MS);
    const rows = db.prepare(`
      SELECT m.*, o.endpoint_id, o.session_id, o.created_at
      FROM cockpit_comment_outbox o JOIN cockpit_comment_messages m ON m.id = o.message_id
      ORDER BY m.position
    `).all() as OutgoingRow[];
    const blocked = new Set<string | null>();
    for (const pending of rows) {
      if (this.#stopped) return;
      const row = this.#row(pending.comment_id);
      if (!row || blocked.has(row.worker_id)) continue;
      const message = parseMessage(pending);
      const worker = row.worker_id && row.worker_name ? { id: row.worker_id, name: row.worker_name } : null;
      let delivered = false;
      try {
        delivered = await this.#options.deliver({
          id: `hub:comment:${message.id}`, worker, text: deliveryText(parseComment(row), message),
          endpointId: pending.endpoint_id, sessionId: pending.session_id, createdAt: pending.created_at,
        });
      } catch (error) {
        log.error("could not deliver a cockpit comment", error);
      }
      if (delivered) db.prepare("DELETE FROM cockpit_comment_outbox WHERE message_id = ?").run(message.id);
      else blocked.add(row.worker_id);
    }
  }

  #row(id: string): CommentRow | undefined {
    return this.#options.store.db.prepare("SELECT * FROM cockpit_comments WHERE id = ?").get(id) as CommentRow | undefined;
  }

  #create(command: Extract<CommentCommand, { type: "comment.create" }>): CommentRow | Refused | undefined {
    const { page, target, recipientId } = command;
    if (!validCommentSelection(target)) return refused(400, "badRequest", "The word selection must match its UTF-16 range.");
    const source = commentWordsText(this.#options.page(page), target);
    if (target.kind === "words" && source !== undefined && source.slice(target.words.start, target.words.end) !== target.words.quote) {
      return refused(409, "conflict", "The selected words changed. Select them again.");
    }
    const recipient = this.#options.recipient(page, target, recipientId);
    if (!recipient) return;
    const comment: StoredComment = {
      id: `c-${randomUUID()}`, page, target, author: this.#options.author,
      at: new Date(this.#options.now()).toISOString(), recipient: recipient.actor,
    };
    const row: CommentRow = {
      id: comment.id, body: JSON.stringify(comment), resolved: 0,
      worker_id: recipient.worker?.id ?? null, worker_name: recipient.worker?.name ?? null,
      source_hash: source === undefined ? null : hash(source),
    };
    this.#options.store.db.prepare(`
      INSERT INTO cockpit_comments (id, page_key, body, worker_id, worker_name, source_hash)
      VALUES (@id, @page_key, @body, @worker_id, @worker_name, @source_hash)
    `).run({ ...row, page_key: commentPageKey(page) });
    return row;
  }

  #append(id: string, author: Actor, at: number, text: string): CommentMessage {
    const message = { id: `cm-${randomUUID()}`, author, at: new Date(at).toISOString(), text };
    this.#options.store.db.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body) VALUES (?, ?, ?)")
      .run(message.id, id, JSON.stringify(message));
    return message;
  }

  #view(row: CommentRow, saved?: SavedCommand): CommentView {
    const record = parseComment(row);
    const messages = this.#options.store.db.prepare(`
      SELECT * FROM cockpit_comment_messages WHERE comment_id = ? AND position <= ? ORDER BY position
    `).all(row.id, saved?.position ?? Number.MAX_SAFE_INTEGER) as StoredMessage[];
    return {
      ...record, messages: messages.map(parseMessage),
      state: (saved?.resolved ?? row.resolved) ? "resolved" : "open",
      wordsChanged: saved ? Boolean(saved.words_changed) : this.#wordsChanged(record, row.source_hash),
    };
  }

  #wordsChanged(comment: StoredComment, sourceHash: string | null): boolean {
    if (comment.target.kind !== "words") return false;
    const source = commentWordsText(this.#options.page(comment.page), comment.target);
    if (sourceHash !== null) return source === undefined || hash(source) !== sourceHash;
    const { start, end, quote } = comment.target.words;
    return source !== undefined && source.slice(start, end) !== quote;
  }

  #changed(comment: StoredComment): void {
    this.#options.publish({ type: "comment.changed", commentId: comment.id, page: comment.page });
  }
}
