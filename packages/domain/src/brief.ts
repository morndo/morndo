// Decision briefs (ADR-0023, design docs/design/decision-briefs/README.md §4): the asker's case for one decision, in
// the owner's fixed sections, as one value in the Escalation context. Pure: no clock (callers pass `now`), no markdown
// library, no I/O. lintBrief is the one check (DB10): the CLI, the agent route and the dry run all call it, so an agent
// sees exactly what the hub refuses. Warnings never refuse; a brief with errors is not returned and carries only its
// errors, so a refusal says what to fix and nothing else.
// The terms (decision brief, version, lint, compact card) and the rules DB1 to DB10 and E14 are in docs/domain.md.
import type { Asker, Ask, DecidedChoice } from "./escalation.ts";
import { escalationId } from "./escalation.ts";

export const BRIEF_REF = /^ny-[A-Za-z0-9_-]{1,29}$/;

export const isBriefId = (id: string): boolean => /^d-[1-9]\d*$/.test(id);

export function briefAcceptsChoice(brief: FiledBrief<unknown>, choice: DecidedChoice): boolean {
  if (isTaskBrief(brief)) return choice.kind === "words";
  return choice.kind === "option" && brief.options.some(option => option.key === choice.key && option.label === choice.label);
}

export type Md = string;              // prose in the brief's markdown subset (DB7)

export type BriefOption = { key: string; label: string };            // the manager protocol's grammar, so a tap line answers
export type BriefNumber = { label: string; value: string; checkedBy: string | null; where: string | null };
export const BRIEF_NUMBER_COLUMNS = ["Number", "Value", "Checked by", "Where"] as const;
export const BRIEF_NUMBER_LIMIT = 6;

export function numberChecker(value: string): string | null {
  const checker = value.trim();
  return /^(?:-|no|not checked)?$/i.test(checker) ? null : checker;
}

// GFM keeps an escaped pipe inside the cell. Keep its backslash in the stored markdown.
export const TABLE_PIPE = /(?<!\\)(?:\\\\)*\|/;

type Picture = { kind: "picture"; caption: string; alt: string };
export type PictureFile = Picture & { file: string };
export type BriefPicture = Picture & { id: string; width: number; height: number };
type BriefFigure = { value: string; note?: string };
export type BriefSide<P = BriefPicture> = ({ kind: "text"; text: string } | P) & { figure?: BriefFigure };
export type BriefBlock<P = BriefPicture> =
  | P
  | { kind: "example" | "copy"; title?: string; text: string }
  | { kind: "comparison"; title?: string; today: BriefSide<P>; after: BriefSide<P> };

import { isLetter, letterHasRedactedField, type Letter, type LetterAnswerContext, type LetterSummary } from "./letter.ts";

export type DecisionBrief<P = BriefPicture> = {
  letter?: Letter;
  answers?: LetterAnswerContext | null;
  letterSummary?: LetterSummary;
  blocks?: BriefBlock<P>[];
  topic: string;                      // ≤ 60, one line
  due: number;                        // ms; the template adapter reads a date alone as the end of that day
  minutes: number;                    // 1–30: time to read and decide
  headline: string;                   // ≤ 100, one line, names one option: "Approve option B: …"
  recommend: string;                  // an option key
  ask: { text: Md; alternative: Md; uncertainty: Md };   // alternative and uncertainty: one line each
  whyNow: Md;
  numbers?: BriefNumber[];
  options: BriefOption[];             // 2–6, in the table's column order
  comparison: { rows: { factor: string; cells: string[] }[]; note: string };   // cells in option order
  why: { text: Md; assumptions: string[]; downside: string };
  changeIf: string;
  risk: { risk: string; control: string };
  authorizes: { limits: string[]; freshApproval: string; reviewPoint: string };
  ifNoAnswer: string | null;
  evidence: { label: string; url: string }[];
  blocking: boolean; project: string | null; task: string | null; ref: string | null;
};

export function letterQuestion(topic: string, due: number): DecisionBrief {
  return {
    topic, headline: "Choose option B for the outgoing letter", due, minutes: 5, recommend: "B",
    options: [{ key: "A", label: "Send it" }, { key: "B", label: "Do not send" }],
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
    evidence: [], blocking: false, project: null, task: null, ref: null,
  };
}

export function letterBrief(brief: DecisionBrief): DecisionBrief {
  const { topic, due, letter, letterSummary, answers } = brief;
  const fixed = letterQuestion(topic, due);
  if (!letter) return { ...fixed, ...(letterSummary ? { letterSummary, answers: null } : {}) };
  const blocks: NonNullable<DecisionBrief["blocks"]> = [{
    kind: "example", title: "Letter details",
    text: `To:\n${letter.receiver_line.split("#")[0]}\n\nReceiver line:\n${letter.receiver_line}\n\nReply id:\n${letter.reply ?? "(none)"}\n\nSubject:\n${letter.subject}`,
  }];
  let piece = "";
  for (const char of letter.body) {
    if (piece.length + char.length > 1990) {
      blocks.push({ kind: "example", title: "Letter text", text: "Text:\n" + piece });
      piece = "";
    }
    piece += char;
  }
  blocks.push({ kind: "example", title: "Letter text", text: "Text:\n" + piece });
  return { ...fixed, letter, answers: answers ?? null, blocks };
}

export type OwnerTaskBrief<P = BriefPicture> = Pick<DecisionBrief<P>,
  "blocks" | "topic" | "due" | "minutes" | "headline" | "blocking" | "project" | "task" | "ref"> & {
  kind: "task";
  whyOnlyYou: Md;
  steps: string[];
  ifNoAnswer: string;
  doneLabel: string;
};
export type FiledBrief<P = BriefPicture> = DecisionBrief<P> | OwnerTaskBrief<P>;
export function isTaskBrief<P>(brief: FiledBrief<P>): brief is OwnerTaskBrief<P> {
  return "kind" in brief && brief.kind === "task";
}

export type BriefProblem = { level: "error" | "warning"; code: string; where: string; text: string };

// The caps (design §4.3), one place: the lint names a field by its place in the brief, never by a count.
const CAPS = {
  topic: 60, headline: 100, askText: 600, line: 300, whyNow: 800, whyText: 1200, item: 200,
  factor: 40, cell: 120, note: 300, list: 6, evidence: 8, evidenceLabel: 80, evidenceUrl: 2000, brief: 16 * 1024,
} as const;

