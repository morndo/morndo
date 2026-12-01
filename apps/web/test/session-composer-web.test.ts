import { afterAll, beforeAll, expect, it } from "vitest";
import type { Page } from "playwright";
import { startWeb, type Web } from "./harness.ts";

const SID = "2a10e8a3-7cf6-4446-9bd2-c09474b57cfe";
const LANE = "sample-lane";
const WORKER = `quarry.session.${SID}`;
const MESSAGE = "Keep this draft.";
const AT = "2026-01-01T00:00:00Z";
const session = { sessionId: SID, title: "Notes lane", engine: "claude", state: "running", cwd: "/example/notes", createdAt: AT, lastSeq: 2, pendingActions: 0 };

let web: Web;
beforeAll(async () => { web = await startWeb(); }, 60_000);
afterAll(async () => { await web?.close(); });

async function setup(tab: Page, mode: "normal" | "drop" | "step-up") {
  const relayCalls: string[] = [];
  const messages: string[] = [];
  const paneStatuses: number[] = [];
  const actionCalls: { body: unknown; key: string | undefined }[] = [];
  let sockets = 0;
  let updateState: ((value: string) => void) | undefined;
  await tab.route("**/api/cockpit/lanes/*", route => route.fulfill({ json: { id: LANE, title: "Notes lane", session: { ...session, host: "test-node" } } }));
  await tab.route("**/api/cockpit/actions", route => {
    actionCalls.push({ body: route.request().postDataJSON(), key: route.request().headers()["idempotency-key"] });
    if (mode === "step-up" && actionCalls.length === 1) {
      return route.fulfill({ status: 403, json: { code: "step_up_required", detail: "Confirm with a passkey." } });
    }
    const act = (route.request().postDataJSON() as { act: string }).act;
    updateState?.(act === "stop" ? "exited" : "running");
    return route.fulfill({ json: { ok: true, laneId: LANE } });
  });
  await tab.route(/\/api\/workers\/[^/]+\/send$/, route => {
    paneStatuses.push(404);
    return route.fulfill({ status: 404, json: { error: "unknown_worker" } });
  });
  await tab.routeWebSocket("**/api/feed", ws => ws.onMessage(raw => {
    const frame = JSON.parse(String(raw)) as { t: string; worker?: string; n?: number };
    if (frame.t === "hello") ws.send(JSON.stringify({ t: "snapshot", epoch: "e1", seq: 0, workers: [{
      id: WORKER, cockpitLaneId: LANE, name: "Notes lane", location: "/example/notes", node: "quarry", offline: false,
      title: null, lastMessageAt: null, needsYou: false, state: "quiet", changedAt: 0,
    }] }));
    if (frame.t === "watch" && frame.worker === WORKER) void ws.close({ code: 1003 });
    if (frame.t === "ping") ws.send(JSON.stringify({ t: "pong", n: frame.n }));
  }));
  await tab.routeWebSocket("**/api/cockpit/sessions", ws => {
    sockets += 1;
    let nextSeq = 3;
    const event = (value: object) => ws.send(JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: {
      sessionId: SID, seq: nextSeq++, at: AT, event: value,
    } }));
    updateState = value => event({ type: "state", state: value });
    ws.onMessage(raw => {
      const call = JSON.parse(String(raw)) as { id: number; method: string; params: { fromSeq?: number; text?: string } };
      relayCalls.push(call.method);
      const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
      if (call.method === "initialize") reply({ protocolVersion: "1.0", server: { name: "Test hub", version: "1" }, engines: ["claude", "pty"] });
      else if (call.method === "session.subscribe") {
        if (call.params.fromSeq === 3) reply({ mode: "replay", nextSeq: 3 });
        else reply({ mode: "snapshot", snapshot: { session, items: [], pendingActions: [] }, nextSeq: 3 });
      } else if (call.method === "session.send") {
        messages.push(call.params.text ?? "");
        if (mode === "drop") void ws.close({ code: 1011 });
        else if (mode === "step-up" && messages.length === 1) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32052, message: "Confirm with a passkey.", data: { code: "step_up_required" } } }));
        } else {
          reply({ ok: true });
          event({ type: "item.completed", item: { itemId: "sent-note", kind: "user", text: call.params.text } });
        }
      } else if (call.method === "session.interrupt") { reply({ ok: true }); updateState?.("idle"); }
      else reply({ ok: true });
    });
  });
  return { relayCalls, messages, paneStatuses, actionCalls, sockets: () => sockets };
}

