// The hub's session relay against the real thing: a real morndo-fleet and a real node agent (test/fleet-harness.ts),
// with the node slice's session daemon behind the agent (the real morndo-sessiond running the scripted CLI, or the
// in-process stand-in apps/node-agent/test/fake-sessiond.ts where a test has to drop a daemon call), and the hub in this
// process (apps/hub/test/inprocess-hub.ts) wired as main.ts wires its fleet. A tap (fleet-tap.ts) sits between the hub and
// the fleet: it changes nothing and records what crossed. Sessions a test needs are made through the real fleet as the
// principal, never through the hub under test, and every one is stopped and removed after its test. Synthetic data only.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetClient } from "@morndo/fleet-client";
import { fleetPorts } from "../../apps/hub/src/adapters/fleet-adapters.ts";
import { ObservationService } from "../../apps/hub/src/application/observation-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "../../apps/hub/test/inprocess-hub.ts";
import { startFakeSessiond, type FakeSessiond } from "../../apps/node-agent/test/fake-sessiond.ts";
import { fakeLane, joinAgent, startFleet, stopAll, tempDir, tmuxServer, until, type Agent, type Fleet } from "../fleet-harness.ts";
import { sessionsBin } from "./bin.ts";
import { claudeWrapper, nextSessionEvent, pathWithSessiond, startRealSessiond, type LiveDaemon } from "./daemon.ts";
import { openCoreRelay, type CoreRelay } from "./core-relay.ts";
import { startFleetTap, type FleetTap } from "./fleet-tap.ts";

export const NODE = "pc";
export const OFFICE = "North Annex";
export const PERSON = "owner";
const SILENT = { warn() {}, error() {} };

export type Lane = { sessionId: string; laneId: string; title: string };
export type Answer = { ok: boolean; result?: unknown; error?: { code?: string; executed?: string; message?: string; detail?: { rpcCode?: number } } };
export type Http = { status: number; headers: Headers; body: unknown };
export type Ask = {
  id: string; status: string; need: string; title: string; workerId: string | null; messageId: string | null;
  options: { key: string; label: string }[];
};

export type HubRig = {
  hub: InProcessHub;
  observation: ObservationService;
  client: FleetClient;
  /** The device's session secret: the web's cookie value and the app's bearer are the same kind of secret. */
  secret: string;
  /** Added to the hub's clock for access, rate limits and asks. */
  clock: { offset: number };
  /** Every pane the board's answer path tried to type into. */
  typed: { pane: string; text: string }[];
  /** As the Mac app opens it: the device bearer, no Origin. `cookie`: as the web would, the cookie with the hub's Origin. */
  relay(o?: { cookie?: boolean; headers?: Record<string, string>; path?: string; autoPong?: boolean }): Promise<CoreRelay>;
  /** True once the relay answers session.get for this session (the hub has it as a live lane). */
  live(relay: CoreRelay, sessionId: string, ms?: number): Promise<boolean>;
  poll(): Promise<void>;
  cockpit(path: string, init?: RequestInit): Promise<Http>;
  /** POST /api/cockpit/actions as the app sends it: the bearer and an Idempotency-Key. */
  act(command: unknown, key: string): Promise<Http>;
  board(): Promise<Ask[]>;
  answer(id: string, body: { key: string } | { text: string }): Promise<Http>;
  close(): Promise<void>;
};

