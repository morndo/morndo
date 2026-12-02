// The update drill's doors (drill.ts), tested without a machine: the software passkey against the passkey library the hub
// itself runs on (so the registration and the sign-ins the drill sends are ones the hub's own verification accepts), the
// request helper against a local server, and the small readings the scenario's checks rest on.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { afterEach, describe, expect, it } from "vitest";
import { validate } from "@morndo/cockpit-api";
import {
  SoftPasskey, commentCommand, commentsShow, sealedCountSql, topicBody, topicIdOf, cookieOf, filesHolding, healthOf, heldReadVerdict, heldWriteVerdict, hubCall, keyringVerdict, modeOf, pairDevice, pairSecretOf, signIn,
  tokenIdOf, tokenSecretOf, type Reply,
} from "./drill.ts";

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.close();
});
const dir = () => { const d = mkdtempSync(join(tmpdir(), "morndo-e2e-drill-")); dirs.push(d); return d; };

const ORIGIN = "http://localhost:8790";
const registrationOptions = () => generateRegistrationOptions({
  rpName: "Morndo", rpID: "localhost", userName: "principal", userDisplayName: "Morndo principal (phone)", userID: new TextEncoder().encode("morndo-principal"),
  attestationType: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" },
});

describe("SoftPasskey", () => {
  it("makes a registration the hub's own verification accepts, with user verification", async () => {
    const key = new SoftPasskey();
    const options = await registrationOptions();
    const verified = await verifyRegistrationResponse({
      response: key.register(options), expectedChallenge: options.challenge, expectedOrigin: ORIGIN, expectedRPID: "localhost", requireUserVerification: true,
    });
    expect(verified.verified).toBe(true);
    expect(verified.registrationInfo?.userVerified).toBe(true);
    expect(verified.registrationInfo?.credential.id).toBe(key.credentialId.toString("base64url"));
  });

  it("signs in against the credential it registered, and the counter goes up each time", async () => {
    const key = new SoftPasskey();
    const options = await registrationOptions();
    const registered = await verifyRegistrationResponse({
      response: key.register(options), expectedChallenge: options.challenge, expectedOrigin: ORIGIN, expectedRPID: "localhost", requireUserVerification: true,
    });
    const credential = registered.registrationInfo!.credential;
    let counter = credential.counter;
    for (let i = 1; i <= 3; i++) {
      const asked = await generateAuthenticationOptions({ rpID: "localhost", userVerification: "required" });
      const done = await verifyAuthenticationResponse({
        response: key.assert(asked), expectedChallenge: asked.challenge, expectedOrigin: ORIGIN, expectedRPID: "localhost", requireUserVerification: true,
        credential: { id: credential.id, publicKey: credential.publicKey, counter, transports: credential.transports ?? [] },
      });
      expect(done.verified).toBe(true);
      expect(done.authenticationInfo.userVerified).toBe(true);
      expect(done.authenticationInfo.newCounter).toBe(i);
      counter = done.authenticationInfo.newCounter;
    }
    expect(key.counter).toBe(3);
  });

  it("is refused for another origin and for another key's credential, so the check is not vacuous", async () => {
    const key = new SoftPasskey();
    const other = new SoftPasskey();
    const options = await registrationOptions();
    await expect(verifyRegistrationResponse({
      response: key.register(options), expectedChallenge: options.challenge, expectedOrigin: "http://localhost:9999", expectedRPID: "localhost", requireUserVerification: true,
    })).rejects.toThrow();
    const registered = await verifyRegistrationResponse({
      response: key.register(options), expectedChallenge: options.challenge, expectedOrigin: ORIGIN, expectedRPID: "localhost", requireUserVerification: true,
    });
    const credential = registered.registrationInfo!.credential;
    const asked = await generateAuthenticationOptions({ rpID: "localhost", userVerification: "required" });
    await expect(verifyAuthenticationResponse({
      response: { ...other.assert(asked), id: key.credentialId.toString("base64url") }, expectedChallenge: asked.challenge, expectedOrigin: ORIGIN, expectedRPID: "localhost",
      requireUserVerification: true, credential: { id: credential.id, publicKey: credential.publicKey, counter: 0, transports: [] },
    })).rejects.toThrow();
  });
});

