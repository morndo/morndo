import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { realpathSync } from "node:fs";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { commandErrors, contractVersion, isCommentCommand, validate, type BriefView, type Command, type DecisionView, type ManagerView, type ThreadView, type SidebarView, type OverviewView, type UsageView, type WorkspaceView, type UploadInput } from "@morndo/cockpit-api";
import { WebSocketServer } from "ws";
import { pictureBytes } from "./pictures.ts";
import { image } from "./artwork.ts";
import { StandinAuth } from "./auth.ts";
import { Feed } from "./feed.ts";
import { Idempotency } from "./idempotency.ts";
import { LaneSessions, type SessionHost } from "./lane-sessions.ts";
import { relaySessions } from "./session-relay.ts";
import { SESSION_REQUEST_LIMIT } from "./session-rpc.ts";
import { Uploads } from "./uploads.ts";
import { BASE, definitionFor, matchRoute, missing, Problem } from "./protocol.ts";
import { DEMO_AT, World, type Module, type PhoneAgentSeed } from "./world.ts";

const MAX_BODY = 1024 * 1024;


function parseUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? "/", "http://localhost");
}

function argument(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1] ?? fallback;
}

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.once("error", reject);
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = header(req.headers["content-type"])?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    req.resume();
    throw new Problem("unsupportedMediaType", "Content-Type must be application/json.");
  }
  if (Number(req.headers["content-length"]) > MAX_BODY) {
    req.resume();
    throw new Problem("payloadTooLarge", "The body is larger than 1 MiB.");
  }
  const body = await readBody(req);
  if (body === null) throw new Problem("payloadTooLarge", "The body is larger than 1 MiB.");
  let data: unknown;
  try {
    data = JSON.parse(body) as unknown;
  } catch {
    throw new Problem("badRequest", "The body is not JSON.");
  }
  return data;
}

async function readCommand(req: IncomingMessage): Promise<Command> {
  const data = await readJson(req);
  const result = validate<Command>("Command", data);
  if (!result.ok) {
    const errors = commandErrors(data).map(message => {
      const match = /^(\/[^ ]+) (.*)$/.exec(message);
      return { path: match?.[1] ?? "", message: match?.[2] ?? message };
    });
    throw new Problem("badRequest", errors.map(item => item.message).join(", ") || "The command was refused.", errors);
  }
  return result.value;
}

function respond(res: ServerResponse, status: number, definition: string, body: unknown): void {
  const result = validate(definition, body);
  if (!result.ok) throw new Error(`Invalid ${definition}: ${result.errors.join(", ")}`);
  res.writeHead(status, {
    "content-type": status < 400 ? "application/json; charset=utf-8" : "application/problem+json; charset=utf-8",
    "cockpit-contract": contractVersion,
  });
  res.end(JSON.stringify(body));
}

function refused(error: unknown): Problem {
  if (error instanceof Problem) return error;
  if (error instanceof URIError) return missing("route");
  console.error(error instanceof Error ? error.message : "The stand-in failed.");
  return new Problem("internal", "The cockpit could not finish the request.");
}

function afterParam(query: URLSearchParams): number | null {
  const raw = query.get("after");
  if (raw === null) return null;
  const after = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(after)) throw new Problem("badRequest", "after must be a nonnegative sequence number.");
  return after;
}

