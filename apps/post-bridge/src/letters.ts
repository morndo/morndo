import { letterLine, letterNote, type LetterDelivery } from "@morndo/domain";
import { createHash } from "node:crypto";
import { holdsKeyShape, PAGE_HTML_MAX, redactKeyMaterial, redactText } from "@morndo/protocol";
import { Failure } from "./commands.ts";
import { hiddenCharacter, privateMatcher } from "./privacy.ts";

export const DAY = 86_400_000;
export const validId = (id: unknown): id is string => typeof id === "string" && /^[\da-f]{16}$/i.test(id);
export const validDecision = (id: unknown): id is string => typeof id === "string" && /^d-\d+$/.test(id);
export const validDigest = (digest: unknown): digest is string => typeof digest === "string" && /^[\da-f]{64}$/.test(digest);
const address = (name: unknown): name is string =>
  typeof name === "string" && name.length <= 64 && /^[a-z0-9._-]+@[a-z0-9._-]+$/.test(name);
const states = ["new", "read", "held", "draft", "sent", "discarded"] as const;

type LetterFields = {
  id: string; from: string; to: string; reply_to: string | null; bytes: number; line: string | null;
  time: number; accepted_at?: number; receipt_pending?: boolean;
  send_failure?: "signature_expired" | "approval_refused";
  direction: "incoming" | "outgoing";
  state: typeof states[number]; digest: string | null;
};
export type Letter = LetterFields & ({ about: string; text: string } | { about: null; text: null });
export type OpenLetter = Extract<Letter, { text: string }>;

const validReference = (value: unknown) => {
  if (typeof value !== "string") return false;
  const [from, id, extra] = value.split("/");
  return extra === undefined && (id === undefined ? validId(from) : address(from) && validId(id));
};

const hiddenAddress = (value: unknown) =>
  typeof value === "string" && value.length <= 128 && Array.from(value).some(hiddenCharacter);

function validLetter(l: Letter): boolean {
  const hidden = l.direction === "incoming" && l.state !== "read";
  const peer = l.direction === "incoming" ? l.from : l.to;
  // Preserve a damaged outgoing receiver long enough to discard its draft by
  // id and report the display rule. Never pass that receiver to a command.
  const unreadableReceiver = l.direction === "outgoing" && hiddenAddress(l.to);
  const unreadableLine = l.direction === "outgoing" && hiddenAddress(l.line);
  const validLine = l.line === null || (typeof l.line === "string" &&
    ((l.line.startsWith(peer + "#") && /^[0-9abcdefghjkmnpqrstvwxyz]{26}$/.test(l.line.slice(peer.length + 1))) ||
      unreadableLine || (unreadableReceiver && l.line.length <= 128)));
  return validId(l.id) && address(l.from) && (address(l.to) || unreadableReceiver) &&
    (hidden ? l.about === null && l.text === null : typeof l.about === "string" && typeof l.text === "string") &&
    Number.isSafeInteger(l.bytes) && l.bytes >= 1 && l.bytes <= 8192 &&
    (l.text === null || Buffer.byteLength(l.text) === l.bytes) && validLine &&
    (l.reply_to === null || validReference(l.reply_to)) &&
    (l.digest === null || validDigest(l.digest)) &&
    (l.accepted_at == null || Number.isSafeInteger(l.accepted_at) && l.accepted_at > 0) &&
    (l.receipt_pending === undefined || typeof l.receipt_pending === "boolean") &&
    (l.send_failure === undefined || l.send_failure === "signature_expired" || l.send_failure === "approval_refused") &&
    Number.isSafeInteger(l.time) && l.time >= 0 && l.time <= 8.64e12 &&
    ["incoming", "outgoing"].includes(l.direction) && states.includes(l.state);
}

function postJson<T>(raw: string, parse: (value: Record<string, unknown>) => T): T {
  try { return parse(JSON.parse(raw)); }
  catch { throw new Failure("post JSON invalid"); }
}

export function opened(raw: string, ref: string): OpenLetter {
  return postJson(raw, ({ letter }) => {
    const l = letter as Letter;
    if (!l || !validLetter(l) || l.direction !== "incoming" || l.state !== "read" ||
        l.text === null || reference(l) !== ref) throw new Error();
    return l;
  });
}

export function historyPage(raw: string): { letters: Letter[]; notices: { id: string; time: number; message: string }[]; next: string | null } {
  return postJson(raw, ({ letters, notices, next }) => {
    if (!Array.isArray(letters) || !letters.every(l => l && validLetter(l)) ||
        !Array.isArray(notices) || !notices.every(n => validDigest(n?.id) && Number.isSafeInteger(n.time) && typeof n.message === "string") ||
        (next !== null && (typeof next !== "string" || !next || next.length > 128))) {
      throw new Error();
    }
    return { letters, notices, next };
  });
}

