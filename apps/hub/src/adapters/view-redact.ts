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
import { parseSessionLaneId, redactKeyMaterial, redactLiteralKeyMaterial } from "@morndo/protocol";

import { stripManagerMark } from "./claude-sessions.ts";

const blank = (v: unknown): unknown => (typeof v === "string" ? redactKeyMaterial(stripManagerMark(v)) : v);
const blankLiteral = (v: unknown): unknown => (typeof v === "string" ? redactLiteralKeyMaterial(v) : v);
const OPAQUE = new Set(["publicKey", "signature", "challenge"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

// A board item that asks to approve a session lane's tool call: a session lane's ask answered by a tap, its shown
// input as screen text (session-asks.ts, permissionView).
function sessionPermission(v: Record<string, unknown>): boolean {
  const asker = v.asker;
  return typeof v.id === "string" && v.answerBy === "tap" && v.contextKind === "screen" && isRecord(asker)
    && typeof asker.workerId === "string" && parseSessionLaneId(asker.workerId) !== null;
}

// Every string under `v`, with the approval view's redaction.
function walkLiteral(v: unknown): unknown {
  if (Array.isArray(v)) {
    let same = true;
    const next = v.map(item => {
      const n = walkLiteral(item);
      if (n !== item) same = false;
      return n;
    });
    return same ? v : next;
  }
  if (isRecord(v)) {
    let same = true;
    const next: Record<string, unknown> = {};
    for (const [name, val] of Object.entries(v)) {
      const n = walkLiteral(val);
      if (n !== val) same = false;
      next[name] = n;
    }
    return same ? v : next;
  }
  return blankLiteral(v);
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
      const n = approval && (name === "title" || name === "context") ? blankLiteral(val) : walk(val);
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
export function redactSessionFrame(frame: unknown, receiptForItem?: (item: Record<string, unknown>) => string | undefined): unknown {
  if (!isRecord(frame)) return walkSession(frame, null, [], new Map());
  const receipts = new Map<Record<string, unknown>, string | undefined>();
  const user = (item: unknown) => {
    if (isRecord(item) && item.kind === "user") receipts.set(item, receiptForItem?.(item));
  };
  if (frame.method === "session.event" && isRecord(frame.params) && isRecord(frame.params.event)
      && frame.params.event.type === "item.completed") user(frame.params.event.item);
  if (isRecord(frame.result)) {
    const result = frame.result;
    user(result.item);
    if (Array.isArray(result.items)) result.items.forEach(user);
    if (result.mode === "snapshot" && isRecord(result.snapshot) && Array.isArray(result.snapshot.items)) result.snapshot.items.forEach(user);
  }
  return walkSession(frame, terminalBytesAt(frame), approvalInputsAt(frame), receipts);
}

// The paths in this frame of a pending action's input, shown for approval (round 09): an action.requested event's,
// each of a subscribe snapshot's pending actions' ("*" is any index), and session.action's answer's.
function approvalInputsAt(frame: Record<string, unknown>): readonly (readonly string[])[] {
  const out: (readonly string[])[] = [];
  const params = isRecord(frame.params) ? frame.params : null;
  if (frame.method === "session.event" && params && isRecord(params.event) && params.event.type === "action.requested") out.push(["params", "event", "action", "input"]);
  const result = isRecord(frame.result) ? frame.result : null;
  if (result && result.mode === "snapshot" && isRecord(result.snapshot)) out.push(["result", "snapshot", "pendingActions", "*", "input"]);
  if (result && isRecord(result.action) && typeof result.action.actionId === "string") out.push(["result", "action", "input"]);
  return out;
}

// The rest of each approval path from a child named `name` ("*" matches an array's index), and whether one ends there.
function nextPaths(paths: readonly (readonly string[])[], name: string, index: boolean): { paths: (readonly string[])[]; ends: boolean } {
  const rest: (readonly string[])[] = [];
  let ends = false;
  for (const path of paths) {
    const head = path[0];
    if (head === name || (index && head === "*")) {
      if (path.length === 1) ends = true;
      else rest.push(path.slice(1));
    }
  }
  return { paths: rest, ends };
}

// The one path in this frame whose string passes as it is, or null.
function terminalBytesAt(frame: Record<string, unknown>): readonly string[] | null {
  const params = isRecord(frame.params) ? frame.params : null;
  if (frame.method === "session.event" && params && isRecord(params.event) && params.event.type === "output") return ["params", "event", "data"];
  const result = isRecord(frame.result) ? frame.result : null;
  if (result && result.mode === "snapshot" && isRecord(result.snapshot)) return ["result", "snapshot", "screen", "vt"];
  return null;
}

// `keep`: the rest of that path from here. `approve`: the rest of each approval path from here.
function walkSession(v: unknown, keep: readonly string[] | null, approve: readonly (readonly string[])[],
                     receipts: ReadonlyMap<Record<string, unknown>, string | undefined>): unknown {
  if (Array.isArray(v)) {
    let same = true;
    const next = v.map(item => {
      const { paths, ends } = nextPaths(approve, "", true);
      const n = ends ? walkLiteral(item) : walkSession(item, null, paths, receipts);
      if (n !== item) same = false;
      return n;
    });
    return same ? v : next;
  }
  if (isRecord(v)) {
    let same = true;
    const next: Record<string, unknown> = {};
    for (const [name, val] of Object.entries(v)) {
      if (name === "managerReceiptTag" && receipts.has(v)) { same = false; continue; }
      const rest = keep !== null && keep[0] === name ? keep.slice(1) : null;
      if (rest !== null && rest.length === 0 && typeof val === "string") {
        next[name] = val;
        continue;
      }
      const { paths, ends } = nextPaths(approve, name, false);
      if (ends) {
        const n = walkLiteral(val);
        if (n !== val) same = false;
        next[name] = n;
        continue;
      }
      const n = walkSession(val, rest !== null && rest.length > 0 ? rest : null, paths, receipts);
      if (n !== val) same = false;
      next[name] = n;
    }
    const receipt = receipts.get(v);
    if (receipt) { next.managerReceiptTag = receipt; same = false; }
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
