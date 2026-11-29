// A session lane's open action as the board shows it, and the board's answer as the session takes it (hub relay R6,
// R6a, round 05's ruling on multi-question asks). Pure: no fleet, no store.
// - A permission offers Allow and Deny; words deny it with those words for Claude.
// - A plan offers Approve and Reject; words reject it with those words as the feedback.
// - A question shows its first question and that question's choices, keyed by the question's own text; the other
//   questions are listed beside it. The session refuses an answer that leaves a question open, so an ask of several
//   questions is answered in the lane, and the board's answer is the session's to judge.
// Nothing here carries an input's fingerprint: the board does not show a cut input whole, so the session refuses an
// allow or an approval of one, as it must.

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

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
  options: { key: string; label: string; detail: string | null }[];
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
    requestedAt: Number.isFinite(at) ? at : 0,
  };
}

/** How the board shows the ask. */
export function sessionAskView(ask: SessionAsk): AskView {
  if (ask.kind === "permission") {
    return {
      title: ask.description ? `${ask.title}: ${ask.description}` : ask.title,
      context: ask.reason,
      options: [{ key: "allow", label: "Allow", detail: null }, { key: "deny", label: "Deny", detail: null }],
    };
  }
  if (ask.kind === "plan") {
    return {
      title: "Approve the plan?",
      context: ask.plan,
      options: [{ key: "approve", label: "Approve", detail: null }, { key: "reject", label: "Reject", detail: null }],
    };
  }
  const [first, ...rest] = ask.questions;
  if (!first) return { title: ask.title, context: null, options: [] };
  return {
    title: first.question,
    context: rest.length > 0 ? rest.map(q => `- ${q.question}`).join("\n") : null,
    options: first.options.map((o, i) => ({ key: String(i + 1), label: o.label, detail: o.description })),
  };
}

/** The board's choice as the session's answer, or null when it fits no answer of this ask. */
export function sessionAnswerOf(ask: SessionAsk, choice: { kind: "option"; key: string } | { kind: "words"; text: string }): SessionAnswer | null {
  const words = choice.kind === "words" ? choice.text.trim() : "";
  if (ask.kind === "permission") {
    if (choice.kind === "words") return words ? { kind: "deny", message: words } : null;
    if (choice.key === "allow") return { kind: "allow" };
    if (choice.key === "deny") return { kind: "deny", message: DENIED };
    return null;
  }
  if (ask.kind === "plan") {
    if (choice.kind === "words") return words ? { kind: "rejectPlan", feedback: words } : null;
    if (choice.key === "approve") return { kind: "approvePlan" };
    if (choice.key === "reject") return { kind: "rejectPlan", feedback: REJECTED };
    return null;
  }
  const first = ask.questions[0];
  if (!first) return null;
  let value: string | null = null;
  if (choice.kind === "words") value = words || null;
  else {
    const index = /^[1-9]\d*$/.test(choice.key) ? Number(choice.key) - 1 : -1;
    value = first.options[index]?.label ?? null;
  }
  if (value === null) return null;
  return { kind: "answers", answers: { [first.question]: first.multiSelect ? [value] : value } };
}
