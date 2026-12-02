// The stand-in's opt-in auth mode (`--auth`, or `start(..., { auth: true })`), for the Mac app's sign-in UI tests. Off by
// default, and then nothing here runs. In auth mode it plays the hub's side of the app's sign-in:
//   GET  /api/cockpit/identity?nonce=<16-64 bytes, base64url>                          -> HubIdentityProof of a test identity
//                                                                                      key made at start, its statement
//                                                                                      {origin, version 0, keys: []}
//   POST /api/cockpit/auth/sheet {codeChallenge, codeChallengeMethod: S256, state, deviceName[, installId]}, no Origin
//                                                                                   -> AppSheet {url: <origin>/pair/app?flow}
//   GET  /pair/app?flow=<id>, and nothing else                                       -> 302 morndo://auth?code=<test code>&state
//                                                                                      (the registered state), once
//   POST /api/cockpit/auth/token {code, codeVerifier, deviceName[, installId]}      -> AppToken, the verifier checked, spent once
//   POST /api/cockpit/auth/step-up {state} (bearer)                                -> AppStepUp {url: <origin>/step-up/app?...}
//   GET  /step-up/app?flow&state                                                    -> 302 morndo://step-up?state, the session stepped up
//   POST /api/cockpit/auth/sign-out (bearer)                                        -> AppSignOut {ok: true}, its sockets closed 4401
//   POST /api/cockpit/auth/link {deviceName[, installId]}                           -> AppLink {linkId, secret, code, url, expiresAt}
//   POST /api/cockpit/auth/link/{id}/collect {secret}                               -> AppLinkState: waiting, then approved with an
//                                                                                      AppToken and the identity the approver
//                                                                                      vouched for, once, then collected.
//                                                                                      The token activates on first use.
//   POST /api/cockpit/auth/link/{id}/cancel {secret}                                -> AppLinkState: cancelled
// Every other /api/cockpit/* request, and both sockets, need the bearer of a live session (401 unauthorized). The test
// controls, on this loopback stand-in only:
//   POST /__auth/revoke             every live session ends: 401 from then on, its sockets closed 4401
//   POST /__auth/step-up-next       the next command answers 403 step_up_required until the step-up page is visited
//   POST /__auth/link-approve {k}   the newest link sign-in is approved, as the person's other device would: it vouches for
//                                   this stand-in's identity with an HMAC under k, the key the Mac put in its QR's fragment
//   POST /__auth/identity-change    the stand-in proves another identity key from then on, as a different hub would
//   GET  /__auth/log                what happened, for a test to check (never a token), with bearerRequests: every
//                                   request and upgrade that carried a bearer, valid or not
// The pages are not the hub's: there is no passkey. The pair page hands the known test code straight back, as the hub's
// page does after the person's passkey; the sheet (or the app's debug hook) catches the morndo:// redirect.
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  validate, type AppLinkCollect, type AppLinkRequest, type AppSheetRequest, type AppStepUpRequest, type AppTokenRequest, type HubIdentityProof,
} from "@morndo/cockpit-api";
import type { WebSocket } from "ws";
import { BASE, Problem } from "./protocol.ts";

/** The one code the pair page hands out. */
export const TEST_CODE = "standin-test-code";

type Session = { token: string; endpointId: string; ended: boolean; stepUpNeeded: boolean; sockets: Set<WebSocket>; installId: string | null; pendingUntil: number | null };
type Respond = (res: ServerResponse, status: number, definition: string, body: unknown) => void;
type ReadJson = (req: IncomingMessage) => Promise<unknown>;

export type AuthLog = {
  pairs: Array<{ device: string; install: string | null }>;
  exchanges: number;
  stepUps: number;
  signOuts: number;
  commands: Array<{ key: string | null; status: number }>;
  bearerRequests: number;
};

/** A test identity key, made in memory: never the hub's, never on disk. */
type Identity = { key: KeyObject; publicKey: Buffer; fingerprint: string };

function newIdentity(): Identity {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  return { key: privateKey, publicKey: raw, fingerprint: createHash("sha256").update(raw).digest("hex") };
}

/** What a Mac registered for its sheet: the pair page reads only the flow. */
type Sheet = { challenge: string; state: string; device: string; install: string | null; expires: number };
const SHEET_TTL_MS = 5 * 60_000;

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

type Link = {
  id: string; secret: string; state: "waiting" | "approved" | "collected" | "cancelled"; deviceName: string; installId: string | null;
  collectedToken: string | null;
  /** What the approver vouched for: the fingerprint it pinned and the HMAC of it under the QR's key. */
  vouched: { fingerprint: string; proof: string } | null;
};

