import { readFileSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { brief } from "../../post-bridge/src/letters.ts";
import { testOwner } from "../../post-bridge/test/post-home.ts";
import { decisionIdOf } from "../src/application/cockpit-views/decisions.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { signedAppToken } from "./helpers/app-auth.ts";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { DATABASES, planMigrations } from "@morndo/domain";
import { schemaFloor } from "@morndo/service-kit";


const id = "0123456789abcdef";
const line = "larch@fern#" + "4".repeat(26);
const letter = {
  purpose: "letter-send", version: 1, sender_line: "reed@cove#" + "0".repeat(26),
  receiver_line: line, id, thread: id,
  subject: "  Seed trays  ", reply: null, body: "  Two **seed trays**.\n\tKeep sample@example.invalid.\n",
};
const drafted = (now: number) => ({
  ...brief({ id, from: "reed@cove", to: "larch@fern", line, reply_to: null, about: "Seed trays", text: "See the letter." }, now + 86_400_000),
  letter,
});
let hub: InProcessHub;
afterEach(async () => { await hub?.close(); });

async function setup() {
  let now = Date.now();
  hub = await startInProcessHub({
    now: () => now,
    watch: { workers: () => [{ id: "sample-lane", name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined },
    send: async () => ({ problem: null, typedAt: now }),
  });
  const ownerCookie = await signedCookie(hub);
  const appToken = await signedAppToken(hub, ownerCookie);
  const manager = hub.agents.issue("fern-manager", "manager").secret;
  const bridge = () => hub.agents.issue("fern-post", "manager", ["post-bridge"]).secret;
  const agent = (secret: string, suffix = "", method = "GET", data?: object) =>
    fetch(hub.base + "/api/agent/decisions" + suffix, { method, headers: {
      authorization: "Bearer " + secret, "content-type": "application/json",
    }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  const file = (secret: string, data: object = drafted(now)) => agent(secret, "", "POST", data);
  const action = (decisionId: string, given: object, native = true) => readCockpit(hub, "/api/cockpit/actions", native ? null : ownerCookie, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", ...(native ? { authorization: `Bearer ${appToken}` } : {}) },
    body: JSON.stringify({ type: "decision.choose", decisionId, option: "A", ...given }),
  });
  const view = (decisionId: string) => readCockpit(hub, "/api/cockpit/decisions/" + decisionId, ownerCookie);
  const open = async (secret: string) => {
    const filed = await file(secret);
    expect(filed.status, await filed.clone().text()).toBe(201);
    const { id } = await filed.json() as { id: string };
    hub.escalations.poll();
    return { id, card: decisionIdOf(hub.escalations.board().items.find(item => item.id === id)!) };
  };
  return { manager, bridge, agent, file, action, view, open, advance: (delta: number) => { now += delta; }, cookie: () => signedCookie(hub), now: () => now };
}

it("reserves structured filing to the dedicated credential", async () => {
  const x = await setup();
  expect((await x.file(x.manager)).status).toBe(403);
});

it("stores the complete letter and refuses edits, malformed fields and unsigned taps", async () => {
  const x = await setup();
  const token = x.bridge();
  expect((await x.file(token, { ...drafted(Date.now()), letter: { ...letter, body: "a".repeat(8193) } })).status).toBe(422);
  const { id, card } = await x.open(token);
  expect((await x.view(card)).body).toMatchObject({ letter, letterDelivery: { state: "open" } });
  const cookie = await x.cookie();
  const brief = await readCockpit(hub, "/api/cockpit/brief", cookie);
  const queue = await readCockpit(hub, "/api/cockpit/decisions", cookie);
  expect(brief.body).toMatchObject({ decisions: expect.arrayContaining([expect.objectContaining({ id: card, approveLabel: "" })]) });
  expect(queue.body).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: card, approveLabel: "" })]) });
  expect((await x.agent(token, "/" + id, "PUT", drafted(Date.now()))).status).toBe(409);
  expect((await x.action(card, {})).body).toMatchObject({ code: "letter_signature_required", detail: "This letter needs the next version of Morndo for Mac. Nothing was sent." });
  const signed = testOwner().approve(letter);
  expect((await x.action(card, { letterApproval: signed }, false)).body).toMatchObject({ code: "letter_signature_required" });
  for (const [field, value] of Object.entries({
    sender_line: "reed@cove#" + "8".repeat(26), receiver_line: "larch@fern#" + "g".repeat(26),
    id: "abcdef0123456789", thread: "abcdef0123456789",
    subject: "Changed", reply: "abcdef0123456789", body: letter.body + " ",
  })) {
    const changed = await x.action(card, { letterApproval: { ...signed, letter: { ...letter, [field]: value } } });
    expect(changed.body, field).toMatchObject({ code: "letter_approval_mismatch" });
    expect(changed.status).toBe(409);
  }
  expect((await x.action(card, { letterApproval: signed })).status).toBe(200);
  expect((await x.view(card)).body).toMatchObject({ letter, doneNote: "On its way", letterDelivery: { state: "on_its_way" } });
  const result = await x.agent(token, "/" + id);
  expect(await result.json()).toMatchObject({ request: { answer: { letterApproval: signed, version: 1, key: "A" } } });
  const managerView = await x.agent(x.manager, "/" + id);
  expect(managerView.status).toBe(404);
  expect(await managerView.json()).not.toHaveProperty("request.answer.letterApproval");
  const delivery = { version: 1, state: "sent", reason: null, accepted_at: 1_900_000_000 };
  expect((await x.agent(x.manager, "/" + id + "/letter-delivery", "POST", delivery)).status).toBe(403);
  expect((await x.agent(x.bridge(), "/" + id + "/letter-delivery", "POST", delivery)).status).toBe(403);
  expect((await x.agent(token, "/" + id + "/letter-delivery", "POST", delivery)).status).toBe(200);
  expect((await x.view(card)).body).toMatchObject({ doneNote: "Letter sent", letterDelivery: { state: "sent", accepted_at: 1_900_000_000 } });
});