// A control character (C0 or DEL, minus tab and newline): refused everywhere a string is read (§4.3). A newline is
// prose and allowed in the multi-line fields; the one-line fields refuse it as one.
const CONTROL_MESSAGE = "control characters, or a line break in a one-line field";
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000D-\u001F\u007F]/;
// A block that opens where a list item's own content starts (up to three leading spaces still leave it one): an ATX
// heading, a block quote, a code fence, a thematic break as the whole item, or a list marker — bullet or ordered —
// that would nest a list of the asker's own inside the format's (CommonMark; marked 18.0.14 renders each as a block
// inside the <li>, checked 2026-10-11). A backtick fence opens only when the rest of the line holds no backtick —
// a backtick fence's info string may not contain one (CommonMark), so "```npm test``` passes" is inline code, and
// refusing it would bounce a valid brief.
const ITEM_BLOCK = /^[ \t]{0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}[^`]*$|~{3,}|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$)/;
// Four columns of indent open an indented code block where an item's own content starts. briefMarkdown writes each
// item as "- ${item}", so its indent counts from column two, and a tab jumps to the next multiple of four
// (CommonMark; marked 18.0.14 renders such an item as <li><pre><code>, checked 2026-10-11).
const indentsCode = (s: string): boolean => {
  let col = 2;
  for (const ch of s) {
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else return col - 2 >= 4;
  }
  return false;                     // whitespace alone is blank, refused as an empty item before these rules (DB6)
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
const blank = (s: string) => s.trim() === "";
// An odd run of backslashes at the end of a string escapes the character that would close it: inside "[label](url)"
// it eats the "]" or ")" and the link never forms — marked 18.0.14 shows the raw text (checked 2026-10-11). An even
// run is one escaped backslash, and the link closes as intended.
const endsInBareBackslash = (s: string) => (/(\\+)$/.exec(s)?.[1]?.length ?? 0) % 2 === 1;

// Money, one pattern for the whole product (DB5 and the compact card): a currency sign before a digit, or a number
// (with k, m or bn) before a sign or an ISO code from a short list. "3 weeks" and "6 agent-days" are not money;
// "$2,400", "2.4k EUR" and "€180" are. One place, so a brief the lint passes and a card that says "includes spend"
// cannot disagree.
const MONEY = /[$€£¥₹]\s?\d|\d[\d.,]*(?:\s?(?:k|m|bn))?\s?(?:[$€£¥₹]|(?:USD|EUR|GBP|CHF|JPY|INR|CAD|AUD)\b)/;
export function hasMoney(text: string): boolean { return MONEY.test(text); }

// Every string value in the draft, keys apart: where a money figure can appear (DB5: anywhere in the brief).
function stringsOf(v: unknown, into: string[] = []): string[] {
  if (isText(v)) into.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsOf(x, into);
  else if (isObj(v)) for (const x of Object.values(v)) stringsOf(x, into);
  return into;
}

// A date or a time, named in words: what "Why now" needs. Month names capitalised, so "may" stays a verb.
const WHEN = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s\d{4}\b|\b(?:19|20)\d{2}\b/;

class Lint {
  problems: BriefProblem[] = [];
  error(code: string, where: string, text: string) { this.problems.push({ level: "error", code, where, text }); }

  // One string leaf: DB6 (present, not empty) and the caps. `multiline` fields keep their paragraphs (§4.3).
  string(where: string, v: unknown, cap: number, multiline = false): string | null {
    if (!isText(v)) { this.error("missing_section", where, `the section is missing; every section of the template is required`); return null; }
    if (blank(v)) { this.error("empty_section", where, `the section is empty; write it or drop it from the brief`); return null; }
    if (v.length > cap) { this.error("too_long", where, `${v.length} characters; the cap is ${cap}`); return null; }
    if (CONTROL.test(v) || (!multiline && v.includes("\n"))) { this.error("control_char", where, CONTROL_MESSAGE); return null; }
    return v;
  }

  // DB7: prose in the subset — paragraphs, lists, bold, italic, strikethrough, code, quotes, tables, https links. No
  // headings of the asker's own (the format owns the outline), no raw HTML, no images; a link that isn't https is
  // refused. What lint accepts, the renderer shows; what the renderer would drop, lint refuses (A1).
  markdown(where: string, s: string) {
    if (/^\s{0,3}#{1,6}(?:\s|$)/m.test(s)) { this.error("bad_markdown", where, "no headings of your own; the format owns the outline"); return; }
    this.#subset(where, s);
  }

  // DB7 for a field that lands inside a line of briefMarkdown which already has its own shape — the title, a labelled
  // line, a list item, a table cell (§4.5: an old app renders `details` as markdown). Links must be https, no raw HTML,
  // no images; a heading can't form there, so the one rule that can't bite isn't checked.
  inline(where: string, s: string) { this.#subset(where, s); }

  // DB7 for a field that lands as a whole list item of its own (`- ${item}` in briefMarkdown): the item's content
  // starts the line, so a heading, a quote, a fence, a rule or a nested list marker that begins it opens a block
  // inside the item — marked renders `<li><h1>APPROVE NOW</h1></li>` for `- # APPROVE NOW` (checked against marked
  // 18.0.14, 2026-10-11), a fence swallows the items after it, and four columns of indent open code. The format owns
  // the outline, and an item is one line of prose.
  listItem(where: string, s: string) {
    if (indentsCode(s) || ITEM_BLOCK.test(s)) {
      this.error("bad_markdown", where, "no heading, quote, fence, rule, nested list or indented code of your own; an item is one line of prose");
      return;
    }
    this.#subset(where, s);
  }

  #subset(where: string, s: string) {
    if (/!\[[^\]]*\]\([^)]*\)/.test(s)) { this.error("bad_markdown", where, "no images; link the evidence instead"); return; }
    if (/<!--[\s\S]*?-->|<!?[a-zA-Z/][^>\n]*>/.test(s)) { this.error("bad_markdown", where, "no raw HTML; plain markdown only"); return; }
    const bad = [...s.matchAll(/\[[^\]]*\]\(\s*([^)\s]+)[^)]*\)/g)].map(m => m[1] ?? "").find(t => !t.startsWith("https://"));
    if (bad !== undefined) this.error("bad_link", where, `"${bad}" is not an https address; links stay https`);
  }

  strings(where: string, v: unknown, cap: number, min: number, max: number): string[] | null {
    if (!Array.isArray(v)) { this.error("missing_section", where, "the section is missing; every section of the template is required"); return null; }
    if (v.length < min) { this.error("empty_section", where, `list at least ${min} ${min === 1 ? "item" : "items"}`); return null; }
    if (v.length > max) { this.error("too_long", where, `${v.length} items; the cap is ${max}`); return null; }
    const items: string[] = [];
    for (let i = 0; i < v.length; i++) {
      const s = this.string(`${where}[${i}]`, v[i], cap);
      if (s !== null) items.push(s);
    }
    return items;
  }
}

// The brief's own keys, and each fixed object's parts (DB6: an unknown section is refused, so a misspelt heading never
// drops its text). Checked before the sections, so a typo is named first. Array items are checked where they are read.
const KNOWN = new Set(["topic", "due", "minutes", "headline", "recommend", "ask", "whyNow", "numbers", "options", "comparison", "why",
  "changeIf", "risk", "authorizes", "ifNoAnswer", "evidence", "blocks", "blocking", "project", "task", "ref"]);
const FIXED: Record<string, readonly string[]> = {
  ask: ["text", "alternative", "uncertainty"], why: ["text", "assumptions", "downside"],
  risk: ["risk", "control"], authorizes: ["limits", "freshApproval", "reviewPoint"], comparison: ["rows", "note"],
};

function unknownKeys(lint: Lint, draft: Record<string, unknown>) {
  for (const [key, v] of Object.entries(draft)) {
    if (!KNOWN.has(key)) { lint.error("unknown_section", key, "the template has no section by that name; check its spelling"); continue; }
    const parts = FIXED[key];
    if (!parts || !isObj(v)) continue;
    for (const sub of Object.keys(v)) {
      if (!parts.includes(sub)) lint.error("unknown_section", `${key}.${sub}`, `the ${key} section has no "${sub}" part; check the template`);
    }
  }
}

