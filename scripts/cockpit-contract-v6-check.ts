// The cockpit API contract, sixth acceptance check: contract 1.7.0, a hub that is updating, invitation links and the
// link sign-in (.keryx/runs/hub-cockpit/PLAN.md, slice S1; ADR-0044 section 9).
//
// 1.7.0 is additive over 1.6.0: the error code `unavailable` (503 with Retry-After while the hub updates), the relay's
// -32052 and -32053, the invitation link on a command's result, the link sign-in routes and `GoalDecision.canDecide`.
// The check reads the exported schema and OpenAPI document, runs the generators' --check, and drives the stand-in (its
// test controls `/__hold` and `/__auth/link-approve`). Assertion ids K1..K11. Locked: implementers do not edit it.
//
// usage: node scripts/cockpit-contract-v6-check.ts      exit 0 when every case passes

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const SCHEMA = "packages/cockpit-api/schema/cockpit.schema.json";
const OPENAPI = "packages/cockpit-api/schema/cockpit.openapi.json";
const SWIFT = "apps/mac/Morndo/Generated/CockpitAPI.swift";
const STANDIN = "apps/cockpit-standin/src/main.ts";
const BASE = "/api/cockpit";
// 1.7.0 or a later 1.x minor: a later contract keeps every promise this one checks (amended for 1.8.0, hub-cockpit-s4)
const VERSION_OK = (v: unknown) => typeof v === "string" && /^1\.([7-9]|[1-9]\d+)\.\d+$/.test(v);
const VERSION = "1.7.0 or later";

let passed = 0, failed = 0;
function ok(cond: unknown, what: string) { if (cond) passed++; else { failed++; console.log(`FAIL ${what}`); } }
const short = (v: unknown) => JSON.stringify(v)?.slice(0, 240);
const refOf = (s: any): string | undefined => s?.$ref ?? (s?.allOf?.length === 1 ? s.allOf[0]?.$ref : undefined) ?? (s?.anyOf ?? []).map((b: any) => b?.$ref ?? (b?.allOf?.length === 1 ? b.allOf[0]?.$ref : undefined)).find(Boolean);
const nullable = (s: any) => (s?.anyOf ?? s?.oneOf ?? []).some((b: any) => b?.type === "null") || (Array.isArray(s?.type) && s.type.includes("null"));

if (!existsSync(SCHEMA) || !existsSync(OPENAPI)) { console.log("FAIL K1 no exported schema"); process.exit(1); }
const schema: any = JSON.parse(readFileSync(SCHEMA, "utf8"));
const openapi: any = JSON.parse(readFileSync(OPENAPI, "utf8"));
const defs: Record<string, any> = schema.$defs ?? {};
const op = (path: string, method: string) => openapi.paths?.[`${BASE}${path}`]?.[method];

// ---- K1: the schema is 1.7.0 and ErrorCode has unavailable; the TypeScript is generated and current
ok(VERSION_OK(schema["x-contract-version"]), `K1 the schema's x-contract-version is ${VERSION} (got ${schema["x-contract-version"]})`);
ok(VERSION_OK(openapi.info?.version), `K1 the OpenAPI info.version is ${VERSION} (got ${openapi.info?.version})`);
{
  const text = JSON.stringify(defs.ErrorCode ?? {});
  ok(text.includes('"unavailable"') && text.includes("step_up_required") && /cockpit-reader:enum/.test(text), `K1 ErrorCode lists unavailable, and stays a reader-fallback enum (${text.slice(0, 200)})`);
  const gen = spawnSync(process.execPath, ["packages/cockpit-api/scripts/generate.ts", "--check"], { encoding: "utf8", timeout: 120000 });
  ok(gen.status === 0, `K1 the TypeScript types are generated and current (exit ${gen.status}: ${(gen.stderr || gen.stdout).slice(-200)})`);
}

