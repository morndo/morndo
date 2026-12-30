import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { managerEchoId, markManagerSend, stripManagerMark } from "../../hub/src/adapters/claude-sessions.ts";
import { redactSessionFrame } from "../../hub/src/adapters/view-redact.ts";
import type { Event, LaneSession, Message } from "@morndo/cockpit-api";
import type { CreateParams, InitializeParams, SessionResult, SessionState, SubscribeResult } from "@morndo/session-api";
import { SessionRpc, type SessionNotice } from "./session-rpc.ts";
import type { World } from "./world.ts";

export type SessionHost = { socketPath: string; cwd: string; allowTerminalLanes?: boolean };
type Tracked = {
  world: World;
  laneId: string;
  session: LaneSession;
  undone: boolean;
  onState?: (state: SessionState) => void;
};
type LaneAct = "stop" | "restart";
const ended = (state: SessionState) => state === "exited" || state === "failed";
const identity = { protocolVersion: "1.0", client: { name: "cockpit-standin", version: "1" } } satisfies InitializeParams;

/** Owns the sessions filed by the stand-in and follows their state independently of relay clients. */
export class LaneSessions {
  private readonly host: SessionHost | undefined;
  private readonly publish: (world: World, events: Event[]) => void;
  private readonly sessions = new Map<string, Tracked>();
  private readonly managerSends = new Map<string, { tracked: Tracked; message: Message }>();
  private readonly busy = new Map<string, Promise<void>>();
  private readonly pendingActs = new Map<string, { action: LaneAct }>();
  private readonly restartLinks = new Set<SessionRpc>();
  private readonly creating = new Map<string, { cancelled: boolean }>();
  private link?: { rpc: SessionRpc; ready: Promise<unknown> };
  private closing = false;

  constructor(host: SessionHost | undefined, publish: (world: World, events: Event[]) => void) {
    this.host = host;
    this.publish = publish;
  }

  canUse(world: World, sessionId: string, person: string): boolean {
    const tracked = this.sessions.get(sessionId);
    return tracked?.world === world && !tracked.undone && world.canUseLaneSession(tracked.laneId, sessionId, person);
  }

  file(world: World, laneId: string): void {
    if (!world.sessionWork(laneId) || this.closing) return;
    if (!this.host) { world.updateLaneSession(laneId, null); return; }
    const cwd = resolve(this.host.cwd, laneId);
    const current = this.creating.get(laneId);
    if (current && !current.cancelled) return;
    const creation = { cancelled: false };
    this.creating.set(laneId, creation);
    this.run(laneId, async () => {
      let tracked: Tracked | undefined;
      let nextSeq: number | undefined;
      try {
        if (creation.cancelled) return;
        const rpc = await this.connect();
        await mkdir(cwd, { recursive: true });
        const work = world.sessionWork(laneId);
        if (!work || creation.cancelled) return;
        const params: CreateParams = { engine: work.engine, cwd, title: work.text };
        if (work.engine === "pty") params.pty = { command: [process.env.SHELL ?? "/bin/sh", "-l"], cols: 120, rows: 32 };
        const { session } = await rpc.request<SessionResult>("session.create", { ...params });
        tracked = {
          world, laneId, undone: creation.cancelled,
          session: { sessionId: session.sessionId, engine: session.engine, state: session.state, host: "local" },
        };
        this.sessions.set(session.sessionId, tracked);
        nextSeq = session.lastSeq + 1;
        if (!tracked.undone && session.engine === "claude" && !ended(session.state)) {
          await rpc.request("session.send", { sessionId: session.sessionId, text: work.text });
        }
      } catch {
        if (!tracked) {
          if (!creation.cancelled) this.publish(world, world.updateLaneSession(laneId, null));
          return;
        }
      } finally {
        if (this.creating.get(laneId) === creation) this.creating.delete(laneId);
      }
      this.update(tracked, tracked.session.state);
      const rpc = await this.connect();
      this.follow(rpc, tracked, nextSeq);
    });
  }

