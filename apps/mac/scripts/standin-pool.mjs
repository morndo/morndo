#!/usr/bin/env node
// Starts fresh cockpit stand-ins on demand for the Mac app's UI tests (apps/mac/scripts/ui-test.sh), so no two tests
// share state. Listens on 127.0.0.1:<port> (printed as the only stdout line, {"pool":"http://127.0.0.1:PORT"}):
//   POST /fresh?module=gtm|dev  -> {"url":"http://127.0.0.1:N"}   a new stand-in, its own process
//   POST /stop?url=<url>        -> {}                               stops one
// Every stand-in it started is stopped when the pool exits. Locked with the UI tests.
import { spawn } from "node:child_process";
import http from "node:http";
import { resolve } from "node:path";

const STANDIN = resolve(process.argv[2] ?? "apps/cockpit-standin/src/main.ts");
const running = new Map(); // url -> child

function start(module) {
  return new Promise((ok, fail) => {
    const child = spawn(process.execPath, [STANDIN, "--module", module, "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => fail(new Error(`stand-in (${module}) printed no listening line: ${out.slice(0, 300)}`)), 15000);
    const read = b => {
      out += b.toString();
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) { clearTimeout(timer); running.set(m[1], child); ok(m[1]); }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", code => { clearTimeout(timer); for (const [u, c] of running) if (c === child) running.delete(u); if (!out.includes("listening")) fail(new Error(`stand-in exited ${code}`)); });
  });
}
function stopAll() { for (const child of running.values()) { try { child.kill("SIGTERM"); } catch { /* gone */ } } running.clear(); }

async function handle(req, res) {
  const url = new URL(req.url ?? "/", "http://pool");
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === "POST" && url.pathname === "/fresh") {
      const module = url.searchParams.get("module") === "dev" ? "dev" : "gtm";
      reply(200, { url: await start(module) });
    } else if (req.method === "POST" && url.pathname === "/stop") {
      const child = running.get(url.searchParams.get("url") ?? "");
      if (child) { child.kill("SIGTERM"); running.delete(url.searchParams.get("url")); }
      reply(200, {});
    } else reply(404, { error: "no such route" });
  } catch (e) { reply(500, { error: String(e?.message ?? e) }); }
}
const server = http.createServer((req, res) => { void handle(req, res); });
server.listen(0, "127.0.0.1", () => { process.stdout.write(JSON.stringify({ pool: `http://127.0.0.1:${server.address().port}` }) + "\n"); });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { stopAll(); process.exit(0); });
process.on("exit", stopAll);