// Literal text is never interpreted as markdown. Keep its exact whitespace and report paths
// without echoing any content, including field names supplied by a JSON caller.
function readBlocks(raw: unknown, lint: Lint, redact?: (words: string) => string): BriefBlock<PictureFile>[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.length || raw.length > 6) {
    lint.error("block_count", "blocks", "write 1 to 6 blocks or omit Examples");
    return;
  }
  const blocks: BriefBlock<PictureFile>[] = [];
  let count = 0;
  function picture(part: Record<string, unknown>, path: string): PictureFile | null {
    if (++count > 4) { lint.error("bad_block", path, "keep at most four pictures"); return null; }
    if (Object.keys(part).some(k => !["kind", "file", "caption", "alt"].includes(k))) {
      lint.error("bad_block", path, "give only a file, caption and alt");
      return null;
    }
    const file = lint.string(path + ".file", part.file, 4096);
    const caption = lint.string(path + ".caption", part.caption, 120);
    const alt = lint.string(path + ".alt", part.alt, 300);
    if (!file || !caption || !alt) return null;
    if (redact && [caption, alt].some(s => redact(s) !== s)) {
      lint.error("bad_block", path, "remove sensitive words from the caption and alt");
      return null;
    }
    if (/[\r\n]/.test(file + caption + alt) || /^(?:[/\\]|[a-z]:)|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(file)) {
      lint.error("bad_block", path, "use a relative file inside the brief folder");
      return null;
    }
    return { kind: "picture", file, caption, alt };
  }
  function readFigure(raw: unknown, path: string): BriefFigure | null {
    if (!isObj(raw) || Object.keys(raw).some(k => k !== "value" && k !== "note")) {
      lint.error("bad_block", path, "give only a value and an optional note");
      return null;
    }
    for (const field of ["value", "note"]) {
      const text = raw[field];
      if (isText(text) && /[\u0085\u2028\u2029]/.test(text)) {
        lint.error("control_char", path + "." + field, CONTROL_MESSAGE);
        return null;
      }
    }
    const value = lint.string(path + ".value", raw.value, 32);
    const note = raw.note === undefined ? undefined : lint.string(path + ".note", raw.note, 60);
    if (!value || note === null) return null;
    if (redact && (redact(value) !== value || (note && redact(note) !== note))) {
      lint.error("bad_block", path, "remove sensitive words from the figure");
      return null;
    }
    return note === undefined ? { value } : { value, note };
  }
  for (const [i, block] of raw.entries()) {
    const path = `blocks[${i}]`;
    const fail = (why: string) => lint.error("bad_block", path, why);
    if (!isObj(block)) { fail("write an example, a comparison or a copy block"); continue; }
    const kind = block.kind;
    if (kind === "picture") {
      const part = picture(block, path);
      if (part) blocks.push(part);
      continue;
    }
    const allowed = kind === "comparison" ? ["kind", "title", "today", "after"] : ["kind", "title", "text"];
    if (Object.keys(block).some(k => !allowed.includes(k))) { fail("unexpected field on this block"); continue; }
    const title = block.title === undefined ? undefined : lint.string(path + ".title", block.title, 80);
    if (title === null) continue;
    const heading = title === undefined ? {} : { title };
    if (kind === "comparison") {
      const side = (name: "today" | "after"): BriefSide<PictureFile> | null => {
        const input = block[name];
        if (!isObj(input)) { fail("give the " + name + " side words or a picture"); return null; }
        const { figure: rawFigure, ...part } = input;
        const where = path + "." + name;
        const figure = rawFigure === undefined ? undefined : readFigure(rawFigure, where + ".figure");
        if (figure === null) return null;
        const fields = figure ? { figure } : {};
        if (part.kind === "picture") {
          const image = picture(part, where);
          return image && { ...image, ...fields };
        }
        if (part.kind !== "text" || Object.keys(part).some(k => k !== "kind" && k !== "text")) {
          fail("the " + name + " side needs a text block");
          return null;
        }
        const text = lint.string(where + ".text", part.text, 2000, true);
        return text === null ? null : { kind: "text", text, ...fields };
      };
      const today = side("today");
      const after = side("after");
      if (today && after) {
        if (!!today.figure !== !!after.figure) fail("give both sides a figure or neither");
        else blocks.push({ kind, ...heading, today, after });
      }
    } else if (kind === "copy" || kind === "example") {
      const text = lint.string(path + ".text", block.text, 2000, true);
      if (text === null) continue;
      if (kind === "copy" && redact && redact(text) !== text) {
        lint.error("copy_redacted", path + ".text", "the hub would hide part of this copy text; remove sensitive material");
        continue;
      }
      blocks.push({ kind, ...heading, text });
    } else {
      fail("choose example, comparison or copy");
    }
  }
  return blocks;
}

// A filing client only needs Examples to resolve local attachments.
// The hub owns the remaining checks, including date-only deadlines.
export function lintExamples(draft: unknown, redact?: (words: string) => string) {
  const lint = new Lint();
  const blocks = readBlocks(isObj(draft) ? draft.blocks : undefined, lint, redact);
  return { blocks, problems: lint.problems };
}

function readNumbers(raw: unknown, lint: Lint): BriefNumber[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.length || raw.length > BRIEF_NUMBER_LIMIT) {
    lint.error("number_rows", "numbers", `write 1 to ${BRIEF_NUMBER_LIMIT} rows or omit Numbers`);
    return undefined;
  }
  const caps = { label: 40, value: 40, checkedBy: 60, where: 120 } as const;
  return raw.flatMap((row: unknown, i) => {
    const path = `numbers[${i}]`;
    if (!isObj(row) || Object.keys(row).some(key => !Object.hasOwn(caps, key))) {
      lint.error("bad_number", path, "give only a number label, value, checker and source");
      return [];
    }
    const field = (key: keyof typeof caps, nullable = false) => {
      const rawValue = row[key];
      if (nullable && (rawValue === null || rawValue === "")) return null;
      const name = `${path}.${key}`;
      if (!isText(rawValue)) {
        lint.error("bad_number", name, nullable ? "use text or null" : "use text");
        return undefined;
      }
      const value = lint.string(name, rawValue, caps[key]);
      if (value === null) return undefined;
      if (TABLE_PIPE.test(value)) lint.error("bad_markdown", name, 'escape "|" inside a table cell');
      else if (endsInBareBackslash(value.trimEnd())) lint.error("bad_markdown", name, "no backslash at the end of a cell");
      else lint.inline(name, value);
      return value.trim();
    };
    const label = field("label");
    const value = field("value");
    const checker = field("checkedBy", true);
    const where = field("where", true);
    if (!label || !value || checker === undefined || where === undefined) return [];
    const checkedBy = checker === null ? null : numberChecker(checker);
    if (checkedBy !== null && where === null) {
      lint.error("bad_number", path + ".where", "give Where when someone checked the number");
      return [];
    }
    return [{ label, value, checkedBy, where: checkedBy === null ? null : where }];
  });
}

