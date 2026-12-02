// End-to-end check of phase 1 of the hub cockpit (E1-E13): the real hub process on a synthetic office with its own port,
// data folder, tmux server and keyring path, the owner and an invited member in headless Chromium (each with a virtual
// passkey), and the Mac as its core makes its requests: no Origin, a bearer token. Every cockpit answer and every feed frame
// is validated with the contract package's own validators (contract 1.11.0). Nothing here reads or touches the real lanes,
// the real hub or its data, the real ~/.config/morndo or the real keyring.
// The office has no fleet, so it has no session host: lane.file, lane.act and lane.undoFile answer 400 here (the hub unit
// tests carry those). The lanes of the office are placed, read and moved, which is what the rights are about.
// Run: npm run build && node e2e/hub-cockpit.e2e.ts
// Screenshots go to $E2E_OUT (default: a temp dir). Exit code 0 only if every check passed.
import { createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { WebSocket } from "ws";
import type { Browser } from "playwright";
import { contractVersion, validate } from "@morndo/cockpit-api";
import { releaseRunner } from "../apps/hub/test/helpers/migration-rollback.ts";
import { HUB_MAIN, assert, checks, launch, newDevice, outDir, pairedPage, startOffice, type Paired } from "./harness.ts";

const ROOT = join(import.meta.dirname, "..");
const out = process.env.E2E_OUT ?? outDir("hub-cockpit");
const COOKIE = "__Host-morndo";

type Json = Record<string, any>;
type Answer = { status: number; body: Json; retryAfter: string | null };
type Frame = Json & { type: string; seq: number };

// The update hold is a file outside the office's folder (MORNDO_HOLD_FILE): the default is the account's own, never this run's.
const holdDir = mkdtempSync(join(tmpdir(), "morndo-hub-cockpit-hold-"));
const holdFile = join(holdDir, "hold.json");
const office = await startOffice("hub-cockpit", { MORNDO_HOLD_FILE: holdFile });
const browser = await launch({ headless: true });
const run = checks(out);
const opened: Paired[] = [];

// ---- what every answer is held to: the contract's own validators --------------------------------------------------------
const answers: { who: string; method: string; path: string; def: string; status: number; problem: string | null }[] = [];
const definitionOf = (method: string, path: string): string | null => {
  const route = path.split("?")[0] ?? path;
  if (method === "POST" && route === "/actions") return "CommandResult";
  if (method !== "GET") return null;
  if (route === "/workspace") return "WorkspaceView";
  if (route === "/sidebar") return "SidebarView";
  if (route === "/settings") return "SettingsView";
  if (route === "/recent") return "RecentView";
  if (route === "/manager") return "ManagerView";
  if (route === "/members") return "MembersView";
  if (route === "/identity") return "HubIdentityProof";
  if (/^\/topics\/[^/]+$/.test(route)) return "TopicView";
  if (/^\/topics\/[^/]+\/history$/.test(route)) return "HistoryPage";
  if (/^\/topics\/[^/]+\/access$/.test(route)) return "AccessView";
  if (/^\/lanes\/[^/]+$/.test(route)) return "LaneView";
  if (/^\/comments\/[^/]+$/.test(route)) return "CommentView";
  return null;
};
function held(who: string, method: string, path: string, status: number, body: unknown, named: string | null = null) {
  const def = status >= 200 && status < 300 ? named ?? definitionOf(method, path) : "ApiError";
  if (def === null) return;
  const checked = validate(def, body);
  answers.push({ who, method, path, def, status, problem: checked.ok ? null : `${def}: ${checked.errors.join("; ")}`.slice(0, 300) });
}

// A request as a person's browser session makes it (cookie and this hub's Origin), or as the Mac's core makes it
// (bearer, neither a cookie nor an Origin).
type Caller = { name: string; cookie: string | null; bearer?: string };
async function call(who: Caller, method: string, path: string, body?: unknown, key?: string, base = "/api/cockpit"): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (who.bearer) headers.authorization = `Bearer ${who.bearer}`;
  else if (who.cookie) { headers.cookie = `${COOKIE}=${who.cookie}`; headers.origin = office.base; }
  if (body !== undefined) headers["content-type"] = "application/json";
  if (key !== undefined) headers["idempotency-key"] = key;
  const res = await fetch(`${office.base}${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) as Json : {}; } catch { parsed = { text }; }
  if (base === "/api/cockpit") held(who.name, method, path, res.status, parsed);
  return { status: res.status, body: parsed, retryAfter: res.headers.get("retry-after") };
}
const get = (who: Caller, path: string) => call(who, "GET", path);
let serial = 0;
const act = (who: Caller, body: Json, key = `e2e-${who.name}-${++serial}`) => call(who, "POST", "/actions", body, key);
const ok = (answer: Answer, what: string): Json => { assert(answer.status === 200, `${what} was ${answer.status}: ${JSON.stringify(answer.body).slice(0, 300)}`); return answer.body; };

// A person's feed: every frame validated as the contract's FeedEvent (or the reset signal).
type Feed = { ws: WebSocket; frames: Frame[]; raw: string[]; invalid: string[] };
function openFeed(who: Caller, after = 0): Promise<Feed> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${office.base.replace(/^http/, "ws")}/api/cockpit/feed?after=${after}`, { headers: { cookie: `${COOKIE}=${who.cookie}`, origin: office.base } });
    const feed: Feed = { ws, frames: [], raw: [], invalid: [] };
    ws.on("message", data => {
      const text = (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)).toString("utf8");
      feed.raw.push(text);
      let frame: unknown;
      try { frame = JSON.parse(text); } catch { feed.invalid.push(`not JSON: ${text}`); return; }
      if (validate("FeedResetSignal", frame).ok) return;
      const checked = validate("FeedEvent", frame);
      if (!checked.ok) feed.invalid.push(`${text} (${checked.errors.join("; ")})`);
      else feed.frames.push(frame as Frame);
    });
    ws.on("unexpected-response", (_req, res) => reject(new Error(`the feed was refused: ${res.statusCode}`)));
    ws.on("error", () => {});
    ws.on("open", () => resolve(feed));
  });
}
const until = async <T>(what: string, f: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> => {
  const start = Date.now();
  for (;;) {
    const got = await f();
    if (got) return got as NonNullable<T>;
    if (Date.now() - start > ms) throw new Error(`timed out after ${ms} ms: ${what}`);
    await new Promise(r => setTimeout(r, 50));
  }
};
const cookieOf = async (page: Paired) => {
  const found = (await page.context.cookies()).find(c => c.name === COOKIE)?.value;
  if (!found) throw new Error("the browser holds no session cookie");
  return found;
};
const frameNames = (frames: Frame[], ...needles: string[]) => frames.filter(f => needles.some(n => JSON.stringify(f).includes(n)));

// The Manager's token comes from the hub's console, as in the board e2e; it opens projects and renames them.
const managerToken = execFileSync(process.execPath, ["--no-warnings", HUB_MAIN, "agent-token", "new", "manager", "--role", "manager"], { env: office.env, encoding: "utf8" }).split("\n")[0]?.trim() ?? "";
async function manager(path: string, body: unknown, expect: number): Promise<Json> {
  const res = await fetch(`${office.base}/api/agent${path}`, { method: "POST", headers: { authorization: `Bearer ${managerToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const parsed = await res.json() as Json;
  assert(res.status === expect, `the Manager's ${path} was ${res.status}: ${JSON.stringify(parsed)}`);
  return parsed;
}

let code = 1;
try {
  assert(existsSync(join(ROOT, "apps/web/build/200.html")), "web app not built: run npm run build");
  assert(managerToken.startsWith("mat_"), "the console did not print the Manager's token");

  // The owner pairs. A privileged command (an invitation, a grant) wants a passkey from the last 5 minutes (AC10), so the
  // owner's browser session used for those is a fresh pairing when the first one is older than that.
  let ownerPage = await pairedPage(browser, office, { serviceWorkers: "block", width: 1280, height: 800 });
  opened.push(ownerPage);
  run.watch(ownerPage.page);
  let pairedAt = Date.now();
  const owner: Caller = { name: "owner", cookie: await cookieOf(ownerPage) };
  const strong = async (): Promise<Caller> => {
    if (Date.now() - pairedAt > 3 * 60_000) {
      ownerPage = await pairedPage(browser, office, { serviceWorkers: "block", width: 1280, height: 800 });
      opened.push(ownerPage);
      pairedAt = Date.now();
      owner.cookie = await cookieOf(ownerPage);
      run.watch(ownerPage.page);
    }
    return owner;
  };

  const TOPIC_A = "sample-web-app";
  const TOPIC_B = "sample-reports";
  let lanes: Record<string, string> = {};            // office lane title -> cockpit lane id
  const laneId = (title: string) => { const id = lanes[title]; assert(id, `no lane ${title} on the roster`); return id; };
  const moveResults: Json[] = [];
  let ownerFeed!: Feed;

  await run.check("E1 the owner pairs; /workspace names the owner and the contract version", async () => {
    const view = ok(await get(owner, "/workspace"), "/workspace");
    assert(view.me.id === "owner" && view.me.name === "Demo office", `me is ${JSON.stringify(view.me)}`);
    assert(view.contractVersion === contractVersion && contractVersion === "1.11.0", `contract ${view.contractVersion} / ${contractVersion}`);
    assert(view.workspace.id === "office" && view.module.id === "dev", "the workspace or module is not the office's development module");
    assert(ownerPage.errors.length === 0, `the owner's page logged errors: ${ownerPage.errors.join(" | ")}`);
    await ownerPage.page.screenshot({ path: join(out, "e1-owner.png") });
  });

  ownerFeed = await openFeed(owner, 0);

  await run.check("E2 the Manager opens a project; the sidebar groups it; the owner moves an office lane into it; its page lists the lane and its history has both lines", async () => {
    assert((await manager("/topics", { name: "Sample web app", module: "dev" }, 201)).id === TOPIC_A, "the project's id");
    const sidebar = ok(await get(owner, "/sidebar"), "/sidebar");
    const group = sidebar.groups.find((g: Json) => g.id === TOPIC_A);
    assert(group && group.kind === "project" && group.name === "Sample web app", `the sidebar group is ${JSON.stringify(sidebar.groups)}`);
    lanes = await until("the office lanes on the roster", async () => {
      const view = ok(await get(owner, "/sidebar"), "/sidebar");
      const rows = view.managerLanes as Json[];
      return rows.some(l => l.title === "builder") && rows.some(l => l.title === "worker-05") ? Object.fromEntries(rows.map(l => [l.title as string, l.id as string])) : null;
    });
    const moved = ok(await act(owner, { type: "lane.move", laneId: laneId("builder"), topicId: TOPIC_A }), "lane.move");
    moveResults.push(moved);
    const topic = ok(await get(owner, `/topics/${TOPIC_A}`), "the topic page");
    assert((topic.lanes as Json[]).some(l => l.id === laneId("builder") && l.title === "builder"), `the topic page lists ${JSON.stringify(topic.lanes)}`);
    const history = ok(await get(owner, `/topics/${TOPIC_A}/history`), "history");
    const lines = (history.days as Json[]).flatMap(d => d.entries as Json[]).map(e => String(e.text));
    assert(lines.includes("Opened Sample web app.") && lines.some(t => /^Moved builder to Sample web app\./.test(t)), `history lines: ${JSON.stringify(lines)}`);
    const lane = ok(await get(owner, `/lanes/${laneId("builder")}`), "the lane page");
    assert(lane.topicId === TOPIC_A, `the lane's topic is ${lane.topicId}`);
  });

  await run.check("E4 the owner's feed carries lane.changed and topic.changed with rising seq, and each CommandResult's events are in it", async () => {
    // A second change after the first, so the order is seen across two commands.
    moveResults.push(ok(await act(owner, { type: "lane.move", laneId: laneId("worker-05"), topicId: TOPIC_A }), "lane.move"));
    const wanted = moveResults.flatMap(r => r.events as Frame[]);
    assert(wanted.length >= 4, `the commands returned ${wanted.length} events`);
    await until("the command results' frames in the owner's feed", () => wanted.every(w => ownerFeed.frames.some(f => f.seq === w.seq)));
    for (const w of wanted) {
      const frame = ownerFeed.frames.find(f => f.seq === w.seq)!;
      assert(JSON.stringify(frame) === JSON.stringify(w), `the feed's ${JSON.stringify(frame)} is not the result's ${JSON.stringify(w)}`);
    }
    const types = new Set(ownerFeed.frames.map(f => f.type));
    assert(types.has("lane.changed") && types.has("topic.changed"), `the feed carried ${[...types].join(", ")}`);
    const seqs = ownerFeed.frames.map(f => f.seq);
    assert(seqs.every((s, i) => i === 0 || s > seqs[i - 1]!), `seq does not rise: ${seqs.join(",")}`);
    assert(ownerFeed.invalid.length === 0, `invalid frames: ${ownerFeed.invalid.join(" | ")}`);
  });

  // The Mac's core: no cookie, no Origin, and the link routes' own limit (5 at once per caller, then one a minute).
  const mac: Caller = { name: "mac", cookie: null };
  let macStartedAt = Date.now();
  const start = async (installId: string) => {
    const got = await call(mac, "POST", "/auth/link", { deviceName: "North Annex Mac", installId });
    assert(got.status === 200 && validate("AppLink", got.body).ok, `the link request was ${got.status}: ${JSON.stringify(got.body).slice(0, 200)}`);
    return got.body as { linkId: string; secret: string; code: string; url: string };
  };
  const collect = (id: string, secret: string) => call(mac, "POST", `/auth/link/${id}/collect`, { secret });

  // ---- the Mac: the hub's identity, then a sign-in by link -------------------------------------------------------------
  await run.check("E12a the hub proves its identity key; a Mac's link request is approved on the owner's device, collected once with the vouched identity, and the device shows after its first bearer request", async () => {
    const nonce = randomBytes(32);
    const asked = await fetch(`${office.base}/api/cockpit/identity?nonce=${nonce.toString("base64url")}`);
    assert(asked.status === 200, `/identity was ${asked.status}`);
    const proof = await asked.json() as Json;
    held("mac", "GET", "/identity", asked.status, proof);
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: proof.publicKey } });
    const fingerprint = createHash("sha256").update(Buffer.from(proof.publicKey, "base64url")).digest("hex");
    assert(proof.fingerprint === fingerprint, "the fingerprint is not the key's SHA-256");
    assert(verify(null, Buffer.concat([Buffer.from("morndo-hub-identity:"), nonce]), key, Buffer.from(proof.proof, "base64url")), "the proof does not verify over this nonce");
    const other = randomBytes(32);
    assert(!verify(null, Buffer.concat([Buffer.from("morndo-hub-identity:"), other]), key, Buffer.from(proof.proof, "base64url")), "the proof verifies over another nonce");
    // the statement of TLS keys: signed by that key, naming this hub's origin. The office ends no TLS, so it lists no key.
    const statementBytes = Buffer.from(proof.statement, "base64url");
    const statement = JSON.parse(statementBytes.toString()) as { origin: string; version: number; keys: { spkiSha256: string; until: string }[] };
    assert(statement.origin === new URL(office.base).origin, `the statement names ${statement.origin}`);
    assert(verify(null, Buffer.concat([Buffer.from("morndo-hub-tls-keys:"), statementBytes]), key, Buffer.from(proof.statementSignature, "base64url")), "the statement's signature does not verify");
    assert(Array.isArray(statement.keys) && statement.keys.every(k => /^[A-Za-z0-9_-]{43}=?$/.test(k.spkiSha256)), `the statement's keys: ${JSON.stringify(statement.keys)}`);

    // the Mac's core asks to be signed in: no Origin, no token, a name and an install id
    const link = await start("install-north-annex");
    assert(link.url === `${office.base}/link#r=${link.linkId}`, `the QR address is ${link.url}`);
    const waiting = await collect(link.linkId, link.secret);
    assert(waiting.status === 200 && waiting.body.state === "waiting" && waiting.body.token === null && !("identity" in waiting.body), `before the approval: ${JSON.stringify(waiting.body)}`);

    // the owner's paired browser opens /link with the code and the Mac's key, and approves
    const k = randomBytes(16);
    await strong();
    await ownerPage.page.goto(`${link.url}&k=${k.toString("base64url")}`);
    await ownerPage.page.getByRole("heading", { name: /Sign in a Mac as Demo office\?/ }).waitFor({ timeout: 15_000 });
    await ownerPage.page.getByLabel("The code the Mac shows").fill(link.code);
    await ownerPage.page.screenshot({ path: join(out, "e12-link-approve.png") });
    await ownerPage.page.getByRole("button", { name: "Sign it in" }).click();
    await ownerPage.page.getByRole("heading", { name: "Request approved" }).waitFor({ timeout: 15_000 });

    const collected = await collect(link.linkId, link.secret);
    held("mac", "POST", "/auth/link/collect", collected.status, collected.body, "AppLinkState");
    assert(collected.status === 200 && collected.body.state === "approved" && validate("AppLinkState", collected.body).ok, `collect: ${JSON.stringify(collected.body).slice(0, 300)}`);
    const token = collected.body.token as { token: string; endpointId: string };
    assert(Buffer.from(token.token, "base64url").length === 32, "the token is not 32 bytes");
    const vouch = collected.body.identity as { fingerprint: string; proof: string };
    assert(vouch.fingerprint === fingerprint, `the approving device vouched for ${vouch.fingerprint}, not this hub's key`);
    assert(vouch.proof === createHmac("sha256", k).update(vouch.fingerprint).digest("base64url"), "the vouch's HMAC is not made under the QR's key");
    const again = await collect(link.linkId, link.secret);
    assert(again.body.state === "collected" && again.body.token === null && !("identity" in again.body), `a second collect: ${JSON.stringify(again.body)}`);

    // the owner's device list shows the Mac only after its first bearer request
    const devices = async () => ((await (await fetch(`${office.base}/api/devices`, { headers: { cookie: `${COOKIE}=${owner.cookie}` } })).json()) as { devices?: Json[] } | Json[]);
    const listed = async () => { const d = await devices(); return (Array.isArray(d) ? d : d.devices ?? []) as Json[]; };
    assert(!(await listed()).some(d => d.id === token.endpointId), "the Mac is listed before its first request");
    const first = await get({ name: "mac", cookie: null, bearer: token.token }, "/sidebar");
    assert(first.status === 200, `the Mac's first bearer request was ${first.status}`);
    const row = (await listed()).find(d => d.id === token.endpointId);
    assert(row && row.kind === "app" && row.name === "North Annex Mac", `the device list: ${JSON.stringify(row)}`);

  });

  // ---- the member: invited, pairs from the link and the code, accepts ---------------------------------------------------
  let member!: Caller & { id: string; page: Paired };
  let memberFeed!: Feed;
  let invitationId = "";

  await run.check("E5 the owner invites a person; the invitee sees who invited them, pairs, accepts, sees the project without lanes; after `all` they see the lane in the sidebar and the feed", async () => {
    const strongOwner = await strong();
    const result = ok(await act(strongOwner, { type: "access.invite", topicId: TOPIC_A, nameOrEmail: "Rin Alder" }), "access.invite");
    const link = result.invitation;
    assert(link && /^https?:\/\/[^/]+\/pair#t=[\w-]+&f=[\w-]+&i=1$/.test(link.url) && /^\d{6}$/.test(link.code), `the invitation is ${JSON.stringify(link)}`);
    invitationId = link.invitationId;
    const page = await newDevice(browser, { serviceWorkers: "block" });
    opened.push(page as Paired);
    run.watch(page.page);
    await page.page.goto(link.url);
    await page.page.getByText("Join").waitFor({ timeout: 15_000 });
    assert(await page.page.getByText("Rin Alder").first().isVisible(), "the pairing page does not name the invitee");
    await page.page.getByLabel("Code the owner gave you").fill(link.code);
    await page.page.getByRole("button", { name: "Create passkey and pair" }).click();
    await page.page.getByText("Use Morndo for Mac to open this workspace.").waitFor({ timeout: 15_000 });
    await page.page.screenshot({ path: join(out, "e5-member-page.png") });
    const base: Caller = { name: "member", cookie: await cookieOf(page) };

    // Before they accept: their own workspace lists the pending invitation and who invited them (S9b).
    const mine = ok(await get(base, "/workspace"), "the invitee's /workspace");
    assert(mine.me.name === "Rin Alder" && mine.me.membershipState === "invited", `me is ${JSON.stringify(mine.me)}`);
    const pending = mine.me.pendingInvitations as Json[];
    assert(pending.length === 1 && pending[0]!.id === invitationId && pending[0]!.topicId === TOPIC_A && pending[0]!.topicName === "Sample web app" && pending[0]!.invitedByName === "Demo office",
      `the invitee's pending invitations: ${JSON.stringify(pending)}`);
    assert(!JSON.stringify(mine).includes(strongOwner.cookie ?? "-"), "the invitee's answer carries the owner's session");
    ok(await act(base, { type: "access.accept", invitationId: pending[0]!.id }), "access.accept");
    const accepted = ok(await get(base, "/workspace"), "the member's /workspace");
    assert(accepted.me.membershipState === "active" && (accepted.me.pendingInvitations ?? []).length === 0, `after accepting: ${JSON.stringify(accepted.me)}`);
    const members = ok(await get(owner, "/members"), "/members");
    const row = (members.items as Json[]).find(i => i.person.name === "Rin Alder");
    if (!row) throw new Error("the owner's members list does not hold the invitee");
    member = { ...base, id: row.person.id, page };

    // view access: the project is there, with no lanes, tasks or history
    const sidebar = ok(await get(member, "/sidebar"), "the member's /sidebar");
    const group = (sidebar.groups as Json[]).find(g => g.id === TOPIC_A);
    assert(group && group.lanes.length === 0, `the member's group is ${JSON.stringify(group)}`);
    assert((sidebar.managerLanes ?? []).length === 0, "the member sees the Manager's lanes");
    const topic = ok(await get(member, `/topics/${TOPIC_A}`), "the member's topic page");
    assert(topic.lanes.length === 0 && topic.history === null, `a view reader's page holds lanes ${JSON.stringify(topic.lanes)} / history ${JSON.stringify(topic.history)?.slice(0, 80)}`);
    assert((await get(member, `/topics/${TOPIC_A}/history`)).status === 403, "a view reader reads the history");
    assert((await get(member, `/lanes/${laneId("builder")}`)).status === 403, "a view reader opens a placed lane");

    // the owner grants `all`; the member's feed is open before it
    memberFeed = await openFeed(member, 0);
    const before = memberFeed.frames.length;
    ok(await act(await strong(), { type: "access.set", topicId: TOPIC_A, personId: member.id, access: { kind: "all" } }), "access.set all");
    await until("the member's sidebar shows the lane", async () => {
      const view = ok(await get(member, "/sidebar"), "the member's /sidebar");
      return (view.groups as Json[]).find(g => g.id === TOPIC_A)?.lanes.some((l: Json) => l.id === laneId("builder"));
    });
    const moved = ok(await act(owner, { type: "lane.move", laneId: laneId("worker-01"), topicId: TOPIC_A }), "lane.move after the grant");
    await until("the member's feed shows the lane", () => memberFeed.frames.some(f => f.type === "lane.changed" && f.laneId === laneId("worker-01")));
    assert(memberFeed.frames.length > before, "no frame came after the grant");
    assert(moved.events.length >= 2, "the owner's move told nobody");
    assert(ok(await get(member, `/lanes/${laneId("builder")}`), "the lane page").topicId === TOPIC_A, "the member cannot open the placed lane now");
    assert((await get(member, `/topics/${TOPIC_A}/access`)).status === 403 && (await get(member, "/members")).status === 403, "a member with all reads the access or the members");
    assert(memberFeed.invalid.length === 0, `invalid member frames: ${memberFeed.invalid.join(" | ")}`);
  });

  await run.check("E6 the member's legacy routes are 403; the web shows them the page that sends them to the Mac app", async () => {
    for (const path of ["/api/board", "/api/usage", "/api/escalations", "/api/chats", "/api/policy"]) {
      const got = await fetch(`${office.base}${path}`, { headers: { cookie: `${COOKIE}=${member.cookie}`, origin: office.base } });
      assert(got.status === 403, `${path} was ${got.status} for the member`);
    }
    const ownerGot = await fetch(`${office.base}/api/board`, { headers: { cookie: `${COOKIE}=${owner.cookie}`, origin: office.base } });
    assert(ownerGot.status === 200, `the owner's /api/board was ${ownerGot.status}`);
    await member.page.page.goto(`${office.base}/`);
    await member.page.page.getByText("Use Morndo for Mac to open this workspace.").waitFor({ timeout: 10_000 });
    assert(await member.page.page.getByText("Signed in as Rin Alder.").isVisible(), "the member's page does not name them");
    assert(await member.page.page.locator(".desk").count() === 0, "the member's page shows the owner's desk");
    await member.page.page.screenshot({ path: join(out, "e6-member-web.png") });
  });

  await run.check("E7 the member's theme, layout, pins and recent pages are their own; the owner's are unchanged", async () => {
    ok(await act(owner, { type: "prefs.set", theme: { id: "ember", strength: 70, glass: 40 }, layout: { sidebarWidth: 300, chatWidth: 500 } }), "the owner's prefs.set");
    ok(await act(member, { type: "prefs.set", theme: { id: "moss", strength: 20, glass: 10 }, layout: { sidebarWidth: 340, chatWidth: 420 } }), "the member's prefs.set");
    const mine = ok(await get(member, "/workspace"), "the member's workspace");
    const theirs = ok(await get(owner, "/workspace"), "the owner's workspace");
    assert(mine.workspace.theme.id === "moss" && mine.layout.sidebarWidth === 340, `the member's workspace: ${JSON.stringify([mine.workspace.theme, mine.layout])}`);
    assert(theirs.workspace.theme.id === "ember" && theirs.layout.sidebarWidth === 300, `the owner's workspace: ${JSON.stringify([theirs.workspace.theme, theirs.layout])}`);
    const settings = ok(await get(member, "/settings"), "the member's settings");
    assert(settings.theme.id === "moss", "the member's settings do not hold their theme");
    const pin = `p-${TOPIC_A}`;
    ok(await act(member, { type: "pin.add", pinId: pin }), "pin.add");
    const pinsOf = async (who: Caller) => ((ok(await get(who, "/sidebar"), "/sidebar").pins) as Json[]).map(p => p.id);
    assert((await pinsOf(member)).includes(pin) && !(await pinsOf(owner)).includes(pin), "the pin is not the member's alone");
    ok(await act(member, { type: "recent.visit", target: { kind: "topic", id: TOPIC_A } }), "recent.visit");
    const recent = async (who: Caller) => ((ok(await get(who, "/recent"), "/recent").items) as Json[]).map(i => i.title);
    assert(JSON.stringify(await recent(member)) === JSON.stringify(["Sample web app"]) && (await recent(owner)).length === 0, `recent pages: member ${JSON.stringify(await recent(member))}, owner ${JSON.stringify(await recent(owner))}`);
    // a member cannot set what is the workspace's: the hub answers the rights table's 403
    assert((await act(member, { type: "access.set", topicId: TOPIC_A, personId: member.id, access: { kind: "all" } })).status === 403, "a member set access");
  });

  await run.check("E13 a member without access to a topic gets no frame that names it, its lanes or its history while the owner acts there; after `all` frames arrive", async () => {
    assert((await manager("/topics", { name: "Sample reports", module: "dev" }, 201)).id === TOPIC_B, "the second project's id");
    const watching = await openFeed(member, 0);                     // from the start: the replay is re-authorized too (H3)
    const lane2 = laneId("worker-02");
    ok(await act(owner, { type: "lane.move", laneId: lane2, topicId: TOPIC_B }), "lane.move into the second project");
    await manager(`/topics/${TOPIC_B}`, { name: "Sample reports", intro: "A quiet project." }, 200);
    ok(await act(owner, { type: "topic.seen", topicId: TOPIC_B }), "topic.seen");
    ok(await act(owner, { type: "lane.move", laneId: laneId("worker-08"), topicId: TOPIC_B }), "a second lane into the second project");
    // the owner's own feed does carry it, so the quiet is the member's, not the hub's
    await until("the owner's feed names the second project", () => frameNames(ownerFeed.frames, TOPIC_B, lane2).length >= 4);
    // a frame later than all of these, so the member's feed has had time to carry any that were going to come
    ok(await act(owner, { type: "lane.move", laneId: laneId("worker-06"), topicId: TOPIC_A }), "a move in the first project");
    await until("the member's feed carries the later frame", () => watching.frames.some(f => f.type === "lane.changed" && f.laneId === laneId("worker-06")));
    const leaked = frameNames(watching.frames, TOPIC_B, lane2);
    assert(leaked.length === 0, `the member's feed named what they cannot read: ${JSON.stringify(leaked[0])}`);
    assert(!watching.raw.some(r => r.includes("A quiet project.")), "the intro reached the member's feed");
    // and the reads agree: 404 for the topic, its history and its placed lane
    for (const path of [`/topics/${TOPIC_B}`, `/topics/${TOPIC_B}/history`, `/lanes/${lane2}`]) {
      const got = await get(member, path);
      assert(got.status === 404, `${path} was ${got.status} for a member without access`);
    }
    const sidebar = ok(await get(member, "/sidebar"), "the member's sidebar");
    assert(!JSON.stringify(sidebar).includes(TOPIC_B) && !JSON.stringify(sidebar).includes(lane2), "the member's sidebar names the second project");
    // `all` is granted: frames about it arrive
    const count = watching.frames.length;
    ok(await act(await strong(), { type: "access.set", topicId: TOPIC_B, personId: member.id, access: { kind: "all" } }), "access.set all on the second project");
    const lane3 = laneId("worker-03");
    ok(await act(owner, { type: "lane.move", laneId: lane3, topicId: TOPIC_B }), "lane.move after the grant");
    await until("frames about the second project reach the member", () => frameNames(watching.frames.slice(count), TOPIC_B).some(f => f.type === "access.changed") && watching.frames.some(f => f.type === "lane.changed" && f.laneId === lane3));
    assert((await get(member, `/topics/${TOPIC_B}`)).status === 200 && (await get(member, `/lanes/${lane3}`)).status === 200, "the member cannot read the second project after `all`");
    assert(watching.invalid.length === 0, `invalid frames: ${watching.invalid.join(" | ")}`);
    watching.ws.terminate();
  });

  // ---- a restart of the hub process, the hold, the bytes at rest --------------------------------------------------------
  const keyed = { key: "e2e-restart-key", body: { type: "lane.move", laneId: "", topicId: TOPIC_A } };
  await run.check("E8 after a restart of the hub process, the same key answers the same result; placements and prefs survive", async () => {
    keyed.body.laneId = laneId("worker-07");
    const first = await call(owner, "POST", "/actions", keyed.body, keyed.key);
    const before = ok(first, "the keyed command");
    ownerFeed.ws.terminate();
    memberFeed.ws.terminate();
    await office.restartHub();
    const replay = ok(await call(owner, "POST", "/actions", keyed.body, keyed.key), "the same key after the restart");
    assert(JSON.stringify(replay) === JSON.stringify(before), `the answer changed: ${JSON.stringify(replay).slice(0, 200)} vs ${JSON.stringify(before).slice(0, 200)}`);
    // the owner's session survived; placements and prefs are as they were
    const workspace = ok(await get(owner, "/workspace"), "/workspace after the restart");
    assert(workspace.workspace.theme.id === "ember" && workspace.layout.sidebarWidth === 300, "the owner's preferences did not survive");
    assert(ok(await get(member, "/workspace"), "the member's workspace").workspace.theme.id === "moss", "the member's preferences did not survive");
    const placed = await until("the placed lanes in the sidebar after the restart", async () => {
      const view = ok(await get(owner, "/sidebar"), "/sidebar");
      const a = (view.groups as Json[]).find(g => g.id === TOPIC_A);
      return a && ["builder", "worker-07"].every(t => a.lanes.some((l: Json) => l.title === t)) ? a : null;
    });
    assert(placed.lanes.length >= 4, `the project holds ${placed.lanes.length} lanes`);
    const history = ok(await get(owner, `/topics/${TOPIC_A}/history`), "history");
    const moves = (history.days as Json[]).flatMap(d => d.entries as Json[]).filter(e => e.laneId === laneId("worker-07"));
    assert(moves.length === 1, `the keyed move wrote ${moves.length} history lines, not one`);
    ownerFeed = await openFeed(owner, 0);
  });

  await run.check("E9 under hold.json a command is 503 `unavailable` with Retry-After 1 and reads are 200; after it, the same key runs once", async () => {
    const body = { type: "lane.move", laneId: laneId("worker-04"), topicId: TOPIC_A };
    const health = async () => ((await (await fetch(`${office.base}/api/health`, { headers: { cookie: `${COOKIE}=${owner.cookie}` } })).json()) as { held?: boolean }).held;
    writeFileSync(holdFile, JSON.stringify({ since: new Date().toISOString(), services: ["hub"], reason: "drain", version: "0.4.0" }));
    try {
      await until("the hub to see the hold", async () => (await health()) === true, 6000);
      const refused = await call(owner, "POST", "/actions", body, "e2e-held-key");
      assert(refused.status === 503 && refused.body.code === "unavailable" && refused.retryAfter === "1", `held: ${refused.status} ${JSON.stringify(refused.body).slice(0, 200)} retry-after ${refused.retryAfter}`);
      for (const path of ["/workspace", "/sidebar", `/topics/${TOPIC_A}`]) assert((await get(owner, path)).status === 200, `${path} was not 200 under the hold`);
      const none = ok(await get(owner, `/topics/${TOPIC_A}/history`), "history").days.flatMap((d: Json) => d.entries).filter((e: Json) => e.laneId === laneId("worker-04"));
      assert(none.length === 0, "the refused command wrote a line");
    } finally { rmSync(holdFile, { force: true }); }
    await until("the hold to end", async () => (await health()) === false, 6000);
    const first = ok(await call(owner, "POST", "/actions", body, "e2e-held-key"), "the same key after the hold");
    const again = ok(await call(owner, "POST", "/actions", body, "e2e-held-key"), "the same key again");
    assert(JSON.stringify(again) === JSON.stringify(first), "a repeat answered something else");
    const lines = ok(await get(owner, `/topics/${TOPIC_A}/history`), "history").days.flatMap((d: Json) => d.entries).filter((e: Json) => e.laneId === laneId("worker-04"));
    assert(lines.length === 1, `the key ran ${lines.length} times`);
  });

  const MARK_INTRO = "mark-intro-5c1f0a9e";
  const MARK_COMMENT = "mark-comment-8d37b2e4";
const MARK_OPENED = "mark-opened-3b6e91d7";
  await run.check("E10 a marker in a topic's intro and in a comment is absent from the bytes of morndo.db and its WAL, and present in the views", async () => {
    await manager(`/topics/${TOPIC_A}`, { name: "Sample web app", intro: `Intro ${MARK_INTRO}.` }, 200);
    // a topic opened with its intro (the route the Manager uses to open one), not only one renamed later
    const opened = await manager("/topics", { name: "Sample notes", module: "dev", intro: `Opened with ${MARK_OPENED}.` }, 201);
    assert((ok(await get(owner, `/topics/${opened.id}`), "the new topic").intro as string).includes(MARK_OPENED), "the opening intro is not in the topic view");
    const comment = ok(await act(owner, { type: "comment.create", page: { kind: "topic", id: TOPIC_A }, target: { kind: "item", item: { kind: "lane", id: laneId("builder"), label: "builder" } }, text: `Please look ${MARK_COMMENT}.` }), "comment.create");
    const id = comment.comment?.id as string;
    assert(id, "the comment has no id");
    assert((ok(await get(owner, `/topics/${TOPIC_A}`), "the topic").intro as string).includes(MARK_INTRO), "the intro is not in the topic view");
    assert(JSON.stringify(ok(await get(owner, `/comments/${id}`), "the comment")).includes(MARK_COMMENT), "the comment is not in its view");
    const files = ["morndo.db", "morndo.db-wal"].map(name => join(office.home, name)).filter(existsSync);
    assert(files.length >= 1 && files.some(f => f.endsWith("morndo.db")), "the office's database is missing");
    const bytes = files.map(f => readFileSync(f));
    assert(bytes.some(b => b.includes(Buffer.from("Sample web app"))), "the control: a plain topic name is not found in the bytes, so the scan sees nothing");
    for (const mark of [MARK_INTRO, MARK_COMMENT, MARK_OPENED]) {
      assert(!bytes.some(b => b.includes(Buffer.from(mark))), `${mark} is in the bytes of ${files.join(" and ")}`);
    }
    const rows = new Database(join(office.home, "morndo.db"), { readonly: true });
    try {
      const plain = rows.prepare("SELECT count(*) AS n FROM record_entries WHERE text NOT LIKE 's1.%'").get() as { n: number };
      assert(plain.n === 0, `${plain.n} record lines are not sealed`);
    } finally { rows.close(); }
  });

  await run.check("E12b a Mac's second link request, cancelled with its own secret, frees its place at once", async () => {
    // Five requests at once per caller, then one a minute: the first one's token is back after a minute.
    await new Promise(r => setTimeout(r, Math.max(0, macStartedAt + 62_000 - Date.now())));
    // a second request, cancelled with its own secret, frees its place at once (three may be open)
    const second = await start("install-second");
    await start("install-third");
    await start("install-fourth");
    const refused = await fetch(`${office.base}/api/link`, { method: "POST", headers: { origin: office.base, "content-type": "application/json" }, body: "{}" });
    assert(refused.status === 409, `with three open, a web request was ${refused.status}`);
    assert((await call(mac, "POST", `/auth/link/${second.linkId}/cancel`, { secret: "not-its-secret" })).status === 404, "a wrong secret cancelled a request");
    assert((await call(mac, "POST", `/auth/link/${second.linkId}/cancel`, { secret: second.secret })).status === 200, "its own secret did not cancel it");
    const ended = await collect(second.linkId, second.secret);
    assert(ended.body.state === "cancelled" && ended.body.token === null, `after cancelling: ${JSON.stringify(ended.body)}`);
    const freed = await fetch(`${office.base}/api/link`, { method: "POST", headers: { origin: office.base, "content-type": "application/json" }, body: "{}" });
    assert(freed.status === 200, `after cancelling, a web request was ${freed.status}`);
  });


  await run.check("E3 every answer in the script validates against contract 1.11.0", async () => {
    const bad = answers.filter(a => a.problem !== null);
    assert(bad.length === 0, `${bad.length} answers failed: ${bad.map(b => `${b.who} ${b.method} ${b.path} ${b.status} ${b.problem}`).slice(0, 3).join(" | ")}`);
    const defs = new Set(answers.map(a => a.def));
    for (const def of ["WorkspaceView", "SidebarView", "TopicView", "HistoryPage", "LaneView", "CommandResult", "MembersView", "SettingsView", "RecentView", "CommentView", "HubIdentityProof", "AppLinkState", "ApiError"]) {
      assert(defs.has(def), `no ${def} was seen, so none was checked (seen: ${[...defs].join(", ")})`);
    }
    for (const feed of [ownerFeed, memberFeed]) assert(feed.invalid.length === 0, `invalid frames: ${feed.invalid.slice(0, 2).join(" | ")}`);
    assert(answers.length >= 40, `only ${answers.length} answers were checked`);
    console.log(`      ${answers.length} answers and ${ownerFeed.frames.length + memberFeed.frames.length} frames validated`);
  });

  await run.check("E11 the last release's runner refuses the office's database (the floor was raised)", async () => {
    // A consistent copy of the live database, so the runner never touches the office's own file.
    const dir = mkdtempSync(join(tmpdir(), "morndo-hub-cockpit-release-"));
    try {
      const copy = join(dir, "office.db");
      const live = new Database(join(office.home, "morndo.db"), { readonly: true });
      try { await live.backup(copy); } finally { live.close(); }
      const release = await releaseRunner(dir);
      const db = new Database(copy);
      try {
        const version = db.pragma("user_version", { simple: true }) as number;
        const floor = (db.prepare("SELECT floor FROM _morndo_schema WHERE id = 1").get() as { floor: number }).floor;
        const known = Math.max(...release.MIGRATIONS.map(m => m.version));
        assert(version > known && floor > known, `the office's schema ${version} / floor ${floor} is not past the release's ${known}`);
        let caught: Error | null = null;
        try { release.migrate(db); } catch (error) { caught = error as Error; }
        assert(caught?.name === "DatabaseFromFuture", `v0.4.0's runner ${caught ? `threw ${caught.name}: ${caught.message}` : "opened it"}`);
        assert(db.pragma("user_version", { simple: true }) === version, "the refusing runner changed the database");
      } finally { db.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  code = run.finish();
} catch (error) {
  console.log(`FAIL  the run stopped: ${(error as Error).message}`);
  code = 1;
} finally {
  for (const page of opened) await page.context.close().catch(() => {});
  await (browser as Browser).close().catch(() => {});
  office.stop();
  rmSync(holdDir, { recursive: true, force: true });
}
process.exit(code);