export class StandinAuth {
  private readonly links = new Map<string, Link>();
  private newestLink: string | null = null;
  /** The challenge the latest pair page bound the test code to, until an exchange spends it. */
  private pending: { challenge: string; installId: string | null; spent: boolean } | null = null;
  private readonly sessions = new Map<string, Session>();
  private readonly flows = new Map<string, { token: string; state: string }>();
  private readonly sheets = new Map<string, Sheet>();
  private identity = newIdentity();
  private readonly log: AuthLog = { pairs: [], exchanges: 0, stepUps: 0, signOuts: 0, commands: [], bearerRequests: 0 };
  private readonly origin: () => string;
  private readonly respond: Respond;
  private readonly readJson: ReadJson;

  // Node runs the stand-in by stripping types, so no parameter properties.
  constructor(origin: () => string, respond: Respond, readJson: ReadJson) {
    this.origin = origin;
    this.respond = respond;
    this.readJson = readJson;
  }

  /** Serves the auth mode's own routes. False: not one of them, the caller goes on (after `require` for the cockpit). */
  async serve(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const method = req.method ?? "GET";
    const route = `${method} ${url.pathname}`;
    switch (route) {
      case `GET ${BASE}/identity`: this.prove(req, res, url.searchParams); return true;
      case `POST ${BASE}/auth/sheet`: await this.registerSheet(req, res); return true;
      case "GET /pair/app": this.pairPage(res, url.searchParams); return true;
      case "GET /step-up/app": this.stepUpPage(res, url.searchParams); return true;
      case `POST ${BASE}/auth/token`: await this.exchange(req, res); return true;
      case `POST ${BASE}/auth/step-up`: await this.startStepUp(req, res); return true;
      case `POST ${BASE}/auth/sign-out`: this.signOut(req, res); return true;
      case "POST /__auth/revoke":
        for (const session of this.sessions.values()) this.end(session);
        this.json(res, 200, {});
        return true;
      case "POST /__auth/step-up-next":
        for (const session of this.sessions.values()) session.stepUpNeeded = true;
        this.json(res, 200, {});
        return true;
      case `POST ${BASE}/auth/link`: await this.startLink(req, res); return true;
      case "POST /__auth/link-approve": await this.approveLink(req, res); return true;
      case "POST /__auth/identity-change":
        req.resume();
        this.identity = newIdentity();
        this.json(res, 200, {});
        return true;
      case "GET /__auth/log": this.json(res, 200, this.log); return true;
      default: break;
    }
    const link = method === "POST" ? /^\/api\/cockpit\/auth\/link\/([^/]+)\/(collect|cancel)$/.exec(url.pathname) : null;
    if (link) {
      await this.answerLink(req, res, link[1] ?? "", link[2] === "cancel");
      return true;
    }
    return false;
  }

  /** Counts a request or an upgrade that carries a bearer, valid or not: a test checks that none went out. */
  note(req: IncomingMessage): void {
    if (/^Bearer\s/i.test(single(req.headers.authorization) ?? "")) this.log.bearerRequests += 1;
  }

  /** The bearer's live session; a missing, unknown or ended one is the hub's 401. */
  require(req: IncomingMessage): Session {
    const raw = single(req.headers.authorization) ?? "";
    const token = /^Bearer\s+(\S+)\s*$/i.exec(raw)?.[1] ?? "";
    const session = token ? this.sessions.get(token) : undefined;
    if (!session || session.ended) throw new Problem("unauthorized", "Sign in again to open the cockpit.");
    if (session.pendingUntil !== null) {
      if (session.pendingUntil <= Date.now()) {
        this.sessions.delete(token);
        throw new Problem("unauthorized", "Sign in again to open the cockpit.");
      }
      if (session.installId) for (const old of this.sessions.values()) {
        if (old !== session && old.pendingUntil === null && old.installId === session.installId) this.end(old);
      }
      session.pendingUntil = null;
    }
    return session;
  }

  /** A command, as the hub checks it: refused while a step-up is asked for. Its outcome goes to the log. */
  command(session: Session, req: IncomingMessage, res: ServerResponse): void {
    const key = single(req.headers["idempotency-key"]) ?? null;
    res.once("finish", () => this.log.commands.push({ key, status: res.statusCode }));
    if (session.stepUpNeeded) {
      req.resume();
      throw new Problem("step_up_required", "This command needs a fresh passkey.");
    }
  }

  /** A socket the session opened: it closes 4401 when the session ends. */
  track(session: Session, socket: WebSocket): void {
    session.sockets.add(socket);
    socket.once("close", () => session.sockets.delete(socket));
  }