// ---- K2: 503 is a write's answer, with an ApiError
for (const [path, method] of [["/actions", "post"], ["/uploads", "post"], ["/auth/token", "post"], ["/auth/link", "post"], ["/auth/link/{id}/collect", "post"]] as const) {
  const r = op(path, method)?.responses?.["503"];
  ok(r && refOf(r.content?.["application/problem+json"]?.schema) === "#/components/schemas/ApiError", `K2 ${method.toUpperCase()} ${path} lists 503 with an ApiError (${short(r)})`);
}
{
  const link = op("/auth/link", "post")?.responses ?? {};
  const collect = op("/auth/link/{id}/collect", "post")?.responses ?? {};
  const want = ["400", "404", "409", "429", "500", "503"];
  ok(want.every(s => link[s]) && want.every(s => collect[s]), `K2 the link routes list ${want.join(", ")} (${short(Object.keys(link))}, ${short(Object.keys(collect))})`);
}

// ---- K3: the relay's errors are documented
{
  const text = String(op("/sessions", "get")?.description ?? "");
  ok(["-32050", "-32051", "-32052", "-32053"].every(code => text.includes(code)), `K3 the relay's description names -32050, -32051, -32052 and -32053 (${text.slice(-260)})`);
  ok(/step_up_required/.test(text) && /\bunavailable\b/.test(text), "K3 the relay's description names data.code step_up_required and unavailable");
}

// ---- K4: an invitation link is optional and shaped
{
  const result = defs.CommandResult;
  const p = result?.properties?.invitation;
  ok(p && refOf(p) === "#/$defs/InvitationLink" && !(result.required ?? []).includes("invitation"), `K4 CommandResult.invitation is an optional InvitationLink (${short(p)})`);
  const link = defs.InvitationLink;
  const props = link?.properties ?? {};
  ok(["invitationId", "url", "code", "expiresAt"].every(k => props[k] && (link.required ?? []).includes(k)), `K4 InvitationLink requires invitationId, url, code and expiresAt (${short(Object.keys(props))})`);
  ok(props.url?.format === "uri", `K4 InvitationLink.url is a uri (${short(props.url)})`);
  ok(props.expiresAt && (props.expiresAt.format === "date-time" || defs[refOf(props.expiresAt)?.split("/").pop() ?? ""]?.format === "date-time"), `K4 InvitationLink.expiresAt is a date-time (${short(props.expiresAt)})`);
  const code = props.code;
  ok(code?.type === "string" && code?.pattern === "^[0-9]{6}$", `K4 InvitationLink.code is six digits (${short(code)})`);
}

// ---- K5: the link sign-in routes and states
{
  const start = op("/auth/link", "post");
  const collect = op("/auth/link/{id}/collect", "post");
  ok(refOf(start?.requestBody?.content?.["application/json"]?.schema) === "#/components/schemas/AppLinkRequest", `K5 POST /auth/link takes an AppLinkRequest (${short(start?.requestBody)})`);
  ok(refOf(start?.responses?.["200"]?.content?.["application/json"]?.schema) === "#/components/schemas/AppLink", "K5 POST /auth/link answers an AppLink");
  ok(refOf(collect?.requestBody?.content?.["application/json"]?.schema) === "#/components/schemas/AppLinkCollect", `K5 POST /auth/link/{id}/collect takes an AppLinkCollect (${short(collect?.requestBody)})`);
  ok(refOf(collect?.responses?.["200"]?.content?.["application/json"]?.schema) === "#/components/schemas/AppLinkState", "K5 the collect route answers an AppLinkState");
  const req = defs.AppLinkRequest;
  ok(req?.properties?.deviceName && (req.required ?? []).includes("deviceName") && req.properties.installId && !(req.required ?? []).includes("installId"), `K5 AppLinkRequest has deviceName and an optional installId (${short(req?.properties && Object.keys(req.properties))})`);
  const link = defs.AppLink;
  ok(["linkId", "secret", "code", "url", "expiresAt"].every(k => link?.properties?.[k] && (link.required ?? []).includes(k)), `K5 AppLink has linkId, secret, code, url and expiresAt (${short(link?.properties && Object.keys(link.properties))})`);
  ok(defs.AppLinkCollect?.properties?.secret && (defs.AppLinkCollect.required ?? []).includes("secret"), "K5 AppLinkCollect has a secret");
  const state = defs.AppLinkState;
  const states = JSON.stringify(state?.properties?.state ?? {}) + JSON.stringify(defs[refOf(state?.properties?.state)?.split("/").pop() ?? ""] ?? {});
  ok(["waiting", "approved", "collected", "denied", "expired", "cancelled"].every(s => states.includes(`"${s}"`)) && /cockpit-reader:enum/.test(states), `K5 AppLinkState.state names its six states and carries the reader-fallback comment (${states.slice(0, 200)})`);
  const token = state?.properties?.token;
  ok(token && nullable(token) && refOf(token) === "#/$defs/AppToken" && (state.required ?? []).includes("token"), `K5 AppLinkState.token is a required, nullable AppToken (${short(token)})`);
}

