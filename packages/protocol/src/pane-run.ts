import { redactKeyMaterial } from "./redact.ts";
import * as z from "./z.ts";

const MAX_BYTES = 3 * 1024;
const MAX_TEXT = 160;
const REDACTION_WINDOW = 4 * MAX_TEXT;
const MAX_SOURCE_ROWS = 256;
const MAX_STEPS = 12;
const MAX_CHECKS = 4;
const nonLine = /[\p{Cc}\p{Zl}\p{Zp}]/u;
export const runTimestamp = z.iso.datetime({ offset: true }).check(
  z.maxLength(35), z.refine(value => Number.isFinite(Date.parse(value))),
);
export const runCount = z.int().check(z.gte(0));

function runFields(text: ReturnType<typeof z.string>) {
  return {
    slug: text,
    updatedAt: runTimestamp,
    size: z.nullable(text),
    steps: z.array(z.object({ name: text, state: z.enum(["todo", "running", "done", "failed"]), note: text })),
    checks: z.array(z.object({ kind: z.enum(["check", "qa", "probe"]), text, result: text, at: runTimestamp })),
    review: z.nullable(z.object({ head: text, at: runTimestamp, p0: runCount, p1: runCount, p2: runCount, p3: runCount, rounds: runCount })),
    finished: z.nullable(z.object({ at: runTimestamp, head: text, text })),
    waiting: runCount,
  };
}

const input = z.object(runFields(z.string()));
export type PaneRun = z.output<typeof input>;

const failureStart = /^(?!fail-closed\b)(?:fail(?:s|ed|ure)?|broken|not\s+(?:ok|green|passed|passing)|(?:does|did)\s+not\s+pass|0*[1-9]\d*(?:\/\d+)?\s+(?:(?:tests|checks)\s+)?(?:failed|failures?|errors?|broken|red))\b/;
const passStart = /^(?:0\s+failed|no\s+failures|(?:all\s+)?(?:\d+(?:\/\d+)?\s+)?(?:(?:tests|checks)\s+)?(?:pass(?:es|ed)?|ok|green|clean))\b/;
const verdictEnd = /^[;,:.()[\]!\p{Pd}]/u;
const failureWords = /\b(?:fail(?:ed|ures?)?|errors?|red|broken)\b/;
const zeroCounts = /(?<![\w./])(?:0+(?:\/\d+)?|zero)\s+(?:(?:checks|tests)\s+)?(?:fail(?:ed|ures?)?|errors?|red|broken)\b|\b(?:no|without)\s+(?:failures?|errors?)\b|\b(?:fail(?:ed|ures?)?|errors?)\s*[:=]\s*0+\b(?!\.\d)/g;

const intendedFailure = /\bas\s+(?:expected|planned|intended)\b|\bfor\s+the\s+(?:stated|right)\s+reasons?\b|\b(?:on\s+purpose|by\s+design)\b/;
const recoveredFailure = /(?:->|→)\s*(?:pass(?:es|ed|ing)?|green)\b|\b(?:pass(?:es|ed|ing)?|green)\s+(?:now|on\s+(?:the\s+)?head)\b|\bnow\s+(?:pass(?:es|ed|ing)?|green)\b/;
const qualifiedPass = /\b(?:except|apart\s+from|pending|queued|so\s+far|still|not\s+yet|unproven)\b/;
const deniedPass = /^:\s*(?:false|no|not)\b/;

function afterVerdict(words: string, opener: RegExp): string | null {
  const match = opener.exec(words);
  if (!match) return null;
  const rest = words.slice(match[0].length).trimStart();
  return rest === "" || verdictEnd.test(rest) ? rest : null;
}