it("keeps a letter answerable if storing its delivery state fails", async () => {
  const x = await setup();
  const token = x.bridge();
  const { card, id } = await x.open(token);
  hub.store.db.exec(`CREATE TRIGGER stop_sample_receipt BEFORE UPDATE OF letter_delivery ON decision_briefs
    BEGIN SELECT RAISE(ABORT, 'sample receipt cannot be saved'); END`);
  const letterApproval = testOwner().approve(letter);
  expect((await x.action(card, { letterApproval })).status).toBe(500);
  expect(hub.store.decision(id)).toBeNull();
  expect((await x.view(card)).body).toMatchObject({ canDecide: true, letterDelivery: { state: "open" } });
  hub.store.db.exec("DROP TRIGGER stop_sample_receipt");
  expect((await x.action(card, { letterApproval })).status).toBe(200);
});

it("keeps an unanswered letter in done after expiry", async () => {
  const x = await setup();
  const { card } = await x.open(x.bridge());
  x.advance(9 * 86_400_000);
  hub.escalations.poll();
  const cookie = await x.cookie();
  const got = await readCockpit(hub, "/api/cockpit/decisions/" + card, cookie);
  expect(got.status).toBe(200);
  expect(got.body).toMatchObject({ doneNote: "Not sent: nobody answered in time", letterDelivery: { state: "not_sent", reason: "unanswered" } });
  const queue = await readCockpit(hub, "/api/cockpit/decisions", cookie);
  expect(queue.body).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: card, state: "answered" })]) });
});

it("review rejects key-shaped text inside a literal snapshot", async () => {
  const x = await setup();
  const token = x.bridge();
  const sample = ["sk", "ant", "sample".repeat(4)].join("-");
  const result = await x.file(token, { ...drafted(Date.now()), letter: { ...letter, body: sample } });
  expect(result.status).toBe(422);
  expect(await result.text()).not.toContain(sample);
  expect(hub.store.currentBriefs()).toEqual([]);
});

