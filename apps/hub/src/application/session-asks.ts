// A session lane's open action as the board shows it, and the board's answer as the session takes it (hub relay R6,
// R6a; round 05's ruling on multi-question asks, round 07's on approvals). Pure: no fleet, no store.
// - A permission shows what will run (shownInput): for Bash the command; for Write, Edit, MultiEdit and NotebookEdit
//   the file and the content or the edit; for any other tool its input as compact JSON. Every other field of the input
//   follows as `name: value`, and one that loosens a safeguard (dangerouslyDisableSandbox: true) is the first line
//   (round 09). The agent's description and reason follow as lines of their own, in the agent's words. Only literal
//   key material in it is blanked, and said to be hidden (redactLiteralKeyMaterial: a value that runs anything is
//   shown whole); characters a screen would not show are written as \u{…}. Up to SHOWN_LINES lines and SHOWN_CHARS
//   characters it offers Allow and Deny; past either it is shown cut, offers Deny only, and is answered in the lane
//   (`inLane`). Words deny it with those words for Claude.
// - A plan offers Approve and Reject; words reject it with those words as the feedback.
// - A question of one question shows that question and its choices, keyed by the question's own text. An ask of
//   several questions offers no choice and no words: it lists them, one line each with what a screen would not show
//   written out, and is answered in the lane (`inLane`).
// No answer carries an input's fingerprint. The session asks for one only for an input past its own 64 KiB cut
// (crates/sessions/src/engine/answer.rs, is_cut_somewhere), and the board never offers Allow for one past its limit.
import { redactKeyMaterial, redactLiteralKeyMaterial } from "@morndo/protocol";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** The board shows at most this much of what a permission will run; past it, the ask is answered in the lane. */
export const SHOWN_LINES = 40;
export const SHOWN_CHARS = 4000;
const TITLE_CHARS = 200;

export type SessionQuestion = { question: string; header: string | null; options: { label: string; description: string | null }[]; multiSelect: boolean };

export type SessionAsk = {
  actionId: string;
  kind: "permission" | "question" | "plan";
  title: string;
  toolName: string;
  description: string | null;
  reason: string | null;
  plan: string | null;
  questions: SessionQuestion[];
  /** The tool's input, as the session's view of the action has it. */
  input: unknown;
  /** The session cut this input or plan for a client's view (its 64 KiB limit). */
  truncated: boolean;
  requestedAt: number;
};

/** The session protocol's Answer, as session.answer takes it. */
export type SessionAnswer =
  | { kind: "allow" }
  | { kind: "deny"; message: string }
  | { kind: "answers"; answers: Record<string, string | string[]> }
  | { kind: "approvePlan" }
  | { kind: "rejectPlan"; feedback: string };

export type AskView = {
  title: string;
  context: string | null;
  contextKind: "markdown" | "screen";
  options: { key: string; label: string; detail: string | null }[];
  answerBy: "tap" | "screen";
  /** Answered in the lane, not on the board: the board names the lane. */
  inLane: boolean;
};

const DENIED = "Declined from the board.";
const REJECTED = "Rejected from the board.";

/** A pending action of the session protocol, read. Null for one of no kind the board knows. */
export function sessionAskOf(raw: unknown): SessionAsk | null {
  if (!isRecord(raw)) return null;
  const actionId = text(raw.actionId);
  const kind = raw.kind === "permission" || raw.kind === "question" || raw.kind === "plan" ? raw.kind : null;
  if (actionId === null || kind === null) return null;
  const questions: SessionQuestion[] = Array.isArray(raw.questions) ? raw.questions.flatMap(q => {
    if (!isRecord(q) || typeof q.question !== "string" || q.question.length === 0) return [];
    const options = Array.isArray(q.options) ? q.options.flatMap(o => (isRecord(o) && typeof o.label === "string" && o.label.length > 0
      ? [{ label: o.label, description: text(o.description) }] : [])) : [];
    return [{ question: q.question, header: text(q.header), options, multiSelect: q.multiSelect === true }];
  }) : [];
  const at = typeof raw.requestedAt === "string" ? Date.parse(raw.requestedAt) : Number.NaN;
  const toolName = text(raw.toolName) ?? "";
  return {
    actionId, kind, title: text(raw.title) ?? (toolName || "A question"), toolName,
    description: text(raw.description), reason: text(raw.reason), plan: text(raw.plan), questions,
    input: raw.input, truncated: raw.truncated === true,
    requestedAt: Number.isFinite(at) ? at : 0,
  };
}

