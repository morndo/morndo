// Shared reads for the cockpit route tests. Requests carry no Origin: the Mac app sends none, and the cockpit
// branch has to run before the hub's Origin rule. A missing cookie is omitted, not sent empty.
import { WebSocket, type RawData } from "ws";
import type { Actor } from "@morndo/cockpit-api";
import { validate } from "@morndo/cockpit-api";
import { expect } from "vitest";
import type { MemoryBackend, MemoryPane } from "./fake-fleet.ts";
import { localNode, memoryBackend } from "./fake-fleet.ts";
import { TEST_NODE, TEST_SERVER, fleetRig, observationFor } from "./hub-mode.ts";
import { startInProcessHub, type InProcessHub } from "../inprocess-hub.ts";
import type { AlertsService } from "../../src/application/alerts-service.ts";
import type { ObservationService } from "../../src/application/observation-service.ts";

export const COCKPIT_ID = /^[a-z0-9][a-z0-9-]{0,199}$/;
// Alpha stays quiet. keeper has a menu. builder's screen changes after the first poll, which is what makes it working:
// the first sight of a screen is not activity. sleeper's node is taken offline after that first poll.
export const IDLE_PANE = "%1";
export const MENU_PANE = "%5";

const QUIET = "$ ";
const MENU = "Do you want to proceed?\n1. Keep it\n";
const ROSTER_WORDS: readonly (readonly [string, string])[] = [
  ["Alpha", "idle"],
  ["alpha", "idle"],
  ["builder", "working"],
  ["keeper", "needs you"],
  ["north-star", "idle"],
  ["north.star", "idle"],
  ["sleeper", "offline"],
];

export type RosterHub = {
  hub: InProcessHub;
  observation: ObservationService;
  online: MemoryBackend;
  edge: MemoryBackend;
  close(): Promise<void>;
};

// `invalid` holds a line for every frame that is not a FeedEvent or a feed.reset, so a test that reads its frames can say
// none was (S3: every feed frame a hub test sees is validated against the contract).
export type OpenFeed = { ws: WebSocket; messages: string[]; pings: { n: number }; invalid: string[] };

// Needs you, then working, then idle. Offline wins over all of them. The only words the roster has.
export function wordOf(entry: { offline: boolean; needsYou: boolean; state: string }): string {
  if (entry.offline) return "offline";
  if (entry.needsYou) return "needs you";
  if (entry.state === "active") return "working";
  return "idle";
}

export function assertRoster(observation: ObservationService): Map<string, string> {
  const words = new Map(observation.snapshot().workers.map(w => [w.name, wordOf(w)]));
  const byName = (a: readonly [string, string], b: readonly [string, string]) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  const got = [...words].sort(byName);
  const want = [...ROSTER_WORDS].sort(byName);
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`roster fixture is ${JSON.stringify(got)}`);
  return words;
}

export function pane(backend: MemoryBackend, id: string): MemoryPane {
  const found = backend.panes[id];
  if (!found) throw new Error(`no pane ${id}`);
  return found;
}

// The owner is the implicit first person. Their name is the office name, or You when none is set.
export function expectOwner(actor: Actor, name: string): void {
  expect(actor).toMatchObject({
    id: "owner", name, shortName: "You", kind: "person",
    avatar: null, role: null, state: null, word: null, text: null, skill: null, engine: null, record: null,
  });
  expect(actor.membershipState ?? null).toBeNull();
}

export async function startRosterHub(officeName: string | null = "North Annex", extra: { alerts?: AlertsService; builderTranscript?: Record<string, Uint8Array> } = {}): Promise<RosterHub> {
  const online = memoryBackend({
    "%1": { name: "Alpha", cwd: "/work/alpha", screen: QUIET },
    "%2": { name: "alpha", cwd: "/work/alpha-lower", screen: QUIET },
    "%3": { name: "north.star", cwd: "/work/dotted", screen: QUIET },
    "%4": { name: "north-star", cwd: "/work/dashed", screen: QUIET },
    "%5": { name: "keeper", cwd: "/work/keeper", screen: MENU },
    "%6": { name: "builder", cwd: "/work/builder", screen: QUIET, ...(extra.builderTranscript && { sessionId: "s-builder" }) },
  }, extra.builderTranscript ? { transcripts: extra.builderTranscript } : {});
  const edge = memoryBackend({
    "%1": { name: "sleeper", cwd: "/work/sleeper", screen: QUIET },
  });
  const rig = await fleetRig([
    localNode(TEST_NODE, TEST_SERVER, online),
    localNode("edge", "aabbccdd", edge),
  ]);
  try {
    const observation = observationFor(rig.ports, { quietAfterMs: 60_000 });
    await observation.poll();
    pane(online, "%6").screen = "$ cargo check\n";
    await rig.fleet.setStatus("edge", "offline");
    await observation.poll();
    assertRoster(observation);
    const hub = await startInProcessHub({ observation, officeName, ...(extra.alerts ? { alerts: extra.alerts } : {}) });
    return {
      hub, observation, online, edge,
      close: async () => { try { await hub.close(); } finally { await rig.close(); } },
    };
  } catch (error) {
    await rig.close();
    throw error;
  }
}