  sendManager(world: World, message: Message): void {
    const sessionId = world.managerSession?.sessionId;
    const tracked = sessionId ? this.sessions.get(sessionId) : undefined;
    const receipt = message.delivery?.receiptTag;
    if (!sessionId || !tracked || tracked.world !== world || !receipt) return;
    this.managerSends.set(receipt, { tracked, message });
    this.run(tracked.laneId, async () => {
      try {
        const rpc = await this.connect();
        await rpc.request("session.send", { sessionId, text: markManagerSend(stripManagerMark(message.text), receipt) });
      } catch {
        if (message.delivery?.state !== "waiting") return;
        message.delivery = { ...message.delivery, state: "uncertain" };
        this.publishManagerChat(world);
      }
    });
  }

  managerFrame(world: World, person: string, sessionId: string, frame: unknown): unknown {
    if (world.managerSession?.sessionId !== sessionId) return frame;
    const tracked = this.sessions.get(sessionId);
    return redactSessionFrame(frame, item => tracked?.world === world && person === world.owner.id
      ? this.managerEcho(tracked, item) : undefined);
  }

  private managerEcho(tracked: Tracked, item: unknown): string | undefined {
    if (!item || typeof item !== "object") return;
    const { kind, by, itemId, parentToolUseId, text } = item as Record<string, unknown>;
    if (kind !== "user" || by !== identity.client.name || parentToolUseId != null
        || typeof itemId !== "string" || typeof text !== "string") return;
    const receipt = managerEchoId(text);
    const send = receipt ? this.managerSends.get(receipt) : undefined;
    if (!receipt || !send || send.tracked !== tracked) return;
    const echoId = send.message.delivery?.echoId;
    if (echoId) return echoId === itemId ? receipt : undefined;
    send.message.delivery = { state: "arrived", at: new Date().toISOString(), reason: null, echoId: itemId };
    this.publishManagerChat(tracked.world);
    return receipt;
  }

  private publishManagerChat(world: World): void {
    this.publish(world, ["manager", "general"].map(threadId => ({ type: "thread.changed", threadId })));
  }

  /** A queued removal runs after any creation that can still return a session ID. */
  remove(world: World, laneId: string): void {
    const creation = this.creating.get(laneId);
    const tracked = this.forLane(world, laneId);
    if (!creation && !tracked) return;
    if (creation) creation.cancelled = true;
    if (tracked && !ended(tracked.session.state)) tracked.undone = true;
    this.run(laneId, async () => {
      const session = tracked ?? this.forLane(world, laneId);
      if (session && !ended(session.session.state)) {
        session.undone = true;
        this.stopUndone(await this.connect(), session);
      }
    });
  }

  /** Admit the next act against the queued work, even if that work has yet to change the lane's state. */
  act(world: World, laneId: string, action: LaneAct): boolean {
    const tracked = this.forLane(world, laneId);
    if (!tracked || tracked.undone || this.closing) return false;
    const pending = this.pendingActs.get(laneId);
    // Repeating the last queued act shares its scheduled transition.
    if (pending?.action === action) return true;
    if (!pending && (action === "restart") !== ended(tracked.session.state)) return false;
    const scheduled = { action };
    this.pendingActs.set(laneId, scheduled);
    this.run(laneId, async () => {
      try {
        if (action === "restart") {
          await this.restart(tracked);
        } else if (!ended(tracked.session.state)) {
          const rpc = await this.connect();
          const { sessionId, state } = tracked.session;
          await rpc.request("session.stop", { sessionId, ...(state === "starting" ? { force: true } : {}) });
          await this.untilState(tracked, ended);
        }
      } finally {
        if (this.pendingActs.get(laneId) === scheduled) this.pendingActs.delete(laneId);
      }
    });
    return true;
  }

  private async restart(tracked: Tracked): Promise<void> {
    if (!this.host) return;
    await this.connect();
    // The daemon serializes calls to a session on each connection. Keep the restart's handshake
    // off the connection that follows the lane and sends Stop.
    const rpc = new SessionRpc(this.host.socketPath, () => {});
    this.restartLinks.add(rpc);
    const close = () => {
      this.restartLinks.delete(rpc);
      rpc.close();
    };
    const reply = rpc.request("initialize", { ...identity }).then(() =>
      rpc.request<SessionResult>("session.restart", { sessionId: tracked.session.sessionId }));
    void reply.then(close, close);
    await this.untilState(tracked, state => !ended(state), reply);
  }

