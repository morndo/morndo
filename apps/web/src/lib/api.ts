// Same-origin JSON calls to the hub. Cookies are HttpOnly; the browser sends them, this code never sees them.
import { UPLOAD_NAME_HEADER } from "@morndo/protocol";
export class ApiError extends Error {
  status: number;
  code: string;
  retryAfterMs: number | null;                // a 429's Retry-After (ADR-0008, A6): how long to wait before asking again
  data: Record<string, unknown>;              // the rest of the error body (the Engines page: which role, the CLI's words)
  constructor(status: number, code: string, retryAfterMs: number | null = null, data: Record<string, unknown> = {}) {
    super(code); this.status = status; this.code = code; this.retryAfterMs = retryAfterMs; this.data = data;
  }
}

// Retry-After is delay-seconds or an HTTP date, "Fri, 02 Oct 2026 12:00:30 GMT" (RFC 9110, 10.2.3); anything else is
// unknown.
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  const v = header?.trim() ?? "";
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(v)) return null;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}
type ErrorBody = { error?: unknown };
const apiError = (res: Response, data: ErrorBody) =>
  new ApiError(res.status, typeof data.error === "string" ? data.error : `http_${res.status}`, res.status === 429 ? retryAfterMs(res.headers.get("retry-after")) : null, data as Record<string, unknown>);

// The hub's store, from the Morndo-Store header of its answers (RL10, updates design §11.5): a Command is stamped with
// the store this device saw before its first attempt, so a hub restored from another database — another store — answers
// it "uncertain" instead of typing it twice. The last one seen is kept, in localStorage too so a reload keeps it;
// storage that throws (blocked, private mode) only means this page remembers it for itself.
const STORE_KEY = "morndo-hub-store";
let hubStore: string | null = null;
try { hubStore = localStorage.getItem(STORE_KEY); } catch { /* none kept: nothing is stamped until an answer */ }
const sawStore = (res: Response) => {
  const store = res.headers.get("morndo-store");
  if (!store) return;
  hubStore = store;
  try { localStorage.setItem(STORE_KEY, store); } catch { /* kept for this page only */ }
};
// What a new Command is stamped with: the store seen before its first attempt, or null before any answer.
export const seenHubStore = (): string | null => hubStore;

// `extra`: more of fetch's options (keepalive, for a request that must outlive a closing page).
async function call<T>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal, headers: Record<string, string> = {}, extra: RequestInit = {}): Promise<T> {
  const res = await fetch(path, body === undefined
    ? { ...extra, method, credentials: "same-origin", headers, ...(signal ? { signal } : {}) }
    : { ...extra, method, credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  sawStore(res);
  const data = (await res.json().catch(() => ({}))) as ErrorBody;
  if (!res.ok) throw apiError(res, data);
  return data as T;
}

// A file the principal pasted or attached (S1). The hub decides from the name and the bytes, not from this type.
export async function uploadFile(file: File): Promise<{ id: string; name: string; size: number; mime: string }> {
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  if (file.name) headers[UPLOAD_NAME_HEADER] = encodeURIComponent(file.name);
  const res = await fetch("/api/uploads", { method: "POST", credentials: "same-origin", headers, body: file });
  sawStore(res);
  const data = (await res.json().catch(() => ({}))) as ErrorBody;
  if (!res.ok) throw apiError(res, data);
  return data as { id: string; name: string; size: number; mime: string };
}

export const api = {
  get: <T>(path: string, headers: Record<string, string> = {}) => call<T>("GET", path, undefined, undefined, headers),
  post: <T>(path: string, body: unknown = {}, signal?: AbortSignal, extra: RequestInit = {}) => call<T>("POST", path, body, signal, {}, extra),
};

const MESSAGES: Record<string, string> = {
  expired: "This pairing link has expired; they last 10 minutes. Make a new one: Add a device on a signed-in device, or `morndo pair`.",
  used: "This pairing link was already used. Make a new one for another device.",
  unknown_token: "The hub doesn't know this pairing link. Make a new one: Add a device on a signed-in device, or `morndo pair`.",
  too_many_endpoints: "Six devices are paired already. Revoke one first under Devices.",
  too_many: "Three devices are already asking to be added. Try again in a few minutes.",
  decided: "This request was already answered.",
  wrong_code: "That code didn't match, so this has ended. Start again from the device that shows the code.",
  code_needed: "Type the code shown on your signed-in device first.",
  unknown: "The hub doesn't know this request any more: it may have expired.",
  no_user_verification: "The passkey was made without Face ID, Touch ID or a device PIN. Morndo needs one of them.",
  not_verified: "The passkey check failed. Try again.",
  bad_flow: "That took too long or was already used. Try again.",
  unknown_device: "This passkey isn't paired with the hub, or its device was revoked. Pair again with `morndo pair`.",
  revoked: "This device was revoked. Pair it again with `morndo pair`.",
  counter_regressed: "The hub refused this passkey: its counter went backwards, which can mean a copied key. Pair again.",
  signed_out: "You're signed out.",
  NotAllowedError: "Cancelled, or the passkey prompt timed out.",
  InvalidStateError: "This device already has a Morndo passkey. Unlock with it instead.",
};

// What an invitee is told when their invitation fails: they have no signed-in device and no console, so every way out is
// to ask the person who invited them.
const INVITATION_MESSAGES: Record<string, string> = {
  expired: "This invitation expired or was replaced. Ask the person who invited you for a new one.",
  used: "This invitation was already used. Ask the person who invited you for a new one.",
  unknown_token: "The hub doesn't know this invitation. Ask the person who invited you for a new one.",
  wrong_code: "That code does not match. Check the code you were given, and ask the person who invited you for a new invitation: this one has ended.",
};

// `invitation`: the page is for an invitation (its link says so, or it showed one).
export function explain(e: unknown, o: { invitation?: boolean } = {}): string {
  if (e instanceof ApiError && o.invitation === true) {
    const invited = INVITATION_MESSAGES[e.code];
    if (invited) return invited;
  }
  if (e instanceof ApiError && e.code === "rate_limited") {
    const s = e.retryAfterMs === null ? null : Math.max(1, Math.ceil(e.retryAfterMs / 1000));
    return s === null ? "Too many attempts. Wait a moment, then try again." : `Too many attempts. Try again in ${s} second${s === 1 ? "" : "s"}.`;
  }
  if (e instanceof ApiError) return MESSAGES[e.code] ?? `The hub answered "${e.code}".`;
  if (e instanceof Error) return MESSAGES[e.name] ?? e.message;
  return "Something went wrong.";
}
