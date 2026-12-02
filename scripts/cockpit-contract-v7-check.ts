// The cockpit API contract, seventh acceptance check: contract 1.9.0, the hub's identity proof and the sheet's
// registration (.keryx/runs/hub-cockpit/s8-amendment.md, H50, H53 and H54; ADR-0044 section 9).
//
// 1.9.0 is additive over 1.8.0: GET /identity (HubIdentityProof, with the signed TlsKeyStatement), POST /auth/sheet
// (AppSheetRequest to AppSheet), AppLinkState.identity, and AppLink.url naming the k= the Mac appends. The check reads
// the exported schema and OpenAPI document, runs compat and the generators' --check, and drives the stand-in in auth
// mode. Assertion ids K1..K7. Locked: implementers do not edit it.
//
// usage: node scripts/cockpit-contract-v7-check.ts      exit 0 when every case passes
import { spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { validate } from "@morndo/cockpit-api";

const schema = JSON.parse(readFileSync("packages/cockpit-api/schema/cockpit.schema.json", "utf8"));
const openapi = JSON.parse(readFileSync("packages/cockpit-api/schema/cockpit.openapi.json", "utf8"));
const defs = schema.$defs;
const paths = openapi.paths;
const base = "/api/cockpit";
let failures = 0;
function check(id: string, value: unknown, detail: string) {
  console.log(`${value ? "PASS" : "FAIL"} ${id} ${detail}`);
  if (!value) failures++;
}
const responseRef = (op: any, status = 200) => op?.responses?.[status]?.content?.["application/json"]?.schema?.$ref;
const errors = (op: any) => Object.keys(op?.responses ?? {}).filter(status => status !== "200").map(Number).sort((a, b) => a - b).join(",");
const fields = (name: string, expected: string[]) => expected.every(field => defs[name]?.properties?.[field] && defs[name]?.required?.includes(field));
function run(args: string[]) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });
  return { ok: result.status === 0, output: (result.stdout + result.stderr).trim() };
}

const versionOk = (version: unknown) => typeof version === "string" && /^1\.(?:9|[1-9]\d+)\.\d+$/.test(version);
check("K1", versionOk(schema["x-contract-version"]) && versionOk(openapi.info.version), `version is 1.9.0 or a later minor (schema ${schema["x-contract-version"]}, OpenAPI ${openapi.info.version})`);

const identity = paths[base + "/identity"]?.get;
check("K2", identity?.parameters?.some((p: any) => p.name === "nonce" && p.in === "query" && p.required)
  && responseRef(identity) === "#/components/schemas/HubIdentityProof" && errors(identity) === "400,429,500"
  && fields("HubIdentityProof", ["publicKey", "fingerprint", "proof", "statement", "statementSignature"])
  && fields("TlsKeyStatement", ["origin", "version", "keys"])
  && fields("TlsKey", ["spkiSha256", "until"]), "GET /identity describes its nonce, signed statement and errors");

const sheet = paths[base + "/auth/sheet"]?.post;
check("K3", sheet?.requestBody?.content?.["application/json"]?.schema?.$ref === "#/components/schemas/AppSheetRequest"
  && responseRef(sheet) === "#/components/schemas/AppSheet" && errors(sheet) === "400,403,409,429,500,503"
  && fields("AppSheetRequest", ["codeChallenge", "codeChallengeMethod", "state", "deviceName"])
  && defs.AppSheetRequest?.properties?.installId && !defs.AppSheetRequest?.required?.includes("installId")
  && fields("AppSheet", ["url", "expiresAt"]), "POST /auth/sheet describes registration, sheet and errors");

check("K4", defs.AppLinkState?.properties?.identity && !defs.AppLinkState?.required?.includes("identity")
  && fields("AppLinkIdentity", ["fingerprint", "proof"])
  && defs.AppLink?.properties?.url?.description?.includes("k="), "link approval can carry identity and the URL documents k=");

