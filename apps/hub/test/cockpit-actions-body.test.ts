// POST /api/cockpit/actions with a body that is not a command (hub relay round 07, F9): malformed JSON is the caller's
// 400 badRequest, and a body past the cap is 413, written before the request is closed; neither is the hub's 500.
// Synthetic data only.
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { validate } from "@morndo/cockpit-api";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let hub: InProcessHub | null = null;
afterEach(async () => { await hub?.close(); hub = null; });

// One POST with this raw body, answered or not: the status and body the client got, or the error it met instead.
function post(base: string, cookie: string, body: Buffer): Promise<{ status: number; body: unknown } | { error: string }> {
  return new Promise(resolve => {
    const url = new URL("/api/cockpit/actions", base);
    const req = request(url, {
      method: "POST",
      headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN, "content-type": "application/json", "content-length": String(body.length), "idempotency-key": "x:body" },
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = text;
        try { parsed = JSON.parse(text) as unknown; } catch { /* kept as text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
      res.on("error", e => resolve({ error: e.message }));
    });
    req.on("error", e => resolve({ error: e.message }));
    req.end(body);
  });
}

const problem = (got: { status: number; body: unknown } | { error: string }) => {
  if ("error" in got) return { error: got.error };
  const v = validate<{ status: number; code: string }>("ApiError", got.body);
  return v.ok ? { status: got.status, code: v.value.code, same: v.value.status === got.status } : { status: got.status, notApiError: v.errors.join("; ") };
};

describe("POST /api/cockpit/actions with a body that is not a command", () => {
  it("answers malformed JSON with 400 badRequest", async () => {
    hub = await startInProcessHub();
    const cookie = await hub.cookie();
    expect(problem(await post(hub.base, cookie, Buffer.from("{")))).toEqual({ status: 400, code: "badRequest", same: true });
  });

  it("answers a body past the cap with 413 before it closes the request", async () => {
    hub = await startInProcessHub();
    const cookie = await hub.cookie();
    const big = Buffer.from(JSON.stringify({ type: "lane.file", text: "x".repeat(1_200_000) }));
    expect(problem(await post(hub.base, cookie, big))).toEqual({ status: 413, code: "payloadTooLarge", same: true });
  });
});
