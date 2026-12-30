// A decision brief on the wire (ADR-0023, design §4.5): the brief a decision item was filed from, as the hub stores
// it. The hub lints a brief when it is filed (the domain's lintBrief), so this reads shape only, at no limits of its
// own; a brief this app can't parse is null, never a half brief, and the card falls back to the plain fields. The
// committed JSON Schema of this shape (schema/decision-brief.json) is what an engine files by tool call.
import { lintBrief, lintExamples, lintFiledBrief, type BriefSide, type DecisionBrief } from "@morndo/domain";
import { redactKeyMaterial } from "./redact.ts";
import * as z from "./z.ts";

const text = () => z.string();                                           // hub → app: any length
// zod's catch, named so it isn't taken for Promise.catch: a value this build doesn't know reads as the fallback.
const orElse = z.catch;

// The CLI, filing and dry runs must refuse any copy that would change on the way to the reader.
export const lintExamplesForFiling = (draft: unknown) => lintExamples(draft, redactKeyMaterial);
export const lintRequestForFiling = (draft: unknown, now: number) => lintFiledBrief(draft, now, redactKeyMaterial);
export const lintForFiling = (draft: unknown, now: number) => lintBrief(draft, now, redactKeyMaterial);

const picture = z.object({ kind: z.literal("picture"), id: text(), caption: text(), alt: text(), width: z.number(), height: z.number() });
const example = z.object({ kind: z.literal("example"), title: z.exactOptional(text()), text: text() });
const copy = z.object({ kind: z.literal("copy"), title: z.exactOptional(text()), text: text() });
const figure = z.exactOptional(z.object({ value: text(), note: z.exactOptional(text()) }));
const words = z.object({ kind: z.literal("text"), text: text() });
const title = z.exactOptional(text());
const side = z.discriminatedUnion("kind", [z.extend(words, { figure }), z.extend(picture, { figure })]);
const block = z.discriminatedUnion("kind", [
  example, copy, picture,
  z.object({ kind: z.literal("comparison"), title, today: side, after: side }),
]);

export const DecisionBriefSchema = z.object({
  topic: text(),
  due: z.number(),
  minutes: z.number(),
  headline: text(),
  recommend: text(),
  ask: z.object({ text: text(), alternative: text(), uncertainty: text() }),
  whyNow: text(),
  numbers: z.exactOptional(z.array(z.object({
    label: text(), value: text(), checkedBy: z.nullable(text()), where: z.nullable(text()),
  }))),
  options: z.array(z.object({ key: text(), label: text() })),
  comparison: z.object({
    rows: z.array(z.object({ factor: text(), cells: z.array(text()) })),
    note: text(),
  }),
  why: z.object({ text: text(), assumptions: z.array(text()), downside: text() }),
  changeIf: text(),
  risk: z.object({ risk: text(), control: text() }),
  authorizes: z.object({ limits: z.array(text()), freshApproval: text(), reviewPoint: text() }),
  ifNoAnswer: z.nullable(text()),
  blocks: z.exactOptional(z.array(block)),
  evidence: z.array(z.object({ label: text(), url: text() })),
  // A hub from before a part, or a value this build doesn't know: the safe reading.
  blocking: orElse(z.boolean(), false),
  project: orElse(z.nullable(text()), null),
  task: orElse(z.nullable(text()), null),
  ref: orElse(z.nullable(text()), null),
});

// A filing names a local file. Only the hub can supply the id and dimensions.
const file = z.object({ kind: z.literal("picture"), file: text(), caption: text(), alt: text() });
const inputFigure = z.exactOptional(z.strictObject({
  value: z.string().check(z.minLength(1), z.maxLength(32)),
  note: z.exactOptional(z.string().check(z.minLength(1), z.maxLength(60))),
}));
const inputSide = z.discriminatedUnion("kind", [
  z.extend(words, { figure: inputFigure }), z.extend(file, { figure: inputFigure }),
]);
const inputBlock = z.discriminatedUnion("kind", [
  example, copy, file,
  z.object({ kind: z.literal("comparison"), title, today: inputSide, after: inputSide }),
]);
export const DecisionDraftSchema = z.extend(DecisionBriefSchema, { blocks: z.exactOptional(z.array(inputBlock)) });

// The decoded shape is the domain's own (checked at compile time): a decoded brief is used as it is.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const check = <T extends true>(t: T) => t;
check<Same<z.output<typeof DecisionBriefSchema>, DecisionBrief>>(true);
// Mutual assignability allows a missing optional field. Check the shared side keys too.
check<Same<keyof z.output<typeof side>, keyof BriefSide>>(true);
check<Same<keyof z.output<typeof inputSide>, keyof BriefSide>>(true);
