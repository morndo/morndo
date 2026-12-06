import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { BriefView, LaneView, SessionState } from "@morndo/cockpit-api";
import type { ExitInfo } from "@morndo/session-api";
import { afterEach, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { cockpitLaneId } from "../src/application/cockpit-views/common.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { expectContract, signedCookie } from "./helpers/cockpit.ts";
import { get, type Owner } from "./helpers/prefs.ts";
import { fakeSessionFleet } from "./helpers/session-fleet.ts";
import { startInProcessHub } from "./inprocess-hub.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000101";
const WORKER_ID = `sample-node.session.${SESSION_ID}`;
const LANE_ID = cockpitLaneId(WORKER_ID);
const TITLE = "Print the sample labels";
const EVENING = Date.parse("2026-10-01T21:00:00Z");
const FINISHED = Date.parse("2026-10-01T22:00:00Z");
const RESTARTED = Date.parse("2026-10-02T04:00:00Z");

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function seedExistingDatabase(dir: string): void {
  const db = new Database(join(dir, "morndo.db"));
  try {
    // Schema 45 already has the lane's placement, but no record of its state.
    migrate(db, MIGRATIONS.filter(migration => migration.version <= 45));
    db.prepare(`INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
      VALUES ('sample-print', 'dev', 'project', 'Sample print', 'file', '', 0, ?, 'owner', 'person')`).run(EVENING);
    db.prepare("INSERT INTO lane_records (identity, cockpit_id, topic, module) VALUES (?, ?, 'sample-print', 'dev')")
      .run(`session:${WORKER_ID}`, LANE_ID);
  } finally { db.close(); }
}

async function brief(owner: Owner): Promise<BriefView> {
  const { status, body } = await get(owner, "/brief");
  return expectContract<BriefView>("BriefView", status, body);
}

async function fixture(at = EVENING) {
  let time = at;
  const now = () => time;
  const fleet = fakeSessionFleet({ sessions: [{ sessionId: SESSION_ID, title: TITLE }] });
  cleanup.push(() => fleet.restore());
  const dir = mkdtempSync(join(tmpdir(), "morndo-brief-restart-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

  async function boot(seed: (dir: string) => void, cookie?: string) {
    const observation = new ObservationService({ listWorkers: async () => [], captureMany: async () => new Map() }, 60_000, now);
    const hub = await startInProcessHub({ now, observation, seed, fleetSocket: "/sample/fleet.sock" });
    const close = () => hub.close();
    cleanup.push(close);
    const owner = { hub, cookie: cookie ?? await signedCookie(hub) };
    // A brief request can arrive before the first roster poll on a new hub.
    expect((await brief(owner)).overnight).toEqual([]);
    const stream = fleet.streams.at(-1)!;
    expect(stream.sessionId).toBe(SESSION_ID);
    async function observe(state: SessionState, exit?: ExitInfo) {
      stream.onSnapshot({ session: { sessionId: SESSION_ID, lastSeq: 1, state, exit }, items: [], pendingActions: [] });
      await observation.poll();
      const { status, body } = await get(owner, `/lanes/${LANE_ID}`);
      expect(expectContract<LaneView>("LaneView", status, body).session?.state).toBe(state);
    }
    return {
      owner, observe,
      async restart() {
        const database = join(dir, "saved.db");
        // Keep the database file when the test helper removes the old hub's directory.
        linkSync(join(hub.dir, "morndo.db"), database);
        await close();
        cleanup.splice(cleanup.indexOf(close), 1);
        time = RESTARTED;
        return boot(target => linkSync(database, join(target, "morndo.db")), owner.cookie);
      },
    };
  }

  return { first: await boot(seedExistingDatabase), setTime: (value: number) => { time = value; } };
}

it("keeps the original finish time and overnight row after a hub restart", async () => {
  const { first, setTime } = await fixture();
  await first.observe("running");
  setTime(FINISHED);
  const exit = { at: new Date(FINISHED).toISOString(), code: 0, signal: null };
  await first.observe("exited", exit);
  const { overnight } = await brief(first.owner);
  expect(overnight).toMatchObject([{ laneId: LANE_ID, text: `Finished ${TITLE}.`, at: new Date(FINISHED).toISOString() }]);

  const reopened = await first.restart();
  await reopened.observe("exited", exit);
  expect((await brief(reopened.owner)).overnight).toEqual(overnight);
});

it("omits an overnight row when an existing lane is first seen already exited", async () => {
  const { first } = await fixture(RESTARTED);
  await first.observe("exited");
  expect((await brief(first.owner)).overnight).toEqual([]);
});

it("keeps a failed lane's first-seen stuckAt after a hub restart", async () => {
  const { first } = await fixture();
  await first.observe("failed");
  const { burns } = await brief(first.owner);
  expect(burns).toMatchObject([{ laneId: LANE_ID, stuckAt: new Date(EVENING).toISOString() }]);

  const reopened = await first.restart();
  await reopened.observe("failed");
  expect((await brief(reopened.owner)).burns).toEqual(burns);
});
