// The Mac signs itself out (sign-in part B, item 5). POST /api/cockpit/auth/sign-out takes the bearer only: it ends the
// caller's own app session at once, as a revocation (the journal first), closes that session's sockets with 4401, and
// answers ok again for a session that already ended. The token is in no answer and no log line; a cookie is refused.
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { RevocationJournal, type RevocationEntry } from "@morndo/service-kit";
import { validate } from "@morndo/cockpit-api";
import { hashSecret } from "../src/application/access-service.ts";
import {
  DEVICE, captureOutput, cockpit, deviceList, devices, exchange, issuedCode, openBearerFeed, phoneEndpoint, problemCode, revokeDevice,
  stringField, waitClose,
} from "./helpers/app-auth.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

class WatchingJournal extends RevocationJournal {
  stillOpen = false;
  seen: RevocationEntry[] = [];
  #openCount: (id: string) => number;
  constructor(path: string, openCount: (id: string) => number) {
    super(path);
    this.#openCount = openCount;
  }
  override append(entry: RevocationEntry): void {
    if (entry.kind === "endpoint") this.stillOpen = this.#openCount(entry.id) > 0;
    this.seen.push(entry);
    super.append(entry);
  }
}

async function hub(): Promise<{ started: InProcessHub; journal: WatchingJournal }> {
  let journal: WatchingJournal | null = null;
  const started = await startInProcessHub({
    officeName: "North Annex",
    journal: store => {
      journal = new WatchingJournal(join(dirname(store.db.name), "revoked.log"), id => store.openSessionsOf(id).length);
      return journal;
    },
  });
  close = () => started.close();
  if (!journal) throw new Error("the test hub did not build its journal");
  return { started, journal };
}

async function sign(started: InProcessHub) {
  const cookie = await started.cookie();
  const phone = phoneEndpoint(started, cookie);
  const issued = await issuedCode(started, phone?.credential.id ?? "cred-missing", "state-north-annex");
  const got = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
  return { cookie, token: stringField(got.json, "token") ?? "missing", endpointId: stringField(got.json, "endpointId") ?? "absent-device" };
}

function signOut(started: InProcessHub, headers: Record<string, string>) {
  return cockpit(started, "/api/cockpit/auth/sign-out", headers, "POST");
}

function openBearerRelay(started: InProcessHub, token: string): Promise<WebSocket | null> {
  return new Promise(resolve => {
    const ws = new WebSocket(`${started.base.replace("http", "ws")}/api/cockpit/sessions`, { headers: { authorization: `Bearer ${token}` } });
    const timer = setTimeout(() => { ws.terminate(); resolve(null); }, 1000);
    ws.on("open", () => { clearTimeout(timer); resolve(ws); });
    ws.on("unexpected-response", () => { clearTimeout(timer); resolve(null); });
    ws.on("error", () => {});
  });
}