export function lintBrief(input: unknown, now: number, redact?: (words: string) => string): { brief: DecisionBrief<PictureFile> | null; problems: BriefProblem[] } {
  const lint = new Lint();
  if (!isObj(input)) {
    lint.error("missing_section", "root", "a brief is one object with the template's sections");
    return { brief: null, problems: lint.problems };
  }
  const { letter, answers, ...draft } = input;
  if (Object.hasOwn(input, "letter") && !isLetter(letter)) {
    lint.error("bad_letter", "letter", "give an exact v1 post approval snapshot within its field limits");
  } else if (isLetter(letter) && redact && letterHasRedactedField(letter, redact)) {
    lint.error("letter_redacted", "letter", "The letter contains something that looks like a key.");
  }
  const knownAnswers = isObj(answers) &&
    typeof answers.subject === "string" && Array.from(answers.subject).length <= 200 &&
    typeof answers.opening === "string" && Array.from(answers.opening).length <= 200
    ? { subject: answers.subject, opening: answers.opening } : null;
  if (answers != null && (!isLetter(letter) || !knownAnswers)) {
    lint.error("bad_letter", "answers", "give up to 200 characters each for the quoted subject and opening");
  }
  unknownKeys(lint, draft);

  // DB1: two to six options in the manager protocol's grammar, so every answer can be typed back as a tap line.
  const KEY = /^[A-Za-z0-9_-]{1,16}$/;
  const optionsIn = draft.options;
  const options: BriefOption[] = [];
  // One map from a lowercased key to the option's own key: every key check compares case-blind the same way (DB2 —
  // the headline names an option "in any case", the table heads uppercase the keys), and two keys that differ only
  // in case are one key twice.
  const keyOf = new Map<string, string>();
  let optionsBroken = !Array.isArray(optionsIn);
  if (!Array.isArray(optionsIn)) lint.error("missing_section", "options", "the section is missing; every section of the template is required");
  else if (optionsIn.length < 2) lint.error("no_options", "options", "a decision needs two to six options; \"do nothing\" counts when it is a real choice");
  else if (optionsIn.length > 6) lint.error("too_many_options", "options", `${optionsIn.length} options; the cap is six`);
  if (Array.isArray(optionsIn)) {
    optionsBroken ||= optionsIn.length < 2 || optionsIn.length > 6;
    for (let i = 0; i < optionsIn.length; i++) {
      const o = optionsIn[i]!;
      if (!isObj(o)) { lint.error("bad_option", `options[${i}]`, "an option is a key and a label"); optionsBroken = true; continue; }
      for (const sub of Object.keys(o)) {
        if (sub !== "key" && sub !== "label") lint.error("unknown_section", `options[${i}].${sub}`, `an option has no "${sub}" part; check the template`);
      }
      const { key, label } = o;
      // A label is one line: it heads a comparison column and names a tap button, and CONTROL keeps a newline as
      // prose on purpose (the multi-line fields), so the line break is refused here (DB1).
      if (!isText(key) || !KEY.test(key) || !isText(label) || blank(label) || CONTROL.test(label) || label.includes("\n")) {
        lint.error("bad_option", `options[${i}]`, "a key of letters, digits, - and _ (at most 16) and a one-line label of 1 to 40 characters");
        optionsBroken = true;
        continue;
      }
      if (keyOf.has(key.toLowerCase())) { lint.error("duplicate_option", `options[${i}]`, `option ${key} appears twice; keys must be unique, whatever the case`); optionsBroken = true; continue; }
      keyOf.set(key.toLowerCase(), key);
      if (label.length > 40) { lint.error("too_long", `options[${i}].label`, `${label.length} characters; the cap is 40`); options.push({ key, label }); continue; }
      // A label lands in briefMarkdown's table head and tap lines: no pipe may break the columns (DB7). The option
      // itself stands, as with a label past its cap, so the checks that follow see the same option set as the keys.
      if (label.includes("|")) { lint.error("bad_markdown", `options[${i}].label`, `a label can't hold "|"; it heads a column of the comparison`); options.push({ key, label }); continue; }
      lint.inline(`options[${i}].label`, label);
      options.push({ key, label });
    }
  }

  // DB2: one recommended option — named by its key whatever the case, kept as the option's own key — and the headline
  // names exactly that one, as "option <KEY>" in any case. When the options themselves are broken there is nothing to
  // recommend against yet: the asker fixes those first.
  let recommend = "";
  if (!optionsBroken) {
    const rec = isText(draft.recommend) ? keyOf.get(draft.recommend.toLowerCase()) : undefined;
    if (rec === undefined) {
      lint.error("no_recommendation", "recommend",
        isText(draft.recommend) ? `"${draft.recommend}" is not one of the option keys (${[...keyOf.values()].join(", ")})` : "name the key of the option you recommend");
    } else {
      recommend = rec;
    }
  }

  // DB3: a due time after the moment the brief is filed or restated, and the minutes it takes to read and decide.
  // A finite number outside Date's own range (±8.64e15 ms, the epoch times ECMA-262's time clip holds) is refused as
  // a problem, never thrown: the due_past message formats it with a Date, which RangeErrors there (DB10).
  let due = 0;
  if (draft.due === undefined || draft.due === null) lint.error("no_due", "due", "the decision needs a due date after now");
  else if (typeof draft.due !== "number" || !Number.isFinite(draft.due) || Math.abs(draft.due) > 8.64e15) lint.error("bad_due", "due", "a due is a time in ms since the epoch; the template reads a date alone as the end of that day");
  else if (draft.due <= now) lint.error("due_past", "due", `the due time is at ${new Date(draft.due).toISOString()}, not after now; pick one still ahead`);
  else due = draft.due;
  let minutes = 0;
  if (typeof draft.minutes !== "number" || !Number.isInteger(draft.minutes) || draft.minutes < 1 || draft.minutes > 30) {
    lint.error("bad_minutes", "minutes", "minutes to read and decide, a whole number from 1 to 30");
  } else minutes = draft.minutes;

  const topic = lint.string("topic", draft.topic, CAPS.topic);
  const headline = lint.string("headline", draft.headline, CAPS.headline);
  if (headline !== null) lint.inline("headline", headline);   // it becomes briefMarkdown's own title line (§4.5)
  if (recommend && headline !== null) {
    // "option <KEY>" with a word boundary, and only a token that is one of the brief's own keys (any case) names an
    // option: "adoption" and "the option with less risk" name none, whatever follows "option".
    const named = [...headline.matchAll(/\boption\s+([A-Za-z0-9_-]{1,16})/gi)]
      .map(m => (m[1] ?? "").toLowerCase())
      .filter(k => keyOf.has(k));
    const others = named.filter(k => k !== recommend.toLowerCase());
    if (named.length === 0) {
      lint.error("headline_option", "headline", `the headline names no option; name the one you recommend, as "option ${recommend}"`);
    } else if (others.length > 0) {
      lint.error("headline_option", "headline", `the headline names option ${others[0]!.toUpperCase()}, but recommend is ${recommend}; name the option you recommend`);
    }
  }
  const ask = isObj(draft.ask) ? draft.ask : {};
  const askText = lint.string("ask.text", ask.text, CAPS.askText, true);
  if (askText !== null) lint.markdown("ask.text", askText);
  const alternative = lint.string("ask.alternative", ask.alternative, CAPS.line);
  if (alternative !== null) lint.markdown("ask.alternative", alternative);
  const uncertainty = lint.string("ask.uncertainty", ask.uncertainty, CAPS.line);
  if (uncertainty !== null) lint.markdown("ask.uncertainty", uncertainty);
  const whyNow = lint.string("whyNow", draft.whyNow, CAPS.whyNow, true);
  if (whyNow !== null) lint.markdown("whyNow", whyNow);
  const why = isObj(draft.why) ? draft.why : {};
  const whyText = lint.string("why.text", why.text, CAPS.whyText, true);
  if (whyText !== null) lint.markdown("why.text", whyText);
  // Assumptions may be empty when no money appears (DB5); limits are the asker's commitment, at least one.
  const assumptions = lint.strings("why.assumptions", why.assumptions, CAPS.item, 0, CAPS.list);
  for (const [i, a] of (assumptions ?? []).entries()) lint.listItem(`why.assumptions[${i}]`, a);
  let downside: string | null = null;
  if (!isText(why.downside) || blank(why.downside)) {
    lint.error("no_downside", "why.downside", "state what happens if the assumptions are wrong; every brief has a downside case");
  } else if (why.downside.length > CAPS.line) {
    lint.error("too_long", "why.downside", `${why.downside.length} characters; the cap is ${CAPS.line}`);
  } else if (CONTROL.test(why.downside) || why.downside.includes("\n")) {
    lint.error("control_char", "why.downside", "control characters, or a line break in a one-line field");
  } else {
    downside = why.downside;
  }
  if (downside !== null) lint.inline("why.downside", downside);
  // One-line sections print inside a labelled or list line of briefMarkdown (§4.5) — or, for changeIf and ifNoAnswer,
  // as a section's whole body — so each is checked for the shape it lands in, as the Md fields are (DB7).
  const changeIf = lint.string("changeIf", draft.changeIf, CAPS.line);
  if (changeIf !== null) lint.markdown("changeIf", changeIf);
  const risk = isObj(draft.risk) ? draft.risk : {};
  const riskText = lint.string("risk.risk", risk.risk, CAPS.line);
  if (riskText !== null) lint.inline("risk.risk", riskText);
  const control = lint.string("risk.control", risk.control, CAPS.line);
  if (control !== null) lint.inline("risk.control", control);
  const authorizes = isObj(draft.authorizes) ? draft.authorizes : {};
  const limits = lint.strings("authorizes.limits", authorizes.limits, CAPS.item, 1, CAPS.list);
  for (const [i, l] of (limits ?? []).entries()) lint.listItem(`authorizes.limits[${i}]`, l);
  const freshApproval = lint.string("authorizes.freshApproval", authorizes.freshApproval, CAPS.line);
  if (freshApproval !== null) lint.inline("authorizes.freshApproval", freshApproval);
  const reviewPoint = lint.string("authorizes.reviewPoint", authorizes.reviewPoint, CAPS.line);
  if (reviewPoint !== null) lint.inline("authorizes.reviewPoint", reviewPoint);
  const ifNoAnswer = draft.ifNoAnswer === undefined || draft.ifNoAnswer === null
    ? null
    : lint.string("ifNoAnswer", draft.ifNoAnswer, CAPS.line);
  if (ifNoAnswer !== null) lint.markdown("ifNoAnswer", ifNoAnswer);

  // DB4: one column per option in their order, three to ten factor rows, no empty cell ("n/a" is a value), and a note
  // on what the numbers include.
  const comparison = isObj(draft.comparison) ? draft.comparison : {};
  const rowsIn = comparison.rows;
  if (!Array.isArray(rowsIn)) lint.error("missing_section", "comparison.rows", "the section is missing; every section of the template is required");
  else if (rowsIn.length < 3 || rowsIn.length > 10) lint.error("table_rows", "comparison.rows", `${rowsIn.length} factor rows; the comparison needs three to ten`);
  const rows: { factor: string; cells: string[] }[] = [];
  for (let i = 0; Array.isArray(rowsIn) && i < rowsIn.length; i++) {
    const row = isObj(rowsIn[i]) ? rowsIn[i] : {};
    for (const sub of Object.keys(row)) {
      if (sub !== "factor" && sub !== "cells") lint.error("unknown_section", `comparison.rows[${i}].${sub}`, `a factor row has no "${sub}" part; check the template`);
    }
    const factor = lint.string(`comparison.rows[${i}].factor`, row.factor, CAPS.factor);
    if (factor !== null && factor.includes("|")) {
      lint.error("bad_markdown", `comparison.rows[${i}].factor`, "a factor can't hold \"|\"; it would break the table's columns");
    } else if (factor !== null && endsInBareBackslash(factor)) {
      lint.error("bad_markdown", `comparison.rows[${i}].factor`, "no backslash at the end of a factor; it escapes the \"|\" that closes its cell");
    } else if (factor !== null) {
      lint.inline(`comparison.rows[${i}].factor`, factor);   // it lands in the table like its cells (§4.5)
    }
    const cellsIn = row.cells;
    let cells: string[] | null = Array.isArray(cellsIn) ? cellsIn : null;
    if (cells === null || (!optionsBroken && cells.length !== keyOf.size)) {
      lint.error("table_columns", `comparison.rows[${i}]`,
        `every row has one cell per option, in the order of the Decision list (${keyOf.size} options)`);
      cells = null;
    } else {
      const kept: string[] = [];
      for (let j = 0; j < cells.length; j++) {
        const cell = cells[j]!;
        if (!isText(cell) || blank(cell)) { lint.error("empty_cell", `comparison.rows[${i}].cells[${j}]`, "no empty cells: write a value, or \"n/a\" when there is none"); continue; }
        if (cell.length > CAPS.cell) { lint.error("too_long", `comparison.rows[${i}].cells[${j}]`, `${cell.length} characters; the cap is ${CAPS.cell}`); continue; }
        if (CONTROL.test(cell) || cell.includes("\n")) { lint.error("control_char", `comparison.rows[${i}].cells[${j}]`, "control characters, or a line break in a one-line field"); continue; }
        // A cell sits between the row's pipes in briefMarkdown: "|" in it would add a column, a second line would
        // leave the table, and a trailing backslash would escape the "|" that closes it — the same escape the
        // evidence label refuses (DB7).
        if (cell.includes("|")) { lint.error("bad_markdown", `comparison.rows[${i}].cells[${j}]`, "a cell can't hold \"|\"; it would break the table's columns"); continue; }
        if (endsInBareBackslash(cell)) { lint.error("bad_markdown", `comparison.rows[${i}].cells[${j}]`, "no backslash at the end of a cell; it escapes the \"|\" that closes its column"); continue; }
        lint.inline(`comparison.rows[${i}].cells[${j}]`, cell);
        kept.push(cell);
      }
      cells = kept;
    }
    if (factor !== null) rows.push({ factor, cells: cells ?? [] });
  }
  let note: string | null = null;
  if (!isText(comparison.note) || blank(comparison.note)) {
    lint.error("no_table_note", "comparison.note", "say under the table what the numbers include and leave out");
  } else if (comparison.note.length > CAPS.note) {
    lint.error("too_long", "comparison.note", `${comparison.note.length} characters; the cap is ${CAPS.note}`);
  } else if (CONTROL.test(comparison.note) || comparison.note.includes("\n")) {
    lint.error("control_char", "comparison.note", "control characters, or a line break in a one-line field");
  } else {
    note = comparison.note;
  }
  if (note !== null) lint.inline("comparison.note", note);

  const evidenceIn = Array.isArray(draft.evidence) ? draft.evidence : [];
  if (evidenceIn.length > CAPS.evidence) lint.error("too_long", "evidence", `${evidenceIn.length} items; the cap is ${CAPS.evidence}`);
  const evidence: { label: string; url: string }[] = [];
  for (let i = 0; i < evidenceIn.length; i++) {
    const item = isObj(evidenceIn[i]) ? evidenceIn[i] : {};
    const label = lint.string(`evidence[${i}].label`, item.label, CAPS.evidenceLabel);
    const url = lint.string(`evidence[${i}].url`, item.url, CAPS.evidenceUrl);
    // DB7 on an evidence link: https only, and a target briefMarkdown can write inside "[label](url)" without
    // breaking out of it — so nothing on the principal's devices reaches out over plain http or a spliced-in link.
    if (url !== null && !/^https:\/\//.test(url)) {
      lint.error("bad_link", `evidence[${i}].url`, `"${url}" is not an https address; evidence links stay https`);
      continue;
    }
    if (url !== null && !/^https:\/\/[^\s()]+$/.test(url)) {
      lint.error("bad_link", `evidence[${i}].url`, `"${url}" can't be written as a link's target; no spaces or brackets in it`);
      continue;
    }
    if (url !== null && endsInBareBackslash(url)) {
      lint.error("bad_link", `evidence[${i}].url`, `"${url}" can't be written as a link's target; a backslash at the end escapes the ")" that closes it`);
      continue;
    }
    if (label !== null) {
      if (/[[\]]/.test(label)) lint.error("bad_markdown", `evidence[${i}].label`, "no brackets in an evidence label; they would break the link it names");
      else if (endsInBareBackslash(label)) lint.error("bad_markdown", `evidence[${i}].label`, "no backslash at the end of an evidence label; it escapes the \"]\" that closes the link");
      else lint.inline(`evidence[${i}].label`, label);
    }
    if (label !== null && url !== null) evidence.push({ label, url });
  }

  const blocks = readBlocks(draft.blocks, lint, redact);
  const numbers = readNumbers(draft.numbers, lint);

  // DB5: a money figure anywhere in the brief needs at least one stated assumption. When the assumptions are missing
  // outright, that is named where they belong; this fires when they are there and empty.
  if (assumptions !== null && assumptions.length === 0 && stringsOf(draft).some(hasMoney)) {
    lint.error("money_without_assumption", "why.assumptions", "money appears in the brief; state at least one assumption behind the numbers");
  }

  // The whole brief, as JSON: one bound, so a brief can't be a page in disguise (§4.3).
  let size = 0;
  try { size = JSON.stringify(draft)?.length ?? 0; } catch { size = Infinity; }
  if (size > CAPS.brief) lint.error("too_long", "brief", `the brief is ${size} characters as JSON; the cap is ${CAPS.brief}`);

  if (lint.problems.some(p => p.level === "error")) return { brief: null, problems: lint.problems };

  // Warnings (DB10): they come back with the brief, one line each, and never refuse. A refused brief reports its
  // errors only — warnings about a brief that won't be filed are noise.
  const warn = (code: string, where: string, text: string) => lint.problems.push({ level: "warning", code, where, text });
  if (!Array.isArray(draft.evidence) || draft.evidence.length === 0) {
    warn("no_evidence", "evidence", "no evidence listed; link what backs the numbers");
  }
  const boldFigure = askText !== null && /\*\*[^*]*\d[^*]*\*\*|__[^_]*\d[^_]*__/.test(askText);
  if (!boldFigure) {
    warn("ask_no_bold_figure", "ask.text", "the ask carries no number in bold; put the key numbers in bold, the principal reads them first");
  } else if (numbers === undefined) {
    warn("ask_no_numbers", "numbers", "the ask has a number in bold; use Numbers to say who checked it and where");
  }
  if (whyNow !== null && !WHEN.test(whyNow)) {
    warn("why_now_no_date", "whyNow", "\"Why now\" names no date or time; say what forces the decision, and when");
  }
  if (changeIf !== null && !/\d/.test(changeIf)) {
    warn("change_if_vague", "changeIf", "\"What would change\" names no number or date; make it a condition someone can check");
  }
  const words = stringsOf(draft).join(" ").split(/\s+/).filter(Boolean).length;
  if (words / 200 > minutes) {
    warn("minutes_low", "minutes", `${words} words take about ${Math.ceil(words / 200)} minutes to read at 200 words a minute; minutes says ${minutes}`);
  }

  // No errors: the draft is the brief. The fields lint doesn't type itself (due, minutes) are checked where their
  // rules are (DB3); the optionals default as the wire schema reads them.
  const brief: DecisionBrief<PictureFile> = {
    topic: topic!, headline: headline!,
    ...(isLetter(letter) ? { letter, answers: knownAnswers } : {}),
    due, minutes,
    recommend,
    ask: { text: askText!, alternative: alternative!, uncertainty: uncertainty! },
    whyNow: whyNow!,
    ...(numbers ? { numbers } : {}),
    options,
    comparison: { rows, note: note! },
    why: { text: whyText!, assumptions: assumptions ?? [], downside: downside! },
    changeIf: changeIf!,
    risk: { risk: riskText!, control: control! },
    authorizes: { limits: limits ?? [], freshApproval: freshApproval!, reviewPoint: reviewPoint! },
    ifNoAnswer,
    ...(blocks ? { blocks } : {}),
    evidence,
    blocking: draft.blocking === true,
    project: isText(draft.project) ? draft.project : null,
    task: isText(draft.task) ? draft.task : null,
    ref: isText(draft.ref) ? draft.ref : null,
  };
  return { brief, problems: lint.problems };
}