describe("hubCall, pairDevice and signIn against a local server", () => {
  // A stand-in hub: records every request, answers the pairing and sign-in routes the way the hub's JSON does.
  const standIn = async (): Promise<{ port: number; seen: { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string }[] }> => {
    const seen: { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
    const server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(parts).toString() });
        const answer = (status: number, body: unknown, extra: Record<string, string> = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...extra }); res.end(JSON.stringify(body)); };
        if (req.url === "/api/pair/options" || req.url === "/api/login/options") return answer(200, { flowId: "flow-1", options: { challenge: "Y2hhbGxlbmdl" } });
        if (req.url === "/api/pair/verify" || req.url === "/api/login/verify") {
          return answer(200, { endpoint: { id: "e1", name: "phone" } }, { "Set-Cookie": "__Host-morndo=abc123; Path=/; Secure; HttpOnly" });
        }
        if (req.url === "/refused") return answer(400, { error: "unknown_token" });
        return answer(404, { error: "no such route" });
      });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as AddressInfo).port, seen };
  };

  it("sends the origin, the cookie, the bearer and a JSON body, and reads the answer's headers and JSON", async () => {
    const hub = await standIn();
    const r = await hubCall({ path: "/refused", port: hub.port, cookie: "__Host-morndo=abc", bearer: "tok", body: { a: 1 } });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ error: "unknown_token" });
    const sent = hub.seen[0]!;
    expect(sent.method).toBe("POST");
    expect(sent.headers.origin).toBe("http://localhost:8790");
    expect(sent.headers.cookie).toBe("__Host-morndo=abc");
    expect(sent.headers.authorization).toBe("Bearer tok");
    expect(sent.body).toBe('{"a":1}');
    expect((await hubCall({ path: "/x", port: hub.port })).status).toBe(404);
    expect(hub.seen[1]!.method).toBe("GET");
  });

  it("answers status 0 with the reason when nothing listens", async () => {
    const r = await hubCall({ path: "/", port: 1, timeoutMs: 2000 });
    expect(r.status).toBe(0);
    expect(r.text.length).toBeGreaterThan(0);
  });

  it("pairs with the console secret and signs in again, each through its two routes", async () => {
    const hub = await standIn();
    const key = new SoftPasskey();
    const paired = await pairDevice(key, "secret-1", "the phone", { port: hub.port });
    expect(paired).toEqual({ ok: true, value: { cookie: "__Host-morndo=abc123", endpoint: { id: "e1", name: "phone" } } });
    expect(JSON.parse(hub.seen[0]!.body)).toEqual({ token: "secret-1", name: "the phone" });
    const verify = JSON.parse(hub.seen[1]!.body) as { flowId: string; response: { id: string; response: { attestationObject: string } } };
    expect(verify.flowId).toBe("flow-1");
    expect(verify.response.id).toBe(key.credentialId.toString("base64url"));
    const again = await signIn(key, { port: hub.port });
    expect(again.ok).toBe(true);
    expect((JSON.parse(hub.seen[3]!.body) as { response: { response: { signature: string } } }).response.response.signature.length).toBeGreaterThan(40);
  });

  it("says what the hub answered when a ceremony is refused", async () => {
    const server = createServer((_req, res) => { res.writeHead(400, { "Content-Type": "application/json" }); res.end('{"error":"unknown_token"}'); });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const paired = await pairDevice(new SoftPasskey(), "wrong", "phone", { port });
    expect(paired.ok).toBe(false);
    if (!paired.ok) expect(paired.why).toContain("pair/options answered 400");
    const login = await signIn(new SoftPasskey(), { port });
    expect(login.ok).toBe(false);
  });
});