export async function signedCookie(hub: InProcessHub): Promise<string> {
  const cookie = await hub.cookie();
  const me = await fetch(`${hub.base}/api/me`, { headers: { cookie: `__Host-morndo=${cookie}` } });
  if (me.status !== 200) throw new Error(`paired cookie was refused by /api/me (${me.status})`);
  return cookie;
}

export async function readCockpit(hub: InProcessHub, path: string, cookie: string | null, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const headers = new Headers(init.headers);
  if (cookie !== null) headers.set("cookie", `__Host-morndo=${cookie}`);
  const res = await fetch(hub.base + path, { ...init, headers });
  const text = await res.text();
  if (!text) return { status: res.status, body: null };
  try { return { status: res.status, body: JSON.parse(text) as unknown }; }
  catch { return { status: res.status, body: text }; }
}

// A cockpit error is an ApiError whose status is the HTTP status. The web's `{error}` body is not one.
export function expectApiError(status: number, body: unknown): void {
  const shown = JSON.stringify(body);
  expect(body !== null && typeof body === "object" && !Array.isArray(body), `cockpit errors are ApiError, never {error}: ${shown}`).toBe(true);
  expect(body, shown).not.toHaveProperty("error");
  const parsed = validate<{ status: number }>("ApiError", body);
  if (!parsed.ok) expect.fail(`not an ApiError (${parsed.errors.join("; ")}): ${shown}`);
  expect(parsed.value.status).toBe(status);
}

export function expectContract<T>(def: string, status: number, body: unknown): T {
  const shown = JSON.stringify(body);
  expect(status, `${def} ${shown}`).toBe(200);
  const parsed = validate<T>(def, body);
  if (!parsed.ok) expect.fail(`${def} (${parsed.errors.join("; ")}): ${shown}`);
  return parsed.value;
}

export function openFeed(hub: InProcessHub, path: string, cookie: string | null): Promise<OpenFeed> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (cookie !== null) headers.cookie = `__Host-morndo=${cookie}`;
    const ws = new WebSocket(hub.base.replace(/^http/, "ws") + path, { headers });
    const messages: string[] = [];
    const pings = { n: 0 };
    const invalid: string[] = [];
    ws.on("message", data => {
      const text = frameText(data);
      messages.push(text);
      let frame: unknown = null;
      try { frame = JSON.parse(text) as unknown; } catch { invalid.push(`not JSON: ${text}`); return; }
      const reset = validate("FeedResetSignal", frame);
      if (reset.ok) return;
      const event = validate("FeedEvent", frame);
      if (!event.ok) invalid.push(`${text} (${event.errors.join("; ")})`);
    });
    ws.on("ping", () => { pings.n += 1; });
    ws.on("unexpected-response", (_req, res) => { reject(new Error(`upgrade refused: ${res.statusCode}`)); });
    ws.on("error", () => {});
    ws.on("open", () => resolve({ ws, messages, pings, invalid }));
  });
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

export async function waitUntil(ready: () => boolean, ms: number): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start >= ms) throw new Error(`timed out after ${ms}ms`);
    await delay(20);
  }
}

const frameText = (data: RawData) => (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)).toString("utf8");

// The rows of a table, or 0 while the table is not there (a test of what changed need not know the schema has it yet).
export function rowsIn(hub: InProcessHub, table: string): number {
  const found = hub.store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { n: number };
  if (found.n === 0) return 0;
  return (hub.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
}
