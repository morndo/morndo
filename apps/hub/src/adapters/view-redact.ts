// Every text the hub sends the app (ADR-0018 §6.2): API-key shapes are blanked at the output boundary. Logs already
// go through the full redactor. These views keep emails and paths, which the principal is reading on purpose, and
// blank only key material. The live terminal is not one of these views.
//
// Deny by default: every string in a frame or a REST body is visited. A frame type this hub does not know is redacted
// the same way, never passed through.
//
// Where a pending action's input is shown for approval (hub relay round 09, N4), only literal key material is blanked
// (redactLiteralKeyMaterial): the approver reads what will run, and a secret-named assignment whose value runs
// something is shown whole. That is a session permission's title and shown input on the board, and in the relay a
// pending action's input (an action.requested event, a snapshot's pending actions, session.action's answer). Every
// other view keeps redactKeyMaterial.
import { isLetter, isLetterApproval, letterHasRedactedField } from "@morndo/domain";
import { PAGE_SLUG, parseSessionLaneId, redactKeyMaterial, redactLiteralViewValue, redactViewValue } from "@morndo/protocol";

export { redactSessionFrame } from "@morndo/protocol";

const OPAQUE = new Set(["publicKey", "signature", "challenge"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

const safeLetter = (value: unknown) => isLetter(value) &&
  !letterHasRedactedField(value, redactKeyMaterial);

// A board item that asks to approve a session lane's tool call: a session lane's ask answered by a tap, its shown
// input as screen text (session-asks.ts, permissionView).
function sessionPermission(v: Record<string, unknown>): boolean {
  const asker = v.asker;
  return typeof v.id === "string" && v.answerBy === "tap" && v.contextKind === "screen" && isRecord(asker)
    && typeof asker.workerId === "string" && parseSessionLaneId(asker.workerId) !== null;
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
    const approval = sessionPermission(v);
    for (const [name, val] of Object.entries(v)) {
      // A WebAuthn options object is opaque. A question's options are an array, and those descriptions still blank.
      if ((OPAQUE.has(name) && typeof val === "string") || (name === "options" && isRecord(val) && !Array.isArray(val))) {
        next[name] = val;
        continue;
      }
      const n = approval && (name === "title" || name === "context") ? redactLiteralViewValue(val) : walk(val);
      if (n !== val) same = false;
      next[name] = n;
    }
    return same ? v : next;
  }
  return redactViewValue(v);
}

export function redactFeed(frame: unknown): unknown {
  return walk(frame);
}

// Identity, pairing, login, step-up and the push key are ceremonies the client must receive unchanged.
export function redactResponse(path: string, body: unknown): unknown {
  // A page is an HTML document. The prose filter can break its markup, and puts check for fixed key shapes.
  const pages = "/api/cockpit/pages/";
  if (path.startsWith(pages) && PAGE_SLUG.test(path.slice(pages.length))) return body;
  // Approval depends on the exact bytes shown. Relay views contain no credentials.
  if (path === "/api/relay" || path === "/api/identity" || path === "/api/identity/prove" || path === "/api/push/key"
    || path.startsWith("/api/pair/") || path.startsWith("/api/login/") || path.startsWith("/api/stepup/")
    || path.startsWith("/api/signins")) return body;
  const clean = redactFeed(body);
  // Only these routes project validated, literal signing fields. The rest of the response keeps its normal redaction.
  if (!isRecord(body) || !isRecord(clean)) return clean;
  if (/^\/api\/cockpit\/decisions\/[^/]+$/.test(path) && safeLetter(body.letter)) {
    return { ...clean, letter: body.letter };
  }
  if (/^\/api\/agent\/decisions\/[^/]+$/.test(path) && isRecord(body.request) && isRecord(clean.request) && safeLetter(body.request.letter)) {
    const { request } = body;
    return { ...clean, request: {
      ...clean.request, letter: request.letter,
      ...(isRecord(clean.request.brief) ? { brief: { ...clean.request.brief, letter: request.letter } } : {}),
      ...(isRecord(request.answer) && isRecord(clean.request.answer) && isLetterApproval(request.answer.letterApproval) &&
        safeLetter(request.answer.letterApproval.letter)
        ? { answer: { ...clean.request.answer, letterApproval: request.answer.letterApproval } } : {}),
    } };
  }
  return clean;
}
