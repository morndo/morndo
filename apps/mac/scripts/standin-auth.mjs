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
const { start } = await import(pathToFileURL(main).href);
const { port } = await start(module, 0, undefined, undefined, { auth: true });
process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${port}` }) + "\n");
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(0));
