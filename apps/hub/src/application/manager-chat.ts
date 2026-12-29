import { createHash, randomUUID } from "node:crypto";
import type { Command, CommandResult, ManagerChatDelivery, ManagerChatNote, Message, ThreadView } from "@morndo/cockpit-api";
import { redactKeyMaterial } from "@morndo/protocol";
import type { Message as ObservedMessage } from "@morndo/domain";
import { managerChatSource, managerEchoId, stripManagerMark } from "../adapters/claude-sessions.ts";
import { redactFeed } from "../adapters/view-redact.ts";
import type { Store } from "../adapters/store.ts";
import type { PersonSession } from "./access-service.ts";
import { managerActor, owner } from "./cockpit-views/actors.ts";
import { cockpitProblem } from "./cockpit-views/problem.ts";
import { stamp } from "./cockpit-views/common.ts";
import { CommandStore } from "./command-store.ts";
import { pasteText, type SendResult } from "./steering-service.ts";
import type { ManagerQueue, QueueChange } from "./manager-queue.ts";
import type { Answer } from "./cockpit-commands.ts";

export const managerThreads = ["manager", "general"] as const;
export type ManagerThread = typeof managerThreads[number];
export const isManagerThread = (id: string): id is ManagerThread => id === "manager" || id === "general";
type Send = Extract<Command, { type: "message.send" }>;
type Delivery = ManagerChatDelivery & { state: "waiting" | "arrived" | "failed" | "uncertain" };
type Row = {
  id: string; receipt: string; endpoint: string; request: string; text: string; uploads: string[];
  at: number; attemptedAt: number; confirmedAt?: number; delivery: Delivery;
};
const PREFIX = "manager.chat.message.";
const ECHO_WAIT_MS = 60_000;
const CONFIRMED_WAIT_MS = 15 * ECHO_WAIT_MS;
const REQUEST_PREFIX = "manager.chat.request.";
const RECEIPT_PREFIX = "manager.chat.receipt.";
export const MANAGER_PAGE_MESSAGES = 50;
export const MANAGER_PAGE_ENTRIES = 900;
export const SESSION_MANAGER_POINTER = "The Manager answers on its page.";
const requestKey = (key: string) => REQUEST_PREFIX + createHash("sha256").update(key).digest("hex");
const receiptKey = (id: string) => RECEIPT_PREFIX + id;
const seal = (row: string) => ({ table: "settings", row, column: "value" });
const wireId = (id: string) => "m" + BigInt("0x" + createHash("sha256").update(id).digest("hex").slice(0, 32)).toString();
const waiting: Delivery = { state: "waiting", at: null, reason: null, echoId: null };
const uncertain: Delivery = { ...waiting, state: "uncertain" };
const failed = (reason: string): Delivery => ({ ...waiting, state: "failed", reason });
const reasons: Readonly<Record<string, string>> = {
  no_pane: "The Manager has no window for this message.",
  draft_present: "There is a draft in the Manager’s window.",
  menu_open: "The Manager’s window has a menu open.",
  no_input_box: "The Manager’s window has no input box.",
  node_offline: "The Manager’s node is offline.",
  unknown_upload: "The file is no longer available.",
  not_yours: "The file belongs to another device.",
  expired: "The send expired.",
  too_many: "There are too many files.",
  too_large: "The file is too large.",
  too_long: "The message is too long.",
  empty: "The message is empty.",
  busy: "The Manager is busy.",
  denied: "The Manager’s node refused the send.",
  cancelled: "The send was cancelled.",
};
const slashCommand = /^\/[\p{L}\p{N}_:-]+(?:\s|$)/u;
const noteKind = (entry: ObservedMessage) => managerChatSource(entry)?.kind
  ?? (entry.author.kind === "system" || entry.author.kind === "peer" || entry.kind === "activity" ? entry.kind : null);
export const managerMessageCount = (entry: ObservedMessage) =>
  noteKind(entry) ? 0 : entry.kind === "file" ? entry.attachments?.length ?? 0 : 1;
const reasonOf = (problem: string) => reasons[problem] ?? "The Manager could not receive the message.";

