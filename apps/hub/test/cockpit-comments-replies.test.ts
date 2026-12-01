// Who may answer a Manager comment, and how long an answer may be (security review of 84de595a..498422f7). A session
// lane titled like the Manager's window is the Manager for a comment only when that comment went to that lane, known
// by its id; an agent's answer is cut to the person's own 4000-character limit, with a marker that says so, on both
// paths an answer arrives by. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { endpointId, sessionId } from "@morndo/domain";
import type { Actor } from "@morndo/cockpit-api";
import { Store } from "../src/adapters/store.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { owner } from "../src/application/cockpit.ts";
import { CockpitComments, type CommentDelivered } from "../src/application/cockpit-comments.ts";
import { readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub } from "./inprocess-hub.ts";

const NOW = Date.parse("2026-11-29T06:00:00Z");
const MANAGER_SESSION = "pc.session.44444444-4444-4444-8444-444444444444";
const IMPOSTOR_SESSION = "pc.session.55555555-5555-4555-8555-555555555555";
const PANE = "pc.3fa2c1d0.1";

describe("the lane that may answer a Manager comment", () => {
  let dir = "";
  let store: Store | null = null;
  let running: CockpitComments | null = null;
  afterEach(async () => { await running?.close(); running = null; store?.close(); store = null; if (dir) rmSync(dir, { recursive: true, force: true }); });

  function open(delivered: CommentDelivered, bound?: string) {
    dir = mkdtempSync(join(tmpdir(), "morndo-comment-lane-"));
    store = new Store(dir);
    const person = owner("Sample owner");
    const manager: Actor = { ...person, id: "manager", kind: "agent", name: "Manager" };
    const endpoint = endpointId("sample-endpoint");
    const caller: Authenticated = {
      session: { id: sessionId("sample-session"), endpointId: endpoint, startedAt: NOW, lastSeenAt: NOW, verifiedAt: NOW, endedAt: null, endReason: null },
      endpoint: {
        id: endpoint, name: "Sample device", credential: { id: "sample-credential", publicKey: new Uint8Array([0]), counter: 0, transports: [] },
        pairedAt: NOW, pairedWith: "sample-pair" as never, lastSeenAt: NOW, revokedAt: null,
      },
    };
    const service = new CockpitComments({
      store, now: () => NOW, author: person, page: () => undefined, recipient: () => ({ actor: manager, worker: null }),
      deliver: async delivery => { if (bound) delivery.bindManager(bound); return delivered; }, publish: () => {},
    });
    running = service;
    const created = service.command({
      type: "comment.create", page: { kind: "brief" }, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample.",
    }, "sample-create", caller);
    if (!created.ok) throw new Error(created.detail);
    return { service, id: created.comment.id, store };
  }
  const texts = (service: CockpitComments, id: string) => service.read(id)?.messages.map(message => message.text);

  it("takes an answer from a session lane only when the comment went to that lane", async () => {
    const { service, id } = open({ workerId: MANAGER_SESSION }, MANAGER_SESSION);
    await service.flush();
    service.ingest(null, `[reply ${id}] From a session that is not the Manager.`, NOW, "a", IMPOSTOR_SESSION);
    expect(texts(service, id)).toEqual(["Check the sample."]);
    service.ingest(null, `[reply ${id}] From the Manager's own session.`, NOW, "b", MANAGER_SESSION);
    expect(texts(service, id)).toEqual(["Check the sample.", "From the Manager's own session."]);
  });

  it("takes no answer from a session lane when the comment went to the window queue", async () => {
    const { service, id } = open(true);
    await service.flush();
    service.ingest(null, `[reply ${id}] A session named like the window.`, NOW, "a", IMPOSTOR_SESSION);
    expect(texts(service, id)).toEqual(["Check the sample."]);
    // The window itself (a pane, not a session) answers as before.
    service.ingest(null, `[reply ${id}] From the window.`, NOW, "b", PANE);
    service.ingest(null, `[reply ${id}] From the hub's own agent token.`, NOW, "c");
    expect(texts(service, id)).toEqual(["Check the sample.", "From the window.", "From the hub's own agent token."]);
  });

  it("takes an answer from the session the queue routed the comment to", async () => {
    const { service, id, store: rows } = open(true);
    await service.flush();
    const message = rows.db.prepare("SELECT id FROM cockpit_comment_messages WHERE comment_id = ?").get(id) as { id: string };
    rows.saveManagerDelivery({
      deliveryId: `hub:comment:${message.id}`, kind: "command", escalationId: null, ask: null, choice: null,
      endpointId: "sample-endpoint", sessionId: "sample-session", requestId: `hub:comment:${message.id}`, queuedAt: 1,
      commentTarget: MANAGER_SESSION, state: "delivered", updatedAt: 2,
    });
    service.ingest(null, `[reply ${id}] Not me.`, NOW, "a", IMPOSTOR_SESSION);
    service.ingest(null, `[reply ${id}] The routed session.`, NOW, "b", MANAGER_SESSION);
    expect(texts(service, id)).toEqual(["Check the sample.", "The routed session."]);
  });
});