export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const reference = (l: Pick<Letter, "id" | "from">) => l.from + "/" + l.id;
export const keyOf = (ref: string) => hash(ref).slice(0, 48);
export const topicOf = (ref: string) => "Letter 1-" + keyOf(ref);
export const digestOf = (l: OpenLetter) => hash(JSON.stringify([l.line, l.about, l.reply_to, l.text]));

export function sender(address: string): string {
  const [name, house] = address.split("@") as [string, string];
  // Budget 28 characters for both names, leaving room for " of " and " (letter)".
  const short = (s: string, n: number) => s.length <= n ? s : s.slice(0, n - 1) + "…";
  const nameCap = Math.max(14, 27 - house.length);
  return `${short(name, nameCap)} of ${short(house, 27 - Math.min(name.length, nameCap))} (letter)`;
}

export function parts(text: string): string[] {
  const chars = Array.from(text.trim());
  if (chars.length === 0) return ["[Blank letter]"];
  if (chars.length <= 2000) return [chars.join("")];
  const chunks: string[] = [];
  while (chars.length) {
    // Reserve room for the numbering. Prefer the last line end, then the last word end.
    const cap = 1980;
    let end = Math.min(cap, chars.length);
    if (chars.length > cap) {
      const head = chars.slice(0, cap);
      const line = head.lastIndexOf("\n");
      const word = head.findLastIndex(c => /\s/u.test(c));
      if (line > 0) end = line + 1;
      else if (word > 0) end = word + 1;
    }
    const chunk = chars.splice(0, end).join("").trim();
    if (chunk) chunks.push(chunk);
  }
  return chunks.map((chunk, index) => `Part ${index + 1} of ${chunks.length}\n${chunk}`);
}

export function guard(home: string, credentials: { manager: string; outside: string; words: string[] }) {
  const privateHit = privateMatcher(credentials.words);
  const redact = (value: string, page = false) => {
    const scrubbed = value.replaceAll(credentials.manager, "[redacted]").replaceAll(credentials.outside, "[redacted]");
    const cleaned = page ? redactText(scrubbed, home) : redactKeyMaterial(scrubbed);
    return holdsKeyShape(cleaned) ? "[redacted]" : cleaned;
  };
  return {
    rule: (l: OpenLetter) => {
      const fields = [l.to, l.line ?? "", l.about, l.reply_to ?? "", l.text];
      if (fields.some(value => redact(value) !== value)) return "redaction";
      if (privateHit(fields.join("\n"))) return "private";
      if (fields.some(value => Array.from(value).some(hiddenCharacter))) return "display";
      return null;
    },
    visibleLine: (value: string) => privateHit(value) || redact(value) !== value ? "[redacted]" : value,
    visible: (value: string) => privateHit(value) ? "[redacted]"
      : Array.from(redact(value, true), c => hiddenCharacter(c) ? "\\u{" + c.codePointAt(0)!.toString(16) + "}" : c).join(""),
  };
}

export const SEND_LABEL = "Send it";

export function brief(l: Pick<OpenLetter, "id" | "from" | "to" | "line" | "reply_to" | "about" | "text">, due: number) {
  const blocks = [{ kind: "example", title: "Letter details", text: `To:\n${l.to}\n\nReceiver line:\n${l.line}\n\nReply id:\n${l.reply_to ?? "(none)"}\n\nSubject:\n${l.about}` }];
  // Fold no whitespace and split only at Unicode scalar boundaries. The prefix also admits whitespace-only text.
  let piece = "";
  for (const char of l.text) {
    if (piece.length + char.length > 1990) {
      blocks.push({ kind: "example", title: "Letter text", text: "Text:\n" + piece });
      piece = "";
    }
    piece += char;
  }
  blocks.push({ kind: "example", title: "Letter text", text: "Text:\n" + piece });
  return {
    topic: topicOf(reference(l)), headline: "Choose option B for the outgoing letter", due, minutes: 5, recommend: "B",
    options: [{ key: "A", label: SEND_LABEL }, { key: "B", label: "Do not send" }],
    ask: { text: "Decide whether this exact draft should leave the house.", alternative: "Discard the draft.", uncertainty: "Only the owner can judge whether to share this letter." },
    whyNow: "The draft is waiting for review.",
    why: {
      text: "Keep the draft inside the house unless the owner approves sending it.",
      assumptions: ["Any amounts are taken from the letter and have not been independently checked."],
      downside: "The recipient may miss information if the draft is discarded.",
    },
    comparison: { rows: [
      { factor: "Delivery", cells: ["Release this draft", "Discard this draft"] },
      { factor: "Disclosure", cells: ["The recipient sees the letter", "The letter stays local"] },
      { factor: "After review", cells: ["A sent letter cannot be recalled", "A later letter needs its own review"] },
    ], note: "The choice applies to this draft alone." },
    changeIf: "Choose A if these exact words should go to this recipient.",
    risk: { risk: "The recipient can keep or forward the letter.", control: "Review the full letter before choosing A." },
    authorizes: { limits: ["Release at most this exact draft."], freshApproval: "Any edit needs a new draft and approval.", reviewPoint: "Before the draft leaves the house." },
    ifNoAnswer: "Discard the draft once the decision expires.",
    blocks, evidence: [],
  };
}

