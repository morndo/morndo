import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { runHub, spawnHubSync } from "../cli-teardown.ts";
import { type InProcessHub, ORIGIN } from "../inprocess-hub.ts";
import { assertion, phoneEndpoint, read, stringField } from "./app-auth.ts";
import { testKeyring } from "./keyring.ts";

export const OFFICE = "Copper Annex";
export const PERSON = { id: "p-a1b2c3d4e5f6", name: "Rin Alder", role: "Designer", email: "rin@example.test" };
export const WEEK = 7 * 24 * 60 * 60_000;

function consoleOptions(hub: InProcessHub) {
  const home = join(hub.dir, "test-home");
  mkdirSync(home, { recursive: true });
  return {
    env: { PATH: process.env.PATH, HOME: home, MORNDO_HOME: hub.dir, MORNDO_RECORD_KEYS: testKeyring(), MORNDO_ORIGIN: ORIGIN },
    timeout: 10_000,
  };
}

// Run a console command in its own process over this hub's data folder.
export const consoleCommand = (hub: InProcessHub, ...args: string[]) =>
  spawnHubSync(args, { ...consoleOptions(hub), encoding: "utf8" });
export const consoleCommandAsync = (hub: InProcessHub, ...args: string[]) => runHub(args, consoleOptions(hub));

export const morndo = (hub: InProcessHub, ...args: string[]) => consoleCommand(hub, "people", ...args);
export const morndoAsync = (hub: InProcessHub, ...args: string[]) => consoleCommandAsync(hub, "people", ...args);

export function invite(hub: InProcessHub, name: string = PERSON.name, ...options: string[]) {
  return invitation(hub, morndo(hub, "invite", name, ...options));
}

export async function inviteAsync(hub: InProcessHub, name: string = PERSON.name, ...options: string[]) {
  return invitation(hub, await morndoAsync(hub, "invite", name, ...options));
}

function invitation(hub: InProcessHub, result: Awaited<ReturnType<typeof runHub>>) {
  expect(result.status, result.stderr).toBe(0);
  const id = /^Person (p-[0-9a-f]{12})$/m.exec(result.stdout)?.[1];
  const url = /^https:\/\/[^\s]+$/m.exec(result.stdout)?.[0];
  const code = /^Code (\d{6})$/m.exec(result.stdout)?.[1];
  if (!id || !url || !code) throw new Error("expected one person id, pairing URL and six-digit code");
  const fragment = new URLSearchParams(new URL(url).hash.slice(1));
  expect(fragment.get("f")).toBe(hub.identity.fingerprint);
  const token = fragment.get("t");
  if (!token) throw new Error("expected a pairing token");
  return { id, url, code, token, stdout: result.stdout };
}

export async function makeFixtureMember(hub: InProcessHub, state = "invited") {
  const cookie = await hub.cookie();
  const endpoint = phoneEndpoint(hub, cookie)!;
  // Seed the identity directly to check the HTTP boundaries independently of invitation issuance.
  if (hub.store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'people'").get()) {
    const now = Date.now();
    hub.store.db.prepare(`INSERT INTO people (id, name, short_name, email, role, state, invited_at, joined_at, invited_by)
      VALUES (?, ?, 'Rin', ?, ?, ?, ?, ?, 'owner')`).run(PERSON.id, PERSON.name, PERSON.email, PERSON.role, state, now, state === "active" ? now : null);
    hub.store.db.prepare("UPDATE endpoints SET person_id = ? WHERE id = ?").run(PERSON.id, endpoint.id);
  }
  return { cookie, endpoint };
}

export async function pair(hub: InProcessHub, token: string, code: string) {
  const options = await read(await hub.post("/api/pair/options", { token, ...(code ? { code } : {}), name: "Field phone" }));
  expect(options.status, options.text).toBe(200);
  const response = await hub.post("/api/pair/verify", { flowId: stringField(options.json, "flowId"), response: assertion("fixture-passkey") });
  expect(response.status, await response.text()).toBe(200);
  const cookie = /__Host-morndo=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
  if (!cookie) throw new Error("pairing did not set a session cookie");
  return cookie;
}

export const browserHeaders = (cookie: string) => ({ origin: ORIGIN, cookie: `__Host-morndo=${cookie}` });
