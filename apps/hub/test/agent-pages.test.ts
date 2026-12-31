import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { SEALED_NOTICE } from "../src/adapters/record-seal.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { expectApiError, openFeed, signedCookie } from "./helpers/cockpit.ts";
import { addPerson } from "./helpers/rights.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const agent = "/api/agent/pages";
const cockpit = "/api/cockpit/pages";
const slug = "sample-inventory";
const title = "Juniper sample inventory";
const html = "<h1>Sample stock for the Juniper shed</h1>";
const day = 86_400_000;
const maxBytes = 4 * 1024 * 1024;
let now: number;
let hub: InProcessHub;
let manager: string;
let worker: string;

beforeEach(async () => {
  now = Date.parse("2026-12-01T10:00:00Z");
  hub = await startInProcessHub({ now: () => now });
  manager = hub.agents.issue("sample-manager", "manager").secret;
  worker = hub.agents.issue("sample-workshop", "worker").secret;
});
afterEach(async () => { await hub.close(); });

const headers = (secret = manager, lane = "sample-carpenter") => ({
  authorization: `Bearer ${secret}`, "x-morndo-lane": lane, "content-type": "application/json",
});
const put = (page: unknown = { slug, title, html }, secret = manager, lane?: string) =>
  fetch(hub.base + agent, { method: "POST", headers: headers(secret, lane), body: JSON.stringify(page) });
const list = (secret = manager) => fetch(hub.base + agent, { headers: headers(secret) });
const remove = (name = slug, secret = manager, lane?: string) =>
  fetch(`${hub.base}${agent}/${name}`, { method: "DELETE", headers: headers(secret, lane) });
const read = (cookie: string, suffix = "", method = "GET") =>
  fetch(hub.base + cockpit + suffix, { method, headers: { cookie: `__Host-morndo=${cookie}` } });
const refusal = async (res: Response, status: number, error: string) => {
  expect(res.status, error).toBe(status);
  expect(await res.json()).toMatchObject({ error });
};

it("puts, replaces, lists newest first and removes a page", async () => {
  const cookie = await signedCookie(hub);
  const first = await put();
  expect(first.status).toBe(201);
  expect(await first.json()).toMatchObject({ slug, title, by: "manager", updatedAt: new Date(now).toISOString() });
  now += 1_000;
  expect((await put({ slug: "sample-notes", title: "Sample notes", html: "<p>Notes</p>" })).status).toBe(201);
  now += 1_000;
  const replacement = { slug, title: "Juniper stock revised", html: "<p>Four boards</p>" };
  expect((await put(replacement)).status).toBe(200);
  const summary = { slug, title: replacement.title, by: "manager", updatedAt: new Date(now).toISOString() };
  const expected = { items: [summary, expect.objectContaining({ slug: "sample-notes" })] };
  expect(await (await list()).json()).toEqual(expected);
  expect(await (await read(cookie)).json()).toEqual(expected);
  expect(await (await read(cookie, `/${slug}`)).json()).toEqual({ ...summary, html: replacement.html });
  expect((await remove()).status).toBe(200);
  expect((await read(cookie, `/${slug}`)).status).toBe(404);
  expect(await (await list()).json()).toEqual({ items: [expect.objectContaining({ slug: "sample-notes" })] });
});

it.each([
  '<code id="c">API_KEY=example</code><button data-copy-from="c">Copy</button>',
  '<style>:root{--access-key:#333}</style><p>Four boards</p>',
])("reads the exact HTML that was put", async html => {
  const title = "API_KEY=example";
  const posted = await put({ slug, title, html });
  expect(posted.status).toBe(201);
  expect(await posted.json()).toMatchObject({ title: "API_KEY=[redacted]" });
  const cookie = await signedCookie(hub);
  const detail = await read(cookie, `/${slug}`);
  expect(detail.status).toBe(200);
  expect(await detail.json()).toMatchObject({ title, html });
  for (const res of [await list(), await read(cookie)]) {
    expect(await res.json()).toMatchObject({ items: [{ slug, title: "API_KEY=[redacted]" }] });
  }
});

const fakeKeyShape = ["sk", "ant", "sample".repeat(4)].join("-");

it.each([
  { title, html: `<p>${fakeKeyShape}</p>` },
  { title, html: `<p data-sample="${fakeKeyShape}">Sample inventory</p>` },
  { title: fakeKeyShape, html },
  { title, html: `<p>metadata:${fakeKeyShape}</p>` },
])("refuses a key shape before storage and does not echo it", async fields => {
  const res = await put({ slug, ...fields });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "page_key_shape" });
  expect(await (await list()).json()).toEqual({ items: [] });
});

it("refuses key shapes after data-like prose", async () => {
  await refusal(await put({ slug, title, html: `<pre>data:key,${fakeKeyShape}</pre>` }), 400, "page_key_shape");
});

