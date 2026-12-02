// The update drill's own doors (hub cockpit S10, e2e/update-vm/scenario.ts steps 0c, 0d and the 1-seeded group): what the
// scenario needs to seed a hub that runs the released Version (v0.4.0, stamped 0.0.9) through that Version's own
// interfaces, and to ask a later hub whether those rows came through. Node built-ins only: scenario.ts imports this inside
// the machine, under the A tree's own Node, beside it in the bundle. drill.test.ts proves it against a local server and
// against the passkey library the hub itself uses (@simplewebauthn/server), because the container run is not where a
// helper's first bug should show.
//
// The device is a software passkey: a P-256 key, and the two JSON answers a browser would send (a registration with the
// "none" attestation the hub asks for, and sign-ins with user verification). The hub's origin is the default one a hub
// without MORNDO_ORIGIN has (http://localhost:<port>, rpId "localhost"); the requests go to 127.0.0.1.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { request } from "node:http";

export const HUB_PORT = 8790;
export const HUB_ORIGIN = `http://localhost:${HUB_PORT}`;
export const HUB_RP_ID = "localhost";

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const sha256 = (bytes: Uint8Array): Buffer => createHash("sha256").update(bytes).digest();

// ---- the smallest CBOR the registration needs: definite lengths, text and byte strings, small integers, maps.
const head = (major: number, n: number): Buffer => {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  throw new Error("cbor: a length this helper never needs");
};
const cText = (s: string): Buffer => Buffer.concat([head(3, Buffer.byteLength(s)), Buffer.from(s)]);
const cBytes = (b: Uint8Array): Buffer => Buffer.concat([head(2, b.length), Buffer.from(b)]);
const cInt = (n: number): Buffer => (n >= 0 ? head(0, n) : head(1, -1 - n));
const cMap = (pairs: [Buffer, Buffer][]): Buffer => Buffer.concat([head(5, pairs.length), ...pairs.flat()]);

export type RegistrationAnswer = {
  id: string; rawId: string; type: "public-key"; clientExtensionResults: Record<string, never>;
  response: { clientDataJSON: string; attestationObject: string; transports: string[] };
};
export type AuthenticationAnswer = {
  id: string; rawId: string; type: "public-key"; clientExtensionResults: Record<string, never>;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle: string };
};

const FLAG_UP = 0x01, FLAG_UV = 0x04, FLAG_AT = 0x40;

/** A passkey kept in memory: what the throwaway machine's "owner's phone" is. */
export class SoftPasskey {
  readonly credentialId: Buffer = randomBytes(16);
  readonly #private: KeyObject;
  readonly #x: Buffer;
  readonly #y: Buffer;
  #counter = 0;
  readonly rpId: string;
  readonly origin: string;

  constructor(rpId = HUB_RP_ID, origin = HUB_ORIGIN) {
    this.rpId = rpId;
    this.origin = origin;
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#private = pair.privateKey;
    const jwk = pair.publicKey.export({ format: "jwk" });
    this.#x = Buffer.from(jwk.x ?? "", "base64url");
    this.#y = Buffer.from(jwk.y ?? "", "base64url");
  }

