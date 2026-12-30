import { redactKeyMaterial } from "./redact.ts";
import * as z from "./z.ts";

const MAX_BYTES = 3 * 1024;
const MAX_TEXT = 160;
const MAX_STEPS = 12;
const MAX_CHECKS = 4;
const nonLine = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const at = z.iso.datetime({ offset: true }).check(
  z.maxLength(35), z.refine(value => Number.isFinite(Date.parse(value))),
);
const count = z.int().check(z.gte(0));

function runFields(text: ReturnType<typeof z.string>) {
  return {
    slug: text,
    updatedAt: at,
    size: text,
    steps: z.array(z.object({ name: text, state: z.enum(["todo", "running", "done", "failed"]), note: text })),
    checks: z.array(z.object({ kind: z.enum(["check", "qa", "probe"]), text, result: text, at })),
    review: z.nullable(z.object({ head: text, at, p0: count, p1: count, p2: count, p3: count, rounds: count })),
    finished: z.nullable(z.object({ at, head: text, text })),
    waiting: count,
  };
}

const input = z.object(runFields(z.string()));
export type PaneRun = z.output<typeof input>;

// JSON escapes unpaired surrogates. Percent-encoding the JSON gives one triplet per escaped UTF-8 byte.
const fits = (run: PaneRun) => encodeURIComponent(JSON.stringify(run)).replace(/%[\dA-F]{2}/g, "_").length <= MAX_BYTES;
const wireFields = runFields(z.string().check(z.refine(value =>
  value.length <= MAX_TEXT * 2 && Array.from(value).length <= MAX_TEXT && !nonLine.test(value),
)));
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
const line = (value: string) => clip(redactKeyMaterial(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim(), MAX_TEXT);

export function projectPaneRun(value: unknown): PaneRun | null {
  const result = z.safeParse(input, value);
  if (!result.success) return null;
  const raw = result.data;
  const unfinished: number[] = [];
  const done: number[] = [];
  raw.steps.forEach((step, index) => (step.state === "done" ? done : unfinished).push(index));
  const pending = unfinished.slice(0, MAX_STEPS);
  const room = MAX_STEPS - pending.length;
  const keep = new Set([...pending, ...done.slice(Math.max(0, done.length - room))]);
  const run: PaneRun = {
    ...raw,
    slug: line(raw.slug),
    size: line(raw.size),
    steps: raw.steps.filter((_, index) => keep.has(index)).map(step => ({ ...step, name: line(step.name), note: line(step.note) })),
    checks: raw.checks.slice(-MAX_CHECKS).map(check => ({ ...check, text: line(check.text), result: line(check.result) })),
    review: raw.review && { ...raw.review, head: line(raw.review.head) },
    finished: raw.finished && { ...raw.finished, head: line(raw.finished.head), text: line(raw.finished.text) },
  };
  if (fits(run)) return run;

  // Keep the selected rows, times, states and heads. Shorten free text only when needed.
  for (let limit = MAX_TEXT / 2; limit >= 1; limit = Math.floor(limit / 2)) {
    const shorter: PaneRun = {
      ...run,
      slug: clip(run.slug, limit), size: clip(run.size, limit),
      steps: run.steps.map(step => ({ ...step, name: clip(step.name, limit), note: clip(step.note, limit) })),
      checks: run.checks.map(check => ({ ...check, text: clip(check.text, limit), result: clip(check.result, limit) })),
      finished: run.finished && { ...run.finished, text: clip(run.finished.text, limit) },
    };
    if (fits(shorter)) return shorter;
  }
  return null;
}
