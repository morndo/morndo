import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Event, LaneSession, SessionEngine } from "@morndo/cockpit-api";
import type { CreateParams, InitializeParams, SessionResult, SessionState, SubscribeResult } from "@morndo/session-api";
import { SessionRpc, type SessionNotice } from "./session-rpc.ts";
import type { World } from "./world.ts";

export type SessionHost = { socketPath: string; cwd: string };
type Tracked = { world: World; laneId: string; session: LaneSession };
const ended = (state: SessionState) => state === "exited" || state === "failed";

/** Owns the sessions filed by the stand-in and follows their state independently of relay clients. */
export class LaneSessions {
  private readonly host: SessionHost | undefined;
  private readonly publish: (world: World, events: Event[]) => void;
  private readonly sessions = new Map<string, Tracked>();
  private readonly busy = new Map<string, Promise<void>>();
  private link?: { rpc: SessionRpc; ready: Promise<unknown> };
  private closing = false;

  constructor(host: SessionHost | undefined, publish: (world: World, events: Event[]) => void) {
    this.host = host;
    this.publish = publish;
  }

  canUse(world: World, sessionId: string, person: string): boolean {
    const tracked = this.sessions.get(sessionId);
    return tracked?.world === world && world.canUseLaneSession(tracked.laneId, sessionId, person);
  }

  file(world: World, laneId: string, engine: SessionEngine | undefined): void {
    const work = world.sessionWork(laneId, engine);
    if (!work || this.closing) return;
    if (!this.host) { world.updateLaneSession(laneId, null); return; }
    const cwd = resolve(this.host.cwd, laneId);
    this.run(world, laneId, async () => {
      let tracked: Tracked | undefined;
      let nextSeq: number | undefined;
      try {
        const rpc = await this.connect();
        if (!world.sessionWork(laneId, engine)) return;
        await mkdir(cwd, { recursive: true });
        const params: CreateParams = { engine: work.engine, cwd, title: work.text };
        if (work.engine === "pty") params.pty = { command: [process.env.SHELL ?? "/bin/sh", "-l"], cols: 120, rows: 32 };
        const { session } = await rpc.request<SessionResult>("session.create", { ...params });
        tracked = { world, laneId, session: { sessionId: session.sessionId, engine: session.engine, state: session.state, host: "local" } };
        this.sessions.set(session.sessionId, tracked);
        nextSeq = session.lastSeq + 1;
        if (session.engine === "claude" && !ended(session.state)) {
          await rpc.request("session.send", { sessionId: session.sessionId, text: work.text });
        }
      } catch {
        if (!tracked) {
          this.publish(world, world.updateLaneSession(laneId, null));
          return;
        }
      }
      this.update(tracked, tracked.session.state);
      const rpc = await this.connect();
      this.follow(rpc, tracked, nextSeq);
    });
  }

  act(world: World, laneId: string, action: "stop" | "restart"): void {
    this.run(world, laneId, async () => {
      const tracked = [...this.sessions.values()].find(item => item.world === world && item.laneId === laneId);
      if (!tracked) return;
      const rpc = await this.connect();
      await rpc.request(`session.${action}`, { sessionId: tracked.session.sessionId });
    });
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

  private run(world: World, laneId: string, task: () => Promise<void>): void {
    const key = `${world.module}:${laneId}`;
    if (this.closing || this.busy.has(key)) return;
    const result = task().catch(() => {}).finally(() => this.busy.delete(key));
    this.busy.set(key, result);
  }

  private async connect(): Promise<SessionRpc> {
    if (!this.host) throw new Error("No session host is connected.");
    if (!this.link || this.link.rpc.closed) {
      const rpc = new SessionRpc(this.host.socketPath, notice => this.notice(rpc, notice));
      const params = { protocolVersion: "1.0", client: { name: "cockpit-standin", version: "1" } } satisfies InitializeParams;
      const ready = rpc.request("initialize", { ...params }).then(() => {
        for (const tracked of this.sessions.values()) this.follow(rpc, tracked);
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
    const events = tracked.world.updateLaneSession(tracked.laneId, tracked.session);
    if (events.length) this.publish(tracked.world, events);
  }
}
