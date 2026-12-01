import type {
  ActionParams, ActionResult, AnswerParams, EventEnvelope, HistoryParams, HistoryResult, InitializeParams, InputParams,
  ItemParams, ItemResult, ResizeParams, SendParams, SessionParams, SessionSnapshot, SubscribeParams,
} from "@morndo/session-api";
import { action, envelope, initialized, item, readEvent, record, sequence, snapshot } from "./relay-wire.ts";

type Applied = { ok: true };
type Methods = {
  "session.history": [HistoryParams, HistoryResult];
  "session.item": [ItemParams, ItemResult];
  "session.send": [SendParams, Applied];
  "session.interrupt": [SessionParams, Applied];
  "session.input": [InputParams, Applied];
  "session.resize": [ResizeParams, Applied];
  "session.action": [ActionParams, ActionResult];
  "session.answer": [AnswerParams, { ok?: true }];
};

type Method = keyof Methods;

export type RelayStatus = "connecting" | "live" | "reconnecting" | "signedOut" | "forbidden" | "unavailable";
export type RelaySocketEvents = { open: () => void; message: (data: unknown) => void; close: (code: number) => void };
type RelaySocket = { send(data: string): void; close(): void };
type Options = {
  sessionId: string;
  onSnapshot(snapshot: SessionSnapshot): void;
  onEvent(event: EventEnvelope): void;
  onStatus(status: RelayStatus): void;
  connect?: (events: RelaySocketEvents) => RelaySocket;
};
type Link = { socket: RelaySocket | null; ready: boolean; subscribing: boolean };
type Pending = {
  write: boolean;
  timer: ReturnType<typeof setTimeout>;
  accept(result: unknown): void;
  refuse(error: RelayError): void;
};

const READS: ReadonlySet<Method> = new Set(["session.history", "session.item", "session.action"]);
const CALL_TIMEOUT_MS = 30_000;
const RETRY_MS = [250, 500, 1000, 2000, 5000] as const;
// -32053: the hub is updating and forwarded nothing. The same call is sent again in a second, for a minute at most.
const UPDATING = -32053;
const UPDATING_WAIT_MS = 1_000;
const UPDATING_BUDGET_MS = 60_000;

export class RelayError extends Error {
  readonly code: number | null;
  readonly data: unknown;
  readonly uncertain: boolean;

  constructor(message: string, code: number | null = null, data?: unknown, uncertain = false) {
    super(message);
    this.code = code;
    this.data = data;
    this.uncertain = uncertain;
  }
}

function browserSocket(events: RelaySocketEvents): RelaySocket {
  const location = (globalThis as { location?: { href: string } }).location;
  const url = new URL("/api/cockpit/sessions", location?.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url);
  ws.onopen = events.open;
  ws.onmessage = event => events.message(event.data as unknown);
  ws.onclose = event => events.close(event.code);
  return ws;
}

function validResult(method: Method, value: unknown): boolean {
  if (!record(value)) return false;
  if (method === "session.history") return Array.isArray(value.items) && value.items.every(item) && typeof value.more === "boolean";
  if (method === "session.item") return item(value.item);
  if (method === "session.action") return action(value.action);
  if (method === "session.answer") return true;
  return value.ok === true;
}

/** One relay connection for one open lane. Only subscriptions are restored on reconnect. */
export class SessionRelay {
  readonly #options: Options;
  readonly #pending = new Map<number, Pending>();
  #link: Link | null = null;
  #reconnect: ReturnType<typeof setTimeout> | null = null;
  #opening: ReturnType<typeof setTimeout> | null = null;
  #nextSeq: number | null = null;
  #id = 0;
  #attempt = 0;
  #started = false;
  #ended = false;

  constructor(options: Options) {
    this.#options = options;
  }

  start(): void {
    if (this.#started || this.#ended) return;
    this.#started = true;
    this.#options.onStatus("connecting");
    this.#open();
  }

  close(): void {
    this.#end();
  }

  async call<M extends Method>(method: M, params: Methods[M][0]): Promise<Methods[M][1]> {
    const started = Date.now();
    for (;;) {
      try {
        return await this.#callOnce(method, params);
      } catch (error) {
        const updating = error instanceof RelayError && error.code === UPDATING;
        if (!updating || this.#ended || Date.now() - started + UPDATING_WAIT_MS > UPDATING_BUDGET_MS) throw error;
        await new Promise(resolve => setTimeout(resolve, UPDATING_WAIT_MS));
      }
    }
  }

  #callOnce<M extends Method>(method: M, params: Methods[M][0]): Promise<Methods[M][1]> {
    const link = this.#link;
    if (!link?.ready || link.subscribing) return Promise.reject(new RelayError("The session is reconnecting."));
    const write = !READS.has(method);
    return new Promise((resolve, reject) => {
      this.#request(link, method, params, write, value => {
        if (validResult(method, value)) resolve(value as Methods[M][1]);
        else reject(this.#lost(write, "The session host sent an unreadable reply."));
      }, reject);
    });
  }

  #open(): void {
    this.#reconnect = null;
    if (this.#ended) return;
    const link: Link = { socket: null, ready: false, subscribing: false };
    this.#link = link;
    try {
      link.socket = (this.#options.connect ?? browserSocket)({
        open: () => this.#initialize(link),
        message: data => { if (this.#link === link) this.#message(link, data); },
        close: code => this.#lostLink(link, code),
      });
      this.#opening = setTimeout(() => this.#lostLink(link, 1006), CALL_TIMEOUT_MS);
    } catch {
      this.#lostLink(link, 1006);
    }
  }

  #initialize(link: Link): void {
    if (this.#link !== link) return;
    this.#clearOpening();
    const params: InitializeParams = {
      protocolVersion: "1.0", client: { name: "Morndo Web", version: "1.0" },
    };
    this.#request(link, "initialize", params, false, value => {
      if (initialized(value)) this.#subscribe(link);
      else this.#lostLink(link, 1006, "unavailable");
    }, error => this.#subscriptionFailed(link, error));
  }