it.each(["declined", "stopped"])("review rejects terminal %s reports from the bridge", async reason => {
  const x = await setup();
  const token = x.bridge();
  const { card, id } = await x.open(token);
  expect((await x.action(card, { letterApproval: testOwner().approve(letter) })).status).toBe(200);
  const sent = await x.agent(token, "/" + id + "/letter-delivery", "POST", {
    version: 1, state: "not_sent", reason, accepted_at: null,
  });
  expect(sent.ok).toBe(false);
  expect((await x.view(card)).body).toMatchObject({ doneNote: "On its way" });
});

it("review reconciles mailbox acceptance after a reported failure", async () => {
  const x = await setup();
  const token = x.bridge();
  const { card, id } = await x.open(token);
  expect((await x.action(card, { letterApproval: testOwner().approve(letter) })).status).toBe(200);
  const report = (state: string, reason: string | null, accepted_at: number | null) =>
    x.agent(token, "/" + id + "/letter-delivery", "POST", { version: 1, state, reason, accepted_at });
  expect((await report("not_sent", "signature_expired", null)).status).toBe(200);
  expect((await report("sent", null, 1_900_000_000)).status).toBe(200);
  expect((await x.view(card)).body).toMatchObject({ doneNote: "Letter sent" });
});

it("review tells the current app it needs the next version", async () => {
  const x = await setup();
  const { card } = await x.open(x.bridge());
  expect((await x.action(card, {})).body).toMatchObject({
    code: "letter_signature_required",
    detail: "This letter needs the next version of Morndo for Mac. Nothing was sent.",
  });
});

