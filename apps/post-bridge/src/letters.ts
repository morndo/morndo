import { createHash } from "node:crypto";
import { holdsKeyShape, redactKeyMaterial, redactText } from "@morndo/protocol";
import { Failure } from "./commands.ts";

export const DAY = 86_400_000;
export const validId = (id: unknown): id is string => typeof id === "string" && /^[\da-f]{16}$/i.test(id);
export const validDecision = (id: unknown): id is string => typeof id === "string" && /^d-\d+$/.test(id);
export const validDigest = (digest: unknown): digest is string => typeof digest === "string" && /^[\da-f]{64}$/.test(digest);
const address = (name: unknown): name is string =>
  typeof name === "string" && name.length <= 64 && /^[a-z0-9._-]+@[a-z0-9._-]+$/.test(name);
const states = ["new", "read", "held", "draft", "sent", "discarded"] as const;

export type Letter = {
  id: string; from: string; to: string; about: string; reply_to: string | null;
  text: string; time: number; direction: "incoming" | "outgoing";
  state: typeof states[number]; digest: string | null;
};

export function letters(raw: string): Letter[] {
  try {
    const values: unknown = JSON.parse(raw).letters;
    if (!Array.isArray(values)) throw new Error();
    for (const l of values) {
      if (!l || !validId(l.id) || !address(l.from) || !address(l.to) ||
          typeof l.about !== "string" || typeof l.text !== "string" ||
          (l.reply_to !== null && !validId(l.reply_to)) ||
          (l.digest !== null && !validDigest(l.digest)) ||
          !Number.isSafeInteger(l.time) || l.time < 0 || l.time > 8.64e12 ||
          !["incoming", "outgoing"].includes(l.direction) || !states.includes(l.state)) throw new Error();
    }
    return values;
  } catch { throw new Failure("post JSON invalid"); }
}

export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const digestOf = (l: Letter) => hash(JSON.stringify([l.to, l.about, l.reply_to, l.text]));
export const topicOf = (id: string) => "Letter 1-" + id;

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
  // Compare phrases both with a space at a line break and with the break removed
  // so a word split by a wrapped line is still caught.
  const lineBreak = /[\r\n\v\f\x85\u2028\u2029]+/;
  const fold = (text: string) => text.toLowerCase().replace(/\s+/gu, " ");
  const words = credentials.words.map(fold);
  const privateHit = (value: string) => {
    if (!words.length) return false;
    const spaced = fold(value);
    const joined = fold(value.split(lineBreak).map(line => line.trim()).join(""));
    return words.some(word => spaced.includes(word) || joined.includes(word));
  };
  const redact = (value: string, page = false) => {
    const scrubbed = value.replaceAll(credentials.manager, "[redacted]").replaceAll(credentials.outside, "[redacted]");
    const cleaned = page ? redactText(scrubbed, home) : redactKeyMaterial(scrubbed);
    return holdsKeyShape(cleaned) ? "[redacted]" : cleaned;
  };
  return {
    rule: (l: Letter) => {
      const fields = [l.to, l.about, l.reply_to ?? "", l.text];
      if (fields.some(value => redact(value) !== value)) return "redaction";
      if (privateHit(fields.join("\n"))) return "private";
      // The decision's literal blocks accept tabs and newlines, but refuse other C0 controls and DEL.
      if (fields.some(value => Array.from(value).some(c => c < " " && c !== "\t" && c !== "\n" || c === "\x7f"))) return "display";
      return null;
    },
    visible: (value: string) => privateHit(value) ? "[redacted]" : redact(value, true),
  };
}

export function brief(l: Letter, due: number) {
  const blocks = [{ kind: "example", title: "Letter details", text: `To:\n${l.to}\n\nReply id:\n${l.reply_to ?? "(none)"}\n\nSubject:\n${l.about}` }];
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
    topic: topicOf(l.id), headline: "Choose option B for the outgoing letter", due, minutes: 5, recommend: "B",
    options: [{ key: "A", label: "Send it" }, { key: "B", label: "Do not send" }],
    ask: { text: "Decide whether this exact draft should leave the house.", alternative: "Discard the draft.", uncertainty: "Only the owner can judge whether to share this letter." },
    whyNow: "The draft is waiting for review.",
    why: { text: "Keep the draft inside the house unless the owner approves sending it.", assumptions: [], downside: "The recipient may miss information if the draft is discarded." },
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

export function page(history: Letter[], visible: (value: string) => string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
  const escape = (value: string) => visible(value).replace(/[&<>]/g, c => entities[c]!);
  const rows = history.filter(l => l.time * 1000 > Date.now() - 30 * DAY)
    .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
    .map(l => {
      // The leading newline is consumed by the HTML parser for <pre>.
      return `<article><p>${new Date(l.time * 1000).toISOString()} · ${l.direction} · ${l.state}</p>`
        + `<pre>\nFrom: ${escape(l.from)}\nTo: ${escape(l.to)}\nSubject: ${escape(l.about)}\n\n${escape(l.text)}</pre></article>`;
    });
  return "<!doctype html><meta charset=utf-8><title>Letters</title><h1>Letters</h1>" + rows.join("\n");
}