  /** How many assertions this key has made: the counter the hub last saw, or a later one. */
  get counter(): number { return this.#counter; }

  #clientData(type: "webauthn.create" | "webauthn.get", challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }

  /** The browser's answer to the hub's registration options (`navigator.credentials.create`). */
  register(options: { challenge: string }): RegistrationAnswer {
    const cose = cMap([
      [cInt(1), cInt(2)], [cInt(3), cInt(-7)], [cInt(-1), cInt(1)], [cInt(-2), cBytes(this.#x)], [cInt(-3), cBytes(this.#y)],
    ]);
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const counter = Buffer.alloc(4);
    const authData = Buffer.concat([sha256(Buffer.from(this.rpId)), Buffer.from([FLAG_UP | FLAG_UV | FLAG_AT]), counter, Buffer.alloc(16), idLength, this.credentialId, cose]);
    const attestation = cMap([[cText("fmt"), cText("none")], [cText("attStmt"), cMap([])], [cText("authData"), cBytes(authData)]]);
    return {
      id: b64url(this.credentialId), rawId: b64url(this.credentialId), type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64url(this.#clientData("webauthn.create", options.challenge)), attestationObject: b64url(attestation), transports: ["internal"] },
    };
  }

  /** The browser's answer to the hub's sign-in options (`navigator.credentials.get`): the counter goes up by one each time. */
  assert(options: { challenge: string }): AuthenticationAnswer {
    this.#counter += 1;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.#counter);
    const authData = Buffer.concat([sha256(Buffer.from(this.rpId)), Buffer.from([FLAG_UP | FLAG_UV]), counter]);
    const clientData = this.#clientData("webauthn.get", options.challenge);
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientData)]), this.#private);   // DER, as WebAuthn's ES256 is
    return {
      id: b64url(this.credentialId), rawId: b64url(this.credentialId), type: "public-key", clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientData), authenticatorData: b64url(authData), signature: b64url(signature),
        userHandle: b64url(Buffer.from("morndo-principal")),
      },
    };
  }

  /** The public key as the hub would hold it (COSE is what it stores; this is the raw point, for a test to compare). */
  get publicPoint(): { x: Buffer; y: Buffer } { return { x: this.#x, y: this.#y }; }
}

// ---- one request to the hub, the way a browser on the principal's own machine makes it.
export type Reply = { status: number; headers: Record<string, string>; text: string; json: unknown };
export type Call = {
  method?: string; path: string; cookie?: string | undefined; bearer?: string | undefined; body?: unknown;
  host?: string; port?: number; origin?: string; timeoutMs?: number; headers?: Record<string, string>;
};

export function hubCall(c: Call): Promise<Reply> {
  const payload = c.body === undefined ? null : Buffer.from(JSON.stringify(c.body));
  const headers: Record<string, string> = { Origin: c.origin ?? HUB_ORIGIN };
  if (payload !== null) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = String(payload.length); }
  if (c.cookie !== undefined) headers.Cookie = c.cookie;
  if (c.bearer !== undefined) headers.Authorization = `Bearer ${c.bearer}`;
  for (const [name, value] of Object.entries(c.headers ?? {})) headers[name] = value;
  return new Promise(resolve => {
    const fail = (why: string): void => resolve({ status: 0, headers: {}, text: why, json: null });
    const req = request({ host: c.host ?? "127.0.0.1", port: c.port ?? HUB_PORT, path: c.path, method: c.method ?? (payload === null ? "GET" : "POST"), headers, timeout: c.timeoutMs ?? 10_000 }, res => {
      const parts: Buffer[] = [];
      res.on("data", (chunk: Buffer) => parts.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        const seen: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) seen[name.toLowerCase()] = Array.isArray(value) ? value.join("\n") : value;
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { /* not JSON: the text is the answer */ }
        resolve({ status: res.statusCode ?? 0, headers: seen, text, json });
      });
    });
    req.on("timeout", () => { req.destroy(); fail("timed out"); });
    req.on("error", error => fail(error.message));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** The cookie a Set-Cookie header sets, as the `Cookie` request header sends it back (name=value, nothing else). */
export function cookieOf(setCookie: string | undefined): string | null {
  const first = (setCookie ?? "").split("\n")[0] ?? "";
  const pair = first.split(";")[0] ?? "";
  return /^[^=\s]+=[^\s;]+$/.test(pair) ? pair : null;
}

/** The pairing secret `morndo pair` prints in its link (`…/pair#t=<secret>&f=<fingerprint>`). */
export function pairSecretOf(output: string): string | null {
  return /#t=([A-Za-z0-9_-]+)&f=/.exec(output)?.[1] ?? null;
}

/** The agent token's secret: `morndo agent-token new` prints it alone on its first line. */
export function tokenSecretOf(output: string): string | null {
  const first = output.split("\n")[0]?.trim() ?? "";
  return /^[A-Za-z0-9_-]{16,}$/.test(first) ? first : null;
}

/** The id `morndo agent-token new` names on its second line (`Token <uuid> (…`). */
export function tokenIdOf(output: string): string | null {
  return /Token ([0-9a-f-]{36}) \(/.exec(output)?.[1] ?? null;
}

type Session = { cookie: string; endpoint: { id?: unknown; name?: unknown } | null };
export type Outcome<T> = { ok: true; value: T } | { ok: false; why: string };

/** Pairs the software passkey as a new device, with the secret `morndo pair` printed: the registration ceremony over the
 *  hub's own routes. The device is signed in by the answer (its cookie). */
export async function pairDevice(key: SoftPasskey, secret: string, name: string, at: { port?: number } = {}): Promise<Outcome<Session>> {
  const port = at.port ?? HUB_PORT;
  const options = await hubCall({ path: "/api/pair/options", body: { token: secret, name }, port });
  const flow = options.json as { flowId?: unknown; options?: { challenge?: unknown } } | null;
  if (options.status !== 200 || typeof flow?.flowId !== "string" || typeof flow.options?.challenge !== "string") return { ok: false, why: `pair/options answered ${options.status}: ${options.text.slice(0, 200)}` };
  const verified = await hubCall({ path: "/api/pair/verify", body: { flowId: flow.flowId, response: key.register({ challenge: flow.options.challenge }) }, port });
  const cookie = cookieOf(verified.headers["set-cookie"]);
  if (verified.status !== 200 || cookie === null) return { ok: false, why: `pair/verify answered ${verified.status}: ${verified.text.slice(0, 200)}` };
  return { ok: true, value: { cookie, endpoint: (verified.json as { endpoint?: Session["endpoint"] } | null)?.endpoint ?? null } };
}

/** Signs the device in again, as a phone does when its session ended: the sign-in ceremony. */
export async function signIn(key: SoftPasskey, at: { port?: number } = {}): Promise<Outcome<Session>> {
  const port = at.port ?? HUB_PORT;
  const options = await hubCall({ path: "/api/login/options", body: {}, port });
  const flow = options.json as { flowId?: unknown; options?: { challenge?: unknown } } | null;
  if (options.status !== 200 || typeof flow?.flowId !== "string" || typeof flow.options?.challenge !== "string") return { ok: false, why: `login/options answered ${options.status}: ${options.text.slice(0, 200)}` };
  const verified = await hubCall({ path: "/api/login/verify", body: { flowId: flow.flowId, response: key.assert({ challenge: flow.options.challenge }) }, port });
  const cookie = cookieOf(verified.headers["set-cookie"]);
  if (verified.status !== 200 || cookie === null) return { ok: false, why: `login/verify answered ${verified.status}: ${verified.text.slice(0, 200)}` };
  return { ok: true, value: { cookie, endpoint: (verified.json as { endpoint?: Session["endpoint"] } | null)?.endpoint ?? null } };
}

/** What a held cockpit write must answer (cockpit contract, ADR-0048): 503, the `unavailable` code, and Retry-After 1. */
export function heldWriteVerdict(r: Reply): { ok: boolean; detail: string } {
  const code = (r.json as { code?: unknown } | null)?.code;
  const retry = r.headers["retry-after"];
  const ok = r.status === 503 && code === "unavailable" && retry === "1";
  return { ok, detail: `HTTP ${r.status}, code ${JSON.stringify(code ?? null)}, Retry-After ${JSON.stringify(retry ?? null)}` };
}

/** What a read must answer while the hold is on: 200 and a JSON body. */
export function heldReadVerdict(r: Reply): { ok: boolean; detail: string } {
  return { ok: r.status === 200 && r.json !== null, detail: `HTTP ${r.status}${r.json === null ? " (no JSON body)" : ""}` };
}

/** The health document the hub answers a caller on its own machine (version, schema, held), or null. */
export type HealthDoc = { version: string | null; schema: number | null; held: boolean | null };
export function healthOf(r: Reply): HealthDoc | null {
  if (r.status !== 200 || r.json === null || typeof r.json !== "object") return null;
  const doc = r.json as { version?: unknown; schema?: unknown; held?: unknown };
  return {
    version: typeof doc.version === "string" ? doc.version : null,
    schema: typeof doc.schema === "number" ? doc.schema : null,
    held: typeof doc.held === "boolean" ? doc.held : null,
  };
}

/** Whether any of the files holds the text in its bytes (a database file and its write-ahead log, read whole: sealing is
 *  judged on what is on the disk, not on what a query returns). A file that is not there holds nothing. Returns each
 *  file's verdict so a failure names the file. */
export function filesHolding(files: readonly string[], text: string): { file: string; found: boolean; bytes: number }[] {
  const needle = Buffer.from(text);
  return files.map(file => {
    let bytes: Buffer;
    try { bytes = readFileSync(file); } catch { return { file, found: false, bytes: 0 }; }
    return { file, found: bytes.includes(needle), bytes: bytes.length };
  });
}

/** A file's permission bits as octal text (`0600`), or null when it is not there. */
export function modeOf(path: string): string | null {
  try { return (statSync(path).mode & 0o777).toString(8).padStart(4, "0"); } catch { return null; }
}

/** The keyring file's own judgement (ADR-0047): mode 0600 in a folder of mode 0700, a current key id that names a key. */
export function keyringVerdict(path: string, folder: string): { ok: boolean; detail: string } {
  const mode = modeOf(path), folderMode = modeOf(folder);
  let shaped = false;
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as { current?: unknown; keys?: Record<string, unknown> };
    shaped = typeof doc.current === "string" && doc.keys !== undefined && typeof doc.keys[doc.current] === "string";
  } catch { /* the detail says it is not readable */ }
  return {
    ok: mode === "0600" && folderMode === "0700" && shaped,
    detail: `${path}: mode ${mode ?? "missing"}, folder mode ${folderMode ?? "missing"}, ${shaped ? "a current key it holds" : "no readable current key"}`,
  };
}

/** The cockpit command the owner's comment to the Manager is (contract: `comment.create`, page `manager`, a section target, no
 *  recipient so it goes to the Manager). Sent to POST /api/cockpit/actions with an Idempotency-Key, from a session whose passkey
 *  check is fresh (a comment is not view state, H5). */
export function commentCommand(text: string): Record<string, unknown> {
  return { type: "comment.create", page: { kind: "manager" }, target: { kind: "section", sectionId: "drill-note", label: "Drill note" }, text };
}

/** The body of the Manager's `POST /api/agent/topics` (work-model.ts topicPatch): a name and an intro, module dev (a project). */
export function topicBody(name: string, intro: string): Record<string, unknown> {
  return { name, intro, module: "dev" };
}

/** Rows holding a text, by column, as a count over `tables` (table, column): `sealed` the rows whose value is a sealed one
 *  (`s1.…`, record-seal.ts), otherwise the rows with a value that is not. The scenario sums them through sqlite3. */
export function sealedCountSql(tables: readonly (readonly [string, string])[], sealed: boolean): string {
  return tables.map(([table, column]) => `(SELECT count(*) FROM ${table} WHERE ${column} IS NOT NULL AND ${column} ${sealed ? "LIKE" : "NOT LIKE"} 's1.%')`).join(" + ");
}

/** Whether a cockpit comments list (`GET /api/cockpit/comments?kind=manager`) holds the text in some message. */
export function commentsShow(r: Reply, text: string): boolean {
  return r.status === 200 && r.text.includes(text);
}

/** The id a created topic answers (`201 {"id": …}`), or null. */
export function topicIdOf(r: Reply): string | null {
  const id = (r.json as { id?: unknown } | null)?.id;
  return r.status === 201 && typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,199}$/.test(id) ? id : null;
}
