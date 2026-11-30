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
import { redactKeyMaterial, redactLiteralKeyMaterial, shownInput, writeUnseen } from "@morndo/protocol";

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

// A terminal's colour codes go: ESC, "[", the numbers, the final letter. Characters a screen would not show are
// written by writeUnseen, which the lane's card shares.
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
const said = (s: string) => writeUnseen(uncoloured(s).replace(/\p{Cc}/gu, " ")).replace(/\s+/g, " ").trim();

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
  const full = writeUnseen(blanked);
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
  const first = writeUnseen(redactLiteralKeyMaterial(raw.headline)).split("\n")[0] ?? "";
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
    title: said(first.question),
    context: null,
    contextKind: "markdown",
    options: first.options.map((o, i) => ({ key: String(i + 1), label: said(o.label), detail: o.description === null ? null : said(o.description) })),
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

const QUESTION_COLLISION = "Two questions look the same once hidden text is removed, so this answer was not sent.";
const CHOICE_COLLISION = "Two choices look the same once hidden text is removed, so this answer was not sent.";

// The text the client sent, put back to the one original it came from. An exact original and an original whose
// redaction is that text are both candidates. Two or more, of either kind, are a collision: never a guess.
function matchHidden(client: string, originals: readonly string[]): { kind: "match"; value: string } | { kind: "collision" } | { kind: "none" } {
  const hits = originals.filter(original => original === client || redactKeyMaterial(original) === client);
  if (hits.length > 1) return { kind: "collision" };
  if (hits.length === 1) return { kind: "match", value: hits[0] ?? client };
  return { kind: "none" };
}

function restoreChoice(labels: readonly string[] | null, value: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  if (labels === null) return { ok: true, value };
  if (typeof value === "string") {
    const hit = matchHidden(value, labels);
    if (hit.kind === "collision") return { ok: false, message: CHOICE_COLLISION };
    return { ok: true, value: hit.kind === "match" ? hit.value : value };
  }
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) return { ok: true, value };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const hit = matchHidden(item, labels);
    if (hit.kind === "collision") return { ok: false, message: CHOICE_COLLISION };
    const label = hit.kind === "match" ? hit.value : item;
    if (hit.kind === "match") {
      if (seen.has(label)) return { ok: false, message: CHOICE_COLLISION };
      seen.add(label);
    }
    out.push(label);
  }
  return { ok: true, value: out };
}

/**
 * A client's `session.answer` put back to the question and choice text the runtime asked. The relay shows those
 * strings with key material blanked; the client can only send what it was shown. An answer that is not a map of
 * question answers is unchanged. A question with no choices keeps the typed text. Two originals that blank to one
 * string are refused, and the refusal does not name them.
 */
export function restoreSessionAnswer(ask: SessionAsk, answer: unknown): { ok: true; answer: unknown } | { ok: false; message: string } {
  if (!isRecord(answer) || answer.kind !== "answers" || !isRecord(answer.answers)) return { ok: true, answer };
  const questions = ask.questions.map(question => question.question);
  const mapped: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const [clientKey, raw] of Object.entries(answer.answers)) {
    const hit = matchHidden(clientKey, questions);
    if (hit.kind === "collision") return { ok: false, message: QUESTION_COLLISION };
    const question = hit.kind === "match" ? hit.value : clientKey;
    if (hit.kind === "match") {
      if (seen.has(question)) return { ok: false, message: QUESTION_COLLISION };
      seen.add(question);
    }
    const source = ask.questions.find(item => item.question === question);
    const labels = source && source.options.length > 0 ? source.options.map(option => option.label) : null;
    const restored = restoreChoice(labels, raw);
    if (!restored.ok) return restored;
    mapped[question] = restored.value;
  }
  return { ok: true, answer: { ...answer, answers: mapped } };
}
