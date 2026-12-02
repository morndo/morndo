// The cockpit API contract, ninth acceptance check: contract 1.11.0, the Mac's link cancel
// (.keryx/runs/hub-cockpit-fix2, the full-branch review's contract finding; ADR-0044 decision 9, H47).
//
// 1.11.0 is additive over 1.10.0: POST /auth/link/{id}/cancel (body AppLinkCollect, answer AppLinkState; 400, 404, 409, 429,
// 500, 503) is in the contract the hub serves, the stand-in mirrors and the core calls. The check reads the exported
// schema and OpenAPI document, finds every cockpit route the core names in its source, runs compat and the generators'
// --check, and drives the stand-in. Assertion ids M1..M6. Locked: implementers do not edit it.
//
// usage: node scripts/cockpit-contract-v9-check.ts      exit 0 when every case passes
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { once } from "node:events";
import { validate } from "@morndo/cockpit-api";

const schema = JSON.parse(readFileSync("packages/cockpit-api/schema/cockpit.schema.json", "utf8"));
const openapi = JSON.parse(readFileSync("packages/cockpit-api/schema/cockpit.openapi.json", "utf8"));
const paths = openapi.paths;
const base = "/api/cockpit";
let failures = 0;
function check(id: string, value: unknown, detail: string) {
  console.log(`${value ? "PASS" : "FAIL"} ${id} ${detail}`);
  if (!value) failures++;
}
const errors = (op: any) => Object.keys(op?.responses ?? {}).filter(status => status !== "200").map(Number).sort((a, b) => a - b).join(",");
function run(args: string[]) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });
  return { ok: result.status === 0, output: (result.stdout + result.stderr).trim() };
}

const versionOk = (version: unknown) => typeof version === "string" && /^1\.(?:1[1-9]|[2-9]\d|\d{3,})\.\d+$/.test(version);
check("M1", versionOk(schema["x-contract-version"]) && versionOk(openapi.info.version), `version is 1.11.0 or a later minor (schema ${schema["x-contract-version"]}, OpenAPI ${openapi.info.version})`);

const cancel = paths[`${base}/auth/link/{id}/cancel`]?.post;
const collect = paths[`${base}/auth/link/{id}/collect`]?.post;
check("M2", cancel?.parameters?.some((p: any) => p.name === "id" && p.in === "path" && p.required)
  && cancel.requestBody?.content?.["application/json"]?.schema?.$ref === "#/components/schemas/AppLinkCollect"
  && cancel.responses?.[200]?.content?.["application/json"]?.schema?.$ref === "#/components/schemas/AppLinkState"
  && errors(cancel) === "400,404,409,429,500,503" && errors(cancel) === errors(collect),
"POST /auth/link/{id}/cancel takes the secret, answers AppLinkState and has the link errors");

// Every cockpit route the core names in its source is a route of the contract (a "{}" is a path parameter).
const core = "crates/morndo-core/src";
const named = new Set<string>();
for (const file of readdirSync(core).filter(name => name.endsWith(".rs"))) {
  for (const match of readFileSync(`${core}/${file}`, "utf8").matchAll(/"(\/api\/cockpit\/[^"?]*)"/g)) {
    named.add(match[1]!.replace(/\{\}/g, "{id}"));
  }
}
const missing = [...named].filter(path => !(path in paths)).sort();
check("M3", named.has("/api/cockpit/auth/link/{id}/cancel") && missing.length === 0,
  `every cockpit route the core names is in the OpenAPI (${named.size} found${missing.length ? `, missing: ${missing.join(", ")}` : ""})`);

// The baseline is contract 1.10.0 as it stood when 1.11.0 began (1.10.0 was amended after its first commit): the parent of
// the commit that set 1.11.0, or HEAD before there is one.
const bump = spawnSync("git", ["log", "--format=%H", "--reverse", "-S", 'CONTRACT_VERSION: &str = "1.11.0"', "--", "crates/cockpit-api/src/wire.rs"], { encoding: "utf8" }).stdout.trim().split("\n")[0] ?? "";
const baseRef = bump ? `${bump}^` : "HEAD";
const compat = run(["packages/cockpit-api/scripts/compat.ts", "--base-ref", baseRef]);
check("M4", compat.ok, compat.output);

const generated = ["generate.ts", "generate-swift.ts"].map(script => run([`packages/cockpit-api/scripts/${script}`, "--check"]));
check("M5", generated.every(result => result.ok), `TypeScript and Swift match the schema (${generated.map(result => result.output).join("; ")})`);

const child = spawn(process.execPath, ["apps/cockpit-standin/src/main.ts", "--module", "gtm", "--port", "0", "--auth"], { stdio: ["ignore", "pipe", "pipe"] });
const exited = once(child, "exit");
try {
  const origin = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("stand-in did not start")), 15_000);
    const read = (chunk: Buffer) => {
      output += chunk;
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match) { clearTimeout(timer); resolve(match[1]!); }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", () => { clearTimeout(timer); reject(new Error(output)); });
  });
  const post = (path: string, body: unknown) => fetch(new URL(base + path, origin), { signal: AbortSignal.timeout(5000), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const started = await (await post("/auth/link", { deviceName: "North Annex Mac", installId: "fixture-install" })).json() as { linkId: string; secret: string };
  const wrong = await post(`/auth/link/${started.linkId}/cancel`, { secret: "not-the-secret" });
  const none = await post(`/auth/link/${started.linkId}/cancel`, {});
  const ended = await post(`/auth/link/${started.linkId}/cancel`, { secret: started.secret });
  const answer = await ended.json();
  const after = await (await post(`/auth/link/${started.linkId}/collect`, { secret: started.secret })).json();
  check("M6", wrong.status === 404 && none.status === 400 && ended.status === 200 && validate("AppLinkState", answer).ok
    && (answer as any).state === "cancelled" && (answer as any).token === null && (after as any).state === "cancelled",
  `stand-in cancels with the secret (wrong ${wrong.status}, none ${none.status}, right ${ended.status} ${JSON.stringify(answer)}, then collect ${JSON.stringify(after)})`);
} catch (error) {
  check("M6", false, String(error));
} finally {
  child.kill("SIGTERM");
  await exited;
}
console.log(`cockpit contract v9: ${failures} failed`);
process.exitCode = failures ? 1 : 0;