it("refuses a key shape wrapped across two lines", async () => {
  const sample = ["ghp", "a".repeat(36)].join("_");
  const wrapped = `${sample.slice(0, 20)}\n  ${sample.slice(20)}`;
  await refusal(await put({ slug, title, html: `<pre>${wrapped}</pre>` }), 400, "page_key_shape");
});

it.each([
  `<img src="data:image/png;base64,${fakeKeyShape}">`,
  `<style>@font-face{font-family:Sample;src:url(data:font/woff2,${fakeKeyShape})}</style>`,
])("keeps key-shaped letters in typed data URLs but checks the rest of the page", async embedded => {
  expect((await put({ slug, title, html: embedded })).status).toBe(201);
  const cookie = await signedCookie(hub);
  expect(await (await read(cookie, `/${slug}`)).json()).toHaveProperty("html", embedded);
  await refusal(await put({ slug, title, html: embedded + `<p>${fakeKeyShape}</p>` }), 400, "page_key_shape");
});

it("puts and reads 4 MiB of repeated a- in under two seconds", async () => {
  // A subprocess lets this test finish if a regression traps a hub request in synchronous work.
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, "page-size-probe.ts")], { timeout: 6000 });
}, 8000);

it("uses the sealed notice for an unreadable title and keeps the good pages in both lists", async () => {
  expect((await put()).status).toBe(201);
  expect((await put({ slug: "sample-notes", title: "Sample notes", html })).status).toBe(201);
  hub.store.db.prepare("UPDATE own_pages SET title = ? WHERE slug = ?").run("damaged seal", slug);
  const cookie = await signedCookie(hub);
  for (const response of [await list(), await read(cookie)]) {
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ slug, title: SEALED_NOTICE }),
      expect.objectContaining({ slug: "sample-notes", title: "Sample notes" }),
    ]) });
  }
});

it("answers with a readable problem if the stored HTML cannot be opened", async () => {
  expect((await put()).status).toBe(201);
  hub.store.db.prepare("UPDATE own_pages SET html = ? WHERE slug = ?").run("damaged seal", slug);
  const res = await read(await signedCookie(hub), `/${slug}`);
  expect(res.status).toBe(400);
  expect(res.headers.get("cache-control")).toContain("no-store");
  const problem: unknown = await res.json();
  expectApiError(400, problem);
  expect(problem).toMatchObject({ code: "badRequest", detail: "This page can't be read any more." });
});

it("lets a worker change its own page and rejects other workers, even under the same lane name", async () => {
  expect((await put(undefined, worker)).status).toBe(201);
  expect((await put({ slug, title, html: "<p>Offcuts</p>" }, worker)).status).toBe(200);
  const other = hub.agents.issue("sample-paint-shop", "worker").secret;
  await refusal(await put(undefined, other), 403, "not_yours");
  await refusal(await remove(slug, other), 403, "not_yours");
  await refusal(await put(undefined, worker, "sample-painter"), 403, "not_yours");
  expect((await put(undefined, manager)).status).toBe(200);
  expect((await remove(slug, worker)).status).toBe(200);
  expect((await put(undefined, worker)).status).toBe(201);
  expect((await remove()).status).toBe(200);
});

it("refuses a live outside token on all three agent routes", async () => {
  const outside = hub.agents.issue("sample-rain-gauge", "manager", ["outside"]).secret;
  await refusal(await put(undefined, outside), 403, "not_allowed");
  await refusal(await list(outside), 403, "not_allowed");
  await refusal(await remove(slug, outside), 403, "not_allowed");
  // A normal credential can use the same routes.
  expect((await put()).status).toBe(201);
});

it.each(["", "-bad", "Mixed", "bad_slug", "a".repeat(65), "broken\n"])("refuses the slug %j", async invalid => {
  await refusal(await put({ slug: invalid, title, html }), 400, "bad_slug");
});

it.each(["", "a".repeat(121), "first\nsecond", "first\rsecond", "first\u2028second"])("refuses the title %j", async invalid => {
  await refusal(await put({ slug, title: invalid, html }), 400, "bad_title");
});

it("accepts 4 MiB of UTF-8 HTML including JSON escapes and rejects a decoded byte over", async () => {
  const full = "é".repeat((maxBytes - 2) / 2) + "\n\"";
  const longSlug = "a".repeat(64);
  expect((await put({ slug: longSlug, title: "🪵".repeat(120), html: full })).status).toBe(201);
  const detail = await read(await signedCookie(hub), `/${longSlug}`);
  expect(detail.status).toBe(200);
  expect((await detail.json() as { html: string }).html === full).toBe(true);
  await refusal(await put({ slug, title, html: full + "x" }), 413, "page_too_large");
});

it("rejects an oversized chunked request before JSON parsing or the end of the body", async () => {
  const url = new URL(hub.base);
  const res = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = request({
      hostname: url.hostname, port: url.port, path: agent, method: "POST",
      headers: { ...headers(), "transfer-encoding": "chunked" },
    }, reply => {
      let body = "";
      reply.setEncoding("utf8").on("data", chunk => { body += String(chunk); });
      reply.once("end", () => { resolve({ status: reply.statusCode ?? 0, body: JSON.parse(body) }); req.destroy(); });
    });
    req.on("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("the hub waited for the rest of the oversized request")));
    req.write(Buffer.alloc(6 * maxBytes + 8192, 0x78));
  });
  expect(res).toEqual({ status: 413, body: { error: "page_too_large" } });
});

