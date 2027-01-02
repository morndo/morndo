import { once } from "node:events";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { WorkspaceView } from "@morndo/cockpit-api";
import { RevocationJournal } from "@morndo/service-kit";
import { expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { hashSecret } from "../src/application/access-service.ts";
import { assertion, cockpit, exchange, issuedCode, phoneEndpoint, read, stringField } from "./helpers/app-auth.ts";
import { expectContract, expectOwner, openFeed, readCockpit, waitUntil } from "./helpers/cockpit.ts";
import { browserHeaders, invite, inviteAsync, makeFixtureMember, morndo, morndoAsync, OFFICE, pair, PERSON, WEEK } from "./helpers/people.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

async function mac(hub: InProcessHub, credential: string) {
  const grant = await issuedCode(hub, credential, "field-mac-state");
  expect(grant.verify.status, grant.verify.text).toBe(200);
  const answer = await exchange(hub, { code: grant.code, codeVerifier: grant.verifier, deviceName: "Field Mac" });
  expect(answer.status, answer.text).toBe(200);
  const token = stringField(answer.json, "token");
  if (!token) throw new Error("expected a Mac device token");
  return token;
}

it("every device, session and token from before is the owner's", async () => {
  const phone = "old-phone-session";
  const app = "old-mac-session";
  const pairToken = "old-pair-link";
  const agent = "mat_fixture-before-people";
  const now = Date.now();
  const hub = await startInProcessHub({ now: () => now, officeName: OFFICE, seed: dir => {
    const db = new Database(join(dir, "morndo.db"));
    try {
      migrate(db, MIGRATIONS.slice(0, MIGRATIONS.find(item => item.name === "topics and their module")!.version));
      db.exec(`
        INSERT INTO endpoints (id, name, credential_id, public_key, counter, transports, paired_at, paired_with, kind, approved_credential_id)
        VALUES ('field-phone', 'Field phone', 'field-credential', x'01', 1, '[]', 1, 'old-pair', 'phone', NULL),
          ('field-mac', 'Field Mac', 'field-app-id', x'01', 1, '[]', 1, 'old-pair', 'app', 'field-credential');
      `);
      const session = db.prepare("INSERT INTO sessions (id, endpoint_id, started_at, last_seen_at, verified_at) VALUES (?, ?, ?, ?, ?)");
      session.run(hashSecret(phone), "field-phone", now, now, now);
      session.run(hashSecret(app), "field-mac", now, now, now);
      db.prepare(`INSERT INTO pairing_tokens (id, secret_hash, issued_by, issued_at, expires_at) VALUES ('old-pair', ?, '{"kind":"console"}', ?, ?)`)
        .run(hashSecret(pairToken), now, now + 60_000);
      db.prepare(`INSERT INTO agent_tokens (id, name, role, secret_hash, scopes, created_at) VALUES ('field-agent', 'Field agent', 'manager', ?, '', ?)`)
        .run(hashSecret(agent), now);
    } finally { db.close(); }
  } });
  try {
    expect((await cockpit(hub, "/api/agent/board", { authorization: `Bearer ${agent}` })).status).toBe(200);
    expect((await cockpit(hub, "/api/board", browserHeaders(phone))).status).toBe(200);
    const action = await cockpit(hub, "/api/cockpit/actions", { authorization: `Bearer ${app}`, "idempotency-key": "old-app-comment" },
      "POST", { type: "comment.create", page: { kind: "brief" }, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample." });
    expect(action.status, action.text).toBe(200);
    for (const [headers, expected] of [[browserHeaders(phone), "field-phone"], [{ authorization: `Bearer ${app}` }, "field-mac"]] as const) {
      expect(hub.access.authenticate(expected === "field-phone" ? phone : app, false)?.endpoint.id).toBe(expected);
      const view = await cockpit(hub, "/api/cockpit/workspace", headers);
      expectOwner(expectContract<WorkspaceView>("WorkspaceView", view.status, view.json).me, OFFICE);
    }
    const joined = await pair(hub, pairToken, "");
    for (const cookie of [phone, joined]) {
      const me = await cockpit(hub, "/api/me", browserHeaders(cookie));
      expect(me.json).toMatchObject({ person: { id: "owner", name: OFFICE } });
    }
  } finally { await hub.close(); }
});

it("the console invites a person and prints the link and the code once", async () => {
  const hub = await startInProcessHub({ officeName: OFFICE });
  try {
    const absent = morndo(hub, "invite", PERSON.name);
    expect(absent.status).toBe(2);
    expect(absent.stderr).toMatch(/passkey/i);
    const owner = await hub.cookie();
    await makeFixtureMember(hub);
    const setVerified = hub.store.db.prepare("UPDATE sessions SET verified_at = ? WHERE id = ?");
    setVerified.run(Date.now() - 300_001, hashSecret(owner));
    const stale = morndo(hub, "invite", "Tavi Flint");
    expect(stale.status).toBe(2);
    expect(stale.stderr).toMatch(/passkey/i);
    setVerified.run(Date.now(), hashSecret(owner));
    const entry = invite(hub, "Tavi Flint", "--email", "TAVI@EXAMPLE.TEST", "--role", PERSON.role);
    expect(entry.stdout.split(entry.url)).toHaveLength(2);
    expect(entry.stdout.match(/^Code [0-9]{6}$/gm)).toHaveLength(1);
    const listed = morndo(hub, "list");
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout).toContain("Tavi Flint");
    expect(listed.stdout).toContain("tavi@example.test");
    expect(listed.stdout).toContain("invited");
    const persisted = [
      ...hub.store.db.prepare("SELECT * FROM pairing_tokens WHERE person_id = ?").all(entry.id),
      ...hub.store.db.prepare("SELECT * FROM invitations WHERE person_id = ?").all(entry.id),
      ...hub.store.db.prepare("SELECT body FROM audit").all(),
    ];
    expect(JSON.stringify(persisted)).not.toContain(entry.token);
    expect(JSON.stringify(persisted)).not.toContain(`"${entry.code}"`);
    expect(JSON.stringify(persisted)).toContain(hashSecret(entry.token));
    expect(listed.stdout).not.toContain(entry.url);
    expect(listed.stdout).not.toMatch(/^Code /m);
  } finally { await hub.close(); }
});

it("the invitee pairs with the link and the code as that person", async () => {
  let now = Date.now();
  const hub = await startInProcessHub({ now: () => now, officeName: OFFICE });
  try {
    await hub.cookie();
    const first = await inviteAsync(hub);
    const state = hub.store.db.prepare("SELECT issued_at, expires_at FROM pairing_tokens WHERE secret_hash = ?").get(hashSecret(first.token)) as { issued_at: number; expires_at: number };
    expect(state.expires_at - state.issued_at).toBe(WEEK);
    const check = await read(await hub.post("/api/pair/check", { token: first.token }));
    expect(check.json).toMatchObject({ needsCode: true, expiresAt: state.expires_at, invitation: { personName: PERSON.name, workspaceName: OFFICE } });
    const checkCode = async (token: string, code?: string) =>
      (await read(await hub.post("/api/pair/options", { token, code, name: "Field phone" }))).json;
    expect(await checkCode(first.token)).toEqual({ error: "code_needed" });
    expect(await checkCode(first.token, first.code === "000000" ? "000001" : "000000")).toEqual({ error: "wrong_code" });
    expect(await checkCode(first.token, first.code)).toEqual({ error: "expired" });
    const renewal = await inviteAsync(hub);
    expect(renewal.id).toBe(first.id);
    const latest = await inviteAsync(hub);
    expect(latest.id).toBe(first.id);
    expect(await checkCode(renewal.token, renewal.code)).toEqual({ error: "expired" });
    const cookie = await pair(hub, latest.token, latest.code);
    expect(await checkCode(latest.token, latest.code)).toEqual({ error: "used" });
    expect((await cockpit(hub, "/api/me", browserHeaders(cookie))).json).toMatchObject({ person: { id: first.id } });
    const expires = await inviteAsync(hub, "Tavi Flint");
    const expiry = hub.store.db.prepare("SELECT expires_at FROM pairing_tokens WHERE secret_hash = ?").get(hashSecret(expires.token)) as { expires_at: number };
    now = expiry.expires_at;
    expect((await read(await hub.post("/api/pair/check", { token: expires.token }))).json).toEqual({ error: "expired" });
  } finally { await hub.close(); }
});

it("a member's session is that person", async () => {
  const hub = await startInProcessHub({ officeName: OFFICE });
  try {
    const owner = await hub.cookie();
    const member = await makeFixtureMember(hub);
    const identity = { id: PERSON.id, name: PERSON.name, membershipState: "invited" };
    expect((await cockpit(hub, "/api/me", browserHeaders(member.cookie))).json).toMatchObject({ person: identity });
    const view = await readCockpit(hub, "/api/cockpit/workspace", member.cookie);
    expect(expectContract<WorkspaceView>("WorkspaceView", view.status, view.body).me).toMatchObject(identity);
    const feed = await openFeed(hub, "/api/cockpit/feed", owner);
    try {
      const entry = await inviteAsync(hub, "Tavi Flint");
      // The console invite can also invalidate Members. Wait for that frame before testing pairing.
      const changes = () => feed.messages.map(text => JSON.parse(text) as unknown)
        .filter(event => typeof event === "object" && event !== null && "type" in event && event.type === "members.changed");
      await waitUntil(() => changes().length === 1, 3000);
      await pair(hub, entry.token, entry.code);
      await waitUntil(() => changes().length === 2, 3000);
      expect(feed.invalid).toEqual([]);
      expect(changes()[1]).toMatchObject({ type: "members.changed", personId: entry.id });
    } finally { feed.ws.terminate(); }
  } finally { await hub.close(); }
});

it("devices are counted per person", async () => {
  const hub = await startInProcessHub();
  try {
    for (let i = 0; i < 6; i++) await hub.cookie();
    expect(await hub.access.pairOptions(hub.access.issueConsoleToken().secret, "Seventh phone")).toEqual({ refused: "too_many_endpoints" });
    const entry = await inviteAsync(hub);
    const member = await pair(hub, entry.token, entry.code);
    expect(hub.access.authenticate(member, false)).toMatchObject({ person: entry.id });
    await mac(hub, phoneEndpoint(hub, member)!.credential.id);
  } finally { await hub.close(); }
});

it("a member lists and revokes only their own devices; the owner revokes anyone's", async () => {
  const hub = await startInProcessHub();
  try {
    const owner = await hub.cookie();
    const ownerDevice = phoneEndpoint(hub, owner)!;
    const member = await makeFixtureMember(hub);
    const listing = await cockpit(hub, "/api/devices", browserHeaders(member.cookie));
    expect(listing.json).toMatchObject([{ id: member.endpoint.id }]);
    const revoke = (cookie: string, endpoint: string) => cockpit(hub, `/api/devices/${endpoint}/revoke`, browserHeaders(cookie), "POST", {});
    expect((await revoke(member.cookie, ownerDevice.id)).status).toBe(403);
    expect((await cockpit(hub, "/api/me", browserHeaders(owner))).status).toBe(200);
    const token = await mac(hub, member.endpoint.credential.id);
    const second = phoneEndpoint(hub, token)!;
    expect((await revoke(member.cookie, second.id)).status).toBe(200);
    expect((await revoke(owner, member.endpoint.id)).status).toBe(200);
    expect((await cockpit(hub, "/api/me", browserHeaders(member.cookie))).status).toBe(401);
  } finally { await hub.close(); }
});

it("a Mac signed in through the sheet with a member's passkey belongs to that member", async () => {
  const hub = await startInProcessHub();
  try {
    const member = await makeFixtureMember(hub);
    const token = await mac(hub, member.endpoint.credential.id);
    expect(phoneEndpoint(hub, token)).toMatchObject({ kind: "app", personId: PERSON.id });
    const view = await cockpit(hub, "/api/cockpit/workspace", { authorization: `Bearer ${token}` });
    expect(expectContract<WorkspaceView>("WorkspaceView", view.status, view.json).me).toMatchObject({ id: PERSON.id, name: PERSON.name });
  } finally { await hub.close(); }
});

it("morndo people remove revokes every device of the person", async () => {
  const hub = await startInProcessHub({ cockpitPingMs: 50 });
  try {
    const owner = await hub.cookie();
    const member = await makeFixtureMember(hub);
    const token = await mac(hub, member.endpoint.credential.id);
    const second = phoneEndpoint(hub, token)!;
    const feed = await openFeed(hub, "/api/cockpit/feed", member.cookie);
    const app = await openFeed(hub, "/api/cockpit/feed", token);
    const journal = new RevocationJournal(join(hub.dir, "revoked.log"));
    try {
      const pending = await inviteAsync(hub, PERSON.name, "--email", PERSON.email);
      expect(pending.id).toBe(PERSON.id);
      const closed = Promise.all([once(feed.ws, "close"), once(app.ws, "close")]);
      hub.store.db.exec(`CREATE TRIGGER fixture_before_revoke BEFORE UPDATE OF revoked_at ON endpoints
        WHEN NEW.revoked_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture revocation write refused'); END`);
      try {
        const interrupted = await morndoAsync(hub, "remove", PERSON.id);
        expect(interrupted.status).not.toBe(0);
        expect(interrupted.stderr).toContain("fixture revocation write refused");
        expect(journal.entries().map(row => row.id)).toEqual(expect.arrayContaining([member.endpoint.id, second.id]));
        expect(hub.access.authenticate(member.cookie, false)).not.toBeNull();
        expect(hub.access.authenticate(token, false)).not.toBeNull();
      } finally { hub.store.db.exec("DROP TRIGGER fixture_before_revoke"); }
      const result = await morndoAsync(hub, "remove", PERSON.id);
      expect(result.status, result.stderr).toBe(0);
      const answers = await closed;
      expect(answers.map(args => args[0])).toEqual([4401, 4401]);
      expect((await cockpit(hub, "/api/me", browserHeaders(member.cookie))).status).toBe(401);
      expect((await cockpit(hub, "/api/cockpit/workspace", { authorization: `Bearer ${token}` })).status).toBe(401);
      expect((await cockpit(hub, "/api/me", browserHeaders(owner))).status).toBe(200);
      expect((await morndoAsync(hub, "list")).stdout).toContain("removed");
      expect((await read(await hub.post("/api/pair/check", { token: pending.token }))).json).toEqual({ error: "expired" });
      const login = await read(await hub.post("/api/login/options", {}));
      expect((await hub.post("/api/login/verify", { flowId: stringField(login.json, "flowId"), response: assertion(member.endpoint.credential.id) }, { origin: ORIGIN })).status).toBe(401);
    } finally { feed.ws.terminate(); app.ws.terminate(); }
  } finally { await hub.close(); }
});