const base = {
  audience: { kind: "owner" as const }, decisionId: null, attachment: null, model: null, page: null,
  label: null, threadCard: null, readBack: null, actions: [], addressee: null,
};
const sent = (row: Row): Message => ({ ...base, id: row.id, author: owner("You"), at: stamp(row.at), text: row.text, delivery: { ...row.delivery, ...(row.delivery.state === "waiting" || row.delivery.state === "uncertain" ? { receiptTag: row.receipt } : {}) } });
const response = (row: Row): Answer => ({
  status: 200,
  body: { ok: row.delivery.state === "waiting" || row.delivery.state === "arrived", message: sent(row), events: [], receipt: null, laneId: null } satisfies CommandResult,
});
const refuse = (status: 400 | 403 | 409, code: "badRequest" | "step_up_required" | "idempotencyKeyReused", words: string): Answer =>
  ({ status, body: cockpitProblem(status, code, words) });

type ManagerChatOptions = {
  store: Store;
  queue: ManagerQueue | null | undefined;
  now: () => number;
  changed: () => void;
  sendToManager: (caller: PersonSession, text: string, key: string, uploads: string[], receipt: string) => Promise<SendResult>;
  attachmentURL: (id: string) => string;
};

/** An owner-only view of observed messages and this hub's send receipts. SQLite settings hold the sealed records
 * and their indexes so older hubs can open the same database. Request and echo indexes never carry message text. */
export class ManagerChat {
  #commands: CommandStore;
  #running = new Map<string, Promise<Answer>>();
  #echoTimers = new Map<string, NodeJS.Timeout>();
  #o: ManagerChatOptions;