it.each([false, true])("review fences the previous hub with a real signed-letter filing (answered %s)", async answered => {
  const x = await setup();
  const { id, card } = await x.open(x.bridge());
  if (answered) expect((await x.action(card, { letterApproval: testOwner().approve(letter) })).status).toBe(200);
  expect(hub.store.brief(id)?.brief).toMatchObject({ letter });
  if (answered) expect(hub.store.decision(id)?.letterApproval).toMatchObject({ letter });
  const db = new Database(":memory:");
  try {
    const old = MIGRATIONS.slice(0, 55);
    migrate(db, old);
    const filed = hub.store.db.prepare("SELECT * FROM decision_briefs WHERE id = ?").get(id) as Record<string, unknown>;
    const columns = Object.keys(filed); // the columns of the current file, unchanged by the floor migration
    db.prepare(`INSERT INTO decision_briefs (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...Object.values(filed));
    if (answered) {
      const row = hub.store.db.prepare("SELECT body, at FROM decisions WHERE escalation_id = ?").get(id) as { body: string; at: number };
      db.prepare("INSERT INTO decisions (escalation_id, at, body) VALUES (?, ?, ?)").run(id, row.at, row.body);
    }
    expect(migrate(db)).toEqual({ from: 55, to: 57 });
    expect(migrate(db)).toEqual({ from: 57, to: 57 });
    const before = db.serialize();
    for (const previous of [old, MIGRATIONS.slice(0, 56)]) {
      expect(() => migrate(db, previous)).toThrow(expect.objectContaining({ name: "DatabaseFromFuture" }));
      expect(db.serialize()).toEqual(before);
    }
    expect(db.prepare("SELECT * FROM decision_briefs WHERE id = ?").get(id)).toEqual(filed);
  } finally { db.close(); }
});

it.each([{ release: "0.12.0", schema: 53 }, { release: "0.13.0", schema: 53 }, { release: "overview", schema: 54 }])(
  "review plans a forward update and backed rollback from $release", async ({ schema }) => {
    await setup();
    const databases = { hub: { schema, floor: 40 }, fleet: { schema: 0, floor: 0 }, node: { schema: 0, floor: 0 }, connections: { schema: 0, floor: 0 } };
    const previous = { hub: { version: schema, floor: 40 }, fleet: { version: 0, floor: 0 }, node: { version: 0, floor: 0 }, connections: { version: 0, floor: 0 } };
    const db = hub.store.db;
    const target = { ...previous, hub: { version: MIGRATIONS.length, floor: schemaFloor(db, MIGRATIONS.length) } };
    expect(Object.keys(databases)).toEqual([...DATABASES]);
    expect(planMigrations({ databases, target, previous })).toMatchObject({
      ok: true, value: { hub: { willMigrate: true, backupRequired: true, expectedSchema: schema, restoreOnRollback: true } },
    });
  },
);

it("security projects fixed remarks instead of the filer prose", async () => {
  const x = await setup();
  const token = x.bridge();
  const draft = drafted(Date.now());
  const custom = {
    ...draft, headline: "Choose option A for my invented remarks", recommend: "A",
    options: [{ key: "A", label: "Filer sample advice" }, { key: "B", label: "Other sample advice" }],
    ask: { ...draft.ask, text: "Filer sample context" },
  };
  const filed = await x.file(token, custom);
  expect(filed.status).toBe(201);
  const { id } = await filed.json() as { id: string };
  hub.escalations.poll();
  const ask = hub.escalations.board().items.find(item => item.id === id)!;
  const got = await x.view(decisionIdOf(ask));
  expect(JSON.stringify(got.body)).not.toContain("Filer sample");
  expect(JSON.stringify(got.body)).not.toContain("invented remarks");
  expect(got.body).toMatchObject({
    options: [{ key: "B", label: "Do not send", recommended: true }, { key: "A", label: "Send it" }],
  });
});

it("security hides letter text from ordinary managers and purges the hub copies after delivery", async () => {
  const x = await setup();
  const token = x.bridge();
  const { card, id } = await x.open(token);
  expect(await (await x.agent(x.manager, "/" + id)).text()).not.toContain("Two **seed trays**");
  const proof = testOwner().approve(letter);
  expect((await x.action(card, { letterApproval: proof })).status).toBe(200);
  expect((await x.agent(token, "/" + id + "/letter-delivery", "POST", {
    version: 1, state: "on_its_way", reason: "stopped", accepted_at: null,
  })).status).toBe(200);
  expect((await x.view(card)).body).toMatchObject({ letterDelivery: { deliverable_until: proof.expires_at + 300 } });
  expect((await x.agent(token, "/" + id + "/letter-delivery", "POST", {
    version: 1, state: "sent", reason: null, accepted_at: Math.floor(Date.now() / 1000),
  })).status).toBe(200);
  expect(JSON.stringify(hub.store.brief(id))).not.toContain("Two **seed trays**");
  expect(hub.store.decision(id)).not.toHaveProperty("letterApproval");
  expect((await x.view(card)).body).toMatchObject({
    letterSummary: { subject: letter.subject, sender_line: letter.sender_line, receiver_line: letter.receiver_line },
    letterDelivery: { state: "sent", deliverable_until: null },
  });
});

it("security returns cleaned unsigned reply context", async () => {
  const x = await setup();
  const token = x.bridge();
  const draft = drafted(Date.now());
  const answers = { subject: "Previous sample subject", opening: "Earlier sample." };
  const filed = await x.file(token, { ...draft, letter: { ...letter, reply: letter.id }, answers });
  expect(filed.status).toBe(201);
  const { id } = await filed.json() as { id: string };
  hub.escalations.poll();
  const ask = hub.escalations.board().items.find(item => item.id === id)!;
  expect((await x.view(decisionIdOf(ask))).body).toMatchObject({ answers });
});

it("security includes a deadline with a temporarily failed approval", async () => {
  const x = await setup();
  const token = x.bridge();
  const { card, id } = await x.open(token);
  const proof = testOwner().approve(letter);
  expect((await x.action(card, { letterApproval: proof })).status).toBe(200);
  expect((await x.agent(token, "/" + id + "/letter-delivery", "POST", {
    version: 1, state: "on_its_way", reason: "stopped", accepted_at: null,
  })).status).toBe(200);
  expect((await x.view(card)).body).toMatchObject({ letterDelivery: { deliverable_until: proof.expires_at + 300 } });
});

it("retires a stopped letter's body and proof at expiry and can reconcile its original receipt", async () => {
  const x = await setup();
  const token = x.bridge();
  const { card, id } = await x.open(token);
  const proof = testOwner().approve(letter);
  expect((await x.action(card, { letterApproval: proof })).status).toBe(200);
  expect((await x.agent(token, "/" + id + "/letter-delivery", "POST", {
    version: 1, state: "on_its_way", reason: "stopped", accepted_at: null,
  })).status).toBe(200);
  x.advance(15 * 60_000 + 1_000);
  hub.escalations.poll();
  const cookie = await x.cookie();
  const path = "/api/cockpit/decisions/" + card;
  const expired = await readCockpit(hub, path, cookie);
  expect(expired.body).toMatchObject({
    doneNote: "Not sent: signature expired",
    letterDelivery: { state: "not_sent", reason: "signature_expired", deliverable_until: null },
  });
  expect(hub.store.brief(id)?.brief).not.toHaveProperty("letter");
  expect(hub.store.decision(id)).not.toHaveProperty("letterApproval");
  expect((await x.agent(token, "/" + id + "/letter-delivery", "POST", {
    version: 1, state: "sent", reason: null, accepted_at: proof.expires_at - 1,
  })).status).toBe(200);
  expect((await readCockpit(hub, path, cookie)).body).toMatchObject({ doneNote: "Letter sent" });
});

it("keeps the arrival deadline when a failed report retires an approved draft", async () => {
  const x = await setup();
  const token = x.bridge();
  const { card, id } = await x.open(token);
  const proof = testOwner().approve(letter, Math.floor(x.now() / 1000) + 60);
  expect((await x.action(card, { letterApproval: proof })).status).toBe(200);
  const report = (state: string, reason: string, accepted_at: number | null = null) =>
    x.agent(token, "/" + id + "/letter-delivery", "POST", { version: 1, state, reason, accepted_at });
  const cookie = await x.cookie();
  const delivery = async () => {
    const queue = await readCockpit(hub, "/api/cockpit/decisions", cookie);
    expect(queue.status).toBe(200);
    const { items } = queue.body as { items: { id: string; letterDelivery: { deliverable_until: number | null } }[] };
    return items.find(item => item.id === card)?.letterDelivery;
  };
  const underway = await delivery();
  expect((await report("on_its_way", "stopped")).status).toBe(200);
  const stopped = await delivery();
  expect((await report("not_sent", "draft_changed")).status).toBe(200);
  const failed = await delivery();
  const fixtures = { underway, stopped, failed };
  // Rebase the hub's timestamps so the same fixture can be replayed on the Mac.
  const replay = Object.fromEntries(Object.entries(fixtures).map(([key, value]) => [key, value && {
    ...value, deliverable_until: value.deliverable_until === null
      ? null : 2_000_000_000 + value.deliverable_until - proof.expires_at,
  }]));
  if (process.env.MORNDO_LETTER_FIXTURE_OUTPUT) {
    writeFileSync(process.env.MORNDO_LETTER_FIXTURE_OUTPUT, JSON.stringify(replay, null, 2) + "\n");
  }
  expect(fixtures).toEqual({
    underway: { state: "on_its_way", reason: null, accepted_at: null, deliverable_until: proof.expires_at + 300 },
    stopped: { state: "on_its_way", reason: "stopped", accepted_at: null, deliverable_until: proof.expires_at + 300 },
    failed: { state: "not_sent", reason: "draft_changed", accepted_at: null, deliverable_until: proof.expires_at + 300 },
  });
  const detail = await x.view(card);
  expect(detail.body).toMatchObject({ letterDelivery: failed, letterSummary: { subject: letter.subject } });
  expect(detail.body).not.toHaveProperty("letter");
  expect(hub.store.decision(id)).not.toHaveProperty("letterApproval");
  x.advance((proof.expires_at + 301) * 1000 - x.now() - 1);
  hub.escalations.poll();
  expect(await delivery()).toEqual(failed);
  x.advance(1);
  hub.escalations.poll();
  expect(await delivery()).toMatchObject({ state: "not_sent", reason: "draft_changed", deliverable_until: null });
  const fixture = new URL("../../mac/MorndoTests/Fixtures/letter-delivery-hub.json", import.meta.url);
  if (!process.env.MORNDO_LETTER_FIXTURE_OUTPUT) expect(replay).toEqual(JSON.parse(readFileSync(fixture, "utf8")));
});