describe("the readings", () => {
  it("takes the pairing secret from `morndo pair`'s link, however the QR text around it looks", () => {
    const out = "██ ▄▄ ██\n██ ▀▀ ██\nScan with the phone's camera, or open:\nhttp://localhost:8790/pair#t=Abc_123-xyz&f=aa:bb\nValid until 12:00, for one device.";
    expect(pairSecretOf(out)).toBe("Abc_123-xyz");
    expect(pairSecretOf("no link here")).toBeNull();
  });

  it("takes an agent token's secret from its first line and its id from the second", () => {
    const out = "s3cretTokenValue_0123456789abcd\nToken 0b9a1c52-3d4e-4f60-8a71-92b3c4d5e6f7 (the seed manager, manager). Shown once: put it in MORNDO_AGENT_TOKEN.\n";
    expect(tokenSecretOf(out)).toBe("s3cretTokenValue_0123456789abcd");
    expect(tokenIdOf(out)).toBe("0b9a1c52-3d4e-4f60-8a71-92b3c4d5e6f7");
    expect(tokenSecretOf("usage: morndo agent-token new <name>\n")).toBeNull();
    expect(tokenIdOf("")).toBeNull();
  });

  it("turns a Set-Cookie into the Cookie it is sent back as", () => {
    expect(cookieOf("__Host-morndo=abc123; Path=/; Secure; HttpOnly; SameSite=Strict")).toBe("__Host-morndo=abc123");
    expect(cookieOf(undefined)).toBeNull();
    expect(cookieOf("__Host-morndo=; Path=/; Max-Age=0")).toBeNull();
  });

  const reply = (status: number, json: unknown, headers: Record<string, string> = {}): Reply => ({ status, headers, text: JSON.stringify(json), json });

  it("judges a held write: 503, the unavailable code, Retry-After 1, all three", () => {
    expect(heldWriteVerdict(reply(503, { code: "unavailable", status: 503 }, { "retry-after": "1" })).ok).toBe(true);
    expect(heldWriteVerdict(reply(503, { code: "unavailable" })).ok).toBe(false);
    expect(heldWriteVerdict(reply(503, { error: "updating" }, { "retry-after": "1" })).ok).toBe(false);
    expect(heldWriteVerdict(reply(200, { code: "unavailable" }, { "retry-after": "1" })).ok).toBe(false);
    expect(heldWriteVerdict(reply(401, { code: "unauthorized" })).detail).toContain("HTTP 401");
  });

  it("judges a read while held: 200 with a body", () => {
    expect(heldReadVerdict(reply(200, { me: {} })).ok).toBe(true);
    expect(heldReadVerdict(reply(503, { code: "unavailable" })).ok).toBe(false);
    expect(heldReadVerdict({ status: 200, headers: {}, text: "<html>", json: null }).ok).toBe(false);
  });

  it("reads the health document's version, schema and hold, and nothing from a ready-only answer", () => {
    expect(healthOf(reply(200, { version: "0.0.10", schema: 29, ready: true, held: true }))).toEqual({ version: "0.0.10", schema: 29, held: true });
    expect(healthOf(reply(200, { ready: true }))).toEqual({ version: null, schema: null, held: null });
    expect(healthOf(reply(503, {}))).toBeNull();
  });

  it("finds a text in a file's bytes, names each file, and counts a missing file as not holding it", () => {
    const d = dir();
    writeFileSync(join(d, "a.db"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("xx SEAL-MARKER-test yy"), Buffer.from([255])]));
    writeFileSync(join(d, "a.db-wal"), Buffer.from("s1.k0123.nonce.ciphertext"));
    const answer = filesHolding([join(d, "a.db"), join(d, "a.db-wal"), join(d, "a.db-shm")], "SEAL-MARKER-test");
    expect(answer.map(a => a.found)).toEqual([true, false, false]);
    expect(answer[2]!.bytes).toBe(0);
    expect(filesHolding([join(d, "a.db-wal")], "SEAL-MARKER-test")[0]!.found).toBe(false);
  });

  it("reads a file's mode, and judges the keyring: 0600 in a 0700 folder, with a current key it holds", () => {
    const d = dir();
    const folder = join(d, "morndo");
    mkdirSync(folder, { mode: 0o700 });
    const path = join(folder, "record-keys.json");
    writeFileSync(path, JSON.stringify({ current: "k1", keys: { k1: "AAAA" } }));
    chmodSync(path, 0o600);
    chmodSync(folder, 0o700);
    expect(modeOf(path)).toBe("0600");
    expect(modeOf(join(d, "nothing"))).toBeNull();
    expect(keyringVerdict(path, folder).ok).toBe(true);
    chmodSync(path, 0o644);
    expect(keyringVerdict(path, folder)).toMatchObject({ ok: false });
    expect(keyringVerdict(path, folder).detail).toContain("mode 0644");
    chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify({ current: "k2", keys: { k1: "AAAA" } }));
    chmodSync(path, 0o600);
    expect(keyringVerdict(path, folder).ok).toBe(false);
    expect(keyringVerdict(join(d, "none.json"), folder).detail).toContain("mode missing");
  });
});