  constructor(options: ManagerChatOptions) {
    this.#o = options;
    this.#commands = new CommandStore(options.store);
    for (const row of storedRows(this.#o.store)) this.#awaitEcho(this.#current(row));
  }

  stop() {
    for (const timer of this.#echoTimers.values()) clearTimeout(timer);
    this.#echoTimers.clear();
  }

  async send(caller: PersonSession, command: Send, key: string | null): Promise<Answer> {
    if (!key) return refuse(400, "badRequest", "This message needs an Idempotency-Key.");
    const body = command as Record<string, unknown>;
    const index = requestKey(key);
    const previous = this.#o.store.setting<{ id: string; fingerprint: string; receipt: string }>(index);
    if (previous) {
      if (this.#commands.compare(previous, body) !== "same") return refuse(409, "idempotencyKeyReused", "This Idempotency-Key was used for another command.");
      const running = this.#running.get(previous.receipt);
      if (running) return running;
      const row = this.#read(previous.id);
      if (!row || row.receipt !== previous.receipt) {
        return refuse(409, "idempotencyKeyReused", "This message has since been tried again.");
      }
      return response(this.#current(row));
    }
    const retry = command.retryMessageId ? this.#read(command.retryMessageId) : null;
    if (command.retryMessageId && (!retry || this.#current(retry).delivery.state !== "failed" || this.#running.has(retry.receipt))) {
      return refuse(400, "badRequest", "Only a message that could not be sent can be tried again.");
    }
    const text = stripManagerMark(pasteText(retry?.text ?? command.text));
    if (slashCommand.test(text.trimStart())) {
      return refuse(400, "badRequest", "Commands that start with / work only in the Manager's own window.");
    }
    if (command.attachment) return refuse(400, "badRequest", "Upload the file before sending it to the Manager.");
    const receipt = randomUUID().replaceAll("-", "");
    const row: Row = {
      id: retry?.id ?? wireId(receipt), receipt, endpoint: caller.endpoint.id, request: key,
      at: retry?.at ?? this.#o.now(), attemptedAt: this.#o.now(), text,
      uploads: retry?.uploads ?? command.uploadIds ?? [], delivery: waiting,
    };
    this.#o.store.transaction(() => {
      this.#write(row);
      this.#o.store.saveSetting(index, { id: row.id, fingerprint: this.#commands.fingerprint(body), receipt });
      this.#o.store.saveSetting(receiptKey(receipt), row.id);
    }, "immediate");
    const running = this.#deliver(row, caller);
    this.#running.set(receipt, running);
    this.#o.changed();
    try { return await running; }
    finally { this.#running.delete(receipt); }
  }

  async #deliver(row: Row, caller: PersonSession): Promise<Answer> {
    const result = await this.#o.sendToManager(caller, row.text, row.request, row.uploads, row.receipt)
      .catch((): SendResult => ({ ok: false, problem: "uncertain" }));
    const current = this.#read(row.id) ?? row;
    if (current.delivery.state !== "waiting") return response(current);
    let delivery: Delivery = waiting;
    if ("delivery" in result && result.delivery?.state === "given_up") delivery = failed(reasonOf(result.delivery.why ?? ""));
    else if ("delivery" in result && result.delivery?.state === "uncertain") delivery = uncertain;
    else if (!result.ok && result.problem !== "duplicate") {
      delivery = result.problem === "uncertain" || result.problem === "not_submitted" ? uncertain : failed(reasonOf(result.problem));
    }
    const confirmedAt = "at" in result && !result.delivery ? result.at : current.confirmedAt;
    const saved: Row = { ...current, delivery, ...(confirmedAt === undefined ? {} : { confirmedAt }) };
    this.#write(saved);
    this.#awaitEcho(saved);
    this.#o.changed();
    if (!result.ok && result.problem === "step_up") return refuse(403, "step_up_required", "This command needs a fresh passkey.");
    return response(saved);
  }

  observe(messages: readonly ObservedMessage[]) {
    for (const message of messages) {
      const receipt = managerChatSource(message)?.receipt;
      if (receipt) this.#join(receipt, message.id, message.at);
    }
  }

  observeSession(item: { id: string; at: number; role: string; by?: string; text: string }) {
    if (item.role !== "principal" || item.by !== "owner") return;
    this.#joinSession(item.id, item.text, item.at);
  }

  /** The relay sends the recorded receipt alongside the entry, never embedded in the person's words. */
  relayReceipt(item: Record<string, unknown>): string | undefined {
    if (item.kind !== "user" || item.by !== "owner" || item.parentToolUseId != null
        || typeof item.itemId !== "string" || typeof item.text !== "string") return;
    return this.#joinSession(item.itemId, item.text, this.#o.now());
  }

  #joinSession(id: string, text: string, at: number): string | undefined {
    const receipt = managerEchoId(text);
    if (!receipt) return;
    const joined = this.#join(receipt, id, at);
    if (joined?.changed) this.#o.changed();
    return joined ? receipt : undefined;
  }

  #join(receipt: string, echoId: string, at: number): { row: Row; changed: boolean } | null {
    const id = this.#o.store.setting<string>(receiptKey(receipt));
    const row = id ? this.#read(id) : null;
    if (!row || row.receipt !== receipt || row.delivery.state === "failed") return null;
    if (row.delivery.echoId !== null) return row.delivery.echoId === echoId ? { row, changed: false } : null;
    const timer = this.#echoTimers.get(receipt);
    if (timer) clearTimeout(timer);
    this.#echoTimers.delete(receipt);
    const arrived = { ...row, delivery: { state: "arrived" as const, at: stamp(at), reason: null, echoId } };
    this.#write(arrived);
    return { row: arrived, changed: true };
  }

  queueChanged({ row: queued, view }: QueueChange) {
    const index = this.#o.store.setting<{ id: string }>(requestKey(queued.requestId));
    const row = index && this.#read(index.id);
    if (!row || row.endpoint !== queued.endpointId || row.request !== queued.requestId) return;
    this.#awaitEcho(this.#current(row, view));
    this.#o.changed();
  }

  #current(row: Row, event?: QueueChange["view"]): Row {
    if (row.delivery.state === "arrived" || row.delivery.state === "failed") return row;
    const queued = this.#o.queue?.byRequest(row.endpoint, row.request);
    const view = event ?? (queued && this.#o.queue?.view(queued.deliveryId));
    const submission = this.#o.store.send(`${row.endpoint}:${row.request}`);
    const confirmedAt = row.confirmedAt ?? (submission?.state === "done" ? submission.typedAt ?? submission.at : undefined)
      ?? (view && (view.state === "typed" || view.state === "held" || view.state === "delivered") ? view.at ?? queued?.updatedAt : undefined);
    let delivery = row.delivery;
    if (view?.state === "given_up") delivery = failed(reasonOf(view.why ?? ""));
    else if (view?.state === "uncertain" && confirmedAt === undefined) delivery = uncertain;
    else if (delivery.state === "waiting" && !this.#running.has(row.receipt)) {
      const deadline = this.#echoDeadline({ ...row, ...(confirmedAt === undefined ? {} : { confirmedAt }) });
      if (deadline !== null && this.#o.now() >= deadline) delivery = uncertain;
    }
    if (delivery === row.delivery && confirmedAt === row.confirmedAt) return row;
    const saved = { ...row, delivery, ...(confirmedAt === undefined ? {} : { confirmedAt }) };
    this.#write(saved);
    return saved;
  }

  #echoDeadline(row: Row): number | null {
    if (row.confirmedAt !== undefined) return row.confirmedAt + CONFIRMED_WAIT_MS;
    const queued = this.#o.queue?.byRequest(row.endpoint, row.request);
    return queued ? null : row.attemptedAt + ECHO_WAIT_MS;
  }

  #awaitEcho(row: Row) {
    if (row.delivery.state !== "waiting" || this.#echoTimers.has(row.receipt)) return;
    const deadline = this.#echoDeadline(row);
    if (deadline === null || deadline <= this.#o.now()) return;
    this.#echoTimers.set(row.receipt, setTimeout(() => {
      this.#echoTimers.delete(row.receipt);
      const current = this.#read(row.id);
      if (current) this.#awaitEcho(this.#current(current));
      this.#o.changed();
    }, deadline - this.#o.now()).unref());
  }

  #recent(): Row[] {
    const recent = this.#o.store.db.prepare("SELECT key FROM settings WHERE key GLOB ? ORDER BY rowid DESC LIMIT 150")
      .all(PREFIX + "*") as { key: string }[];
    return recent.reverse().flatMap(({ key }) => {
      const row = this.#read(key.slice(PREFIX.length));
      return row ? [row] : [];
    });
  }

  #write(row: Row) {
    const key = PREFIX + row.id;
    this.#o.store.saveSetting(key, this.#o.store.seals.seal(JSON.stringify(row), seal(key)));
  }