it("takes 100 pages and refuses a 101st while allowing replacements", async () => {
  for (let n = 0; n < 100; n++) {
    expect((await put({ slug: `sample-${n}`, title, html })).status, `page ${n + 1}`).toBe(201);
  }
  await refusal(await put(), 409, "too_many_pages");
  expect((await put({ slug: "sample-0", title: "Revised inventory", html })).status).toBe(200);
});

it("expires 60 days after the last change and frees the slug", async () => {
  expect((await put(undefined, worker)).status).toBe(201);
  now += 59 * day;
  expect((await put(undefined, worker)).status).toBe(200);
  now += 60 * day - 1;
  const cookie = await signedCookie(hub);
  expect((await read(cookie, `/${slug}`)).status).toBe(200);
  now += 1;
  expect(await (await read(cookie)).json()).toEqual({ items: [] });
  expect((await read(cookie, `/${slug}`)).status).toBe(404);
  expect((await put(undefined, worker, "sample-painter")).status).toBe(201);
});

it("seals both text fields before writing to the database", async () => {
  expect((await put()).status).toBe(201);
  hub.store.db.pragma("wal_checkpoint(TRUNCATE)");
  const db = readFileSync(join(hub.dir, "morndo.db"));
  expect(db.includes(slug)).toBe(true);
  expect(db.includes(title)).toBe(false);
  expect(db.includes(html)).toBe(false);
});

it("serves page HTML only as JSON with no-store and refuses members before looking up the slug", async () => {
  expect((await put()).status).toBe(201);
  const cookie = await signedCookie(hub);
  const detail = await read(cookie, `/${slug}`);
  expect(detail.headers.get("content-type")).toMatch(/^application\/json/);
  expect(detail.headers.get("cache-control")).toContain("no-store");
  expect(await detail.json()).toHaveProperty("html", html);
  for (const response of [await read(cookie), await read(cookie, `/${slug}`, "HEAD"), await list(),
    await fetch(hub.base + `/api/agent/pages/${slug}`, { headers: headers() }),
    await fetch(hub.base + `/page/${slug}`), await fetch(hub.base + `/pages/${slug}.html`)]) {
    expect(await response.text()).not.toContain(html);
    if (response.url.includes("/api/")) expect(response.headers.get("content-type")).not.toMatch(/^text\/html/);
  }
  const member = await addPerson(hub, { id: "p-ffffffffffff", name: "Quill Fern", email: null, state: "active", grants: {} });
  expect((await read(cookie)).headers.get("cache-control")).toContain("no-store");
  for (const suffix of ["", `/${slug}`, "/missing-page"]) {
    const res = await read(member, suffix);
    const problem: unknown = await res.json();
    expect(res.status).toBe(403);
    expectApiError(403, problem);
    expect(problem).toMatchObject({ code: "forbidden" });
  }
});

it("sends a page.changed for each write to the owner feed alone", async () => {
  const owner = await openFeed(hub, "/api/cockpit/feed", await signedCookie(hub));
  const member = await openFeed(hub, "/api/cockpit/feed", await addPerson(hub, {
    id: "p-ffffffffffff", name: "Quill Fern", email: null, state: "active", grants: {},
  }));
  const events = (messages: string[]) => messages.map(line => JSON.parse(line)).filter(frame => frame.type === "page.changed");
  try {
    expect((await put()).status).toBe(201);
    expect((await put()).status).toBe(200);
    expect((await remove()).status).toBe(200);
    await expect.poll(() => events(owner.messages)).toHaveLength(3);
    for (const frame of events(owner.messages)) expect(frame).toMatchObject({ slug });
    expect(owner.invalid).toEqual([]);
    expect(events(member.messages)).toEqual([]);
  } finally { owner.ws.terminate(); member.ws.terminate(); }
});

it("holds put and remove while the hub updates and keeps reads open", async () => {
  const before = "revoke";
  expect.soft((await put({ slug: before, title, html })).status).toBe(201);
  writeFileSync(join(hub.dir, "hold.json"), JSON.stringify({
    since: new Date().toISOString(), services: ["hub"], reason: "drain", version: "0.1.0",
  }));
  const cookie = await signedCookie(hub);
  await expect.poll(async () => {
    const res = await fetch(hub.base + "/api/health", { headers: { cookie: `__Host-morndo=${cookie}` } });
    return (await res.json() as { held: boolean }).held;
  }, { timeout: 4000 }).toBe(true);
  for (const res of [await put(), await remove(before)]) {
    expect(res.headers.get("retry-after")).toBe("1");
    await refusal(res, 503, "updating");
  }
  expect(await (await list()).json()).toEqual({ items: [expect.objectContaining({ slug: before })] });
});
