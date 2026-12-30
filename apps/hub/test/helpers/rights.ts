// A hub with people in it, for the S9 tests of who reads and does what: three topics, five members (and a sixth outside the
// first topic), three session lanes behind a fake fleet, and every person's own signed-in device. The people and their grants
// are written the way the console and the owner's commands would leave them, and a test may start with none (`people: false`)
// to make them itself. Synthetic data only.
import { expect } from "vitest";
import { ObservationService } from "../../src/application/observation-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "../inprocess-hub.ts";
import { phoneEndpoint } from "./app-auth.ts";
import { openFeed, readCockpit, signedCookie, type OpenFeed } from "./cockpit.ts";
import { openTopic, type Owner } from "./prefs.ts";
import { fakeSessionFleet, type SessionFleet } from "./session-fleet.ts";

export const T1 = "sample-project";
export const T2 = "sample-reports";
export const T3 = "sample-notes";

export type Name = "owner" | "ada" | "ben" | "cleo" | "dev" | "edda";
/** The five readers of the plan's table, in its column order. */
export const READERS = ["owner", "ada", "ben", "cleo", "dev"] as const;
export type Reader = (typeof READERS)[number];

// ada holds all of the first topic and the third; ben holds view of the first; cleo holds nothing; dev is invited with view of
// the first; edda holds view of the second only, so she is outside everything the first topic's readers may see.
export const PEOPLE = {
  ada: { id: "p-aaaaaaaaaaaa", name: "Ada Quill", email: "ada@example.test", state: "active", grants: { [T1]: "all", [T3]: "all" } },
  ben: { id: "p-bbbbbbbbbbbb", name: "Ben Marsh", email: "ben@example.test", state: "active", grants: { [T1]: "view" } },
  cleo: { id: "p-cccccccccccc", name: "Cleo Vance", email: "cleo@example.test", state: "active", grants: {} },
  dev: { id: "p-dddddddddddd", name: "Dev Rowan", email: "dev@example.test", state: "invited", grants: { [T1]: "view" } },
  edda: { id: "p-eeeeeeeeeeee", name: "Edda Frost", email: "edda@example.test", state: "active", grants: { [T2]: "view" } },
} as const;
export const personOf = (name: Name): string => (name === "owner" ? "owner" : PEOPLE[name].id);

export type Answer = { status: number; body: unknown };
export type Rig = {
  hub: InProcessHub;
  fleet: SessionFleet;
  observation: ObservationService;
  /** The session lanes: a build lane in the first topic, an unplaced lane, and a lane in the second topic. */
  lanes: { build: string; bare: string; other: string };
  cookies: Partial<Record<Name, string>>;
  owner: Owner;
  as(name: Name): Owner;
  get(name: Name, path: string): Promise<Answer>;
  post(name: Name, body: unknown, key?: string | null): Promise<Answer>;
  feed(name: Name, query?: string): Promise<OpenFeed>;
  close(): Promise<void>;
};

let serial = 0;
/** A person's row and a device of their own, signed in. The grants are rows of `topic_grants`. */
export async function addPerson(hub: InProcessHub, person: { id: string; name: string; email: string | null; state: string; grants: Record<string, string> }): Promise<string> {
  const cookie = await hub.cookie();
  const endpoint = phoneEndpoint(hub, cookie)!;
  const now = Date.now();
  hub.store.db.prepare(`INSERT INTO people (id, name, short_name, email, role, state, invited_at, joined_at, invited_by)
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'owner')`).run(person.id, person.name, person.name.split(" ")[0], person.email, person.state, now, person.state === "active" ? now : null);
  hub.store.db.prepare("UPDATE endpoints SET person_id = ? WHERE id = ?").run(person.id, endpoint.id);
  for (const [topic, access] of Object.entries(person.grants)) {
    hub.store.db.prepare("INSERT INTO topic_grants (topic, person, access, granted_by, granted_at, changed_at) VALUES (?, ?, ?, 'owner', ?, ?)")
      .run(topic, person.id, access, now, now);
  }
  return cookie;
}

export async function startRights(o: {
  now?: () => number; people?: boolean; lanes?: boolean; officeName?: string | null;
  sessions?: NonNullable<Parameters<typeof fakeSessionFleet>[0]>["sessions"];
} = {}): Promise<Rig> {
  const fleet = fakeSessionFleet(o.sessions ? { sessions: o.sessions } : undefined);
  const observation = new ObservationService({ listWorkers: async () => [], captureMany: async () => new Map() }, 1000);
  const hub = await startInProcessHub({ observation, fleetSocket: "/sample/fleet.sock", officeName: o.officeName === undefined ? "North Annex" : o.officeName, ...(o.now ? { now: o.now } : {}) });
  try {
    const ownerCookie = await signedCookie(hub);
    const owner: Owner = { hub, cookie: ownerCookie };
    for (const [name, module] of [["Sample project", "dev"], ["Sample reports", "dev"], ["Sample notes", "dev"]] as const) await openTopic(owner, name, module);
    const cookies: Partial<Record<Name, string>> = { owner: ownerCookie };
    if (o.people !== false) {
      for (const name of ["ada", "ben", "cleo", "dev", "edda"] as const) {
        const person = PEOPLE[name];
        cookies[name] = await addPerson(hub, { ...person, grants: { ...person.grants } });
      }
    }
    const cookieOf = (name: Name) => {
      const cookie = cookies[name];
      if (!cookie) throw new Error(`${name} has no device in this rig`);
      return cookie;
    };
    const post = (name: Name, body: unknown, key: string | null = `rig-${++serial}`) => readCockpit(hub, "/api/cockpit/actions", cookieOf(name), {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", ...(key === null ? {} : { "idempotency-key": key }) },
      body: JSON.stringify(body),
    });
    const lanes = { build: "", bare: "", other: "" };
    if (o.lanes !== false) {
      const file = async (text: string, topicId?: string) => {
        const got = await post("owner", { type: "lane.file", text, ...(topicId ? { topicId } : {}) });
        expect(got.status, JSON.stringify(got.body)).toBe(200);
        return (got.body as { laneId: string }).laneId;
      };
      lanes.build = await file("Check the build.", T1);
      lanes.bare = await file("Sort the inbox.");
      lanes.other = await file("Draft the reports.", T2);
      await observation.poll();
    }
    return {
      hub, fleet, observation, lanes, cookies, owner,
      as: name => ({ hub, cookie: cookieOf(name) }),
      get: (name, path) => readCockpit(hub, `/api/cockpit${path}`, cookieOf(name)),
      post,
      feed: (name, query = "?after=0") => openFeed(hub, `/api/cockpit/feed${query}`, cookieOf(name)),
      close: async () => { try { await hub.close(); } finally { fleet.restore(); } },
    };
  } catch (error) {
    try { await hub.close(); } finally { fleet.restore(); }
    throw error;
  }
}

/** Every string in a JSON value, keys and values both, for a test that looks for ids that must not appear. */
export function strings(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, into);
  else if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value)) { into.push(key); strings(item, into); }
  return into;
}