export function classifyCheckResult(result: string): "passed" | "failed" | null {
  const words = result.toLowerCase().replace(/^[\s"'“‘([{<]+/u, "");
  // Retain a spacer so removing a leading zero count cannot promote a later word into a verdict.
  if (afterVerdict(words, failureStart) !== null && failureStart.test(words.replace(zeroCounts, " "))) {
    return intendedFailure.test(words) || recoveredFailure.test(words) ? null : "failed";
  }
  const rest = afterVerdict(words, passStart);
  return rest !== null && !deniedPass.test(rest) && !qualifiedPass.test(rest) &&
    !failureWords.test(rest.replace(zeroCounts, " ")) ? "passed" : null;
}

// JSON escapes unpaired surrogates. Percent-encoding the JSON gives one triplet per escaped UTF-8 byte.
export function runWireBytes(value: unknown): number {
  return encodeURIComponent(JSON.stringify(value)).replace(/%[\dA-F]{2}/g, "_").length;
}

const fits = (run: PaneRun) => runWireBytes(run) <= MAX_BYTES;
export const runLine = z.string().check(z.refine(value =>
  value.length <= MAX_TEXT * 2 && Array.from(value).length <= MAX_TEXT && !nonLine.test(value),
));
const wireFields = runFields(runLine);
const wire = z.object({
  ...wireFields,
  steps: wireFields.steps.check(z.maxLength(MAX_STEPS)),
  checks: wireFields.checks.check(z.maxLength(MAX_CHECKS)),
});

export function parsePaneRun(value: unknown): PaneRun | undefined {
  if (value === undefined) return undefined;
  const result = z.safeParse(wire, value);
  if (!result.success || !fits(result.data)) return undefined;
  return result.data;
}

const clip = (value: string, limit: number) => Array.from(value).slice(0, limit).join("");
export function cleanRunLine(value: string): string {
  const truncated = value.length > REDACTION_WINDOW;
  // Close a quote cut by the window so a secret assignment can still be redacted as a whole.
  const window = truncated ? value.slice(0, REDACTION_WINDOW - 2) + "'\"" : value;
  let cleaned = redactKeyMaterial(window).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  if (truncated) {
    cleaned = cleaned.replace(/['"]{1,2}$/, "").trimEnd();
    // A previous redaction may bring a cut key prefix into view. Omit the uncertain final fragment.
    if (cleaned.length < MAX_TEXT + 64) cleaned = cleaned.replace(/\s*\S+$/, "");
  }
  return clip(cleaned, MAX_TEXT);
}

function clipResult(result: string, limit: number, outcome = classifyCheckResult(result)): string {
  const clipped = clip(result, limit);
  if (outcome === null || classifyCheckResult(clipped) === outcome) return clipped;
  const label = outcome === "passed" ? "Passed" : "Failed";
  if (limit <= label.length + 2) return label;
  const labelled = `${label}: ${clip(result, limit - label.length - 2)}`;
  return classifyCheckResult(labelled) === outcome ? labelled : label;
}

// Summary checks are appended in order. A newer row replaces the previous verdict before filtering.
export function latestPaneChecks(checks: PaneRun["checks"]): PaneRun["checks"] {
  const latest = new Map<string, PaneRun["checks"][number]>();
  for (const check of checks) {
    if (check.kind === "probe") continue;
    const key = check.text.trim().toLowerCase();
    latest.delete(key);
    latest.set(key, check);
  }
  return [...latest.values()];
}

function visibleChecks(rows: PaneRun["checks"]): PaneRun["checks"] {
  const checks = latestPaneChecks(rows);
  const visible: PaneRun["checks"] = [];
  for (let index = checks.length - 1; index >= 0 && visible.length < MAX_CHECKS; index--) {
    const check = checks[index];
    if (!check) continue;
    const outcome = classifyCheckResult(check.result);
    if (outcome) visible.push({ ...check, text: cleanRunLine(check.text), result: clipResult(cleanRunLine(check.result), MAX_TEXT, outcome) });
  }
  return visible.reverse();
}

export function parseRunSource(value: unknown): PaneRun | null {
  if (value === null || typeof value !== "object" || !("steps" in value) || !("checks" in value) ||
      !Array.isArray(value.steps) || !Array.isArray(value.checks) ||
      value.steps.length > MAX_SOURCE_ROWS || value.checks.length > MAX_SOURCE_ROWS) return null;
  const result = z.safeParse(input, value);
  return result.success ? result.data : null;
}

export function projectPaneRun(value: unknown): PaneRun | null {
  const raw = parseRunSource(value);
  return raw && projectParsedPaneRun(raw);
}

export function projectParsedPaneRun(raw: PaneRun): PaneRun | null {
  const unfinished: number[] = [];
  const done: number[] = [];
  raw.steps.forEach((step, index) => (step.state === "done" ? done : unfinished).push(index));
  const pending = unfinished.slice(0, MAX_STEPS);
  const room = MAX_STEPS - pending.length;
  const keep = new Set([...pending, ...done.slice(Math.max(0, done.length - room))]);
  const run: PaneRun = {
    ...raw,
    slug: cleanRunLine(raw.slug),
    size: raw.size === null ? null : cleanRunLine(raw.size),
    steps: raw.steps.filter((_, index) => keep.has(index)).map(step => ({ ...step, name: cleanRunLine(step.name), note: cleanRunLine(step.note) })),
    checks: visibleChecks(raw.checks),
    review: raw.review && { ...raw.review, head: cleanRunLine(raw.review.head) },
    finished: raw.finished && { ...raw.finished, head: cleanRunLine(raw.finished.head), text: cleanRunLine(raw.finished.text) },
  };
  if (fits(run)) return run;

  // Keep the selected rows, times, states and heads. Shorten free text only when needed.
  for (let limit = MAX_TEXT / 2; limit >= 1; limit = Math.floor(limit / 2)) {
    const shorter: PaneRun = {
      ...run,
      slug: clip(run.slug, limit), size: run.size === null ? null : clip(run.size, limit),
      steps: run.steps.map(step => ({ ...step, name: clip(step.name, limit), note: clip(step.note, limit) })),
      checks: run.checks.map(check => ({
        ...check, text: clip(check.text, limit), result: clipResult(check.result, limit),
      })),
      finished: run.finished && { ...run.finished, text: clip(run.finished.text, limit) },
    };
    if (fits(shorter)) return shorter;
  }
  return null;
}
