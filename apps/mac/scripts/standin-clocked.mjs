#!/usr/bin/env node
// A cockpit stand-in whose demo clock starts at a time of the test's choosing, for the Mac app's UI tests about time
// (an expired decision, a closed undo window). Prints one stdout line, {"url":"http://127.0.0.1:PORT"}.
//   usage: standin-clocked.mjs <stand-in main.ts> --module gtm|dev --at 2026-11-16T14:30:00+01:00
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const main = resolve(process.argv[2] ?? "");
const flag = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1] ?? fallback; };
const module = flag("--module", "gtm");
const at = Date.parse(flag("--at", "2026-11-16T08:45:00+01:00"));
const started = Date.now();
const { start } = await import(pathToFileURL(main).href);
const { port } = await start(module, 0, () => new Date(at + Date.now() - started).toISOString());
process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${port}` }) + "\n");
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(0));