export type PinStatus = {
  correspondents?: Record<string, { line: string; compare_code: string | null; pinned_at?: number | null }>;
  pin_changes?: { id: number; time: number; name: string; old_code: string | null; new_code: string | null }[];
};
const validPairCode = (code: unknown): code is string =>
  typeof code === "string" && /^(?:[a-f0-9]{4}-){7}[a-f0-9]{4}$/.test(code);

export function lettersPage(visibility: ReturnType<typeof guard>, pins: PinStatus) {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
  const escape = (value: string) => visibility.visible(value).replace(/[&<>]/g, c => entities[c]!);
  const day = (time: unknown) => typeof time === "number" && Number.isSafeInteger(time) && time > 0 && time <= 8.64e12
    ? new Date(time * 1000).toISOString().slice(0, 10) : "pinning date unavailable";
  const codeText = (code: unknown) => validPairCode(code) ? code : "none";
  const correspondents = Object.values(pins.correspondents ?? {}).flatMap(peer => letterLine(peer?.line)
    ? [`<li>${visibility.visibleLine(peer.line)} · ${codeText(peer.compare_code)} · ${day(peer.pinned_at)}</li>`] : []);
  const pending = Array.isArray(pins.pin_changes) ? pins.pin_changes : [];
  const changes = pending.slice(0, 128).flatMap(change =>
    address(change?.name) && Number.isSafeInteger(change.id)
      ? [`<li>${day(change.time)} · ${visibility.visibleLine(change.name)} · ${codeText(change.old_code)} → ${codeText(change.new_code)} · notice ${change.id}</li>`] : []);
  const head = "<!doctype html><meta charset=utf-8><title>Letters</title><h1>Letters</h1>"
    + (correspondents.length ? "<h2>Correspondents</h2><ul>" + correspondents.join("") + "</ul>" : "")
    + (changes.length ? "<h2>Pin changes to review</h2><ul>" + changes.join("") + "</ul>" : "")
    + (pending.length > 128 ? "<p>Use morndo-post status to see every pin change.</p>" : "");
  const rows: { html: string; bytes: number }[] = [];
  const cutoff = Date.now() - 30 * DAY;
  let bytes = Buffer.byteLength(head);
  let count = 0;
  return {
    add(l: Letter, external: boolean, delivery?: LetterDelivery, keyShaped = false) {
      if (l.time * 1000 <= cutoff) return;
      if (count++ > rows.length) return;
      const label = keyShaped ? "Not sent: contains something that looks like a key"
        : delivery && delivery.state !== "open" ? letterNote(delivery)
        : l.state === "draft" ? "waits for the signature on the Mac"
          : external ? (l.state === "held" ? "held without release" : "sent without release") : l.state;
      const words = l.direction === "outgoing" ? "" :
        l.text === null ? `[Unopened letter, ${l.bytes} bytes]` : escape(l.text);
      const subject = l.about === null ? "" : `Subject: ${escape(l.about)}\n`;
      const correspondent = letterLine(l.line) ? visibility.visibleLine(l.line) : null;
      const from = l.direction === "incoming" && correspondent ? correspondent : escape(l.from);
      const to = l.direction === "outgoing" && correspondent ? correspondent : escape(l.to);
      const html = `<article><p>${new Date((l.accepted_at ?? l.time) * 1000).toISOString()} · ${l.direction} · ${label}</p>`
        + `<pre>\nFrom: ${from}\nTo: ${to}\n${subject}\n${words}</pre></article>\n`;
      const size = Buffer.byteLength(html);
      if (bytes + size <= PAGE_HTML_MAX) {
        rows.push({ html, bytes: size });
        bytes += size;
      }
    },
    html() {
      const omitted = () => `<p>${count - rows.length} older letters omitted.</p>`;
      if (rows.length < count) {
        while (bytes + Buffer.byteLength(omitted()) > PAGE_HTML_MAX) bytes -= rows.pop()!.bytes;
      }
      return head + rows.map(row => row.html).join("") + (rows.length < count ? omitted() : "");
    },
  };
}
