// S5 review round 2: what a person's devices look like from each side, and the real way a member comes in. The member
// here is made the way a person is made: the console invites, the invitee pairs with the link and the code, and
// nothing writes the database by hand.
import { expect, it } from "vitest";
import { cockpit, DEVICE, exchange, issuedCode, phoneEndpoint, read, stringField } from "./helpers/app-auth.ts";
import { browserHeaders, consoleCommand, invite, morndo, OFFICE, pair, PERSON } from "./helpers/people.ts";
import { LIMITS } from "../src/adapters/http.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

async function mac(hub: InProcessHub, credential: string) {
  const grant = await issuedCode(hub, credential, "field-mac-state");
  expect(grant.verify.status, grant.verify.text).toBe(200);
  return exchange(hub, { code: grant.code, codeVerifier: grant.verifier, deviceName: "Field Mac" });
}

type DeviceRow = { id: string; name: string; person?: { id: string; name: string }; current: boolean };
const listed = async (hub: InProcessHub, cookie: string) => (await cockpit(hub, "/api/devices", browserHeaders(cookie))).json as DeviceRow[];

it("the real way: console invite, pairing with the link and the code, the member's session, devices and audit rows", async () => {
  let now = Date.now();
  const hub = await startInProcessHub({ now: () => now, officeName: OFFICE });
  try {
    await hub.cookie();
    const entry = invite(hub, PERSON.name, "--email", PERSON.email);
    now += 1000;
    const cookie = await pair(hub, entry.token, entry.code);
    const device = phoneEndpoint(hub, cookie)!;
    expect((await cockpit(hub, "/api/me", browserHeaders(cookie))).json).toMatchObject({ person: { id: entry.id, name: PERSON.name, membershipState: "invited" } });
    expect(await listed(hub, cookie)).toMatchObject([{ id: device.id, name: "Field phone", current: true }]);
    now += 1000;
    const token = stringField((await mac(hub, device.credential.id)).json, "token")!;
    const second = phoneEndpoint(hub, token)!;
    expect(second).toMatchObject({ kind: "app", personId: entry.id });
    expect((await listed(hub, cookie)).map(row => row.name)).toEqual(["Field phone", DEVICE]);

    const audit = consoleCommand(hub, "audit");
    expect(audit.status, audit.stderr).toBe(0);
    const paired = audit.stdout.split("\n").filter(line => line.includes("PersonPaired"))
      .map(line => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>);
    expect(paired).toHaveLength(2);
    expect(paired[0]).toMatchObject({ personId: entry.id, endpointId: device.id, name: "Field phone" });
    expect(paired[1]).toMatchObject({ personId: entry.id, endpointId: second.id, name: DEVICE });
    for (const row of paired) expect(row.tokenId, "the token that paired it").toEqual(expect.any(String));
  } finally { await hub.close(); }
});

it("the owner's device lists name the person on every device that is not the owner's, and keep the owner's first", async () => {
  let now = Date.now();
  const hub = await startInProcessHub({ now: () => now, officeName: OFFICE });
  try {
    const first = await hub.cookie();
    now += 1000;
    const entry = invite(hub, PERSON.name);
    const member = await pair(hub, entry.token, entry.code);
    now += 1000;
    const later = await hub.cookie();                  // paired after the member's phone
    const ids = [first, later, member].map(cookie => phoneEndpoint(hub, cookie)!.id);

    const rows = await listed(hub, later);
    expect(rows.map(row => row.id)).toEqual(ids);
    expect(rows[0]).not.toHaveProperty("person");
    expect(rows[1]).not.toHaveProperty("person");
    expect(rows[2]).toMatchObject({ person: { id: entry.id, name: PERSON.name } });

    const cli = consoleCommand(hub, "devices");
    expect(cli.status, cli.stderr).toBe(0);
    const lines = cli.stdout.trim().split("\n");
    expect(lines.map(line => line.split(/\s+/)[0])).toEqual(ids);
    expect(lines[0]).not.toContain(PERSON.name);
    expect(lines[1]).not.toContain(PERSON.name);
    expect(lines[2]).toContain(PERSON.name);

    expect((await cockpit(hub, `/api/devices/${ids[2]}/revoke`, browserHeaders(later), "POST", {})).status, "the owner still revokes anyone's").toBe(200);
  } finally { await hub.close(); }
});

it("a member at six devices is told to revoke one on the web page, which lists their own devices", async () => {
  const hub = await startInProcessHub({ officeName: OFFICE, limits: { ...LIMITS, passkeyPerCaller: { capacity: 100, refillPerSecond: 1 } } });
  try {
    await hub.cookie();
    const entry = invite(hub);
    const cookie = await pair(hub, entry.token, entry.code);
    const credential = phoneEndpoint(hub, cookie)!.credential.id;
    for (let i = 0; i < 5; i++) expect((await mac(hub, credential)).status).toBe(200);
    const seventh = await mac(hub, credential);
    expect(seventh.status).toBe(409);
    expect(seventh.text).toMatch(/web page/i);
    expect(seventh.text).toMatch(/Devices/);
    expect((await listed(hub, cookie)), "that page lists their own devices").toHaveLength(6);
  } finally { await hub.close(); }
});

it("the console prints, once under the link, that the link opens only from a login the hub already admits until the teammates' door is set up", async () => {
  const hub = await startInProcessHub({ officeName: OFFICE });
  try {
    await hub.cookie();
    const entry = invite(hub);
    const lines = entry.stdout.trim().split("\n");
    const at = lines.findIndex(line => line === entry.url);
    expect(at).toBeGreaterThan(0);
    const notes = lines.filter(line => /ADR-0051/.test(line));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/only from a network login this hub already admits/);
    expect(lines.indexOf(notes[0]!)).toBe(at + 1);
    const listing = morndo(hub, "list");
    expect(listing.stdout).not.toMatch(/ADR-0051/);
  } finally { await hub.close(); }
});

it("a refused invitation says it was an invitation, so the pair page speaks to an invitee; a device link's refusal does not", async () => {
  const hub = await startInProcessHub({ officeName: OFFICE });
  try {
    await hub.cookie();
    const first = invite(hub);
    invite(hub);                                       // renewing replaces the first link
    expect((await read(await hub.post("/api/pair/check", { token: first.token }))).json).toEqual({ error: "expired", invitation: true });
    const own = hub.access.issueConsoleToken();
    hub.store.db.prepare("UPDATE pairing_tokens SET expires_at = issued_at WHERE secret_hash = ?").run(own.token.secretHash);
    expect((await read(await hub.post("/api/pair/check", { token: own.secret }))).json).toEqual({ error: "expired" });
  } finally { await hub.close(); }
});
