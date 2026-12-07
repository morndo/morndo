// The hub's half of an API key sent from the Mac (ADR-0052 decisions 1 and 9). Two owner commands, each behind a
// passkey verified within five minutes: one reads a node's key-transport public key and fingerprint, and one carries
// a sealed transfer to that node and returns the node's answer. The hub serves the sheet's rules from the catalog.
// After a transfer, the store, the audit, the logs and the stored result keep the outcome and the last four, and
// hold none of the transfer bytes or the key text. A refusal comes back in the node's words. A transfer that does
// not arrive is said so in plain words and is not sent again.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { CONNECTION_NAME, OWNER_ID, SIGNIN_FRESH_MS } from "@morndo/domain";
import { parseKeyPoolCatalog, parseVendorCatalog } from "@morndo/protocol";
import { log } from "../src/adapters/log.ts";
import { signinFleet } from "../src/adapters/fleet-adapters.ts";
import { CommandStore } from "../src/application/command-store.ts";
import { SignInService } from "../src/application/signin-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { expectApiError, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { localNode, memoryBackend, refusal, type FleetCall, type Reply } from "./helpers/fake-fleet.ts";
import { fleetRig, type FleetRig } from "./helpers/hub-mode.ts";
import { makeFixtureMember } from "./helpers/people.ts";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const NODE = "sample-node";
const PUBLIC_KEY = Buffer.from("public-sample-key").toString("base64");
const FINGERPRINT = "01234567 89abcdef 01234567 89abcdef 01234567";
const KEY_TEXT = "sample-key-text-marker";
const LAST_FOUR = KEY_TEXT.slice(-4);
// The ciphertext is the sealed bytes. The key text is only inside them, so a hub that keeps the request, or opens it,
// leaves one of these behind. The id travels in the clear (`kt-` and up to 64 unreserved characters) so the fleet can
// bind its approval; the hub forwards it and does not open the seal.
const SEALED = Buffer.from(`sealed-sample-transfer:${KEY_TEXT}`).toString("base64");
const MARKERS = [KEY_TEXT, SEALED, "sealed-sample-transfer"];
const OWNER_ONLY = "Only the owner can add an API key.";
const FRESH = "This command needs a fresh passkey.";
const LOST = "This transfer did not reach the node, so it was not sent again.";
const REFUSAL = `This Mac is not trusted on this machine. Compare its fingerprint, then run morndo-node keys trust-mac ${FINGERPRINT}`;
const b64 = (text: string) => Buffer.from(text).toString("base64");
const TRANSFER_BODY = {
  id: "kt-sample",
  enc: b64("sample-enc"),
  ciphertext: SEALED,
  context: b64("sample-context"),
  mldsaPublic: b64("sample-mldsa-public"),
  p256Public: b64("sample-p256-public"),
  mldsaSignature: b64("sample-mldsa-signature"),
  p256Signature: b64("sample-p256-signature"),
};
const INTRO = {
  mldsaPublic: b64("sample-mldsa-public"), p256Public: b64("sample-p256-public"),
  mldsaSignature: b64("sample-mldsa-signature"), p256Signature: b64("sample-p256-signature"),
};
const TRANSPORT = { type: "account.apiKey.transport", node: NODE, ...INTRO };
const TRANSFER = { type: "account.apiKey.transfer", node: NODE, transfer: TRANSFER_BODY };
const ENVELOPE = { ok: true, events: [], receipt: null, laneId: null, message: null };

if (LAST_FOUR !== "rker" || SEALED.includes(KEY_TEXT) || SEALED.includes("sealed-sample-transfer")) {
  throw new Error("the sample transfer no longer hides the key text");
}

type Started = {
  hub: InProcessHub;
  cookie: string;
  now: () => number;
  advance: (ms: number) => void;
  calls: () => FleetCall[];
  intercept: (op: string, answer: Reply) => void;
  logs: () => string;
};
type Http = { status: number; body: unknown };

let hub: InProcessHub | undefined;
let rig: FleetRig | undefined;
let logs: { read(): string; restore(): void } = { read: () => "", restore() {} };

afterEach(async () => {
  logs.restore();
  logs = { read: () => "", restore() {} };
  await hub?.close();
  hub = undefined;
  await rig?.close();
  rig = undefined;
});