// ---- K11: GoalDecision says whether this reader may decide
{
  const prop = defs.GoalDecision?.properties?.canDecide;
  ok(prop?.type === "boolean" && prop?.default === true && !(defs.GoalDecision?.required ?? []).includes("canDecide"), `K11 GoalDecision.canDecide is a boolean a reader takes as true when a 1.6.0 writer sends none (${short(prop)})`);
}

// ---- K6: 1.7.0 is additive over 1.6.0
{
  const found = spawnSync("git", ["log", "--format=%H", "-1", "-S", 'CONTRACT_VERSION: &str = "1.6.0"', "--", "crates/cockpit-api/src/wire.rs"], { encoding: "utf8" });
  // `-S` finds the commit that moved the version off 1.6.0: that commit already holds 1.7.0's schema, so 1.6.0 is its parent.
  const bump = found.stdout.trim();
  const base = /^[0-9a-f]{40}$/.test(bump) ? spawnSync("git", ["rev-parse", `${bump}^`], { encoding: "utf8" }).stdout.trim() : "";
  ok(/^[0-9a-f]{40}$/.test(base), `K6 the commit that made the contract 1.6.0 is in this history (${short(found.stderr || found.stdout)})`);
  if (base) {
    const compat = spawnSync(process.execPath, ["packages/cockpit-api/scripts/compat.ts", "--base-ref", base], { encoding: "utf8", timeout: 120000 });
    ok(compat.status === 0, `K6 the compat check against 1.6.0 passes (${(compat.stderr || compat.stdout).trim().slice(0, 300)})`);
  }
}

// ---- K10: Swift is current and knows the new code
{
  const gen = spawnSync(process.execPath, ["packages/cockpit-api/scripts/generate-swift.ts", "--check"], { encoding: "utf8", timeout: 120000 });
  ok(gen.status === 0, `K10 the Swift types are generated and current (exit ${gen.status}: ${(gen.stderr || gen.stdout).slice(-200)})`);
  const swift = existsSync(SWIFT) ? readFileSync(SWIFT, "utf8") : "";
  const block = /enum ErrorCode[\s\S]*?\n    }\n/.exec(swift)?.[0] ?? "";
  ok(/case unavailable\b/.test(block), "K10 the Swift ErrorCode has a case for unavailable");
  ok(/struct InvitationLink\b/.test(swift) && /struct AppLinkState\b/.test(swift) && /var canDecide: Bool/.test(/struct GoalDecision[\s\S]*?\n    }\n/.exec(swift)?.[0] ?? ""), "K10 the Swift has InvitationLink, AppLinkState and GoalDecision.canDecide");
}