const TASK_KEYS = new Set(["kind", "topic", "due", "minutes", "headline", "whyOnlyYou", "steps", "ifNoAnswer",
  "done", "doneLabel", "blocks", "blocking", "project", "task", "ref"]);

export function lintFiledBrief(draft: unknown, now: number, redact?: (words: string) => string):
  { brief: FiledBrief<PictureFile> | null; problems: BriefProblem[] } {
  if (!isObj(draft) || !Object.hasOwn(draft, "kind")) return lintBrief(draft, now, redact);
  const lint = new Lint();
  if (draft.kind !== "task") {
    lint.error("bad_kind", "kind", "use kind: task for a task, or omit kind for a decision");
    return { brief: null, problems: lint.problems };
  }
  for (const key of Object.keys(draft)) {
    if (!TASK_KEYS.has(key)) lint.error("unknown_section", key, "remove it and use the headings and fields from morndo-decide template --task");
  }
  const topic = lint.string("topic", draft.topic, CAPS.topic);
  const headline = lint.string("headline", draft.headline, CAPS.headline);
  if (draft.done !== undefined && draft.doneLabel !== undefined && draft.done !== draft.doneLabel) {
    lint.error("conflicting_done", "done / doneLabel", "give one done word or use the same words in done and doneLabel");
  }
  const doneField = draft.doneLabel !== undefined ? "doneLabel" : "done";
  const doneLabel = draft[doneField] === undefined ? "Done" : lint.string(doneField, draft[doneField], 24);
  for (const [where, text] of [["topic", topic], ["headline", headline], [doneField, doneLabel]] as const) {
    if (text !== null) lint.inline(where, text);
  }
  const prose = (where: string, value: unknown, cap: number) => {
    const text = lint.string(where, value, cap, true);
    if (text) lint.markdown(where, text);
    return text;
  };
  const whyOnlyYou = prose("Why only you", draft.whyOnlyYou, CAPS.whyText);
  const ifNoAnswer = prose("If you do nothing", draft.ifNoAnswer, CAPS.line);
  const steps = lint.strings("Steps", draft.steps, CAPS.item, 1, 9);
  steps?.forEach((step, index) => lint.listItem(`Steps[${index + 1}]`, step));
  const { due, minutes } = draft;
  if (typeof due !== "number" || !Number.isFinite(due) || Math.abs(due) > 8.64e15) {
    lint.error("bad_due", "due", "give a future date or instant");
  } else if (due <= now) lint.error("due_past", "due", "pick a due time still ahead");
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 240) {
    lint.error("bad_minutes", "minutes", "give a whole number from 1 to 240");
  }
  if (draft.blocking !== undefined && typeof draft.blocking !== "boolean") {
    lint.error("bad_blocking", "blocking", "write true or false, or omit blocking");
  }
  const optional = (key: "project" | "task" | "ref") => draft[key] === undefined || draft[key] === null
    ? null : lint.string(key, draft[key], CAPS.line);
  const project = optional("project"), task = optional("task"), ref = optional("ref");
  const blocks = readBlocks(draft.blocks, lint, redact);
  if (JSON.stringify(draft).length > CAPS.brief) lint.error("too_long", "brief", `keep the task within ${CAPS.brief} characters`);
  if (lint.problems.length) return { brief: null, problems: lint.problems };

  const warn = (code: string, where: string, text: string) => lint.problems.push({ level: "warning", code, where, text });
  if ((due as number) - now < (minutes as number) * 60_000) {
    warn("due_before_estimate", "minutes", "the task is due in fewer minutes than its estimate. Move the due time or shorten the task");
  }
  if (steps!.some(step => /\b(?:password|secret|token)s?\b/i.test(step))) {
    warn("secret_request", "Steps", "use a secret request (morndo-secrets request) if the agent needs a password, secret or token");
  }
  return {
    brief: { kind: "task", topic: topic!, headline: headline!, whyOnlyYou: whyOnlyYou!, steps: steps!, ifNoAnswer: ifNoAnswer!,
      doneLabel: doneLabel!, due: due as number, minutes: minutes as number, blocking: draft.blocking === true, project, task, ref,
      ...(blocks ? { blocks } : {}) },
    problems: lint.problems,
  };
}