  private end(session: Session): void {
    session.ended = true;
    for (const socket of session.sockets) socket.close(4401, "session ended");
    session.sockets.clear();
  }

  /** The hub's identity proof, with the test key: its signature over the prefix and the caller's nonce, and the
   * statement of no TLS key for this origin, as the hub's is until it ends TLS itself. */
  private prove(req: IncomingMessage, res: ServerResponse, query: URLSearchParams): void {
    req.resume();
    const raw = query.get("nonce") ?? "";
    const nonce = /^[A-Za-z0-9_-]+$/.test(raw) ? Buffer.from(raw, "base64url") : Buffer.alloc(0);
    if ([...query.keys()].some(key => key !== "nonce") || nonce.length < 16 || nonce.length > 64) {
      throw new Problem("badRequest", "The nonce is 16 to 64 random bytes, base64url.");
    }
    const statement = Buffer.from(JSON.stringify({ origin: this.origin(), version: 0, keys: [] }));
    const signed = (prefix: string, bytes: Buffer) => sign(null, Buffer.concat([Buffer.from(prefix), bytes]), this.identity.key).toString("base64url");
    const proof: HubIdentityProof = {
      publicKey: this.identity.publicKey.toString("base64url"), fingerprint: this.identity.fingerprint,
      proof: signed("morndo-hub-identity:", nonce), statement: statement.toString("base64url"),
      statementSignature: signed("morndo-hub-tls-keys:", statement),
    };
    this.respond(res, 200, "HubIdentityProof", proof);
  }