// What a screen would not show, written out, as the domain's cards take it (packages/domain/src/card.ts): controls
// other than a line break and a tab, format characters (a direction override, a zero-width or tag character), the
// default-ignorable ones (a Hangul filler, a variation selector) and the Unicode line and paragraph separators.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const visible = (s: string) => s.replace(UNSEEN, ch => (ch === "\n" || ch === "\t" ? ch : `\\u{${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`));
// A terminal's colour codes go: ESC, "[", the numbers, the final letter.
function uncoloured(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 0x1b && s[i + 1] === "[") {
      let j = i + 2;
      while (j < s.length && /[0-9;?]/.test(s[j] ?? "")) j++;
      while (j < s.length && /[ -/]/.test(s[j] ?? "")) j++;
      if (j < s.length && /[@-~]/.test(s[j] ?? "")) { i = j; continue; }
    }
    out += s[i] ?? "";
  }
  return out;
}
// The agent's own words, on one line: colour codes go, any other control is a space, and the rest is written out.
const said = (s: string) => visible(uncoloured(s).replace(/\p{Cc}/gu, " ")).replace(/\s+/g, " ").trim();

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const block = (label: string, body: string) => `${label}\n${body}`;

// A field that loosens a safeguard, by its name (dangerouslyDisableSandbox; one that bypasses, disables or skips a
// check), set to anything but off.
const LOOSENS = /^dangerous|unsafe|insecure|bypass|disable|skip|no[-_]?verify/i;
const loosens = (name: string, value: unknown) => LOOSENS.test(name) && value !== false && value !== null && value !== "" && value !== 0;
const field = (name: string, value: unknown) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value) ?? String(value)}`;

/**
 * What a permission will run, as the board shows it, and the line that names it in the title: the tool's main field
 * laid out for it, then every other field of the input as `name: value`, a field that loosens a safeguard first of
 * all. `description`: the action's own, shown as the agent's words, so a Bash input's equal `description` is not
 * repeated.
 */
export function shownInput(toolName: string, input: unknown, description: string | null = null): { lines: string; headline: string } {
  const main = mainInput(toolName, input);
  if (!isRecord(input)) return main;
  const rest = Object.entries(input).filter(([name, value]) => !main.shown.has(name) && !(toolName === "Bash" && name === "description" && value === description));
  const first = rest.filter(([name, value]) => loosens(name, value)).map(([name, value]) => field(name, value));
  const after = main.shown.size === 0 ? [] : rest.filter(([name, value]) => !loosens(name, value)).map(([name, value]) => field(name, value));
  return { lines: [...first, main.lines, ...after].join("\n"), headline: main.headline };
}

// The main field of the input, laid out for its tool, and the fields that layout shows (none for the JSON of it all).
function mainInput(toolName: string, input: unknown): { lines: string; headline: string; shown: Set<string> } {
  const inp = isRecord(input) ? input : null;
  const path = inp ? str(inp.file_path) : null;
  if (toolName === "Bash" && inp && str(inp.command) !== null) {
    const command = str(inp.command) ?? "";
    return { lines: command, headline: command.split("\n")[0] ?? "", shown: new Set(["command"]) };
  }
  if (toolName === "Write" && inp && path !== null && str(inp.content) !== null) {
    const content = str(inp.content) ?? "";
    return { lines: `File: ${path}\n${block("Content:", content.length > 0 ? content : "(empty)")}`, headline: path, shown: new Set(["file_path", "content"]) };
  }
  if (toolName === "Edit" && inp && path !== null && str(inp.old_string) !== null && str(inp.new_string) !== null && (inp.replace_all === undefined || typeof inp.replace_all === "boolean")) {
    const every = inp.replace_all === true ? " (every occurrence)" : "";
    return {
      lines: `File: ${path}\n${block(`Replace${every}:`, str(inp.old_string) ?? "")}\n${block("With:", str(inp.new_string) ?? "")}`, headline: path,
      shown: new Set(["file_path", "old_string", "new_string", "replace_all"]),
    };
  }
  // An edit with a field this layout does not show is shown as the JSON of it all.
  const plainEdit = (e: unknown) => isRecord(e) && str(e.old_string) !== null && str(e.new_string) !== null
    && (e.replace_all === undefined || typeof e.replace_all === "boolean") && Object.keys(e).every(k => k === "old_string" || k === "new_string" || k === "replace_all");
  if (toolName === "MultiEdit" && inp && path !== null && Array.isArray(inp.edits) && inp.edits.every(plainEdit)) {
    const edits = inp.edits as Record<string, unknown>[];
    const parts = edits.map((e, i) => {
      const every = e.replace_all === true ? " (every occurrence)" : "";
      return `${block(`Edit ${i + 1} of ${edits.length}, replace${every}:`, str(e.old_string) ?? "")}\n${block("With:", str(e.new_string) ?? "")}`;
    });
    return { lines: [`File: ${path}`, ...parts].join("\n"), headline: path, shown: new Set(["file_path", "edits"]) };
  }
  if (toolName === "NotebookEdit" && inp && str(inp.notebook_path) !== null && str(inp.new_source) !== null) {
    const notebook = str(inp.notebook_path) ?? "";
    const head = [`Notebook: ${notebook}`, ...(str(inp.cell_id) !== null ? [`Cell: ${str(inp.cell_id)}`] : []), ...(str(inp.edit_mode) !== null ? [`Mode: ${str(inp.edit_mode)}`] : [])];
    const shown = new Set(["notebook_path", "new_source", ...(str(inp.cell_id) !== null ? ["cell_id"] : []), ...(str(inp.edit_mode) !== null ? ["edit_mode"] : [])]);
    return { lines: [...head, block("Source:", str(inp.new_source) ?? "")].join("\n"), headline: notebook, shown };
  }
  const json = input === undefined ? "(no input)" : JSON.stringify(input) ?? "(no input)";
  return { lines: json, headline: json, shown: new Set() };
}

const counted = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** `text` cut to the board's limit: what is shown, and how much was left out (null when all of it is shown). */
export function cutToLimit(text: string): { shown: string; more: { lines: number; chars: number } | null } {
  const lines = text.split("\n");
  const out: string[] = [];
  let chars = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (out.length === SHOWN_LINES) return { shown: out.join("\n"), more: { lines: lines.length - i, chars: 0 } };
    if (chars + line.length > SHOWN_CHARS) {
      const room = Math.max(0, SHOWN_CHARS - chars);
      let cut = line.slice(0, room);
      if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);             // never half a character
      out.push(`${cut}…`);
      return { shown: out.join("\n"), more: { lines: lines.length - i - 1, chars: line.length - cut.length } };
    }
    out.push(line);
    chars += line.length + 1;
  }
  return { shown: text, more: null };
}

function permissionView(ask: SessionAsk): AskView {
  const raw = shownInput(ask.toolName, ask.input, ask.description);
  const blanked = redactLiteralKeyMaterial(raw.lines);
  const hidden = blanked !== raw.lines;
  const full = visible(blanked);
  const { shown, more } = cutToLimit(full);
  const inLane = more !== null || ask.truncated;
  const leftOut = more === null ? [] : [
    more.lines > 0
      ? `… ${ask.truncated ? "at least " : ""}${counted(more.lines, "more line", "more lines")} not shown.`
      : `… ${ask.truncated ? "at least " : ""}${counted(more.chars, "more character", "more characters")} not shown.`,
  ];
  const lines = [
    shown,
    ...leftOut,
    ...(more === null && ask.truncated ? ["… the session cut the rest of it."] : []),
    ...(hidden ? ["A secret in it is hidden here."] : []),
    ...(inLane ? ["Too long to allow from here: open the lane to see all of it."] : []),
    ...(ask.description ? [`The agent says: ${said(redactKeyMaterial(ask.description))}`] : []),
    ...(ask.reason ? [`Why it asks: ${said(redactKeyMaterial(ask.reason))}`] : []),
  ];
  const first = visible(redactLiteralKeyMaterial(raw.headline)).split("\n")[0] ?? "";
  const headline = first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : first;
  return {
    title: headline ? `${ask.title}: ${headline}` : ask.title,
    context: lines.join("\n"),
    contextKind: "screen",
    options: inLane ? [{ key: "deny", label: "Deny", detail: null }] : [{ key: "allow", label: "Allow", detail: null }, { key: "deny", label: "Deny", detail: null }],
    answerBy: "tap",
    inLane,
  };
}

/** How the board shows the ask. */
export function sessionAskView(ask: SessionAsk): AskView {
  if (ask.kind === "permission") return permissionView(ask);
  if (ask.kind === "plan") {
    return {
      title: "Approve the plan?",
      context: ask.plan,
      contextKind: "markdown",
      options: [{ key: "approve", label: "Approve", detail: null }, { key: "reject", label: "Reject", detail: null }],
      answerBy: "tap",
      inLane: false,
    };
  }
  const [first, ...rest] = ask.questions;
  if (!first) return { title: ask.title, context: null, contextKind: "markdown", options: [], answerBy: "tap", inLane: false };
  if (rest.length > 0) {
    return {
      title: `${ask.questions.length} questions to answer in the lane`,
      context: ask.questions.map(q => `- ${said(q.question)}`).join("\n"),
      contextKind: "screen",
      options: [],
      answerBy: "screen",
      inLane: true,
    };
  }
  return {
    title: first.question,
    context: null,
    contextKind: "markdown",
    options: first.options.map((o, i) => ({ key: String(i + 1), label: o.label, detail: o.description })),
    answerBy: "tap",
    inLane: false,
  };
}

/** Why the board does not take an answer to this ask, in the words the person reads; null when it does. */
export function sessionAskRefusal(ask: SessionAsk): string | null {
  if (ask.kind === "question" && ask.questions.length > 1) return `Answer this in the lane: it asks ${ask.questions.length} questions.`;
  return null;
}

/** The board's choice as the session's answer, or null when it fits no answer of this ask. */
export function sessionAnswerOf(ask: SessionAsk, choice: { kind: "option"; key: string } | { kind: "words"; text: string }): SessionAnswer | null {
  const words = choice.kind === "words" ? choice.text.trim() : "";
  if (ask.kind === "permission") {
    if (choice.kind === "words") return words ? { kind: "deny", message: words } : null;
    if (choice.key === "allow") return sessionAskView(ask).inLane ? null : { kind: "allow" };
    if (choice.key === "deny") return { kind: "deny", message: DENIED };
    return null;
  }
  if (ask.kind === "plan") {
    if (choice.kind === "words") return words ? { kind: "rejectPlan", feedback: words } : null;
    if (choice.key === "approve") return { kind: "approvePlan" };
    if (choice.key === "reject") return { kind: "rejectPlan", feedback: REJECTED };
    return null;
  }
  const [first, ...rest] = ask.questions;
  if (!first || rest.length > 0) return null;
  let value: string | null = null;
  if (choice.kind === "words") value = words || null;
  else {
    const index = /^[1-9]\d*$/.test(choice.key) ? Number(choice.key) - 1 : -1;
    value = first.options[index]?.label ?? null;
  }
  if (value === null) return null;
  return { kind: "answers", answers: { [first.question]: first.multiSelect ? [value] : value } };
}