export type Rig = {
  fleet: Fleet;
  agent: Agent;
  tap: FleetTap;
  /** The test's own client on the fleet's real socket, past the tap: what it does is not the hub's. */
  direct: FleetClient;
  daemon: LiveDaemon | null;
  fake: FakeSessiond | null;
  session(name: string, o?: { prompt?: string; engine?: "claude" | "pty" }): Promise<Lane>;
  op(op: string, args: Record<string, unknown>, key?: boolean): Promise<Answer>;
  /** The daemon's own record of a session (lastSeq, state, cwd), or null once it has none. */
  info(sessionId: string): Promise<Record<string, unknown> | null>;
  history(sessionId: string): Promise<Record<string, unknown>[]>;
  /** The first open action of a session, replayed from seq 1. */
  action(sessionId: string): Promise<Record<string, unknown>>;
  until<T>(what: string, f: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms?: number): Promise<T>;
  hub(o?: { cockpitPingMs?: number; tapDown?: boolean }): Promise<HubRig>;
  /** Stop and remove every session this rig made, so the next test's roster holds only its own lanes. */
  sweep(): Promise<void>;
  close(): Promise<void>;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function sessiondState(health: unknown): string | null {
  return isRecord(health) && isRecord(health.sessiond) && typeof health.sessiond.state === "string" ? health.sessiond.state : null;
}

async function bodyOf(res: Response): Promise<Http> {
  const text = await res.text();
  let body: unknown = text === "" ? null : text;
  try { body = JSON.parse(text) as unknown; } catch { /* kept as text */ }
  return { status: res.status, headers: res.headers, body };
}

export async function startRig(o: { daemon?: "real" | "fake"; claudeBin?: string } = {}): Promise<Rig> {
  const daemonKind = o.daemon ?? "real";
  if (daemonKind === "real") sessionsBin();
  const fleet = await startFleet();
  const tmux = tmuxServer();
  const agent = await joinAgent(fleet, NODE, { tmux });
  let daemon: LiveDaemon | null = null;
  let fake: FakeSessiond | null = null;
  let env: Record<string, string>;
  if (daemonKind === "real") {
    const home = tempDir("morndo-sd-");
    daemon = await startRealSessiond({ home, dataDir: join(home, "data"), logDir: join(home, "fake-log"), claudeBin: o.claudeBin ?? claudeWrapper(join(home, "bin")) });
    env = { MORNDO_SESSIOND_SOCKET: daemon.socketPath, PATH: pathWithSessiond(agent.home) };
  } else {
    fake = await startFakeSessiond(join(tempDir("fsd-", "/tmp"), "sessiond.sock"));
    env = { MORNDO_SESSIOND_SOCKET: fake.socketPath };
  }
  await agent.run(undefined, { env });
  await agent.waitOnline();
  await fakeLane(tmux, { window: "mail" });
  const direct = fleet.client;
  await until("the mail lane in the fleet's lane registry", async () => (await direct.lanes()).some(l => l.name === "mail"), 20_000);
  await until("the node's session daemon up", async () => (await direct.nodes()).some(n => n.name === NODE && sessiondState(n.health) === "up"), 20_000);
  const tap = await startFleetTap(fleet.socketPath, join(tempDir("ft-", "/tmp"), "fleet.sock"));
  const made = new Set<string>();
  let count = 0;

  const op = async (name: string, args: Record<string, unknown>, keyed = true): Promise<Answer> => {
    const value = await direct.sessionOp({ node: NODE }, name, args, {
      personId: PERSON, timeoutMs: 30_000, ...(keyed ? { key: `test:${name}-${randomUUID()}` } : {}),
    });
    return isRecord(value) ? value as Answer : { ok: false };
  };

  const info = async (sessionId: string): Promise<Record<string, unknown> | null> => {
    try {
      const got = daemon ? await daemon.call("session.get", { sessionId }) : await fake?.direct("session.get", { sessionId });
      // The daemon answers {session} (SessionResult); the in-process stand-in answers the session itself.
      const record = isRecord(got) && isRecord(got.session) ? got.session : got;
      return isRecord(record) ? record : null;
    } catch { return null; }
  };

  const rig: Rig = {
    fleet, agent, tap, direct, daemon, fake,
    async session(name, s = {}) {
      const title = `${name}-${++count}`;
      const answered = await op("session.create", { title, engine: s.engine ?? "claude", ...(s.prompt === undefined ? {} : { prompt: s.prompt }) });
      const result = answered.ok && isRecord(answered.result) ? answered.result : null;
      if (!result || typeof result.sessionId !== "string" || typeof result.laneId !== "string") {
        throw new Error(`the rig could not make session ${title}: ${JSON.stringify(answered)}`);
      }
      const lane = { sessionId: result.sessionId, laneId: result.laneId, title };
      made.add(lane.sessionId);
      await until(`${title} in the fleet's lane registry`, async () => (await direct.lanes()).some(l => l.name === title && l.workerId === lane.laneId), 20_000);
      return lane;
    },
    op,
    info,
    async history(sessionId) {
      const got = daemon ? await daemon.call("session.history", { sessionId }) : await fake?.direct("session.history", { sessionId });
      return isRecord(got) && Array.isArray(got.items) ? got.items.filter(isRecord) : [];
    },
    async action(sessionId) {
      if (!daemon) throw new Error("the stand-in daemon opens no actions");
      const requested = await nextSessionEvent(daemon.socketPath, sessionId, "action.requested");
      if (!isRecord(requested.action)) throw new Error(`action.requested without an action: ${JSON.stringify(requested)}`);
      return requested.action;
    },
    async until(what, f, ms = 15_000) {
      const end = Date.now() + ms;
      for (;;) {
        const v = await f();
        if (v) return v;
        if (Date.now() >= end) throw new Error(`the rig waited ${ms} ms for ${what}`);
        await delay(100);
      }
    },
    async hub(h = {}) {
      if (h.tapDown) await tap.down();
      else await tap.up();
      tap.reset();
      const stagingDir = mkdtempSync(join(tmpdir(), "morndo-relay-staging-"));
      const client = new FleetClient(tap.socketPath, { log: SILENT });
      const ports = fleetPorts(client, { files: null, stagingDir });
      await ports.start();
      const observation = new ObservationService(ports.tmux, 1000);
      const clock = { offset: 0 };
      const typed: { pane: string; text: string }[] = [];
      const hub = await startInProcessHub({
        observation, officeName: OFFICE, fleetSocket: tap.socketPath, deferNotificationBoard: true,
        now: () => Date.now() + clock.offset,
        ...(h.cockpitPingMs === undefined ? {} : { cockpitPingMs: h.cockpitPingMs }),
        watch: {
          workers: () => observation.snapshot().workers.map(w => ({ id: w.id, name: w.name })),
          history: id => observation.history(id),
          openQuestions: id => observation.openQuestions(id),
          screen: id => observation.screen(id),
        },
        send: async (pane, text, key) => { typed.push({ pane, text }); return ports.tmux.send(pane, text, key); },
      });
      const secret = await hub.cookie();
      const relays: CoreRelay[] = [];
      const web = (init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set("cookie", `__Host-morndo=${secret}`);
        if (!headers.has("origin")) headers.set("origin", ORIGIN);
        return { ...init, headers };
      };
      return {
        hub, observation, client, secret, clock, typed,
        async relay(r = {}) {
          const headers = r.headers ?? (r.cookie ? { cookie: `__Host-morndo=${secret}`, origin: ORIGIN } : { authorization: `Bearer ${secret}` });
          const relay = await openCoreRelay(hub.base, { headers, ...(r.path ? { path: r.path } : {}), ...(r.autoPong === undefined ? {} : { autoPong: r.autoPong }) });
          relays.push(relay);
          return relay;
        },
        async live(relay, sessionId, ms = 15_000) {
          const end = Date.now() + ms;
          while (Date.now() < end && relay.opened && relay.closeCode === null) {
            const got = await relay.call("session.get", { sessionId });
            if (got && !got.error) return true;
            await delay(200);
          }
          return false;
        },
        async poll() {
          await observation.poll();
          hub.escalations.poll();
        },
        async cockpit(path, init = {}) { return bodyOf(await fetch(hub.base + path, web(init))); },
        async act(command, key) {
          return bodyOf(await fetch(`${hub.base}/api/cockpit/actions`, {
            method: "POST",
            headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "idempotency-key": key },
            body: JSON.stringify(command),
          }));
        },
        async board() {
          const got = await bodyOf(await fetch(`${hub.base}/api/escalations`, web()));
          const items = isRecord(got.body) && Array.isArray(got.body.items) ? got.body.items.filter(isRecord) : [];
          return items.map(item => ({
            id: String(item.id), status: String(item.status), need: String(item.need), title: String(item.title),
            workerId: isRecord(item.asker) && typeof item.asker.workerId === "string" ? item.asker.workerId : null,
            messageId: typeof item.messageId === "string" ? item.messageId : null,
            options: Array.isArray(item.options) ? item.options.filter(isRecord).map(opt => ({ key: String(opt.key), label: String(opt.label) })) : [],
          }));
        },
        async answer(id, body) {
          return bodyOf(await fetch(`${hub.base}/api/escalations/${encodeURIComponent(id)}/answer`, web({
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, requestId: randomUUID() }),
          })));
        },
        async close() {
          for (const relay of relays) relay.stop();
          await hub.close();
          ports.stop();
          rmSync(stagingDir, { recursive: true, force: true });
          await tap.up();
        },
      };
    },
    async sweep() {
      const listed = await (daemon ? daemon.call("session.list", {}) : fake?.direct("session.list", {}))?.catch(() => null);
      const known = isRecord(listed) && Array.isArray(listed.sessions)
        ? listed.sessions.flatMap(s => (isRecord(s) && typeof s.sessionId === "string" ? [s.sessionId] : []))
        : [];
      const ids = [...new Set([...made, ...known])];
      made.clear();
      for (const sessionId of ids) {
        await op("session.stop", { sessionId, force: true }).catch(() => null);
        for (let i = 0; i < 20; i++) {
          const removed = await op("session.remove", { sessionId }).catch(() => null);
          if (removed?.ok || (await info(sessionId)) === null) break;
          await delay(150);
        }
      }
    },
    async close() {
      await tap.close().catch(() => {});
      await daemon?.stop().catch(() => {});
      await fake?.close().catch(() => {});
      await stopAll();
    },
  };
  return rig;
}

/** A session id the protocol allows that no node has. */
export const STRANGER = "99999999-9999-4999-8999-999999999999";
