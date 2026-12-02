#!/usr/bin/env node
// A cockpit stand-in in its opt-in auth mode (apps/cockpit-standin/src/auth.ts), for the Mac app's sign-in UI tests: the
// bearer on every cockpit request and socket, a known test code through the exchange, and its test controls under
// /__auth/. Prints one stdout line, {"url":"http://127.0.0.1:PORT"}.
//   usage: standin-auth.mjs <stand-in main.ts> --module gtm|dev
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const main = resolve(process.argv[2] ?? "");
const flag = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1] ?? fallback; };
const module = flag("--module", "gtm");
// A test control the stand-in does not have: `POST /__auth/link-deny` makes the next collect of a link sign-in answer "denied",
// as the hub does when the approving device refuses. Done here, in front of the stand-in's own request handling.
import http from "node:http";
let denyNext = false;
// oxlint-disable-next-line typescript/unbound-method -- called with the server as the receiver
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res, ...rest) {
  if (event === "request" && req?.method === "POST") {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/__auth/link-deny") {
      denyNext = true;
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      return true;
    }
    if (denyNext && /^\/api\/cockpit\/auth\/link\/[^/]+\/collect$/.test(path)) {
      denyNext = false;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ state: "denied", token: null }));
      return true;
    }
  }
  return emit.call(this, event, req, res, ...rest);
};
const { start } = await import(pathToFileURL(main).href);
const { port } = await start(module, 0, undefined, undefined, { auth: true });
process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${port}` }) + "\n");
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(0));
