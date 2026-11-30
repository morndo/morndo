// The stand-in's opt-in auth mode (`--auth`, or `start(..., { auth: true })`), for the Mac app's sign-in UI tests. Off by
// default, and then nothing here runs. In auth mode it plays the hub's side of the app's sign-in:
//   GET  /pair/app?state&code_challenge&code_challenge_method=S256&device[&install]  -> 302 morndo://auth?code=<test code>&state
//   POST /api/cockpit/auth/token {code, codeVerifier, deviceName[, installId]}      -> AppToken, the verifier checked, spent once
//   POST /api/cockpit/auth/step-up {state} (bearer)                                -> AppStepUp {url: <origin>/step-up/app?...}
//   GET  /step-up/app?flow&state                                                    -> 302 morndo://step-up?state, the session stepped up
//   POST /api/cockpit/auth/sign-out (bearer)                                        -> AppSignOut {ok: true}, its sockets closed 4401
// Every other /api/cockpit/* request, and both sockets, need the bearer of a live session (401 unauthorized). The test
// controls, on this loopback stand-in only:
//   POST /__auth/revoke         every live session ends: 401 from then on, its sockets closed 4401
//   POST /__auth/step-up-next   the next command answers 403 step_up_required until the step-up page is visited
//   GET  /__auth/log            what happened, for a test to check (never a token)
// The pages are not the hub's: there is no passkey. The pair page hands the known test code straight back, as the hub's
// page does after the person's passkey; the sheet (or the app's debug hook) catches the morndo:// redirect.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { validate, type AppStepUpRequest, type AppTokenRequest } from "@morndo/cockpit-api";
import type { WebSocket } from "ws";
import { BASE, Problem } from "./protocol.ts";

/** The one code the pair page hands out. */
export const TEST_CODE = "standin-test-code";

type Session = { token: string; endpointId: string; ended: boolean; stepUpNeeded: boolean; sockets: Set<WebSocket> };
type Respond = (res: ServerResponse, status: number, definition: string, body: unknown) => void;
type ReadJson = (req: IncomingMessage) => Promise<unknown>;

export type AuthLog = {
  pairs: Array<{ device: string; install: string | null }>;
  exchanges: number;
  stepUps: number;
  signOuts: number;
  commands: Array<{ key: string | null; status: number }>;
};

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export class StandinAuth {
  /** The challenge the latest pair page bound the test code to, until an exchange spends it. */
  private pending: { challenge: string; spent: boolean } | null = null;
  private readonly sessions = new Map<string, Session>();
  private readonly flows = new Map<string, { token: string; state: string }>();
  private readonly log: AuthLog = { pairs: [], exchanges: 0, stepUps: 0, signOuts: 0, commands: [] };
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
      case "GET /__auth/log": this.json(res, 200, this.log); return true;
      default: return false;
    }
  }

  /** The bearer's live session; a missing, unknown or ended one is the hub's 401. */
  require(req: IncomingMessage): Session {
    const raw = single(req.headers.authorization) ?? "";
    const token = /^Bearer\s+(\S+)\s*$/i.exec(raw)?.[1] ?? "";
    const session = token ? this.sessions.get(token) : undefined;
    if (!session || session.ended) throw new Problem("unauthorized", "Sign in again to open the cockpit.");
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

  private pairPage(res: ServerResponse, query: URLSearchParams): void {
    const state = query.get("state") ?? "";
    const challenge = query.get("code_challenge") ?? "";
    const device = (query.get("device") ?? "").trim();
    const install = (query.get("install") ?? "").trim();
    if (state.length === 0 || state.length > 200 || challenge.length === 0 || challenge.length > 128
      || query.get("code_challenge_method") !== "S256" || device.length === 0 || device.length > 80
      || install.length > 80 || (install.length > 0 && !/^[A-Za-z0-9_-]+$/.test(install))) {
      throw new Problem("badRequest", "The sign-in page needs a state, an S256 challenge and the device's name.");
    }
    this.pending = { challenge, spent: false };
    this.log.pairs.push({ device, install: install || null });
    this.redirect(res, `morndo://auth?${new URLSearchParams({ code: TEST_CODE, state }).toString()}`);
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
    const token = randomBytes(32).toString("base64url");
    const session: Session = { token, endpointId: `app-${randomUUID()}`, ended: false, stepUpNeeded: false, sockets: new Set() };
    this.sessions.set(token, session);
    this.respond(res, 200, "AppToken", { token, endpointId: session.endpointId, policy: { stay: "7d", stepUp: "1h" } });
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