it("holds a dropped relay write in the composer without resending it after a replay", async () => {
  const tab = await web.browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    const seen = await setup(tab, "drop");
    await tab.goto(new URL(`/?lane=${LANE}`, web.url).href);
    const composer = tab.getByRole("textbox", { name: /Message/ });
    await composer.waitFor({ timeout: 5000 });
    await composer.fill(MESSAGE);
    await tab.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(seen.sockets).toBe(2);
    await expect.poll(() => composer.inputValue()).toBe(MESSAGE);
    await tab.getByText(/may have reached/i).waitFor();
    expect(seen.relayCalls.filter(method => method === "session.send")).toHaveLength(1);
  } finally {
    await tab.close();
  }
}, 25_000);

it("gives the running turn and the lane separate controls", async () => {
  const tab = await web.browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    const seen = await setup(tab, "normal");
    await tab.goto(new URL(`/?lane=${LANE}`, web.url).href);
    await tab.getByRole("button", { name: "Stop turn" }).waitFor({ timeout: 5000 });
    await tab.getByRole("button", { name: "Stop turn" }).click();
    await tab.getByText("Ready", { exact: true }).waitFor();
    await tab.getByRole("button", { name: "Stop session" }).click();
    await tab.getByText("Stopped", { exact: true }).waitFor();
    await tab.getByRole("button", { name: "Restart session" }).click();
    await tab.getByRole("button", { name: "Stop turn" }).waitFor();
    expect(seen.relayCalls.filter(method => method.includes("interrupt") || method.includes("stop"))).toEqual(["session.interrupt"]);
    expect(seen.actionCalls.map(call => call.body)).toEqual([
      { type: "lane.act", laneId: LANE, act: "stop" },
      { type: "lane.act", laneId: LANE, act: "restart" },
    ]);
    expect(seen.actionCalls.every(call => !!call.key)).toBe(true);
  } finally {
    await tab.close();
  }
}, 25_000);

it("waits for passkey confirmation before retrying a message and a lifecycle action once", { timeout: 30_000 }, async () => {
  const tab = await web.browser.newPage({ viewport: { width: 1280, height: 800 } });
  const confirmed = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  try {
    const seen = await setup(tab, "step-up");
    let verifications = 0;
    await tab.addInitScript(() => {
      const buf = () => new Uint8Array([1, 2, 3]).buffer;
      const credentials = navigator.credentials as unknown as { get: () => Promise<unknown> };
      credentials.get = async () => ({
        id: "AQID", rawId: buf(), type: "public-key", authenticatorAttachment: "platform", getClientExtensionResults: () => ({}),
        response: { authenticatorData: buf(), clientDataJSON: buf(), signature: buf(), userHandle: null },
      });
    });
    await tab.route("**/api/stepup/options", route => route.fulfill({ json: {
      flowId: "flow-example", options: { challenge: "AAAA", rpId: "127.0.0.1", allowCredentials: [], userVerification: "required" },
    } }));
    await tab.route("**/api/stepup/verify", async route => {
      await confirmed[verifications++]?.promise;
      await route.fulfill({ json: { ok: true } });
    });
    await tab.goto(web.url);
    await tab.locator("button.row").getByText("Notes lane", { exact: true }).click();
    const composer = tab.getByRole("textbox", { name: /^Message (this lane|Notes lane)$/i });
    await composer.waitFor({ timeout: 5000 });
    await composer.fill(MESSAGE);
    await tab.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => ({ verifications, paneStatuses: seen.paneStatuses })).toEqual({ verifications: 1, paneStatuses: [] });
    expect(seen.messages).toEqual([MESSAGE]);
    expect(await composer.inputValue()).toBe(MESSAGE);
    confirmed[0]?.resolve();
    await tab.getByText(MESSAGE, { exact: true }).waitFor();
    await expect.poll(() => composer.inputValue()).toBe("");
    expect(seen.messages).toEqual([MESSAGE, MESSAGE]);

    await tab.getByRole("button", { name: "Stop session" }).click();
    await expect.poll(() => verifications).toBe(2);
    expect(seen.actionCalls).toHaveLength(1);
    confirmed[1]?.resolve();
    await expect.poll(() => seen.actionCalls.length).toBe(2);
    expect(seen.actionCalls[0]?.key).toBeTruthy();
    expect(seen.actionCalls[1]).toEqual(seen.actionCalls[0]);
    expect(seen.relayCalls).not.toContain("session.stop");
  } finally {
    for (const confirmation of confirmed) confirmation.resolve();
    await tab.close();
  }
});