describe("the Mac signs itself out", () => {
  it("ends the caller's own app session as a revocation, the journal first", async () => {
    const { started, journal } = await hub();
    const { cookie, token, endpointId } = await sign(started);
    const answer = await signOut(started, { authorization: `Bearer ${token}` });
    const session = started.store.session(hashSecret(token));
    const listed = deviceList((await devices(started, cookie)).json).find(device => device.id === endpointId);
    expect({
      status: answer.status,
      body: answer.json,
      contract: validate("AppSignOut", answer.json).ok,
      journalled: journal.seen.some(entry => entry.kind === "endpoint" && entry.id === endpointId),
      journalledWhileOpen: journal.stillOpen,
      endReason: session?.endReason ?? null,
      revoked: started.store.endpoint(endpointId)?.revokedAt !== null,
      listed: listed?.name ?? null,
    }, "signing out ends the app's own session, journalled first, and the device is revoked").toEqual({
      status: 200,
      body: { ok: true },
      contract: true,
      journalled: true,
      journalledWhileOpen: true,
      endReason: "revoked",
      revoked: true,
      listed: DEVICE,
    });
    const next = await cockpit(started, "/api/cockpit/workspace", { authorization: `Bearer ${token}` });
    expect({ status: next.status, code: problemCode(next.json) }, "the signed-out token is unauthorized from then on").toEqual({
      status: 401, code: "unauthorized",
    });
  });

  it("closes that session's feed and relay sockets with 4401", async () => {
    const { started } = await hub();
    const { token } = await sign(started);
    const feed = await openBearerFeed(started, token);
    const relay = await openBearerRelay(started, token);
    try {
      expect({ feed: feed.open, relay: relay !== null }, "both sockets open with the bearer").toEqual({ feed: true, relay: true });
      const feedClosed = waitClose(feed.ws);
      const relayClosed = waitClose(relay);
      await signOut(started, { authorization: `Bearer ${token}` });
      expect({ feed: await feedClosed, relay: await relayClosed }, "signing out closes both sockets with 4401").toEqual({ feed: 4401, relay: 4401 });
    } finally {
      feed.ws?.terminate();
      relay?.terminate();
    }
  });

  it("answers ok again for a session already ended: signed out before, or revoked from the phone", async () => {
    const { started, journal } = await hub();
    const first = await sign(started);
    await signOut(started, { authorization: `Bearer ${first.token}` });
    const written = journal.seen.length;
    const again = await signOut(started, { authorization: `Bearer ${first.token}` });
    const second = await sign(started);
    await revokeDevice(started, second.cookie, second.endpointId);
    const afterRevoke = await signOut(started, { authorization: `Bearer ${second.token}` });
    expect({
      again: [again.status, again.json],
      noSecondEntry: journal.seen.filter(entry => entry.id === first.endpointId).length,
      unchanged: journal.seen.length >= written,
      afterRevoke: [afterRevoke.status, afterRevoke.json],
    }, "an ended session signs out again with ok, and is not journalled twice").toEqual({
      again: [200, { ok: true }],
      noSecondEntry: 1,
      unchanged: true,
      afterRevoke: [200, { ok: true }],
    });
  });

  it("keeps the token out of every answer and every log line", async () => {
    const { started } = await hub();
    const output = captureOutput();
    let token = "";
    let answers = "";
    let statuses: number[] = [];
    try {
      const signed = await sign(started);
      token = signed.token;
      const first = await signOut(started, { authorization: `Bearer ${token}` });
      const second = await signOut(started, { authorization: `Bearer ${token}` });
      const refusal = await signOut(started, { authorization: `Bearer ${token}x` });
      statuses = [first.status, second.status, refusal.status];
      answers = [first.text, second.text, refusal.text].join("\n");
    } finally {
      output.stop();
    }
    expect(token.length, "the exchange gave a token").toBeGreaterThan(20);
    expect({ statuses, inAnswers: answers.includes(token), inLogs: output.text().includes(token) }, "the sign-outs answered, and the token is in no answer and no log line").toEqual({
      statuses: [200, 200, 401], inAnswers: false, inLogs: false,
    });
  });

  it("refuses a cookie caller, and leaves its session and the app's open", async () => {
    const { started } = await hub();
    const { cookie, token } = await sign(started);
    const withOrigin = await signOut(started, { origin: ORIGIN, cookie: `__Host-morndo=${cookie}` });
    const withoutOrigin = await signOut(started, { cookie: `__Host-morndo=${cookie}` });
    const appSession = started.store.session(hashSecret(token));
    const phoneSession = started.store.session(hashSecret(cookie));
    expect({
      withOrigin: [withOrigin.status, problemCode(withOrigin.json)],
      withoutOrigin: [withoutOrigin.status, problemCode(withoutOrigin.json)],
      appOpen: appSession?.endedAt ?? null,
      phoneOpen: phoneSession?.endedAt ?? null,
    }, "a cookie never signs the app out").toEqual({
      withOrigin: [401, "unauthorized"],
      withoutOrigin: [401, "unauthorized"],
      appOpen: null,
      phoneOpen: null,
    });
  });

  it("refuses a token it does not know, ?as=, and a phone's own secret offered as a bearer", async () => {
    const { started } = await hub();
    const { cookie, token } = await sign(started);
    const unknown = await signOut(started, { authorization: "Bearer fixture-unknown-token" });
    const empty = await signOut(started, { authorization: "Bearer " });
    const viewer = await cockpit(started, "/api/cockpit/auth/sign-out?as=someone", { authorization: `Bearer ${token}` }, "POST");
    const phone = await signOut(started, { authorization: `Bearer ${cookie}` });
    expect({
      unknown: [unknown.status, problemCode(unknown.json)],
      empty: [empty.status, problemCode(empty.json)],
      viewer: [viewer.status, problemCode(viewer.json)],
      phone: [phone.status, problemCode(phone.json)],
      appOpen: started.store.session(hashSecret(token))?.endedAt ?? null,
      phoneOpen: started.store.session(hashSecret(cookie))?.endedAt ?? null,
    }, "only the app's own token signs the app out").toEqual({
      unknown: [401, "unauthorized"],
      empty: [401, "unauthorized"],
      viewer: [400, "badRequest"],
      phone: [403, "forbidden"],
      appOpen: null,
      phoneOpen: null,
    });
  });
});