function spyLogs(): { read(): string; restore(): void } {
  const lines: string[] = [];
  const prior = { debug: log.debug, info: log.info, warn: log.warn, error: log.error };
  let restored = false;
  const levels = ["debug", "info", "warn", "error"] as const;
  for (const level of levels) {
    log[level] = (message, error) => {
      lines.push(`${message}${error === undefined ? "" : ` ${error instanceof Error ? error.stack ?? error.message : inspect(error, { depth: 6 })}`}`);
      prior[level](message, error);
    };
  }
  return {
    read: () => lines.join("\n"),
    restore() {
      if (restored) return;
      restored = true;
      for (const level of levels) log[level] = prior[level];
    },
  };
}

// The hub's logger, and anything else written while the transfer is in flight.
function captureOutput(): { text(): string; stop(): void } {
  const chunks: string[] = [];
  const saved = {
    log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug,
    out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr),
  };
  const take = (...args: unknown[]) => { chunks.push(args.map(part => String(part)).join(" ")); };
  console.log = take;
  console.info = take;
  console.warn = take;
  console.error = take;
  console.debug = take;
  const wrap = (write: typeof saved.out) => ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1"));
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stdout.write = wrap(saved.out);
  process.stderr.write = wrap(saved.err);
  return {
    text: () => chunks.join("\n"),
    stop() {
      console.log = saved.log;
      console.info = saved.info;
      console.warn = saved.warn;
      console.error = saved.error;
      console.debug = saved.debug;
      process.stdout.write = saved.out as typeof process.stdout.write;
      process.stderr.write = saved.err as typeof process.stderr.write;
    },
  };
}

async function start(watchAccounts = false): Promise<Started> {
  let now = NOW;
  const opened = await fleetRig([localNode(NODE, "b1c2d3e4", memoryBackend({}))]);
  rig = opened;
  const fleet = opened.fleet;
  fleet.intercept("keys.transport", async () => ({ ok: true, result: { publicKey: PUBLIC_KEY, fingerprint: FINGERPRINT, macTrusted: false } }));
  fleet.intercept("keys.accept", async () => ({ ok: true, result: { lastFour: LAST_FOUR } }));
  logs = spyLogs();
  const signin = watchAccounts
    ? new SignInService({ fleet: signinFleet(opened.client, () => "unused"), now: () => now, audit: () => {} })
    : null;
  hub = await startInProcessHub({ now: () => now, officeName: "Sample Annex", fleetSocket: fleet.socketPath, ...(signin ? { signin } : {}) });
  const cookie = await signedCookie(hub);
  return {
    hub, cookie,
    now: () => now,
    advance: (ms: number) => { now += ms; },
    calls: () => fleet.calls.filter(call => call.op === "keys.transport" || call.op === "keys.accept"),
    intercept: (op, answer) => { fleet.intercept(op, async () => answer); },
    logs: () => logs.read(),
  };
}

const post = (h: InProcessHub, cookie: string, body: unknown, key: string) =>
  readCockpit(h, "/api/cockpit/actions", cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });

const asked = (call: FleetCall) => ({ op: call.op, node: call.node, args: call.args });

function expectRefusal(reply: Http, status: number, code: string, detail: string) {
  expect(reply.status, JSON.stringify(reply.body)).toBe(status);
  expectApiError(status, reply.body);
  expect(reply.body).toMatchObject({ code, detail });
}

