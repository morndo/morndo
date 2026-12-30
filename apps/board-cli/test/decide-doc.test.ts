// docs/agents/decision-requests.md carries the blank, the example and the prompt blocks the CLI prints (ADR-0023).
// What a person copies from the guide is what `morndo-decide` checks and what `prompt` prints.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lintBrief, lintCard } from "@morndo/domain";
import { BRIEF_REF } from "@morndo/domain";
import { BRIEF_TEMPLATE, TASK_TEMPLATE, parseBriefMarkdown, CARD_TEMPLATE, parseCardMarkdown } from "@morndo/protocol";
import { run } from "../src/decide.ts";
import { DECIDE_MANAGER_PROMPT, DECIDE_WORKER_PROMPT } from "../src/prompt.ts";

const DOC = join(import.meta.dirname, "../../../docs/agents/decision-requests.md");
const NOW = Date.parse("2026-10-01T00:00:00Z");
const block = (doc: string, role: string) => {
  const m = new RegExp(`<!-- prompt:${role} -->\\n([\\s\\S]*?)<!-- /prompt:${role} -->`).exec(doc);
  if (!m) throw new Error(`no ${role} block in docs/agents/decision-requests.md`);
  return m[1] ?? "";
};
const fence = (doc: string, heading: string) => {
  const at = doc.indexOf(`## ${heading}`);
  const ticks = "`".repeat(["The template", "Something only the principal can do"].includes(heading) ? 4 : 3);
  const marker = ticks + "markdown\n";
  const open = doc.indexOf(marker, at);
  const close = doc.indexOf("\n" + ticks, open + marker.length);
  if (at < 0 || open < 0 || close < 0) throw new Error(`no ${heading} fence`);
  return doc.slice(open + marker.length, close + 1);
};

describe("the decision-request guide matches the command", () => {
  const doc = readFileSync(DOC, "utf8");
  it("the blank is the CLI's template", async () => {
    expect(fence(doc, "The template")).toBe(BRIEF_TEMPLATE);
    const out: string[] = [];
    expect(await run(["template"], {}, { fetch, lane: async () => null, read: async () => "", out: l => out.push(l), err: () => {} })).toBe(0);
    const printed = out.join("\n") + "\n";
    expect(printed).toBe(BRIEF_TEMPLATE);
    const numbers = /## Numbers\n([\s\S]*?)## Options compared/.exec(printed)?.[1];
    expect(numbers).toContain("| Number | Value | Checked by | Where |");
    expect(numbers).toMatch(/optional/i);
    expect(doc).toMatch(/if only you .*write your own name/i);
  });

  it("both blanks name an item already on the manager's list", () => {
    for (const blank of [BRIEF_TEMPLATE, TASK_TEMPLATE]) {
      const example = /^ref: <.*such as (\S+?)[;,]/m.exec(blank)?.[1] ?? "";
      expect(example).toMatch(BRIEF_REF);
      expect(blank).toMatch(/^ref: .*already on the manager's list.*leave .*out/m);
    }
  });
  it("the owner task blank is the CLI's template", async () => {
    expect(fence(doc, "Something only the principal can do")).toBe(TASK_TEMPLATE);
    const out: string[] = [];
    expect(await run(["template", "--task"], {}, { fetch, lane: async () => null, read: async () => "", out: l => out.push(l), err: () => {} })).toBe(0);
    expect(`${out.join("\n")}\n`).toBe(TASK_TEMPLATE);
  });
  it("the example lints with no errors and no warnings at 2026-10-01", () => {
    const parsed = parseBriefMarkdown(fence(doc, "An example"));
    expect(parsed.problems).toEqual([]);
    const lint = lintBrief(parsed.draft, NOW);
    expect(lint.problems).toEqual([]);
    const numbers = lint.brief!.numbers!;
    expect(numbers).toEqual(expect.arrayContaining([
      expect.objectContaining({ checkedBy: expect.any(String), where: expect.any(String) }),
      expect.objectContaining({ checkedBy: null, where: null }),
    ]));
    const ask = lint.brief!.ask;
    for (const { value } of numbers) expect(ask.text + ask.alternative).toContain(`**${value}**`);
  });
  it("the card blank is the CLI's, and the card example is clean", async () => {
    expect(fence(doc, "The card template")).toBe(CARD_TEMPLATE);
    const out: string[] = [];
    expect(await run(["card", "--template"], {}, { fetch, lane: async () => null, read: async () => "", out: l => out.push(l), err: () => {} })).toBe(0);
    expect(`${out.join("\n")}\n`).toBe(CARD_TEMPLATE);
    const parsed = parseCardMarkdown(fence(doc, "A card example"));
    expect(parsed.problems).toEqual([]);
    expect(lintCard(parsed.draft).problems).toEqual([]);
  });
  it("the manager's block is the CLI's", () => { expect(block(doc, "manager")).toBe(DECIDE_MANAGER_PROMPT); });
  it("the worker's block is the CLI's", () => { expect(block(doc, "worker")).toBe(DECIDE_WORKER_PROMPT); });
});