/** `options.auth`: the opt-in auth mode for the Mac app's sign-in tests (auth.ts); off by default, and then nothing changes. */
export async function start(
  module: Module, port: number, clock?: () => string, host?: SessionHost, options?: {
    auth?: boolean;
    managerSession?: string;
    seedLetters?: boolean;
    seedDecision?: (decision: DecisionView) => DecisionView;
    overview?: () => OverviewView;
    projectBrief?: (brief: BriefView) => BriefView;
    projectSidebar?: (view: SidebarView) => SidebarView;
    projectManager?: (view: ManagerView) => ManagerView;
    seedManager?: (view: ThreadView) => ThreadView;
    phoneAgents?: readonly PhoneAgentSeed[];
    phoneFiles?: ReadonlyMap<string, string>;
    projectUsage?: (view: UsageView) => UsageView;
    projectWorkspace?: (view: WorkspaceView) => WorkspaceView;
  },
): Promise<{ port: number; close: () => Promise<void> }> {
  const started = Date.now();
  const opening = Date.parse("2026-11-16T07:15:00+01:00");
  const now = clock ?? (() => new Date(opening + Date.now() - started).toISOString());
  const worlds = new Map<Module, World>();
  const origin = () => {
    const address = server.address();
    return `http://127.0.0.1:${typeof address === "object" && address ? address.port : port}`;
  };
  let active = module;
  // `/__trust-mac` is read on the next command and on any world created after it.
  let macTrusted = false;
  const worldOf = (): World => {
    let world = worlds.get(active);
    if (!world) {
      const at = now();
      const initialAt = Date.parse(at) < Date.parse(DEMO_AT) ? at : DEMO_AT;
      world = new World(active, origin, host ? () => `new-${randomUUID()}` : undefined, initialAt, options?.seedDecision, options?.seedManager, options?.phoneAgents, options?.seedLetters);
      worlds.set(active, world);
    }
    world.setMacTrusted(macTrusted);
    return world;
  };
  const feed = new Feed();
  const sessions = new LaneSessions(host, (world, events) => feed.publish(world, events, now()));
  const checkRelayAccess = new Set<() => void>();
  // The test control `/__hold`: the hub is updating. Every write the hub holds answers 503 `unavailable`, Retry-After 1,
  // before anything runs; reads, the feed and the relay go on. DELETE ends it.
  let held = false;
  const heldWrite = (method: string, path: string) => method === "POST"
    && (path === `${BASE}/actions` || path === `${BASE}/uploads` || path === `${BASE}/auth/sheet` || path === `${BASE}/auth/token`
      || path === `${BASE}/auth/link` || (path.startsWith(`${BASE}/auth/link/`) && !path.endsWith("/cancel")));
  const hubDate = () => new Date(Date.parse(now())).toUTCString();
  const refuseUpgrade = (socket: Duplex, problem: Problem["body"]) => {
    if (!validate("ApiError", problem).ok) { socket.destroy(); return; }
    const body = JSON.stringify(problem);
    socket.end(`HTTP/1.1 ${problem.status} ${problem.title}\r\ncontent-type: application/problem+json\r\ncockpit-contract: ${contractVersion}\r\nDate: ${hubDate()}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
  };
  const idempotency = new Idempotency();
  const uploads = new Uploads(origin);
  const auth = options?.auth ? new StandinAuth(origin, respond, readJson) : undefined;
  const tick = (world: World) => {
    const at = now();
    const audience = world.hasTimedWorkChange(at) ? world.notificationAudience() : undefined;
    const returned = world.returnLater(at);
    const events = world.advance(at);
    if (returned.length) feed.publish(world, returned, at, { privateTo: () => world.owner.id });
    if (events.length) {
      for (const check of checkRelayAccess) check();
      feed.publish(world, events, at, audience ? { audience } : undefined);
    }
  };
  const requireLocal = (req: IncomingMessage) => {
    const address = server.address();
    const bound = typeof address === "object" && address ? address.port : port;
    const local = [`127.0.0.1:${bound}`, `localhost:${bound}`];
    if (!local.includes(req.headers.host?.toLowerCase() ?? "")
      || (req.headers.origin !== undefined && !local.some(value => req.headers.origin === `http://${value}`))) {
      throw new Problem("forbidden", "This cockpit accepts requests from its local origin.");
    }
  };
  const ws = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const relay = new WebSocketServer({ noServer: true, maxPayload: SESSION_REQUEST_LIMIT });
  for (const webSockets of [ws, relay]) {
    webSockets.on("headers", headers => headers.push(`cockpit-contract: ${contractVersion}`, `Date: ${hubDate()}`));
    webSockets.on("wsClientError", (_error, socket) => refuseUpgrade(socket, new Problem("badRequest", "Invalid WebSocket upgrade.").body));
  }
  const server = createServer((req, res) => {
    // The Date header is the hub's clock (the demo clock here), so clients judge windows such as undoUntilAt by it.
    res.setHeader("date", hubDate());
    void (async () => {
      requireLocal(req);
      auth?.note(req);
      const url = parseUrl(req);
      if (url.pathname === "/__hold" && (req.method === "POST" || req.method === "DELETE")) {
        held = req.method === "POST";
        req.resume();
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end("{}");
        return;
      }
      // The test control `/__trust-mac`: the node trusts the Mac the sheet introduced. DELETE clears it.
      // Until it is used, a transfer is refused. Once it has been used, a transfer is accepted and the
      // sample key is listed on that node's accounts. The seal is never opened.
      if (url.pathname === "/__trust-mac" && (req.method === "POST" || req.method === "DELETE")) {
        macTrusted = req.method === "POST";
        for (const world of worlds.values()) world.setMacTrusted(macTrusted);
        req.resume();
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end("{}");
        return;
      }
      if (held && heldWrite(req.method ?? "", url.pathname)) {
        req.resume();
        res.setHeader("retry-after", "1");
        throw new Problem("unavailable", "The hub is updating. Send the same request again in a second.");
      }
      if (auth && await auth.serve(req, res, url)) return;
      const session = auth && (url.pathname === BASE || url.pathname.startsWith(`${BASE}/`)) ? auth.require(req) : undefined;
      if (options?.overview && req.method === "GET" && url.pathname === BASE + "/overview") {
        const page = options.overview();
        const etag = page.version === undefined ? '"empty"' : `"overview-${page.version}"`;
        const same = req.headers["if-none-match"] === etag;
        res.writeHead(same ? 304 : 200, {
          "content-type": "application/json; charset=utf-8", "cache-control": "private, no-cache",
          "cockpit-contract": contractVersion, etag,
        });
        res.end(same ? undefined : JSON.stringify(page));
        return;
      }
      // The phone's read-only samples use the hub's chat file download path.
      const phoneFile = options?.phoneFiles?.get(url.pathname);
      if (phoneFile !== undefined && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
          "x-content-type-options": "nosniff", "cockpit-contract": contractVersion,
        });
        res.end(req.method === "HEAD" ? undefined : phoneFile);
        return;
      }
      if (url.pathname === BASE + "/pages" || url.pathname.startsWith(BASE + "/pages/")) {
        res.setHeader("cache-control", "no-store");
        res.setHeader("x-content-type-options", "nosniff");
      }
      const route = matchRoute(url.pathname);
      if (!route || route.path === "/api/agent/overview") throw missing("route");
      const method = req.method?.toLowerCase() ?? "";
      if (route.path === BASE + "/overview" && method === "put") {
        res.setHeader("allow", "GET");
        throw new Problem("methodNotAllowed", "The sample overview is read-only.");
      }
      const operation = route.operations[method];
      if (!operation) {
        res.setHeader("allow", Object.keys(route.operations).map(value => value.toUpperCase()).join(", "));
        throw new Problem("methodNotAllowed", "That method is not available on this route.");
      }
      if (operation.responses["101"]) throw new Problem("badRequest", "Use a WebSocket for this route.");
      const world = worldOf();
      const reader = url.searchParams.get("as");
      const viewer = world.viewer(reader);
      tick(world);
      const definition = definitionFor(operation);
      if (method === "post" && definition === "CommandResult") {
        if (auth && session) auth.command(session, req, res);
        const command = await readCommand(req);
        if (options?.seedManager && command.type === "message.send" && command.threadId === "manager"
          && /^\/[\p{L}\p{N}_:-]+(?:\s|$)/u.test(command.text.trimStart())) {
          throw new Problem("badRequest", "Commands that start with / work only in the Manager's own window.");
        }
        if (command.type === "lane.file" && command.engine === "pty" && !host?.allowTerminalLanes) {
          throw new Problem("forbidden", "Terminal lanes require --allow-terminal-lanes on the stand-in.");
        }
        const key = header(req.headers["idempotency-key"]);
        if (isCommentCommand(command.type) && !key) throw new Problem("badRequest", "A comment command needs an Idempotency-Key.");
        const scope = command.type === "module.switch" && viewer.id === world.owner.id ? "owner" : `${world.module}:${viewer.id}`;
        const result = idempotency.run(scope, key, command, () => {
          if ("attachment" in command && command.attachment) {
            uploads.requireAttachment(command.attachment.url, viewer.id, viewer.id === world.owner.id);
          }
          const audience = world.notificationAudience(command);
          const effect = world.act(command, viewer);
          if (command.type === "message.send" && effect.message?.delivery?.state === "waiting") {
            sessions.sendManager(world, effect.message);
          }
          for (const event of effect.events) {
            if (event.type === "lane.filed") sessions.file(world, event.laneId);
            if (event.type === "lane.removed") sessions.remove(world, event.laneId);
          }
          if (command.type === "lane.act" && effect.laneId && (command.act === "stop" || command.act === "restart")) {
            if (!sessions.act(world, effect.laneId, command.act)) {
              throw new Problem("badRequest", "That choice is not available on this lane.");
            }
          }
          const settings = command.type.startsWith("pin.") || command.type === "prefs.set" || command.type === "topic.seen" || command.type === "since.edit";
          const ownerLater = command.type === "decision.later" || command.type === "decision.bringBack";
          const privateTo = (event: (typeof effect.events)[number]) =>
            ownerLater || settings || event.type === "drafts.changed" || (command.type === "decisionRight.set" && event.type === "prefs.changed") ? viewer.id : undefined;
          const events = feed.publish(world, effect.events, now(), {
            caller: viewer.id,
            audience,
            privateTo,
            beforeSend: frames => {
              const check = validate(definition, { ...effect, events: frames });
              if (!check.ok) throw new Error(`Invalid ${definition}: ${check.errors.join(", ")}`);
            },
          });
          if (command.type === "module.switch" && active !== command.moduleId) {
            active = command.moduleId;
            feed.moduleSwitched();
          }
          for (const check of checkRelayAccess) check();
          return { ...effect, events };
        }, saved => world.authorizeReplay(command, saved, viewer));
        respond(res, 200, definition, {
          ...result,
          message: result.message && world.projectMessage(result.message, viewer),
          events: result.events.map(event => world.projectEvent(event, viewer)),
        });
      } else if (method === "post" && route.path === `${BASE}/uploads`) {
        if (viewer.membershipState === "invited") throw new Problem("forbidden", "Accept the invitation before uploading files.");
        const payload = await readJson(req);
        if (payload && typeof payload === "object" && "data" in payload && typeof payload.data === "string" && payload.data.length > 699052) {
          throw new Problem("payloadTooLarge", "Files are limited to 512 KiB.");
        }
        const result = validate<UploadInput>("UploadInput", payload);
        if (!result.ok) throw new Problem("badRequest", result.errors.join(", "));
        respond(res, 200, "Attachment", uploads.add(result.value, viewer.id));
      } else if (route.path === `${BASE}/uploads/{id}`) {
        const file = uploads.get(route.parameters[0] ?? "", viewer.id, viewer.id === world.owner.id);
        res.writeHead(200, {
          "content-type": "application/octet-stream", "content-disposition": "attachment",
          "x-content-type-options": "nosniff", "cockpit-contract": contractVersion,
        });
        res.end(file.bytes);
      } else if (route.path === BASE + "/decisions/{id}/pictures/{picture}") {
        const [id, picture] = route.parameters;
        const view = world.read("DecisionView", id, url.searchParams, viewer) as DecisionView;
        const bytes = pictureBytes(view, picture);
        if (!bytes) throw missing("picture");
        res.writeHead(200, {
          "content-type": "image/png", "content-length": bytes.length, "cockpit-contract": contractVersion,
          "x-content-type-options": "nosniff", "cache-control": "private, no-store",
          "content-security-policy": "default-src 'none'; sandbox",
        });
        res.end(method === "head" ? undefined : bytes);
      } else if (definition) {
        const view = world.read(definition, route.parameters[0], url.searchParams, viewer);
        let page = view;
        if (definition === "BriefView" && options?.projectBrief) page = options.projectBrief(view as BriefView);
        if (definition === "SidebarView" && options?.projectSidebar) page = options.projectSidebar(view as SidebarView);
        if (definition === "ManagerView" && options?.projectManager) page = options.projectManager(view as ManagerView);
        if (definition === "UsageView" && options?.projectUsage) page = options.projectUsage(view as UsageView);
        if (definition === "WorkspaceView" && options?.projectWorkspace) page = options.projectWorkspace(view as WorkspaceView);
        respond(res, 200, definition, page);
      } else {
        const [index, variant] = route.parameters;
        const bytes = image(Number(index), variant ?? "");
        res.writeHead(200, { "content-type": "image/webp", "cockpit-contract": contractVersion });
        res.end(bytes);
      }
    })().catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const problem = refused(error).body;
      respond(res, problem.status, "ApiError", problem);
    });
  });
  server.on("upgrade", (req, socket, head) => {
    try {
      requireLocal(req);
      auth?.note(req);
      const url = parseUrl(req);
      const session = auth?.require(req);
      const route = matchRoute(url.pathname);
      if (!route?.operations.get?.responses["101"]) throw missing("route");
      const world = worldOf();
      const id = url.searchParams.get("as");
      const viewer = world.viewer(id);
      if (route.path === `${BASE}/sessions`) {
        relay.handleUpgrade(req, socket, head, client => {
          if (auth && session) auth.track(session, client);
          const check = relaySessions(client, host?.socketPath, viewer.id, sessionId => sessions.canUse(worldOf(), sessionId, viewer.id),
            session && (() => session.stepUpNeeded), (sessionId, frame) => sessions.managerFrame(worldOf(), viewer.id, sessionId, frame));
          checkRelayAccess.add(check);
          client.once("close", () => checkRelayAccess.delete(check));
        });
        return;
      }
      const after = afterParam(url.searchParams);
      tick(world);
      ws.handleUpgrade(req, socket, head, client => {
        if (auth && session) auth.track(session, client);
        feed.subscribe(client, { world: id ? () => world : worldOf, viewer: id ? () => viewer.id : () => worldOf().owner.id, named: Boolean(id) }, after);
      });
    } catch (error) {
      refuseUpgrade(socket, refused(error).body);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  // The Manager as a session lane (the hub lists it, titled "manager", beside the lanes it keeps): its first message is
  // the given text, which the scripted agent CLI acts on. Without a session host the Manager stays a window.
  if (options?.managerSession && host) {
    const world = worldOf();
    const effect = world.act({ type: "lane.file", text: options.managerSession, toManager: true, engine: "claude" } as Command, world.owner);
    for (const event of effect.events) {
      if (event.type !== "lane.filed") continue;
      world.nameManager(event.laneId);
      sessions.file(world, event.laneId);
    }
  }
  const ping = setInterval(() => feed.ping(), 25000);
  const updates = setInterval(() => {
    for (const world of worlds.values()) tick(world);
    sessions.maintain();
  }, 1000);
  const cleanup = setInterval(() => {
    idempotency.sweep();
    uploads.sweep();
  }, 60000);
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : port;
  console.log(`cockpit-standin listening on http://127.0.0.1:${bound}`);
  let closed: Promise<void> | undefined;
  return {
    port: bound,
    close: () => closed ??= Promise.all([
      new Promise<void>((resolve, reject) => {
        clearInterval(ping);
        clearInterval(updates);
        clearInterval(cleanup);
        feed.close();
        for (const client of relay.clients) client.terminate();
        ws.close();
        relay.close();
        server.close(error => error ? reject(error) : resolve());
      }),
      sessions.close(),
    ]).then(() => {}),
  };
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const module = argument("--module", "gtm");
  const port = Number(argument("--port", "0"));
  const socketPath = argument("--sessiond-socket", "");
  const cwd = argument("--session-cwd", "");
  if ((module !== "gtm" && module !== "dev") || !Number.isInteger(port) || port < 0 || port > 65535 || Boolean(socketPath) !== Boolean(cwd)) {
    console.error("Use --module gtm|dev and --port 0..65535. Provide --sessiond-socket and --session-cwd together.");
    process.exitCode = 1;
  } else {
    const host = socketPath && cwd ? { socketPath, cwd, allowTerminalLanes: process.argv.includes("--allow-terminal-lanes") } : undefined;
    const managerSession = argument("--manager-session", "");
    const options = { ...(process.argv.includes("--letters") ? { seedLetters: true } : {}), ...(process.argv.includes("--auth") ? { auth: true } : {}), ...(managerSession ? { managerSession } : {}) };
    start(module, port, undefined, host, Object.keys(options).length ? options : undefined).then(hub => {
      const stop = () => {
        void hub.close().catch(() => { process.exitCode = 1; });
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    }).catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
  }
}