// Which providers can be added, the pool-name rule and the cap's bounds (ADR-0045 §3, ADR-0037). A provider can be
// added when Morndo keeps its API keys itself and its terms revision is known. A pool's terms line is the one the
// sheet shows; every other provider uses its catalog summary. The revision is the pool's, or the vendor's when the
// provider has no pool. The cap is a positive finite amount.
function sheetRules() {
  const dir = join(import.meta.dirname, "../../../packages/protocol/catalog");
  const vendors = parseVendorCatalog(JSON.parse(readFileSync(join(dir, "vendors.json"), "utf8")));
  const pools = parseKeyPoolCatalog(JSON.parse(readFileSync(join(dir, "key-pools.json"), "utf8")));
  if (!vendors || !pools) throw new Error("the provider catalog could not be read");
  const byVendor = new Map(pools.map(pool => [pool.vendor, pool]));
  const providers = vendors
    .filter(vendor => vendor.custody === "morndo" && vendor.kinds.includes("api-key") && vendor.terms.revision !== "unknown")
    .map(vendor => {
      const pool = byVendor.get(vendor.id);
      return {
        id: vendor.id,
        label: vendor.label,
        pool: pool !== undefined,
        terms: pool?.termsLine ?? vendor.terms.summary,
        termsRevision: pool?.termsRevision ?? vendor.terms.revision,
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { providers, poolName: CONNECTION_NAME.source, cap: { greaterThan: 0, finite: true } };
}

function kept(store: InProcessHub): string {
  store.store.db.pragma("wal_checkpoint(FULL)");
  const names = store.store.db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).all() as { name: string }[];
  const tables = names.map(({ name }) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return { name, rows: [] };
    return { name, rows: store.store.db.prepare(`SELECT * FROM "${name}"`).all() };
  });
  const file = readFileSync(join(store.dir, "morndo.db"));
  return JSON.stringify(tables, (_key, value: unknown) => Buffer.isBuffer(value) ? value.toString("latin1") : value) + file.toString("latin1");
}

function absent(surface: string, text: string) {
  for (const marker of MARKERS) expect(text, `${surface} holds transfer bytes or key text`).not.toContain(marker);
}

describe("a sealed API key through the cockpit", () => {
  it("the owner reads a node's key-transport key and fingerprint", async () => {
    const s = await start();
    const reply = await post(s.hub, s.cookie, TRANSPORT, "sample-transport");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body).toEqual({ ...ENVELOPE, apiKey: { node: NODE, publicKey: PUBLIC_KEY, fingerprint: FINGERPRINT, macTrusted: false } });
    expect(s.calls().map(asked)).toEqual([{ op: "keys.transport", node: NODE, args: INTRO }]);
  });

  it("the owner's sealed transfer reaches the node and the answer comes back with the last four", async () => {
    const s = await start();
    const reply = await post(s.hub, s.cookie, TRANSFER, "sample-transfer");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body).toEqual({ ...ENVELOPE, apiKey: { node: NODE, outcome: "accepted", lastFour: LAST_FOUR } });
    expect(s.calls().map(asked)).toEqual([{ op: "keys.accept", node: NODE, args: TRANSFER_BODY }]);
  });

  it("a member, or the owner without a fresh passkey, can do neither", async () => {
    const s = await start();
    // Five minutes plus a millisecond is still inside the cockpit's one-hour step-up, so the sign-in's fresh-passkey
    // rule is what refuses the owner. The member's passkey is verified at the later clock.
    s.advance(SIGNIN_FRESH_MS + 1);
    const member = await makeFixtureMember(s.hub, "active");
    expectRefusal(await post(s.hub, member.cookie, TRANSPORT, "sample-member-transport"), 403, "forbidden", OWNER_ONLY);
    expectRefusal(await post(s.hub, member.cookie, TRANSFER, "sample-member-transfer"), 403, "forbidden", OWNER_ONLY);
    expectRefusal(await post(s.hub, s.cookie, TRANSPORT, "sample-stale-transport"), 403, "step_up_required", FRESH);
    expectRefusal(await post(s.hub, s.cookie, TRANSFER, "sample-stale-transfer"), 403, "step_up_required", FRESH);
    expect(s.calls()).toEqual([]);
  });

  it("after a transfer, the hub's store, audit, logs and stored results hold no transfer bytes and no key text", async () => {
    const s = await start();
    const sent = JSON.stringify(TRANSFER);
    expect(sent).toContain(SEALED);
    expect(sent).not.toContain(KEY_TEXT);
    expect(sent).not.toContain("sealed-sample-transfer");
    const output = captureOutput();
    let reply: Http;
    try {
      reply = await post(s.hub, s.cookie, TRANSFER, "sample-kept");
    } finally {
      output.stop();
    }
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const answer = { ...ENVELOPE, apiKey: { node: NODE, outcome: "accepted", lastFour: LAST_FOUR } };
    expect(reply.body).toEqual(answer);
    // CommandStore opens the sealed columns. The stored apiKey is the node, the outcome and the last four.
    const row = new CommandStore(s.hub.store).get(OWNER_ID, "sample-kept", s.now());
    expect(row).toMatchObject({ state: "done", status: 200, unreadable: false });
    expect(row?.answer).toEqual(answer);
    const audit = JSON.stringify(s.hub.store.db.prepare("SELECT * FROM audit").all(), (_key, value: unknown) =>
      Buffer.isBuffer(value) ? value.toString("latin1") : value);
    absent("response", JSON.stringify(reply.body));
    absent("stored result", JSON.stringify(row));
    absent("audit", audit);
    absent("store", kept(s.hub));
    absent("logs", `${s.logs()}\n${output.text()}`);
  });

  it("the hub serves the providers, the pool-name rule, the cap bounds and each provider's terms line", async () => {
    const s = await start();
    const rules = sheetRules();
    const reply = await readCockpit(s.hub, "/api/cockpit/api-keys", s.cookie);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body).toEqual(rules);
  });

  // A cloud agent's key is one the engine layer keeps. A node would store it, and no lane could start with it.
  it("a provider whose keys Morndo does not keep is not offered", async () => {
    const s = await start();
    const { body } = await readCockpit(s.hub, "/api/cockpit/api-keys", s.cookie);
    expect((body as { providers: { id: string }[] }).providers.map(provider => provider.id)).toEqual([
      "anthropic", "deepseek", "mistral", "moonshot", "openai", "openrouter", "zai",
    ]);
  });

  // The Mac waits 30 s for the hub. A node starts a program to store the key, and a busy one starts it slowly.
  it("a node has 20 seconds to store a key and the usual 5 to answer with its own", async () => {
    const s = await start();
    await post(s.hub, s.cookie, TRANSPORT, "sample-transport");
    await post(s.hub, s.cookie, TRANSFER, "sample-transfer");
    expect(s.calls().map(call => [call.op, call.timeoutMs])).toEqual([["keys.transport", 5000], ["keys.accept", 20_000]]);
  });

  it("a transfer the node refuses comes back with the node's own words, and a lost one is not resent", async () => {
    const s = await start();
    s.intercept("keys.accept", refusal("rejected", REFUSAL));
    const refused = await post(s.hub, s.cookie, TRANSFER, "sample-refused");
    expectRefusal(refused, 409, "conflict", REFUSAL);
    const accepts = () => s.calls().filter(call => call.op === "keys.accept");
    expect(accepts()).toHaveLength(1);

    // The fleet says this effect did not run. The same bytes are still not sent again.
    s.intercept("keys.accept", { ok: false, error: { code: "timeout", executed: "no", message: "timed out" } });
    const lost = await post(s.hub, s.cookie, TRANSFER, "sample-lost");
    expectRefusal(lost, 409, "conflict", LOST);
    expect(JSON.stringify(lost.body)).not.toContain("timed out");
    const again = await post(s.hub, s.cookie, TRANSFER, "sample-lost");
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body).toMatchObject({ code: "conflict", detail: LOST });
    expect(accepts()).toHaveLength(2);
  });

  it("a transfer the fleet answered maybe, or as uncertain, says the key may already be stored", async () => {
    const s = await start();
    const maybeWords = "The node may have stored this key, but its answer was lost. Check the node's accounts before sending it again.";
    s.intercept("keys.accept", { ok: false, error: { code: "timeout", executed: "maybe", message: "lost" } });
    const maybe = await post(s.hub, s.cookie, TRANSFER, "sample-maybe");
    expectRefusal(maybe, 409, "conflict", maybeWords);
    s.intercept("keys.accept", { ok: false, error: { code: "uncertain", executed: "no", message: "lost" } });
    const uncertain = await post(s.hub, s.cookie, TRANSFER, "sample-uncertain");
    expectRefusal(uncertain, 409, "conflict", maybeWords);
  });

  it("an accepted transfer is on the accounts page when the sheet closes", async () => {
    const s = await start(true);
    s.intercept("signin.accounts", {
      ok: true,
      result: {
        accounts: [{
          name: "openai-1111", signedIn: "ok", retired: false, plan: null, email: null,
          kind: "apiKey", provider: "OpenAI", hint: "1111",
        }],
      },
    });
    const reply = await post(s.hub, s.cookie, TRANSFER, "sample-accounts");
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const accountCalls = rig?.fleet.calls.filter(call => call.op === "signin.accounts") ?? [];
    expect(accountCalls).toEqual([expect.objectContaining({ op: "signin.accounts", node: NODE, args: { runtime: "apiKey" } })]);
    const page = await readCockpit(s.hub, "/api/cockpit/accounts", s.cookie);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body).toMatchObject({
      accounts: [expect.objectContaining({ kind: "apiKey", node: NODE, provider: "OpenAI", name: "openai-1111", hint: "1111" })],
    });
  });
});