const baseline = spawnSync("git", ["log", "--format=%H", "-1", "-S", 'CONTRACT_VERSION: &str = "1.8.0"', "--", "crates/cockpit-api/src/wire.rs"], { encoding: "utf8" }).stdout.trim();
const versionAt = (ref: string) => spawnSync("git", ["show", `${ref}:crates/cockpit-api/src/wire.rs`], { encoding: "utf8" }).stdout;
// A squash merge leaves no commit on this branch that names 1.8.0: then compare with the tree before the last
// change of the contract version (the squashed range's parent), as the v9 check does.
const lastBump = spawnSync("git", ["log", "--format=%H", "-1", "-G", "CONTRACT_VERSION: &str", "--", "crates/cockpit-api/src/wire.rs"], { encoding: "utf8" }).stdout.trim();
const baseRef = baseline ? (versionAt(baseline).includes('CONTRACT_VERSION: &str = "1.8.0"') ? baseline : `${baseline}^`) : `${lastBump}^`;
const compat = run(["packages/cockpit-api/scripts/compat.ts", "--base-ref", baseRef]);
check("K5", compat.ok, compat.output);
const generated = ["generate.ts", "generate-swift.ts"].map(script => run([`packages/cockpit-api/scripts/${script}`, "--check"]));
const swift = readFileSync("apps/mac/Morndo/Generated/CockpitAPI.swift", "utf8");
const ts = readFileSync("packages/cockpit-api/src/generated.ts", "utf8");
check("K6", generated.every(result => result.ok) && ["HubIdentityProof", "TlsKeyStatement", "AppSheetRequest", "AppSheet"].every(name => swift.includes(`struct ${name}`) && ts.includes(` ${name}`)),
  `TypeScript and Swift have the new types and match the schema (${generated.map(result => result.output).join("; ")})`);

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
  const call = (path: string, init?: RequestInit) => fetch(new URL(path, origin), { redirect: "manual", signal: AbortSignal.timeout(5000), ...init });
  const post = (path: string, payload: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const nonce = randomBytes(32);
  const proof = async () => {
    const response = await call(`${base}/identity?nonce=${nonce.toString("base64url")}`);
    const value = await response.json() as { fingerprint: string; publicKey: string; proof: string; statement: string; statementSignature: string };
    return { status: response.status, value };
  };
  const signed = (value: Awaited<ReturnType<typeof proof>>["value"]) => {
    if (!validate("HubIdentityProof", value).ok) return false;
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: value.publicKey } });
    const statement = Buffer.from(value.statement, "base64url");
    return createHash("sha256").update(Buffer.from(value.publicKey, "base64url")).digest("hex") === value.fingerprint
      && verify(null, Buffer.concat([Buffer.from("morndo-hub-identity:"), nonce]), key, Buffer.from(value.proof, "base64url"))
      && verify(null, Buffer.concat([Buffer.from("morndo-hub-tls-keys:"), statement]), key, Buffer.from(value.statementSignature, "base64url"))
      && JSON.stringify(JSON.parse(statement.toString())) === JSON.stringify({ origin, version: 0, keys: [] });
  };
  const first = await proof();
  check("K7", first.status === 200 && signed(first.value), `stand-in proves its test identity (${first.status})`);
  const verifier = randomBytes(32).toString("base64url");
  const registered = await post(base + "/auth/sheet", { codeChallenge: createHash("sha256").update(verifier).digest("base64url"), codeChallengeMethod: "S256", state: "fixture-state", deviceName: "Fixture Mac" });
  const registration = await registered.json() as { url?: string };
  check("K7", registered.status === 200 && validate("AppSheet", registration).ok, `stand-in registers a sheet (${registered.status})`);
  if (registration.url) {
    const page = new URL(registration.url);
    check("K7", page.origin === origin && page.pathname === "/pair/app" && [...page.searchParams.keys()].join() === "flow", "sheet address contains only flow");
    check("K7", (await call(page.pathname + page.search + "&code_challenge=other")).status === 400, "stand-in pair page refuses extra query arguments");
    const opened = await call(page.href);
    const callback = new URL(opened.headers.get("location") ?? "https://missing.example.test");
    check("K7", opened.status === 302 && callback.protocol === "morndo:" && callback.searchParams.get("state") === "fixture-state", "stand-in pair page redirects with the registered state");
    const exchanged = await post(base + "/auth/token", { code: callback.searchParams.get("code"), codeVerifier: verifier, deviceName: "Fixture Mac" });
    const result = await exchanged.json() as { token?: string };
    const seen = async () => (await (await call("/__auth/log")).json() as { bearerRequests?: number }).bearerRequests;
    const before = await seen();
    const read = await call(base + "/brief", { headers: { authorization: `Bearer ${result.token}` } });
    check("K7", exchanged.status === 200 && read.status === 200 && typeof before === "number" && await seen() === before + 1, "stand-in counts a request carrying the bearer");
  }
  const changed = await call("/__auth/identity-change", { method: "POST" });
  const next = await proof();
  check("K7", changed.status === 200 && next.status === 200 && signed(next.value) && first.value.fingerprint !== next.value.fingerprint, `stand-in changes identity on request (${changed.status})`);
} catch (error) {
  check("K7", false, String(error));
} finally {
  child.kill("SIGTERM");
  await exited;
}
console.log(`cockpit contract v7: ${failures} failed`);
process.exitCode = failures ? 1 : 0;