describe("the sealing doors", () => {
  const reply = (status: number, json: unknown, text?: string): Reply => ({ status, headers: {}, text: text ?? JSON.stringify(json), json });

  it("builds a comment command the cockpit contract accepts, and one it refuses when the text is empty", () => {
    expect(validate("Command", commentCommand("A note with SEAL-MARKER-test")).ok).toBe(true);
    expect(validate("Command", commentCommand("")).ok).toBe(false);
  });

  it("sends the comment's Idempotency-Key and the cookie through hubCall", async () => {
    const seen: { key: string | string[] | undefined; cookie: string | string[] | undefined; body: string }[] = [];
    const server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => { seen.push({ key: req.headers["idempotency-key"], cookie: req.headers.cookie, body: Buffer.concat(parts).toString() }); res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await hubCall({ path: "/api/cockpit/actions", port, cookie: "__Host-morndo=x", headers: { "Idempotency-Key": "k-1" }, body: commentCommand("hi") });
    expect(seen[0]).toMatchObject({ key: "k-1", cookie: "__Host-morndo=x" });
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ type: "comment.create", page: { kind: "manager" } });
  });

  it("builds the topic body the hub's topicPatch takes (name, intro, module) and reads the id it answers", () => {
    expect(topicBody("Drill topic", "an intro")).toEqual({ name: "Drill topic", intro: "an intro", module: "dev" });
    expect(topicIdOf(reply(201, { id: "drill-topic" }))).toBe("drill-topic");
    expect(topicIdOf(reply(200, { id: "drill-topic" }))).toBeNull();
    expect(topicIdOf(reply(201, { id: "Not A Slug" }))).toBeNull();
    expect(topicIdOf(reply(400, { error: "x" }))).toBeNull();
  });

  it("counts sealed and plain rows with SQL sqlite accepts", () => {
    const tables = [["cockpit_comments", "body"], ["topics", "intro"]] as const;
    const sql = (sealed: boolean) => `SELECT ${sealedCountSql(tables, sealed)}`;
    expect(sql(true)).toBe("SELECT (SELECT count(*) FROM cockpit_comments WHERE body IS NOT NULL AND body LIKE 's1.%') + (SELECT count(*) FROM topics WHERE intro IS NOT NULL AND intro LIKE 's1.%')");
    expect(sql(false)).toContain("intro NOT LIKE 's1.%'");
  });

  it("finds a text in a comments view only when the view answered 200", () => {
    expect(commentsShow(reply(200, {}, '{"items":[{"messages":[{"text":"x SEAL-MARKER-test"}]}]}'), "SEAL-MARKER-test")).toBe(true);
    expect(commentsShow(reply(200, {}, '{"items":[]}'), "SEAL-MARKER-test")).toBe(false);
    expect(commentsShow(reply(401, {}, "SEAL-MARKER-test"), "SEAL-MARKER-test")).toBe(false);
  });
});