// The compact card (design §4.4): what every ask, brief-backed or plain, becomes on the principal's list. Derived from
// the ask alone, never sent: one derivation for the phone, the desktop and the hub, so they cannot disagree. The
// clause split of a long title is the phone's own rule (apps/web/src/lib/phone/brief.ts), moved into the domain.
const TITLE_MAX = 60;
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

// A title from a long text: its first clause, up to a full stop or "?" or "!" followed by a space or the end, a colon,
// a semicolon or an opening bracket ("recipes.index" or "www.example.com" don't end it); at most 60 characters, cut at
// a word. `rest`: what isn't in the title, or the whole text when the title had to be cut.
export function clause(text: string): { title: string; rest: string | null } {
  const t = oneLine(text);
  const m = /^(.+?)(?:([?!])(?:\s|$)|\.(?:\s|$)|:\s|;\s|\s\()/.exec(t);
  const head = m ? `${m[1] ?? ""}${m[2] ?? ""}`.trim() : t;
  const restAt = m ? (m[0].endsWith("(") ? m[0].length - 1 : m[0].length) : t.length;
  if (head.length <= TITLE_MAX) {
    const rest = t.slice(restAt).trim();
    return { title: head, rest: rest || null };
  }
  const cut = head.slice(0, TITLE_MAX - 1);
  const word = cut.lastIndexOf(" ");
  return { title: `${(word > 20 ? cut.slice(0, word) : cut).replace(/[\s,.;:–-]+$/, "")}…`, rest: t };
}

export type QuickAnswer = { key: string; label: string };
export type CompactCard = {
  topic: string;                      // ≤ 60, one line
  headline: string | null;            // one line: what the principal is asked
  recommended: string | null;         // the recommended option's label
  due: number | null;
  minutes: number | null;
  spend: boolean;                     // a money figure appears in the ask
  quickAnswers: QuickAnswer[];        // the tappable answers, the recommended one first
  hasBrief: boolean;
};

/** Inline actions use the summary the surface already shows. */
export function quickDecisionLabel(
  surface: "brief" | "decide" | "topic",
  decision: {
    approveLabel: string; rule?: unknown; need?: string | null;
    doneLabel?: string | null; options?: readonly unknown[] | null; blocks?: readonly unknown[] | null;
    letter?: unknown; letterDelivery?: unknown; letterSummary?: unknown;
  },
): string {
  if (decision.letter || decision.letterDelivery || decision.letterSummary) return "";
  if (surface === "topic") return decision.approveLabel;
  if (surface === "brief" && decision.rule != null) return "Approve";
  if (decision.need === "task" && !decision.options?.length) return decision.doneLabel ?? "Done";
  return decision.blocks?.length ? "" : decision.approveLabel;
}

export function cardOf(item: Ask & { brief: DecisionBrief<Picture> | null }): CompactCard {
  const { brief } = item;
  if (brief) {
    // Money and examples both call for a read before deciding. The badge reports spend alone.
    const blocks = readableBlocks(brief);
    const spend = stringsOf({ ...brief, blocks, context: item.context }).some(hasMoney);
    const recommended = brief.options.find(o => o.key === brief.recommend) ?? null;
    const ordered = recommended ? [recommended, ...brief.options.filter(o => o !== recommended)] : brief.options;
    return {
      topic: brief.topic, headline: brief.headline,
      recommended: recommended?.label ?? null,
      due: brief.due, minutes: brief.minutes,
      spend,
      quickAnswers: spend || blocks.length ? [] : ordered.map(o => ({ key: o.key, label: o.label })),
      hasBrief: true,
    };
  }
  // An empty or whitespace-only short form is no short form (today's rule, apps/web/src/lib/phone/brief.ts): the
  // title's first clause takes over, as on the phone.
  const own = item.shortTitle?.trim() ? oneLine(item.shortTitle) : null;
  const split = own === null ? clause(item.title) : null;
  // Q2's default, also when the brief itself is out of sight — an old app, or the wire's null fallback: an ask with a
  // money figure in what it shows (a brief the hub filed carries the whole case in `details`) is read and decided, not
  // tapped, so spend is never approved from a three-line card.
  const spend = stringsOf([
    item.title, item.shortTitle, item.summary, item.details, item.context, item.recommendation, item.ifNoAnswer,
    ...item.options.map(option => [option.label, option.detail]),
  ]).some(hasMoney);
  return {
    topic: own ?? split!.title,
    headline: item.summary?.trim() ? oneLine(item.summary) : split?.rest ?? null,
    recommended: item.answerBy === "tap" ? item.options[0]?.label ?? null : null,
    due: item.deadline,
    minutes: item.minutes,
    spend,
    quickAnswers: item.answerBy === "tap" && !spend ? item.options.map(o => ({ key: o.key, label: o.label })) : [],
    hasBrief: false,
  };
}

const numberedSteps = (steps: string[]) => steps.map((step, i) => `${i + 1}. ${step}`).join("\n");

// The full decision page keeps the headline on the card, the answers on the buttons and the deadline in the bar.
export function briefSections(brief: FiledBrief<Picture>): { context: string | null; sections: { title: string; text: string }[] } {
  if (isTaskBrief(brief)) return { context: null, sections: [
    { title: "Why only you", text: brief.whyOnlyYou },
    { title: "Steps", text: numberedSteps(brief.steps) },
    { title: "If you do nothing", text: brief.ifNoAnswer },
  ] };
  const sections: { title: string; text: string }[] = [];
  function section(title: string, ...paragraphs: string[]) {
    const text = paragraphs.filter(p => p.trim()).join("\n\n");
    if (text) sections.push({ title, text });
  }
  const list = (items: string[]) => items.map(item => "- " + item).join("\n");
  // The reader splits on literal pipes before interpreting inline markdown.
  const cell = (value: string) => value.replace(/\r\n?|\n|\u0085|\u2028|\u2029/g, " ").replaceAll("|", "&#124;");
  const row = (cells: string[]) => "| " + cells.map(cell).join(" | ") + " |";
  const { ask, why, comparison, risk, authorizes } = brief;
  const context = [ask.text, "**Alternative:** " + ask.alternative, "**Main uncertainty:** " + ask.uncertainty].join("\n\n");
  section("Why now", brief.whyNow);
  const table = [
    row(["Factor", ...brief.options.map(o => o.key === brief.recommend ? o.label + " · recommended" : o.label)]),
    row(["---", ...brief.options.map(() => "---")]),
    ...comparison.rows.map(r => row([r.factor, ...r.cells])),
  ];
  section("Options compared", table.join("\n"), "**Note:** " + comparison.note);
  section("Why the recommendation", why.text,
    why.assumptions.length ? "**Assumptions:**\n" + list(why.assumptions) : "",
    "**Downside case:** " + why.downside, "**What would change the recommendation:** " + brief.changeIf);
  section("Risk and control", "**Risk:** " + risk.risk, "**Control:** " + risk.control);
  section("What your approval allows", list(authorizes.limits),
    "**Needs fresh approval:** " + authorizes.freshApproval, "**Review point:** " + authorizes.reviewPoint);
  section("Evidence", list(brief.evidence.map(e => '[' + e.label + '](' + e.url + ')')));
  return { context, sections };
}

export function pictureName(n: number, p: BriefPicture) {
  return "picture-" + n + (p.id.endsWith(".jpg") ? ".jpg" : ".png");
}

// A stored case can come from a newer writer. Filing stays strict. Keep
// a readable half of a comparison with its label when its partner is new.
export function readableBlocks<P extends Picture>(brief: Pick<DecisionBrief<P>, "blocks">): BriefBlock<P>[] {
  const blocks: BriefBlock<P>[] = [];
  for (const block of brief.blocks ?? []) {
    switch (block.kind) {
      case "example": case "copy": case "picture":
        blocks.push(block);
        break;
      case "comparison": {
        const known = (part: BriefSide<P>) => part?.kind === "text" || part?.kind === "picture";
        const today = known(block.today);
        const after = known(block.after);
        if (today && after) blocks.push(block);
        else if (today || after) {
          let label = today ? "Today" : "After";
          const part = today ? block.today : block.after;
          if (part.figure) label = [label, part.figure.value, part.figure.note].filter(Boolean).join(", ");
          if (part.kind === "text") blocks.push({ kind: "example", title: label, text: part.text });
          else {
            const image = { ...part, caption: label + ": " + part.caption };
            delete image.figure;
            blocks.push(image);
          }
        }
        break;
      }
    }
  }
  return blocks;
}

export function briefPictures<P extends Picture>(brief: Pick<DecisionBrief<P>, "blocks">): P[] {
  const pictures: P[] = [];
  for (const block of readableBlocks(brief)) {
    if (block.kind === "picture") pictures.push(block);
    if (block.kind === "comparison") {
      if (block.today.kind === "picture") pictures.push(block.today);
      if (block.after.kind === "picture") pictures.push(block.after);
    }
  }
  return pictures;
}

export function briefNumbersTable(numbers: readonly BriefNumber[]): string {
  return [
    "| " + BRIEF_NUMBER_COLUMNS.join(" | ") + " |",
    "|---|---|---|---|",
    ...numbers.map(({ label, value, checkedBy, where }) =>
      `| ${label} | ${value} | ${checkedBy ?? "Not checked"} | ${where ?? ""} |`),
  ].join("\n");
}

// The brief's text for older apps and CLI show (§4.5), with each form's headings in order.
export function briefMarkdown(brief: FiledBrief<BriefPicture | PictureFile>): string {
  function literal(label: string, text: string, title?: string): string {
    const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), m => m[0].length));
    const fence = "`".repeat(longest + 1);
    return [label + ":" + (title ? " " + title : ""), fence, text, fence].join("\n");
  }
  let n = 0;
  const escape = (s: string) => s.replaceAll("|", "\\|");
  function picture(p: BriefPicture | PictureFile) {
    return "Picture: " + ("file" in p ? escape(p.file) : pictureName(++n, p)) + " | " + escape(p.caption) + " | " + escape(p.alt);
  }
  function side(label: string, part: BriefSide<BriefPicture | PictureFile>, title?: string) {
    const content = part.kind === "picture"
      ? label + ":" + (title ? " " + title : "") + "\n" + picture(part)
      : literal(label, part.text, title);
    const figure = part.figure;
    if (!figure) return content;
    return content + "\nFigure: " + escape(figure.value) + (figure.note ? " | " + escape(figure.note) : "");
  }
  const examples = readableBlocks(brief).map(b => {
    if (b.kind === "picture") return picture(b);
    if (b.kind === "comparison") return [side("Today", b.today, b.title), side("After", b.after)].join("\n");
    return literal(b.kind === "copy" ? "Copy" : "Example", b.text, b.title);
  });
  if (isTaskBrief(brief)) return [
    ["---", "kind: task", `topic: ${brief.topic}`, `due: ${new Date(brief.due).toISOString()}`, `minutes: ${brief.minutes}`,
      `done: ${brief.doneLabel}`, ...(brief.blocking ? ["blocking: true"] : []),
      ...(["project", "task", "ref"] as const).flatMap(key => brief[key] === null ? [] : [`${key}: ${brief[key]}`]), "---"],
    [`# ${brief.headline}`],
    ...briefSections(brief).sections.map(({ title, text }) => [`## ${title}`, text]),
    ...(examples.length ? [["## Examples", examples.join("\n\n")]] : []),
  ].map(block => block.join("\n")).join("\n\n");
  const table = [
    `| Factor | ${brief.options.map(o => `${o.key.toUpperCase()} · ${o.label}`).join(" | ")} |`,
    `|---|${brief.options.map(() => "---").join("|")}|`,
    ...brief.comparison.rows.map(r => `| ${r.factor} | ${r.cells.join(" | ")} |`),
  ];
  const blocks: string[][] = [
    [`# ${brief.headline}`],
    ["## The ask", brief.ask.text],
    [`Alternative: ${brief.ask.alternative}`, `Main uncertainty: ${brief.ask.uncertainty}`],
    ["## Why now", brief.whyNow],
    ...(brief.numbers?.length ? [["## Numbers", briefNumbersTable(brief.numbers)]] : []),
    ["## Options compared", ...table],
    [`Note: ${brief.comparison.note}`],
    ["## Why the recommendation", brief.why.text],
    ...(brief.why.assumptions.length > 0 ? [["Assumptions:", ...brief.why.assumptions.map(a => `- ${a}`)]] : []),
    [`Downside case: ${brief.why.downside}`],
    ["## What would change the recommendation", brief.changeIf],
    ["## Main risk and control", `Risk: ${brief.risk.risk}`, `Control: ${brief.risk.control}`],
    ["## What approval authorizes", "Limits:", ...brief.authorizes.limits.map(l => `- ${l}`)],
    [`Needs fresh approval: ${brief.authorizes.freshApproval}`, `Review point: ${brief.authorizes.reviewPoint}`],
    ...(brief.ifNoAnswer !== null ? [["## If no decision by the due date", brief.ifNoAnswer]] : []),
    ["## Decision", ...brief.options.map(o => `- [${o.key}] ${o.label}`)],
    ...(brief.evidence.length > 0 ? [["## Evidence", ...brief.evidence.map(e => `- [${e.label}](${e.url})`)]] : []),
    ...(examples.length ? [["## Examples", examples.join("\n\n")]] : []),
  ];
  return blocks.map(b => b.join("\n")).join("\n\n");
}

