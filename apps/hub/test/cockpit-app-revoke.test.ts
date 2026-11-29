// Revoking the app device (H3.8). The devices list kinds it as its own device. The journal is written while the
// session is still open, the cockpit socket closes 4401, and the next call is unauthorized.
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RevocationJournal, type RevocationEntry } from "@morndo/service-kit";
import { hashSecret } from "../src/application/access-service.ts";
import {
  DEVICE, cockpit, deviceList, devices, exchange, issuedCode, openBearerFeed, phoneEndpoint, problemCode, revokeDevice, stringField, waitClose,
} from "./helpers/app-auth.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

class WatchingJournal extends RevocationJournal {
  stillOpen = false;
  #openCount: (id: string) => number;
  constructor(path: string, openCount: (id: string) => number) {
    super(path);
    this.#openCount = openCount;
  }
  override append(entry: RevocationEntry): void {
    if (entry.kind === "endpoint") this.stillOpen = this.#openCount(entry.id) > 0;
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
  return { cookie, token: stringField(got.json, "token"), endpointId: stringField(got.json, "endpointId") };
}

describe("revoking the app device", () => {
  it("the devices list shows the app as its own kind", async () => {
    const { started } = await hub();
    const { cookie } = await sign(started);
    const listed = deviceList((await devices(started, cookie)).json);
    const app = listed.find(device => device.name === DEVICE);
    expect({ kind: app?.kind ?? null, name: app?.name ?? null }, "the devices list shows the app as its own kind").toEqual({
      kind: "app", name: DEVICE,
    });
  });

  it("journals the revocation while the app session is still open, then ends it", async () => {
    const { started, journal } = await hub();
    const { cookie, token, endpointId } = await sign(started);
    await revokeDevice(started, cookie, endpointId ?? "absent-device");
    const session = token ? started.store.session(hashSecret(token)) : null;
    expect({
      journalledWhileOpen: journal.stillOpen,
      endReason: session?.endReason ?? null,
    }, "revoking the app device journals first and ends its session").toEqual({
      journalledWhileOpen: true,
      endReason: "revoked",
    });
  });

  it("closes the app's cockpit socket with 4401", async () => {
    const { started } = await hub();
    const { cookie, token, endpointId } = await sign(started);
    const feed = await openBearerFeed(started, token ?? "missing");
    try {
      const closed = waitClose(feed.ws);
      await revokeDevice(started, cookie, endpointId ?? "absent-device");
      expect(await closed, "revoking the app device closes its cockpit socket with 4401").toBe(4401);
    } finally {
      feed.ws?.terminate();
    }
  });

  it("the app's next call is 401 unauthorized", async () => {
    const { started } = await hub();
    const { cookie, token, endpointId } = await sign(started);
    await revokeDevice(started, cookie, endpointId ?? "absent-device");
    const next = await cockpit(started, "/api/cockpit/workspace", { authorization: `Bearer ${token ?? "missing"}` });
    expect({ status: next.status, code: problemCode(next.json) }, "the revoked app's next call is unauthorized").toEqual({
      status: 401, code: "unauthorized",
    });
  });
});
