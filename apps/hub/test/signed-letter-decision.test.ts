import { afterEach, expect, it } from "vitest";
import { brief } from "../../post-bridge/src/letters.ts";
import { testOwner } from "../../post-bridge/test/post-home.ts";
import { decisionIdOf } from "../src/application/cockpit-views/decisions.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { readCockpit, signedCookie } from "./helpers/cockpit.ts";

const id = "0123456789abcdef";
const line = "larch@fern#" + "4".repeat(26);
const letter = {
  purpose: "letter-send", version: 1, sender_line: "reed@cove#" + "0".repeat(26),
  receiver_line: line, id, thread: "reed@cove/" + id,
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
  const manager = hub.agents.issue("fern-manager", "manager").secret;
  const bridge = () => hub.agents.issue("fern-post", "manager", ["post-bridge"]).secret;
  const agent = (secret: string, suffix = "", method = "GET", data?: object) =>
    fetch(hub.base + "/api/agent/decisions" + suffix, { method, headers: {
      authorization: "Bearer " + secret, "content-type": "application/json",
    }, body: data === undefined ? undefined : JSON.stringify(data) });
  const file = (secret: string, data = drafted(now)) => agent(secret, "", "POST", { json: data });
  const action = (decisionId: string, given: object) => readCockpit(hub, "/api/cockpit/actions", ownerCookie, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ type: "decision.choose", decisionId, option: "A", ...given }),
  });
  const view = (decisionId: string) => readCockpit(hub, "/api/cockpit/decisions/" + decisionId, ownerCookie);
  const open = async (secret: string) => {
    const filed = await file(secret);
    expect(filed.status, await filed.clone().text()).toBe(201);
    const { id } = await filed.json();
    hub.escalations.poll();
    return { id, card: decisionIdOf(hub.escalations.board().items.find(item => item.id === id)!) };
  };
  return { manager, bridge, agent, file, action, view, open, advance: (delta: number) => { now += delta; }, cookie: () => signedCookie(hub) };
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
  expect((await x.agent(token, "/" + id, "PUT", { json: drafted(Date.now()) })).status).toBe(409);
  expect((await x.action(card, {})).body).toMatchObject({ error: {
    code: "letter_signature_required", message: "Sign this letter in Morndo on your Mac",
  } });
  const signed = testOwner().approve(letter);
  expect((await x.action(card, { letterApproval: { ...signed, letter: { ...letter, subject: "Changed" } } })).status).toBe(409);
  expect((await x.action(card, { letterApproval: signed })).status).toBe(200);
  expect((await x.view(card)).body).toMatchObject({ letter, doneNote: "On its way", letterDelivery: { state: "on_its_way" } });
  const result = await x.agent(token, "/" + id);
  expect(await result.json()).toMatchObject({ request: { answer: { letterApproval: signed, version: 1, key: "A" } } });
  const delivery = { version: 1, state: "sent", reason: null, accepted_at: 1_900_000_000 };
  expect((await x.agent(x.manager, "/" + id + "/letter-delivery", "POST", delivery)).status).toBe(403);
  expect((await x.agent(x.bridge(), "/" + id + "/letter-delivery", "POST", delivery)).status).toBe(403);
  expect((await x.agent(token, "/" + id + "/letter-delivery", "POST", delivery)).status).toBe(200);
  expect((await x.view(card)).body).toMatchObject({ doneNote: "Letter sent", letterDelivery: { state: "sent", accepted_at: 1_900_000_000 } });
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