  #read(id: string): Row | null { return readRow(this.#o.store, PREFIX + id); }

  pendingRows(entries: readonly ObservedMessage[]): number {
    const echoes = new Set(entries.map(entry => managerChatSource(entry)?.receipt));
    return this.#recent().filter(row => row.delivery.state !== "arrived" && !echoes.has(row.receipt)).length;
  }

  view(id: ManagerThread, entries: readonly ObservedMessage[], sub: string, nextCursor: string | null, includeSends: boolean, limit = MANAGER_PAGE_MESSAGES, includeArrived = false): ThreadView {
    // At most the same number of send rows as recent transcript entries. Older matched rows travel with their echo.
    const recent = includeSends ? this.#recent() : [];
    const rows = new Map<string, Row>();
    for (const entry of entries) {
      const receipt = managerChatSource(entry)?.receipt;
      const row = receipt && this.#join(receipt, entry.id, entry.at);
      if (row) rows.set(entry.id, row.row);
    }
    const used = new Set([...rows.values()].map(row => row.id));
    const room = Math.max(0, limit - entries.reduce((sum, entry) => sum + managerMessageCount(entry), 0));
    const candidates = recent.filter(row => !used.has(row.id) && (row.delivery.state !== "arrived" || includeArrived))
      .map(row => this.#current(row));
    const unjoined = room ? candidates.sort((a, b) => Number(a.delivery.state !== "arrived") - Number(b.delivery.state !== "arrived")).slice(-room) : [];
    const combined = [
      ...entries.map(entry => ({ at: entry.at, entry, row: rows.get(entry.id) })),
      ...unjoined.map(row => ({ at: row.at, entry: null, row })),
    ].sort((a, b) => a.at - b.at);
    const messages: Message[] = [];
    let group: Message | undefined;
    for (const { entry, row } of combined) {
      if (row) { messages.push(sent(row)); group = undefined; continue; }
      if (!entry) continue;
      const source = managerChatSource(entry);
      const note = noteKind(entry);
      if (note) {
        const sender = note === "lane-event" ? "Fleet" : entry.author.kind === "agent" ? "Manager" : entry.author.name;
        const item: ManagerChatNote = {
          id: wireId("source:" + entry.id), sender: clip(sender, 64), kind: note, at: stamp(entry.at),
          text: redactKeyMaterial(source?.text ?? entry.text),
        };
        if (!group) {
          group = { ...base, id: wireId("note:" + entry.id), author: managerActor(), at: item.at, text: "", notes: [] };
          messages.push(group);
        }
        group.notes?.push(item);
        const count = group.notes?.length ?? 0;
        group.text = `${count} ${count === 1 ? "note" : "notes"} between agents`;
      } else {
        group = undefined;
        const actor = entry.author.kind === "principal" ? owner("You") : managerActor();
        if (entry.kind === "file") {
          for (const [i, file] of (entry.attachments ?? []).entries()) {
            const name = file.name.slice(0, 200);
            messages.push({
              ...base, id: wireId(`file:${entry.id}:${i}`), author: actor, at: stamp(entry.at),
              text: file.caption ? `${name} — ${file.caption}` : name,
              attachment: file.id ? { name, url: this.#o.attachmentURL(file.id) } : null,
            });
          }
        } else {
          const file = entry.attachments?.find(item => item.id);
          messages.push({
            ...base, id: wireId("item:" + entry.id), author: actor, at: stamp(entry.at), text: entry.text,
            attachment: file?.id ? { name: file.name.slice(0, 200), url: this.#o.attachmentURL(file.id) } : null,
          });
        }
      }
    }
    return bounded({
      id, title: "Manager", sub, scope: "manager", placeholder: "Tell the Manager what to do",
      reading: null, since: null, pinned: null, agents: null, suggestions: [], messages, nextCursor,
    });
  }
}

function readRow(store: Store, key: string): Row | null {
  const sealed = store.setting<string>(key);
  if (sealed === null) return null;
  try { return JSON.parse(store.seals.open(sealed, seal(key))) as Row; }
  catch { return null; }
}

const keys = (store: Store, prefix: string) => (store.db.prepare("SELECT key FROM settings WHERE key GLOB ?").all(prefix + "*") as { key: string }[]);
function storedRows(store: Store): Row[] {
  return keys(store, PREFIX).flatMap(({ key }) => {
    const row = readRow(store, key);
    return row ? [row] : [];
  });
}

export function pruneManagerChat(store: Store, now: number) {
  const before = now - 30 * 24 * 3_600_000;
  const expired = new Set(storedRows(store).filter(row => row.attemptedAt < before && row.delivery.state !== "waiting").map(row => row.id));
  if (!expired.size) return;
  const drop = store.db.prepare("DELETE FROM settings WHERE key = ?");
  store.transaction(() => {
    for (const id of expired) drop.run(PREFIX + id);
    for (const { key } of keys(store, REQUEST_PREFIX)) {
      const request = store.setting<{ id: string }>(key);
      if (request && expired.has(request.id)) drop.run(key);
    }
    for (const { key } of keys(store, RECEIPT_PREFIX)) {
      const id = store.setting<string>(key);
      if (id && expired.has(id)) drop.run(key);
    }
  }, "immediate");
}

const PAGE_BYTES = 256 * 1024;
const NOTE_BYTES = 8 * 1024;
const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;
function clip(text: string, budget: number): string {
  if (jsonBytes(text) <= budget) return text;
  const characters = Array.from(text);
  let low = 0, high = characters.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = characters.slice(0, mid).join("") + `… ${characters.length - mid} more characters`;
    if (jsonBytes(candidate) <= budget) low = mid;
    else high = mid - 1;
  }
  return characters.slice(0, low).join("") + `… ${characters.length - low} more characters`;
}

function bounded(view: ThreadView): ThreadView {
  const clean = redactFeed(view) as ThreadView;
  const fields = clean.messages.flatMap<{ row: { text: string }; max: number }>(row => row.notes?.length
    ? row.notes.map(note => ({ row: note, max: NOTE_BYTES }))
    : [{ row, max: PAGE_BYTES }]);
  const originals = fields.map(({ row }) => {
    const text = row.text;
    row.text = "";
    return text;
  });
  const budget = PAGE_BYTES - Buffer.byteLength(JSON.stringify(clean));
  const costs = originals.map(jsonBytes);
  let low = 0, high = PAGE_BYTES;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const used = costs.reduce((total, cost, i) => total + Math.min(cost, fields[i]?.max ?? PAGE_BYTES, mid), 0);
    if (used <= budget) low = mid;
    else high = mid - 1;
  }
  fields.forEach(({ row, max }, i) => { row.text = clip(originals[i] ?? "", Math.min(max, Math.max(32, low))); });
  return clean;
}