  #subscribe(link: Link): void {
    if (this.#link !== link || link.subscribing) return;
    const from = this.#nextSeq;
    link.subscribing = true;
    const params: SubscribeParams = {
      sessionId: this.#options.sessionId, ...(from === null ? {} : { fromSeq: from }),
    };
    this.#request(link, "session.subscribe", params, false, value => {
      link.subscribing = false;
      if (!record(value) || !sequence(value.nextSeq) || value.nextSeq < 1) {
        this.#lostLink(link, 1012, "unavailable");
        return;
      }
      if (value.mode === "snapshot" && snapshot(value.snapshot) && value.snapshot.session.sessionId === this.#options.sessionId
        && value.nextSeq === value.snapshot.session.lastSeq + 1) {
        this.#nextSeq = value.nextSeq;
        this.#options.onSnapshot(value.snapshot);
      } else if (value.mode === "replay" && from !== null && value.nextSeq === from) {
        this.#nextSeq = from;
      } else {
        this.#lostLink(link, 1012, "unavailable");
        return;
      }
      link.ready = true;
      this.#attempt = 0;
      this.#options.onStatus("live");
    }, error => this.#subscriptionFailed(link, error));
  }

  #subscriptionFailed(link: Link, error: RelayError): void {
    if (this.#link !== link) return;
    if (error.code === -32050) this.#end("forbidden");
    else this.#lostLink(link, 1006, "unavailable");
  }

  #request(link: Link, method: string, params: object, write: boolean, accept: Pending["accept"], refuse: Pending["refuse"]): void {
    const id = ++this.#id;
    const timer = setTimeout(() => {
      if (!this.#pending.delete(id)) return;
      refuse(this.#lost(write, "The session host did not answer."));
    }, CALL_TIMEOUT_MS);
    this.#pending.set(id, { timer, write, accept, refuse });
    try {
      if (!link.socket) throw new Error("No relay socket");
      link.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    } catch {
      const pending = this.#take(id);
      pending?.refuse(new RelayError("The session connection is unavailable."));
    }
  }

  #take(id: number): Pending | undefined {
    const pending = this.#pending.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(id);
    }
    return pending;
  }

  #message(link: Link, data: unknown): void {
    if (typeof data !== "string") return;
    let frame: unknown;
    try { frame = JSON.parse(data) as unknown; } catch { return; }
    if (!record(frame) || frame.jsonrpc !== "2.0") return;
    if (sequence(frame.id)) {
      const pending = this.#take(frame.id);
      if (!pending) return;
      const hasResult = Object.hasOwn(frame, "result");
      const hasError = Object.hasOwn(frame, "error");
      if (!hasResult && record(frame.error) && typeof frame.error.code === "number" && Number.isInteger(frame.error.code)
        && typeof frame.error.message === "string") {
        pending.refuse(new RelayError(frame.error.message, frame.error.code, frame.error.data, record(frame.error.data) && frame.error.data.executed === "maybe"));
      } else if (hasResult && !hasError) pending.accept(frame.result);
      else pending.refuse(this.#lost(pending.write, "The session host sent an unreadable reply."));
      return;
    }
    if (!record(frame.params) || frame.params.sessionId !== this.#options.sessionId) return;
    if (frame.method === "session.unsubscribed" && frame.params.reason === "forbidden") {
      this.#end("forbidden");
      return;
    }
    if (!link.ready || link.subscribing) return;
    if (frame.method === "session.resync" && sequence(frame.params.lastSeq)) this.#refresh(link);
    if (frame.method === "session.event") {
      if (!envelope(frame.params) || this.#nextSeq === null) { this.#refresh(link); return; }
      if (frame.params.seq < this.#nextSeq) return;
      if (frame.params.seq > this.#nextSeq) { this.#refresh(link); return; }
      const event = readEvent(frame.params);
      if (event === "invalid") { this.#refresh(link); return; }
      this.#nextSeq += 1;
      if (event !== "ignore") this.#options.onEvent(event);
    }
  }

  #refresh(link: Link): void {
    this.#nextSeq = null;
    this.#options.onStatus("reconnecting");
    this.#subscribe(link);
  }

  #clearOpening(): void {
    if (this.#opening !== null) clearTimeout(this.#opening);
    this.#opening = null;
  }

  #lostLink(link: Link, code: number, status: RelayStatus = "reconnecting"): void {
    if (this.#link !== link) return;
    if (code === 4401) { this.#end("signedOut"); return; }
    if (code === 1012) this.#nextSeq = null;
    this.#dropLink();
    this.#options.onStatus(status);
    if (this.#ended) return;
    const wait = RETRY_MS[this.#attempt++] ?? RETRY_MS.at(-1);
    this.#reconnect = setTimeout(() => this.#open(), wait);
  }

  #lost(write: boolean, message: string): RelayError {
    return new RelayError(write ? "It may have reached the session. Check the conversation before trying again." : message, null, undefined, write);
  }

  #dropLink(): void {
    const link = this.#link;
    this.#link = null;
    this.#clearOpening();
    link?.socket?.close();
    for (const id of this.#pending.keys()) {
      const pending = this.#take(id);
      pending?.refuse(this.#lost(pending.write, "The session connection ended."));
    }
  }

  #end(status?: RelayStatus): void {
    this.#ended = true;
    if (this.#reconnect !== null) clearTimeout(this.#reconnect);
    this.#reconnect = null;
    this.#dropLink();
    if (status) this.#options.onStatus(status);
  }
}