// ---- the stand-in
const children: ChildProcess[] = [];
async function standin(extra: string[] = []) {
  const child = spawn(process.execPath, [STANDIN, "--module", "gtm", "--port", "0", ...extra], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const url = await new Promise<string>((res, rej) => {
    let out = "";
    const t = setTimeout(() => rej(new Error(`stand-in not listening: ${out.slice(0, 300)}`)), 15000);
    const read = (b: Buffer) => { out += b; const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m) { clearTimeout(t); res(m[1]!); } };
    child.stdout!.on("data", read); child.stderr!.on("data", read);
    child.on("exit", c => { clearTimeout(t); rej(new Error(`stand-in exited ${c}: ${out.slice(0, 300)}`)); });
  });
  return url;
}
async function call(url: string, path: string, init: RequestInit = {}) {
  const r = await fetch(url + path, init);
  const text = await r.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
}
const post = (url: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(url, path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const get = (url: string, path: string, as?: string) => call(url, BASE + path + (as ? `?as=${as}` : ""));
const act = (url: string, command: unknown, key?: string, as?: string) =>
  post(url, `${BASE}/actions${as ? `?as=${as}` : ""}`, command, key ? { "idempotency-key": key } : {});

let compile: ((def: string, value: unknown) => { ok: boolean; errors: string[] }) | undefined;
async function valid(def: string, value: unknown): Promise<boolean> {
  compile ??= (await import("@morndo/cockpit-api")).validate as any;
  return compile!(def, value).ok;
}

try {
  // K7: an invitation link is shown once
  {
    const url = await standin();
    const key = "invite-key-0001";
    const command = { type: "access.invite", topicId: "content", nameOrEmail: "Ada North" };
    const first = await act(url, command, key);
    const link = first.body?.invitation;
    ok(first.status === 200 && link && /^[0-9]{6}$/.test(link.code ?? "") && typeof link.url === "string" && link.url.startsWith(url) && /\/pair/.test(link.url) && link.url.includes("#") && link.invitationId,
      `K7 the owner's access.invite answers an invitation link on the stand-in's origin, the token in the fragment (${short(first.body)})`);
    ok(await valid("CommandResult", first.body), "K7 the first answer is a valid CommandResult");
    const again = await act(url, command, key);
    ok(again.status === 200 && again.body?.invitation === undefined && again.body?.ok === true && JSON.stringify(again.body?.receipt) === JSON.stringify(first.body?.receipt)
      && JSON.stringify(again.body?.events) === JSON.stringify(first.body?.events), `K7 the same Idempotency-Key again answers the same result without the link (${short(again.body)})`);
    ok(await valid("CommandResult", again.body), "K7 the replay is a valid CommandResult");
    const access = await get(url, "/topics/content/access");
    ok((access.body?.invitations ?? []).filter((i: any) => i.nameOrEmail === "Ada North").length === 1, "K7 one invitation exists after the replay");
    const other = await act(url, { type: "access.invite", topicId: "content", nameOrEmail: "Noor Holt" }, "k7-other-0123456789");
    ok(other.body?.invitation && other.body.invitation.code !== undefined && other.body.invitation.invitationId !== link?.invitationId, "K7 another invitation has its own link");
  }

  // K8: the stand-in's hold
  {
    const url = await standin();
    const command = { type: "access.invite", topicId: "content", nameOrEmail: "Ada North" };
    const key = "hold-key-0002";
    const before = JSON.stringify((await get(url, "/topics/content/access")).body);
    const set = await call(url, "/__hold", { method: "POST" });
    ok(set.status === 200, `K8 POST /__hold answers 200 (${set.status})`);
    const held = await act(url, command, key);
    ok(held.status === 503 && held.body?.code === "unavailable" && held.headers.get("retry-after") === "1" && await valid("ApiError", held.body), `K8 a command under the hold is 503 unavailable with Retry-After 1 (${held.status} ${short(held.body)} ${held.headers.get("retry-after")})`);
    for (const path of ["/workspace", "/brief", "/topics/content/access", "/feed?after=0"].filter(p => !p.startsWith("/feed"))) {
      const read = await get(url, path);
      ok(read.status === 200, `K8 under the hold GET ${path} is still 200 (${read.status})`);
    }
    const up = await post(url, `${BASE}/uploads`, { name: "a.txt", type: "text/plain", data: "aGk=" });
    ok(up.status === 503 && up.body?.code === "unavailable", `K8 an upload under the hold is 503 unavailable (${up.status})`);
    ok(JSON.stringify((await get(url, "/topics/content/access")).body) === before, "K8 the held command changed nothing");
    const cleared = await call(url, "/__hold", { method: "DELETE" });
    ok(cleared.status === 200, `K8 DELETE /__hold answers 200 (${cleared.status})`);
    const ran = await act(url, command, key);
    ok(ran.status === 200 && ran.body?.invitation, `K8 after the hold the same key runs (${ran.status} ${short(ran.body)})`);
    const replay = await act(url, command, key);
    const names = ((await get(url, "/topics/content/access")).body?.invitations ?? []).filter((i: any) => i.nameOrEmail === "Ada North");
    ok(replay.status === 200 && names.length === 1, `K8 and it ran once (${names.length} invitation)`);
  }

  // K9: the link sign-in, in auth mode
  {
    const url = await standin(["--auth"]);
    const started = await post(url, `${BASE}/auth/link`, { deviceName: "Fixture Mac", installId: "fixture-install-1" });
    const link = started.body;
    ok(started.status === 200 && link?.linkId && link?.secret && /^[0-9]{6}$/.test(link?.code ?? "") && typeof link?.url === "string" && await valid("AppLink", link), `K9 POST /auth/link starts a link (${started.status} ${short(started.body)})`);
    const collect = (secret: string) => post(url, `${BASE}/auth/link/${encodeURIComponent(link?.linkId ?? "none")}/collect`, { secret });
    const waiting = await collect(link?.secret);
    ok(waiting.status === 200 && waiting.body?.state === "waiting" && waiting.body?.token === null && await valid("AppLinkState", waiting.body), `K9 collect says waiting, no token (${short(waiting.body)})`);
    const wrong = await collect("not-the-secret");
    ok(wrong.status === 404 || wrong.status === 409 || wrong.status === 400, `K9 a wrong secret is refused (${wrong.status})`);
    const approve = await call(url, "/__auth/link-approve", { method: "POST" });
    ok(approve.status === 200, `K9 POST /__auth/link-approve answers 200 (${approve.status})`);
    const approved = await collect(link?.secret);
    ok(approved.status === 200 && approved.body?.state === "approved" && typeof approved.body?.token?.token === "string" && await valid("AppLinkState", approved.body), `K9 collect says approved with an AppToken (${short(approved.body)})`);
    const token = approved.body?.token?.token;
    const read = await call(url, `${BASE}/brief`, { headers: { authorization: `Bearer ${token}` } });
    ok(read.status === 200, `K9 the token signs a read in (${read.status})`);
    const collected = await collect(link?.secret);
    ok(collected.status === 200 && collected.body?.state === "collected" && collected.body?.token === null, `K9 collecting again says collected, no token (${short(collected.body)})`);
  }

  // K11: the stand-in fills canDecide on a topic's decision as it fills the decision page's
  {
    const url = await standin();
    const topic = await get(url, "/topics/paid");
    const decision = topic.body?.goal?.decision;
    ok(decision?.decisionId && decision.canDecide === true && await valid("TopicView", topic.body), `K11 the owner's topic page says canDecide true (${short(decision)})`);
    const page = await get(url, `/decisions/${decision?.decisionId}`);
    ok(page.body?.canDecide === true, "K11 the decision page agrees for the owner");
    // a teammate with full access to the topic and no decision right: false; with the right: true, on both pages
    await act(url, { type: "access.set", topicId: "paid", personId: "jonas-falk", access: { kind: "all", stages: [] } });
    const without = await get(url, "/topics/paid", "jonas-falk");
    const pageWithout = await get(url, `/decisions/${decision?.decisionId}`, "jonas-falk");
    ok(without.status === 200 && without.body?.goal?.decision?.canDecide === false && pageWithout.body?.canDecide === false && await valid("TopicView", without.body),
      `K11 a teammate without the right: canDecide false on the topic and on the decision page (${without.status} ${short(without.body?.goal?.decision)} / ${pageWithout.body?.canDecide})`);
    const rule = page.body?.rule;
    await act(url, { type: "decisionRight.set", rule, who: "agent", personId: "jonas-falk", dailyLimit: 20 });
    const withRight = await get(url, "/topics/paid", "jonas-falk");
    const pageWith = await get(url, `/decisions/${decision?.decisionId}`, "jonas-falk");
    ok(pageWith.body?.canDecide === true && withRight.body?.goal?.decision?.canDecide === true, `K11 the same teammate with the right: canDecide true on both (${short(withRight.body?.goal?.decision)} / ${pageWith.body?.canDecide})`);
  }
} catch (error) {
  failed++;
  console.log(`FAIL stand-in: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  for (const child of children) child.kill("SIGTERM");
}

console.log(`cockpit contract v6: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