  private async untilState(tracked: Tracked, reached: (state: SessionState) => boolean, restart?: Promise<SessionResult>): Promise<void> {
    if (reached(tracked.session.state)) return;
    const state = Promise.withResolvers<void>();
    tracked.onState = next => { if (reached(next)) state.resolve(); };
    const timer = setTimeout(() => state.reject(new Error("The session state did not change in time.")), 32_000);
    try {
      // A restart can fail or exit without the follower seeing a live state, for example across a reconnect.
      await (restart ? Promise.race([
        state.promise,
        restart.then(({ session }) => ended(session.state) ? undefined : state.promise),
      ]) : state.promise);
    } finally {
      clearTimeout(timer);
      delete tracked.onState;
    }
  }

  private forLane(world: World, laneId: string): Tracked | undefined {
    return [...this.sessions.values()].find(item => item.world === world && item.laneId === laneId);
  }

  private stopUndone(rpc: SessionRpc, tracked: Tracked): void {
    rpc.call("session.stop", { sessionId: tracked.session.sessionId, force: true }, () => {});
  }

  /** A restarted daemon can still serve sessions held by its keepers. Follow them again by snapshot. */
  maintain(): void {
    if (this.closing || this.sessions.size === 0 || (this.link && !this.link.rpc.closed)) return;
    void this.connect().catch(() => {});
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(this.busy.values());
    try {
      if (this.sessions.size) {
        const rpc = await this.connect();
        await Promise.allSettled([...this.sessions.keys()].map(sessionId =>
          rpc.request("session.stop", { sessionId, force: true })));
      }
    } catch {
      // A disconnected host cannot accept stop calls.
    } finally {
      this.link?.rpc.close();
      for (const rpc of this.restartLinks) rpc.close();
    }
  }

  private run(laneId: string, task: () => Promise<void>): void {
    if (this.closing) return;
    const prior = this.busy.get(laneId) ?? Promise.resolve();
    const result = prior.then(task).catch(() => {}).finally(() => {
      if (this.busy.get(laneId) === result) this.busy.delete(laneId);
    });
    this.busy.set(laneId, result);
  }

  private async connect(): Promise<SessionRpc> {
    if (!this.host) throw new Error("No session host is connected.");
    if (!this.link || this.link.rpc.closed) {
      const rpc = new SessionRpc(this.host.socketPath, notice => this.notice(rpc, notice));
      const ready = rpc.request("initialize", { ...identity }).then(() => {
        for (const tracked of this.sessions.values()) {
          this.follow(rpc, tracked);
          if (tracked.undone) this.stopUndone(rpc, tracked);
        }
      }, (error: unknown) => { rpc.close(); throw error; });
      this.link = { rpc, ready };
    }
    const { rpc, ready } = this.link;
    await ready;
    return rpc;
  }

  private follow(rpc: SessionRpc, tracked: Tracked, fromSeq?: number): void {
    rpc.call("session.subscribe", { sessionId: tracked.session.sessionId, fromSeq }, reply => {
      const result = reply.result as unknown as SubscribeResult | undefined;
      const state = result?.snapshot?.session.state;
      if (state) this.update(tracked, state);
      for (const item of result?.snapshot?.items ?? []) this.managerEcho(tracked, item);
    });
  }

  private notice(rpc: SessionRpc, notice: SessionNotice): void {
    const tracked = this.sessions.get(notice.params.sessionId);
    if (!tracked) return;
    if (notice.method === "session.resync") this.follow(rpc, tracked);
    else if (notice.params.event.type === "state") this.update(tracked, notice.params.event.state);
    else if (notice.params.event.type === "item.completed") this.managerEcho(tracked, notice.params.event.item);
  }

  private update(tracked: Tracked, state: SessionState): void {
    tracked.session = { ...tracked.session, state };
    if (ended(state)) tracked.undone = false;
    const events = tracked.world.updateLaneSession(tracked.laneId, tracked.session);
    if (events.length) this.publish(tracked.world, events);
    tracked.onState?.(state);
  }
}
