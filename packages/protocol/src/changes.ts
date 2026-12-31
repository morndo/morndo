import { runCount, runLine, runTimestamp, runWireBytes } from "./pane-run.ts";
import { WORKER_ID } from "./worker-id.ts";
import { redactKeyMaterial } from "./redact.ts";
import * as z from "./z.ts";

export const MAX_CHANGES = 60;
const MAX_CHANGE_BYTES = 1024;

export function fitsChange(change: Change): boolean {
  return runWireBytes(change) <= MAX_CHANGE_BYTES;
}

export function pullUrl(value: unknown, number: number): string | null {
  if (typeof value !== "string" || value.length > 200) return null;
  const match = /^https:\/\/github\.com\/[a-z\d][a-z\d-]{0,38}\/(?!\.{1,2}\/)[a-z\d._-]{1,100}\/pull\/([1-9]\d*)$/i.exec(value);
  if (!match || match[0] !== value || !value.startsWith("https://github.com/") || match[1] !== String(number)) return null;
  return redactKeyMaterial(value) === value ? value : null;
}

export const PullNumber = z.int().check(z.gte(1));
const ChangeFields = z.object({
  repo: runLine.check(z.minLength(1)),
  slug: runLine.check(z.minLength(1)),
  title: z.nullable(runLine),
  number: PullNumber,
  url: z.nullable(z.string()),
  openedAt: runTimestamp,
  updatedAt: runTimestamp,
  workerId: z.nullable(runLine.check(z.regex(WORKER_ID))),
  tests: z.nullable(z.enum(["passed", "failed"])),
  review: z.nullable(z.object({ p0: runCount, p1: runCount, p2: runCount, rounds: runCount })),
  qa: z.boolean(),
  finished: z.nullable(z.object({ at: runTimestamp, text: runLine })),
  waiting: runCount,
});

export type Change = z.output<typeof ChangeFields>;
const ChangeSchema = ChangeFields.check(z.refine(change =>
  (change.url === null || pullUrl(change.url, change.number) !== null) && fitsChange(change),
));

export const ChangesSchema = z.pipe(z.array(z.unknown()), z.transform(rows => {
  const changes: Change[] = [];
  for (const row of rows) {
    const parsed = z.safeParse(ChangeSchema, row);
    if (parsed.success) changes.push(parsed.data);
    if (changes.length === MAX_CHANGES) break;
  }
  return changes;
}));

export const EvChanges = z.object({ v: z.literal(1), t: z.literal("ev.changes"), changes: ChangesSchema });
