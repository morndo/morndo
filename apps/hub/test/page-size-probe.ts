import assert from "node:assert/strict";
import { startInProcessHub } from "./inprocess-hub.ts";

const hub = await startInProcessHub();
try {
  const manager = hub.agents.issue("sample-manager", "manager").secret;
  const cookie = await hub.cookie();
  const slug = "sample-stock";
  const html = "a-".repeat(2 * 1024 * 1024);
  const start = performance.now();
  const put = await hub.post("/api/agent/pages", { slug, title: "Sample stock", html }, { authorization: `Bearer ${manager}` });
  assert.equal(put.status, 201);
  const detail = await fetch(`${hub.base}/api/cockpit/pages/${slug}`, { headers: { cookie: `__Host-morndo=${cookie}` } });
  assert.equal(detail.status, 200);
  const body = await detail.json() as { html: string };
  assert.ok(body.html === html, "The hub delivers the same HTML");
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2000, `Put and read took ${Math.round(elapsed)} ms`);
} finally { await hub.close(); }
