// The Mac app's sign-in, as the hub's routes will serve it.
// GET /pair/app asks for a passkey. GET /api/pair/app/options is that ceremony (userVerification required).
// POST /api/pair/app/verify redirects to morndo://auth?code&state. The code is 32 bytes, one use, 60 seconds,
// bound to the S256 challenge and to the passkey that approved it.
// POST /api/cockpit/auth/token {code, codeVerifier, deviceName} answers {token, endpointId, policy}.
// The token is the session secret. A bearer presents it on /api/cockpit and on /api/cockpit/feed.
// POST /step-up/app?endpoint= steps that app session up. The devices list kinds the app as "app".
import { createHash, randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { hashSecret } from "../../src/application/access-service.ts";
import { ORIGIN, type InProcessHub } from "../inprocess-hub.ts";

export const DEVICE = "North Annex Mac";
export const CODE_TTL_MS = 60_000;
const COOKIE = "__Host-morndo";

export type Read = { status: number; json: unknown; text: string; location: string | null };
export type FeedAttempt = { open: boolean; status: number; code: string | null; ws: WebSocket | null };

export function verifierPair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function pairQuery(p: { state: string; challenge?: string; method?: string; device?: string }): string {
  const q = new URLSearchParams();
  q.set("state", p.state);
  if (p.challenge !== undefined) q.set("code_challenge", p.challenge);
  if (p.method !== undefined) q.set("code_challenge_method", p.method);
  q.set("device", p.device ?? DEVICE);
  return q.toString();
}

export function assertion(id: string, userVerified = true): unknown {
  return {
    id, rawId: id, type: "public-key",
    response: { clientDataJSON: "", authenticatorData: "", signature: "", userHandle: "" },
    clientExtensionResults: {},
    uv: userVerified,
  };
}

export function field(json: unknown, key: string): unknown {
  if (typeof json !== "object" || json === null || !(key in json)) return null;
  return (json as Record<string, unknown>)[key];
}

export function stringField(json: unknown, key: string): string | null {
  const value = field(json, key);
  return typeof value === "string" ? value : null;
}

export function problemCode(json: unknown): string | null {
  return stringField(json, "code");
}

export function callbackOf(location: string | null): { state: string | null; bytes: number } {
  if (!location) return { state: null, bytes: 0 };
  try {
    const url = new URL(location);
    const code = url.searchParams.get("code") ?? "";
    return { state: url.searchParams.get("state"), bytes: Buffer.from(code, "base64url").length };
  } catch {
    return { state: null, bytes: 0 };
  }
}

export async function read(res: Response): Promise<Read> {
  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try { json = JSON.parse(text) as unknown; } catch { json = null; }
  }
  return { status: res.status, json, text, location: res.headers.get("location") };
}

function cookieHeader(cookie?: string): Record<string, string> {
  return cookie ? { cookie: `${COOKIE}=${cookie}` } : {};
}

export async function getPairPage(hub: InProcessHub, query: string, cookie?: string): Promise<Read> {
  return read(await fetch(`${hub.base}/pair/app?${query}`, { redirect: "manual", headers: cookieHeader(cookie) }));
}

export async function pairOptions(hub: InProcessHub, query: string, cookie?: string): Promise<Read> {
  return read(await fetch(`${hub.base}/api/pair/app/options?${query}`, { redirect: "manual", headers: cookieHeader(cookie) }));
}