// The Ask a filed brief becomes (§4.5): everything an app that doesn't know `brief` reads is filled from the brief, so
// an old phone shows the whole case behind More and an old desktop under "Why the manager asks". The recommended
// option comes first (the manager's protocol); the hub tracks it (E14). `briefVersion` rides along for the wire.
export function askFromBrief(id: string, brief: FiledBrief<BriefPicture | PictureFile>, asker: Asker, version: number, at: number): Ask & { briefVersion: number } {
  if (isTaskBrief(brief)) return {
    id: escalationId(id), asker, need: "time",
    title: brief.headline, shortTitle: brief.headline, summary: brief.whyOnlyYou,
    minutes: brief.minutes, link: null, details: numberedSteps(brief.steps), context: null, contextKind: "markdown",
    options: [], answerBy: "words", recommendation: null, doneLabel: brief.doneLabel,
    ifNoAnswer: brief.ifNoAnswer, deadline: brief.due, blocking: brief.blocking, project: brief.project,
    askedAt: at, messageId: null, tracking: "hub", briefVersion: version,
  };
  const recommended = brief.options.find(o => o.key === brief.recommend) ?? brief.options[0]!;
  const options = [recommended, ...brief.options.filter(o => o !== recommended)]
    .map(o => ({ key: o.key, label: o.label, detail: null }));
  return {
    id: escalationId(id), asker, need: "decision",
    title: brief.headline, shortTitle: brief.topic, summary: brief.headline,
    minutes: brief.minutes, link: null, details: briefMarkdown(brief),
    context: null, contextKind: "markdown",
    options, answerBy: "tap", recommendation: brief.headline,
    ifNoAnswer: brief.ifNoAnswer, deadline: brief.due,
    blocking: brief.blocking, project: brief.project,
    askedAt: at, messageId: null, tracking: "hub",
    briefVersion: version,
  };
}
