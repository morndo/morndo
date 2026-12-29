import { createHash, randomUUID } from "node:crypto";
import type { Command, CommandResult, ManagerChatDelivery, ManagerChatNote, Message, ThreadView } from "@morndo/cockpit-api";
import type { Message as ObservedMessage } from "@morndo/domain";
import { managerChatSource, managerEchoId } from "../adapters/claude-sessions.ts";
import type { Store } from "../adapters/store.ts";
import type { PersonSession } from "./access-service.ts";
import { managerActor, owner } from "./cockpit-views/actors.ts";
import { cockpitProblem } from "./cockpit-views/problem.ts";
import { stamp } from "./cockpit-views/common.ts";
import { CommandStore } from "./command-store.ts";
import type { ManagerQueue } from "./manager-queue.ts";
import type { Answer } from "./cockpit-commands.ts";
import type { SendResult } from "./steering-service.ts";

export const managerThreads = ["manager", "general"] as const;
export type ManagerThread = typeof managerThreads[number];
export const isManagerThread = (id: string): id is ManagerThread => id === "manager" || id === "general";
type Send = Extract<Command, { type: "message.send" }>;
type Delivery = ManagerChatDelivery & { state: "waiting" | "arrived" | "failed" | "uncertain" };
type Row = {
  id: string; receipt: string; endpoint: string; request: string; text: string; uploads: string[];
  at: number; attemptedAt: number; delivery: Delivery;
};
const PREFIX = "manager.chat.message.";
const ECHO_WAIT_MS = 60_000;
const requestKey = (key: string) => "manager.chat.request." + createHash("sha256").update(key).digest("hex");
const receiptKey = (id: string) => "manager.chat.receipt." + id;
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
const reasonOf = (problem: string) => reasons[problem] ?? "The Manager could not receive the message.";

const base = {
  audience: { kind: "owner" as const }, decisionId: null, attachment: null, model: null, page: null,
  label: null, threadCard: null, readBack: null, actions: [], addressee: null,
};
const sent = (row: Row): Message => ({ ...base, id: row.id, author: owner("You"), at: stamp(row.at), text: row.text, delivery: { ...row.delivery, receiptTag: row.receipt } });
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
    for (const row of this.#recent()) this.#awaitEcho(row);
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
    if (command.attachment) return refuse(400, "badRequest", "Upload the file before sending it to the Manager.");
    const receipt = randomUUID().replaceAll("-", "");
    const row: Row = {
      id: retry?.id ?? wireId(receipt), receipt, endpoint: caller.endpoint.id, request: key,
      at: retry?.at ?? this.#o.now(), attemptedAt: this.#o.now(), text: retry?.text ?? command.text,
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
    if (current.delivery.state === "arrived") return response(current);
    let delivery: Delivery = waiting;
    if ("delivery" in result && result.delivery?.state === "given_up") delivery = failed(reasonOf(result.delivery.why ?? ""));
    else if ("delivery" in result && result.delivery?.state === "uncertain") delivery = uncertain;
    else if (!result.ok && result.problem !== "duplicate") {
      delivery = result.problem === "uncertain" || result.problem === "not_submitted" ? uncertain : failed(reasonOf(result.problem));
    }
    const saved = { ...current, delivery };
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
    const receipt = managerEchoId(item.text);
    if (receipt && this.#join(receipt, item.id, item.at)?.changed) this.#o.changed();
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

  queueChanged(endpoint: string, request: string) {
    const index = this.#o.store.setting<{ id: string }>(requestKey(request));
    const row = index && this.#read(index.id);
    if (row?.endpoint === endpoint && row.request === request) {
      this.#awaitEcho(row);
      this.#o.changed();
    }
  }

  #current(row: Row): Row {
    if (row.delivery.state !== "waiting") return row;
    const queued = this.#o.queue?.byRequest(row.endpoint, row.request);
    const view = queued && this.#o.queue?.view(queued.deliveryId);
    if (view?.state === "given_up") return { ...row, delivery: failed(reasonOf(view.why ?? "")) };
    if (view?.state === "uncertain") return { ...row, delivery: uncertain };
    // A submit confirmation is not an echo. If a direct/window send never appears, say what the hub knows.
    if (!this.#running.has(row.receipt) && !queued && !this.#o.store.send(`${row.endpoint}:${row.request}`)) {
      return { ...row, delivery: uncertain };
    }
    const deadline = this.#echoDeadline(row);
    if (!this.#running.has(row.receipt) && deadline !== null && this.#o.now() >= deadline) return { ...row, delivery: uncertain };
    return row;
  }

  #echoDeadline(row: Row): number | null {
    const queued = this.#o.queue?.byRequest(row.endpoint, row.request);
    if (!queued) return row.attemptedAt + ECHO_WAIT_MS;
    const state = this.#o.queue?.view(queued.deliveryId);
    return state?.state === "delivered" ? (state.at ?? queued.updatedAt) + ECHO_WAIT_MS : null;
  }

  #awaitEcho(row: Row) {
    if (row.delivery.state !== "waiting" || this.#echoTimers.has(row.receipt)) return;
    const deadline = this.#echoDeadline(row);
    if (deadline === null || deadline <= this.#o.now()) return;
    this.#echoTimers.set(row.receipt, setTimeout(() => {
      this.#echoTimers.delete(row.receipt);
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

  #read(id: string): Row | null {
    const key = PREFIX + id;
    const sealed = this.#o.store.setting<string>(key);
    if (sealed === null) return null;
    try { return JSON.parse(this.#o.store.seals.open(sealed, seal(key))) as Row; }
    catch { return null; }
  }

  view(id: ManagerThread, entries: readonly ObservedMessage[], sub: string, nextCursor: string | null, includeSends: boolean): ThreadView {
    // At most the same number of send rows as recent transcript entries. Older matched rows travel with their echo.
    const recent = includeSends ? this.#recent() : [];
    const rows = new Map<string, Row>();
    for (const entry of entries) {
      const receipt = managerChatSource(entry)?.receipt;
      const row = receipt && this.#join(receipt, entry.id, entry.at);
      if (row) rows.set(entry.id, row.row);
    }
    const used = new Set([...rows.values()].map(row => row.id));
    const unjoined = recent.filter(row => !used.has(row.id)).map(row => this.#current(row));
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
      const note = source?.kind ?? (entry.author.kind === "system" || entry.author.kind === "peer" || entry.kind === "activity" ? entry.kind : null);
      if (note) {
        const sender = note === "lane-event" ? "Fleet" : entry.author.kind === "agent" ? "Manager" : entry.author.name;
        const item: ManagerChatNote = { sender, kind: note, at: stamp(entry.at), text: source?.text ?? entry.text };
        if (!group) {
          group = { ...base, id: wireId("note:" + entry.id), author: managerActor(), at: item.at, text: "", notes: [] };
          messages.push(group);
        }
        group.notes?.push(item);
        const count = group.notes?.length ?? 0;
        group.text = `${count} ${count === 1 ? "note" : "notes"} between agents`;
      } else {
        group = undefined;
        const file = entry.attachments?.find(item => item.id);
        messages.push({
          ...base, id: wireId("item:" + entry.id), author: entry.author.kind === "principal" ? owner("You") : managerActor(),
          at: stamp(entry.at), text: entry.text, attachment: file?.id ? { name: file.name.slice(0, 200), url: this.#o.attachmentURL(file.id) } : null,
        });
      }
    }
    return {
      id, title: "Manager", sub, scope: "manager", placeholder: "Tell the Manager what to do",
      reading: null, since: null, pinned: null, agents: null, suggestions: [], messages, nextCursor,
    };
  }
}
