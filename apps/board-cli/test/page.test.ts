import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const path = "/api/agent/pages";
const slug = "sample-inventory";
const title = "Juniper sample inventory";
const link = `morndo://page/${slug}`;
const summary = { slug, title, by: "sample-carpenter", updatedAt: "2026-12-01T10:00:00Z" };
const calls: { method: string | undefined; url: string | undefined; body: unknown }[] = [];
let server: Server;
let base: string;
let dir: string;
let refusal: { status: number; error: string } | undefined;

beforeEach(async () => {
  calls.length = 0;
  refusal = undefined;
  dir = mkdtempSync(join(tmpdir(), "morndo-page-test-"));
  server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => { body += String(chunk); });
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      const reply = refusal ? { error: refusal.error } : req.method === "GET" ? { items: [summary] }
        : req.method === "DELETE" ? { removed: true } : summary;
      res.writeHead(refusal?.status ?? (req.method === "POST" ? 201 : 200), { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], stdin = "") {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "../src/main.ts"), "page", ...args], {
      env: { ...process.env, MORNDO_HUB: base, MORNDO_AGENT_TOKEN: "sample-board-credential", MORNDO_LANE: "sample-carpenter" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

it("puts stdin verbatim, prints the link and stays quiet for a self-contained picture and style", async () => {
  const html = '<style>p { color: lime }</style>\n<img src="data:image/gif;base64,R0lGODlh">\n';
  const answer = await run(["put", slug, "--title", title, "-"], html);
  expect(answer).toEqual({ code: 0, stdout: link + "\n", stderr: "" });
  expect(calls).toEqual([{ method: "POST", url: path, body: { slug, title, html } }]);
});

it("reads a file and advises about scripts, handlers, network pictures, network styles and forms without refusing it", async () => {
  const file = join(dir, "sample.html");
  const html = `<SCRIPT>document.title = "Birch";</SCRIPT>
<button onClick = "return false">Sample</button>
<img src=//stock.example.test/plank.png>
<link REL="stylesheet" href="https://stock.example.test/style.css">
<form><button>Send</button></form>`;
  writeFileSync(file, html);
  const answer = await run(["put", slug, "--title", title, file]);
  expect(answer.code, answer.stderr).toBe(0);
  expect(answer.stdout).toContain(link);
  for (const note of [/script/i, /handler/i, /network.*(picture|image)/i, /network.*style/i, /form/i]) {
    expect(answer.stdout + answer.stderr).toMatch(note);
  }
  expect(calls).toEqual([{ method: "POST", url: path, body: { slug, title, html } }]);
});

it.each([
  '<div id="sample"></div><script>document.getElementById("sample").textContent = "Sample stock";</script>',
  '<!doctype html><html><head><title>Sample title</title><style>p { color: lime }</style><script>/* draw stock */</script></head><body><!-- Sample stock --><noscript> &nbsp; </noscript><template><template><p>Sample stock</p></template><img src="data:image/gif;base64,R0lGODlh"></template><p>&nbsp;&#8203;</p></body></html>',
  '<canvas width="32" height="24"></canvas><script>/* draw the sample stock */</script>',
  '<svg><title>Sample stock</title><defs><path d="M1 1h2"></path></defs></svg><script>/* draw the sample stock */</script>',
  '<noscript><p>Please enable JavaScript to see the sample stock</p></noscript><script>/* draw stock */</script>',
])("refuses HTML with no content in the page view before sending it", async html => {
  const answer = await run(["put", slug, "--title", title, "-"], html);
  expect(answer).toEqual({ code: 2, stdout: "", stderr: "this page shows nothing without its script; write its text into the HTML\n" });
  expect(calls).toEqual([]);
});

it.each([
  "<!-- Sample stock -->",
  "<noscript><p>Sample stock</p></noscript>",
])("files an empty page without scripts and notes it", async html => {
  const answer = await run(["put", slug, "--title", title, "-"], html);
  expect(answer).toEqual({ code: 0, stdout: link + "\n", stderr: "This page looks empty.\n" });
  expect(calls).toEqual([{ method: "POST", url: path, body: { slug, title, html } }]);
});

it("describes the key refusal without echoing the page", async () => {
  refusal = { status: 400, error: "page_key_shape" };
  const sample = ["sk", "ant", "sample".repeat(4)].join("-");
  const answer = await run(["put", slug, "--title", title, "-"], `<p>${sample}</p>`);
  expect(answer).toEqual({ code: 1, stdout: "", stderr: "refused: this page holds something that looks like a key; take it out\n" });
});

it.each([
  '<p>Sample stock</p><script>/* colour the sample */</script>',
  '<audio controls><source src="data:audio/wav;base64,AAAA"></audio><script>/* play stock */</script>',
  '<div style="background-image:url(data:image/png;base64,AAAA);width:32px;height:24px"></div><script>/* draw stock */</script>',
  '<style>div{background:url("data:image/png;base64,AAAA");width:32px;height:24px}</style><div></div><script>/* draw stock */</script>',
  '<svg viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"></circle></svg>',
  '<video><source src="data:video/mp4;base64,AAAA"></video>',
  '<picture><source srcset="data:image/gif;base64,R0lGODlh"><img alt=""></picture>',
])("still files pages with static text or embedded media", async html => {
  const answer = await run(["put", slug, "--title", title, "-"], html);
  expect(answer.code, answer.stderr).toBe(0);
  expect(answer.stdout).toBe(link + "\n");
  if (html.includes("<script>")) expect(answer.stderr).toContain("Scripts do not run");
  expect(calls).toEqual([{ method: "POST", url: path, body: { slug, title, html } }]);
});

it.each([
  ['<img src="cover.jpg">', /picture.*data:/i],
  ['<img srcset="data:image/gif;base64,R0lGODlh 1x,/cover.jpg 2x">', /picture.*data:/i],
  ['<link rel="alternate stylesheet" href="/style.css">', /style.*HTML/i],
  ['<style>@import url(./style.css);</style>', /style.*HTML/i],
  ['<p style="background-image:url(../cover.jpg)"></p>', /picture.*data:/i],
] as const)("advises about files beside the page in %s", async (tag, note) => {
  const html = "<p>Sample stock</p>" + tag;
  const answer = await run(["put", slug, "--title", title, "-"], html);
  expect(answer.code, answer.stderr).toBe(0);
  expect(answer.stdout).toBe(link + "\n");
  expect(answer.stderr).toMatch(note);
  expect(calls).toEqual([{ method: "POST", url: path, body: { slug, title, html } }]);
});

it("advises about network CSS imports and URLs", async () => {
  const answer = await run(["put", slug, "--title", title, "-"],
    '<style>@import "//stock.example.test/sample.css"; p { background: url(https://stock.example.test/p.png); }</style><p>Sample stock</p>');
  expect(answer.code, answer.stderr).toBe(0);
  expect(answer.stdout + answer.stderr).toMatch(/network.*style/i);
  expect(answer.stdout + answer.stderr).toMatch(/network.*(picture|image)/i);
});

it("lists pages as text or one JSON document, and removes by slug", async () => {
  const text = await run(["list"]);
  expect(text.code, text.stderr).toBe(0);
  expect(text.stdout).toContain(title);
  expect(text.stdout).toContain(link);
  const json = await run(["list", "--json"]);
  expect(json.code, json.stderr).toBe(0);
  expect(JSON.parse(json.stdout)).toEqual({ items: [summary] });
  const removed = await run(["remove", slug]);
  expect(removed.code, removed.stderr).toBe(0);
  expect(removed.stdout).toMatch(new RegExp(`removed.*${slug}`, "i"));
  expect(calls).toEqual([
    { method: "GET", url: path, body: null },
    { method: "GET", url: path, body: null },
    { method: "DELETE", url: `${path}/${slug}`, body: null },
  ]);
});

it.each([
  [400, "bad_slug", /slug/i],
  [400, "bad_title", /title.*120/i],
  [403, "not_yours", /belongs to another/i],
  [403, "not_allowed", /token.*allowed/i],
  [404, "page_not_found", /no such page/i],
  [409, "too_many_pages", /100 pages/i],
  [413, "page_too_large", /4 (MiB|MB)/i],
  [503, "updating", /hub.*updat/i],
] as const)("says the %s %s refusal in words and exits 1", async (status, error, words) => {
  refusal = { status, error };
  const answer = await run(["list"]);
  expect(answer.code).toBe(1);
  expect(answer.stdout).toBe("");
  expect(answer.stderr).toMatch(words);
  expect(answer.stderr).not.toContain(error);
});

it("documents all three page commands in --help without calling the hub", async () => {
  const answer = await run(["--help"]);
  expect(answer.code, answer.stderr).toBe(0);
  expect(answer.stdout).toContain('page put <slug> --title "<t>" <file>|-');
  expect(answer.stdout).toContain("page list [--json]");
  expect(answer.stdout).toContain("page remove <slug>");
  expect(calls).toEqual([]);
});