export async function pairVerify(hub: InProcessHub, query: string, body: unknown): Promise<Read> {
  return read(await fetch(`${hub.base}/api/pair/app/verify?${query}`, {
    method: "POST", redirect: "manual",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

export async function exchange(hub: InProcessHub, body: { code: string; codeVerifier: string; deviceName: string }): Promise<Read> {
  return read(await fetch(`${hub.base}/api/cockpit/auth/token`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

export type Issued = { state: string; verifier: string; code: string; location: string | null; verify: Read };

export async function issuedCode(hub: InProcessHub, credentialId: string, state: string): Promise<Issued> {
  const { verifier, challenge } = verifierPair();
  const query = pairQuery({ state, challenge, method: "S256" });
  const verify = await pairVerify(hub, query, assertion(credentialId));
  let code = "";
  if (verify.location) {
    try { code = new URL(verify.location).searchParams.get("code") ?? ""; } catch { code = ""; }
  }
  return { state, verifier, code, location: verify.location, verify };
}

export function phoneEndpoint(hub: InProcessHub, secret: string) {
  const session = hub.store.session(hashSecret(secret));
  if (!session) return null;
  return hub.store.endpoint(session.endpointId);
}

export function sessionForToken(hub: InProcessHub, token: string | null) {
  if (!token) return null;
  return hub.store.session(hashSecret(token));
}

export async function cockpit(hub: InProcessHub, path: string, headers: Record<string, string> = {}, method = "GET", body?: unknown): Promise<Read> {
  return read(await fetch(`${hub.base}${path}`, {
    method, redirect: "manual",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

export function fileCommand(hub: InProcessHub, headers: Record<string, string>): Promise<Read> {
  return cockpit(hub, "/api/cockpit/actions", { ...headers, "idempotency-key": "north-annex-file-1" }, "POST", {
    type: "lane.file", text: "Look at the north annex logs.",
  });
}

export async function devices(hub: InProcessHub, cookie: string): Promise<Read> {
  return read(await fetch(`${hub.base}/api/devices`, { redirect: "manual", headers: cookieHeader(cookie) }));
}

export type DeviceRow = { id: string; name: string; kind: string | null };

export function deviceList(json: unknown): DeviceRow[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap(item => {
    if (typeof item !== "object" || item === null) return [];
    const row = item as Record<string, unknown>;
    return [{
      id: typeof row.id === "string" ? row.id : "",
      name: typeof row.name === "string" ? row.name : "",
      kind: typeof row.kind === "string" ? row.kind : null,
    }];
  });
}

export async function revokeDevice(hub: InProcessHub, cookie: string, id: string): Promise<Read> {
  return read(await fetch(`${hub.base}/api/devices/${id}/revoke`, {
    method: "POST", redirect: "manual",
    headers: { origin: ORIGIN, ...cookieHeader(cookie) },
  }));
}

export async function stepUp(hub: InProcessHub, endpointId: string, credentialId: string): Promise<Read> {
  return read(await fetch(`${hub.base}/step-up/app?endpoint=${encodeURIComponent(endpointId)}`, {
    method: "POST", redirect: "manual",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(assertion(credentialId)),
  }));
}

export function openBearerFeed(hub: InProcessHub, token: string): Promise<FeedAttempt> {
  return new Promise(resolve => {
    const ws = new WebSocket(`${hub.base.replace("http", "ws")}/api/cockpit/feed?after=0`, {
      headers: { authorization: `Bearer ${token}` },
    });
    let done = false;
    let status = 0;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (result: FeedAttempt) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => { ws.terminate(); finish({ open: false, status, code: null, ws: null }); }, 1000);
    ws.on("open", () => finish({ open: true, status: 101, code: null, ws }));
    ws.on("unexpected-response", (_req, res) => {
      status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      const fail = () => finish({ open: false, status, code: null, ws: null });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let code: string | null = null;
        if (text) {
          try { code = problemCode(JSON.parse(text) as unknown); } catch { code = null; }
        }
        finish({ open: false, status: res.statusCode ?? 0, code, ws: null });
      });
      res.on("error", fail);
    });
    ws.on("error", () => {});
  });
}

export function waitClose(ws: WebSocket | null): Promise<number> {
  if (!ws) return Promise.resolve(0);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(0), 500);
    ws.on("close", code => { clearTimeout(timer); resolve(code); });
  });
}

export function containsSecret(store: InProcessHub["store"], secret: string): boolean {
  const raw = Buffer.from(secret, "base64url");
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  for (const { name } of tables) {
    if (!/^[A-Za-z0-9_]+$/.test(name)) continue;
    const rows = store.db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[];
    for (const row of rows) {
      for (const value of Object.values(row)) {
        if (typeof value === "string" && value.includes(secret)) return true;
        if (Buffer.isBuffer(value) && value.includes(raw)) return true;
      }
    }
  }
  return false;
}

export function captureOutput(): { text(): string; stop(): void } {
  const lines: string[] = [];
  const streams = [process.stdout, process.stderr];
  const originals = streams.map(stream => stream.write.bind(stream) as typeof stream.write);
  const note = (chunk: unknown) => {
    if (typeof chunk === "string") lines.push(chunk);
    else if (Buffer.isBuffer(chunk)) lines.push(chunk.toString("utf8"));
  };
  streams.forEach((stream, index) => {
    const write = originals[index];
    if (!write) return;
    stream.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
      note(chunk);
      if (typeof encoding === "function") return write(chunk as never, encoding as never);
      return write(chunk as never, encoding as never, cb as never);
    }) as typeof stream.write;
  });
  return {
    text: () => lines.join(""),
    stop() {
      streams.forEach((stream, index) => {
        const write = originals[index];
        if (write) stream.write = write;
      });
    },
  };
}