  /** The Mac's registration, as the hub takes it: no Origin (a page's script cannot register a challenge). */
  private async registerSheet(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) {
      req.resume();
      throw new Problem("forbidden", "Only the Mac app registers its sign-in, and it sends no Origin.");
    }
    const body = validate<AppSheetRequest>("AppSheetRequest", await this.readJson(req));
    const device = body.ok ? body.value.deviceName.trim() : "";
    if (!body.ok || device.length === 0) throw new Problem("badRequest", "The registration needs an S256 challenge, a state and the Mac's name.");
    const now = Date.now();
    for (const [id, sheet] of this.sheets) if (sheet.expires <= now) this.sheets.delete(id);
    const flow = randomUUID();
    this.sheets.set(flow, {
      challenge: body.value.codeChallenge, state: body.value.state, device, install: body.value.installId ?? null, expires: now + SHEET_TTL_MS,
    });
    this.respond(res, 200, "AppSheet", {
      url: `${this.origin()}/pair/app?${new URLSearchParams({ flow }).toString()}`,
      expiresAt: new Date(now + SHEET_TTL_MS).toISOString(),
    });
  }

  /** The sheet's page: the flow and nothing else, as the hub's page sends. The registration's state comes back once. */
  private pairPage(res: ServerResponse, query: URLSearchParams): void {
    const flow = query.get("flow") ?? "";
    const sheet = this.sheets.get(flow);
    if ([...query.keys()].join() !== "flow" || !sheet || sheet.expires <= Date.now()) {
      throw new Problem("badRequest", "The sign-in page takes the flow the Mac registered, and nothing else.");
    }
    this.sheets.delete(flow);
    this.pending = { challenge: sheet.challenge, installId: sheet.install, spent: false };
    this.log.pairs.push({ device: sheet.device, install: sheet.install });
    this.redirect(res, `morndo://auth?${new URLSearchParams({ code: TEST_CODE, state: sheet.state }).toString()}`);
  }

  private async exchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = validate<AppTokenRequest>("AppTokenRequest", await this.readJson(req));
    this.log.exchanges += 1;
    const pending = this.pending;
    if (!body.ok || !pending || pending.spent || body.value.code !== TEST_CODE) {
      throw new Problem("badRequest", "The sign-in code was refused.");
    }
    // Spent either way, as the hub spends a code on any exchange.
    pending.spent = true;
    const verifier = createHash("sha256").update(body.value.codeVerifier).digest("base64url");
    if (verifier !== pending.challenge) throw new Problem("badRequest", "The sign-in code was refused.");
    this.respond(res, 200, "AppToken", this.newToken(pending.installId));
  }

  /** A device session, as the exchange and an approved link both end in. */
  private newToken(installId: string | null, pendingUntil: number | null = null) {
    const token = randomBytes(32).toString("base64url");
    const session: Session = { token, endpointId: `app-${randomUUID()}`, ended: false, stepUpNeeded: pendingUntil !== null, sockets: new Set(), installId, pendingUntil };
    this.sessions.set(token, session);
    return { token, endpointId: session.endpointId, policy: { stay: "7d", stepUp: "1h" } };
  }

  private async startLink(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = validate<AppLinkRequest>("AppLinkRequest", await this.readJson(req));
    if (!body.ok) throw new Problem("badRequest", "The link sign-in needs the device's name.");
    const link: Link = { id: `link-${randomUUID()}`, secret: randomBytes(24).toString("base64url"), state: "waiting", deviceName: body.value.deviceName, installId: body.value.installId ?? null, vouched: null, collectedToken: null };
    this.links.set(link.id, link);
    this.newestLink = link.id;
    this.respond(res, 200, "AppLink", {
      linkId: link.id, secret: link.secret, code: "135790", url: `${this.origin()}/link#r=${link.id}`,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
  }

  private async answerLink(req: IncomingMessage, res: ServerResponse, id: string, cancel: boolean): Promise<void> {
    const body = validate<AppLinkCollect>("AppLinkCollect", await this.readJson(req));
    if (!body.ok) throw new Problem("badRequest", "Send the secret from the start of the link sign-in.");
    const link = this.links.get(id);
    if (!link || link.secret !== body.value.secret) throw new Problem("notFound", "No link sign-in with that id and secret.");
    if (cancel) {
      if (link.collectedToken) {
        const session = this.sessions.get(link.collectedToken);
        if (session?.pendingUntil === null) throw new Problem("conflict", "This link sign-in has ended.");
        this.sessions.delete(link.collectedToken);
      }
      link.state = "cancelled";
    }
    if (link.state === "approved") {
      link.state = "collected";
      const token = this.newToken(link.installId, Date.now() + 60_000);
      link.collectedToken = token.token;
      this.respond(res, 200, "AppLinkState", { state: "approved", token, ...(link.vouched ? { identity: link.vouched } : {}) });
      return;
    }
    this.respond(res, 200, "AppLinkState", { state: link.state, token: null });
  }

  /** The person's other device approves the newest request. `k` is the key the Mac put in its QR's fragment: the stand-in
   * vouches for its own identity under it, as a signed-in device vouches for the one it pinned. Without a key it vouches
   * for nothing, and the Mac must not keep the token. */
  private async approveLink(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req).catch(() => null);
    const link = this.newestLink ? this.links.get(this.newestLink) : undefined;
    if (!link || link.state !== "waiting") throw new Problem("notFound", "No link sign-in is waiting.");
    const k = typeof body === "object" && body !== null && "k" in body && typeof body.k === "string" ? body.k : "";
    const key = /^[A-Za-z0-9_-]{22}$/.test(k) ? Buffer.from(k, "base64url") : null;
    link.vouched = key ? { fingerprint: this.identity.fingerprint, proof: createHmac("sha256", key).update(this.identity.fingerprint).digest("base64url") } : null;
    link.state = "approved";
    this.json(res, 200, {});
  }

  private async startStepUp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = this.require(req);
    const body = validate<AppStepUpRequest>("AppStepUpRequest", await this.readJson(req));
    if (!body.ok || body.value.state.length === 0 || body.value.state.length > 200) throw new Problem("badRequest", "The step-up could not start.");
    const flow = randomUUID();
    this.flows.set(flow, { token: session.token, state: body.value.state });
    const url = `${this.origin()}/step-up/app?${new URLSearchParams({ flow, state: body.value.state }).toString()}`;
    this.respond(res, 200, "AppStepUp", { url });
  }

  private stepUpPage(res: ServerResponse, query: URLSearchParams): void {
    const id = query.get("flow") ?? "";
    const flow = this.flows.get(id);
    this.flows.delete(id);
    const session = flow ? this.sessions.get(flow.token) : undefined;
    if (!flow || !session || session.ended) throw new Problem("badRequest", "That step-up has ended.");
    session.stepUpNeeded = false;
    this.log.stepUps += 1;
    this.redirect(res, `morndo://step-up?${new URLSearchParams({ state: flow.state }).toString()}`);
  }

  private signOut(req: IncomingMessage, res: ServerResponse): void {
    req.resume();
    const raw = single(req.headers.authorization) ?? "";
    const token = /^Bearer\s+(\S+)\s*$/i.exec(raw)?.[1] ?? "";
    const session = token ? this.sessions.get(token) : undefined;
    if (!session) throw new Problem("unauthorized", "Sign in again to open the cockpit.");
    if (!session.ended) this.end(session);
    this.log.signOuts += 1;
    this.respond(res, 200, "AppSignOut", { ok: true });
  }

  private redirect(res: ServerResponse, location: string): void {
    res.writeHead(302, { location, "cache-control": "no-store" });
    res.end();
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }
}
