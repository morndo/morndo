import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Event, LaneSession } from "@morndo/cockpit-api";
import type { CreateParams, InitializeParams, SessionResult, SessionState, SubscribeResult } from "@morndo/session-api";
import { SessionRpc, type SessionNotice } from "./session-rpc.ts";
import type { World } from "./world.ts";

export type SessionHost = { socketPath: string; cwd: string; allowTerminalLanes?: boolean };
type Tracked = { world: World; laneId: string; session: LaneSession; undone: boolean };
const ended = (state: SessionState) => state === "exited" || state === "failed";

/** Owns the sessions filed by the stand-in and follows their state independently of relay clients. */
export class LaneSessions {
  private readonly host: SessionHost | undefined;
  private readonly publish: (world: World, events: Event[]) => void;
  private readonly sessions = new Map<string, Tracked>();
  private readonly busy = new Map<string, Promise<void>>();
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

  /** A queued removal runs after any creation that can still return a session ID. */
  remove(world: World, laneId: string): void {
    const creation = this.creating.get(laneId);
    const tracked = this.forLane(world, laneId);
    if (!creation && !tracked) return;
    if (creation) creation.cancelled = true;
    if (tracked && !ended(tracked.session.state)) tracked.undone = true;
    this.run(laneId, async () => {
      const session = this.forLane(world, laneId);
      if (session?.undone) this.stopUndone(await this.connect(), session);
    });
  }

  act(world: World, laneId: string, action: "stop" | "restart"): void {
    if (this.busy.has(laneId)) return;
    this.run(laneId, async () => {
      const tracked = this.forLane(world, laneId);
      if (!tracked || tracked.undone) return;
      const rpc = await this.connect();
      await rpc.request(`session.${action}`, { sessionId: tracked.session.sessionId });
    });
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
      const params = { protocolVersion: "1.0", client: { name: "cockpit-standin", version: "1" } } satisfies InitializeParams;
      const ready = rpc.request("initialize", { ...params }).then(() => {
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
    });
  }

  private notice(rpc: SessionRpc, notice: SessionNotice): void {
    const tracked = this.sessions.get(notice.params.sessionId);
    if (!tracked) return;
    if (notice.method === "session.resync") this.follow(rpc, tracked);
    else if (notice.params.event.type === "state") this.update(tracked, notice.params.event.state);
  }

  private update(tracked: Tracked, state: SessionState): void {
    tracked.session = { ...tracked.session, state };
    if (ended(state)) tracked.undone = false;
    const events = tracked.world.updateLaneSession(tracked.laneId, tracked.session);
    if (events.length) this.publish(tracked.world, events);
  }
}