describe("an agent's answer is no longer than a person's comment", () => {
  const long = "x".repeat(6000);
  const cut = (text: string) => {
    expect(text.length, "no longer than 4000").toBeLessThanOrEqual(4000);
    expect(text).toMatch(/\[cut: the answer was 6000 characters\]$/);
    expect(text.startsWith("x".repeat(100))).toBe(true);
  };

  it("cuts a [reply] line it reads, with a marker that says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-comment-cap-"));
    const store = new Store(dir);
    try {
      const person = owner("Sample owner");
      const manager: Actor = { ...person, id: "manager", kind: "agent", name: "Manager" };
      const endpoint = endpointId("sample-endpoint");
      const caller = {
        session: { id: sessionId("sample-session"), endpointId: endpoint, startedAt: NOW, lastSeenAt: NOW, verifiedAt: NOW, endedAt: null, endReason: null },
        endpoint: { id: endpoint, name: "Sample device", credential: { id: "c", publicKey: new Uint8Array([0]), counter: 0, transports: [] }, pairedAt: NOW, pairedWith: "p" as never, lastSeenAt: NOW, revokedAt: null },
      } as Authenticated;
      const service = new CockpitComments({
        store, now: () => NOW, author: person, page: () => undefined, recipient: () => ({ actor: manager, worker: null }),
        deliver: async () => true, publish: () => {},
      });
      const created = service.command({
        type: "comment.create", page: { kind: "brief" }, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample.",
      }, "sample-create", caller);
      if (!created.ok) throw new Error(created.detail);
      service.ingest(null, `[reply ${created.comment.id}] ${long}`, NOW, "a");
      const answer = service.read(created.comment.id)?.messages[1]?.text ?? "";
      await service.close();
      cut(answer);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cuts a long POST /api/agent/comments the same way", async () => {
    const hub = await startInProcessHub();
    try {
      const cookie = await signedCookie(hub);
      const created = await readCockpit(hub, "/api/cockpit/actions", cookie, {
        method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "cap" },
        body: JSON.stringify({ type: "comment.create", page: { kind: "brief" }, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample." }),
      });
      const id = (created.body as { comment: { id: string } }).comment.id;
      const manager = hub.agents.issue("sample-manager", "manager").secret;
      const posted = await fetch(hub.base + "/api/agent/comments", {
        method: "POST", headers: { authorization: `Bearer ${manager}`, "content-type": "application/json" },
        body: JSON.stringify({ text: `[reply ${id}] ${long}` }),
      });
      expect(posted.status).toBe(200);
      const thread = (await readCockpit(hub, `/api/cockpit/comments/${id}`, cookie)).body as { messages: { text: string }[] };
      cut(thread.messages[1]?.text ?? "");
    } finally {
      await hub.close();
    }
  });
});
