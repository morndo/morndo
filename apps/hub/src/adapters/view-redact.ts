// Every text the hub sends the app (ADR-0018 §6.2): API-key shapes are blanked at the output boundary. Logs already
// go through the full redactor. These views keep emails and paths, which the principal is reading on purpose, and
// blank only key material. The live terminal is not one of these views.
//
// Deny by default: every string in a frame or a REST body is visited. A frame type this hub does not know is redacted
// the same way, never passed through.
import { redactKeyMaterial } from "@morndo/protocol";

const blank = (v: unknown): unknown => (typeof v === "string" ? redactKeyMaterial(v) : v);
const OPAQUE = new Set(["publicKey", "signature", "challenge"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

function walk(v: unknown): unknown {
  if (Array.isArray(v)) {
    let same = true;
    const next = v.map(item => {
      const n = walk(item);
      if (n !== item) same = false;
      return n;
    });
    return same ? v : next;
  }
  if (isRecord(v)) {
    let same = true;
    const next: Record<string, unknown> = {};
    for (const [name, val] of Object.entries(v)) {
      // A WebAuthn options object is opaque. A question's options are an array, and those descriptions still blank.
      if ((OPAQUE.has(name) && typeof val === "string") || (name === "options" && isRecord(val) && !Array.isArray(val))) {
        next[name] = val;
        continue;
      }
      const n = walk(val);
      if (n !== val) same = false;
      next[name] = n;
    }
    return same ? v : next;
  }
  return blank(v);
}

export function redactFeed(frame: unknown): unknown {
  return walk(frame);
}

// The session relay's frames (hub relay R1c): every string, as the feed's, except a terminal's own bytes where the
// protocol carries them, base64, and nowhere else (round 07): the `data` of a pty's output event (a session.event whose
// event is of type "output") and the `vt` of the screen in a subscribe's snapshot. The terminal draws them, and a key
// shape can only turn up in them by chance. A `vt` or a `data` anywhere else (a tool's input, an action, any nested
// object) is redacted like any string, as are a screen's text and every item, action and history page. What a session
// streams in pieces (a text delta) is redacted piece by piece: a key cut across two pieces reaches the client in those
// two pieces, and is blanked in the snapshot and the completed item.
export function redactSessionFrame(frame: unknown): unknown {
  return walkSession(frame, isRecord(frame) ? terminalBytesAt(frame) : null);
}

// The one path in this frame whose string passes as it is, or null.
function terminalBytesAt(frame: Record<string, unknown>): readonly string[] | null {
  const params = isRecord(frame.params) ? frame.params : null;
  if (frame.method === "session.event" && params && isRecord(params.event) && params.event.type === "output") return ["params", "event", "data"];
  const result = isRecord(frame.result) ? frame.result : null;
  if (result && result.mode === "snapshot" && isRecord(result.snapshot)) return ["result", "snapshot", "screen", "vt"];
  return null;
}

// `keep`: the rest of that path from here.
function walkSession(v: unknown, keep: readonly string[] | null): unknown {
  if (Array.isArray(v)) {
    let same = true;
    const next = v.map(item => {
      const n = walkSession(item, null);
      if (n !== item) same = false;
      return n;
    });
    return same ? v : next;
  }
  if (isRecord(v)) {
    let same = true;
    const next: Record<string, unknown> = {};
    for (const [name, val] of Object.entries(v)) {
      const rest = keep !== null && keep[0] === name ? keep.slice(1) : null;
      if (rest !== null && rest.length === 0 && typeof val === "string") {
        next[name] = val;
        continue;
      }
      const n = walkSession(val, rest !== null && rest.length > 0 ? rest : null);
      if (n !== val) same = false;
      next[name] = n;
    }
    return same ? v : next;
  }
  return blank(v);
}

// Identity, pairing, login, step-up and the push key are ceremonies the client must receive unchanged. Every other
// JSON body still blanks key material.
export function redactResponse(path: string, body: unknown): unknown {
  if (path === "/api/identity" || path === "/api/identity/prove" || path === "/api/push/key"
    || path.startsWith("/api/pair/") || path.startsWith("/api/login/") || path.startsWith("/api/stepup/")
    || path.startsWith("/api/signins")) return body;
  return redactFeed(body);
}
