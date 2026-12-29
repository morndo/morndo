// The template adapter (ADR-0023 §5.2): the guide's example becomes a brief lint accepts, an unknown heading is refused,
// and a column that isn't an option is named. One change each, so a parser that drops text still fails.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { briefMarkdown, lintBrief } from "@morndo/domain";
import { BRIEF_TEMPLATE, parseBriefMarkdown } from "../src/adapters/brief-template.ts";

const NOW = Date.parse("2026-10-01T00:00:00Z");
const doc = readFileSync(new URL("../../../docs/agents/decision-requests.md", import.meta.url), "utf8");
const fence = (heading: string) => {
  const at = doc.indexOf(`## ${heading}`);
  const ticks = "`".repeat(heading === "The template" ? 4 : 3);
  const marker = ticks + "markdown\n";
  const open = doc.indexOf(marker, at);
  const close = doc.indexOf("\n" + ticks, open + marker.length);
  if (at < 0 || open < 0 || close < 0) throw new Error(`no ${heading} fence`);
  return doc.slice(open + marker.length, close + 1);
};
const example = () => fence("An example");

describe("the brief template", () => {
  it("is the guide's blank, and the blank is not a brief", () => {
    expect(BRIEF_TEMPLATE).toBe(fence("The template"));
    const parsed = parseBriefMarkdown(BRIEF_TEMPLATE);
    const lint = lintBrief(parsed.draft, NOW);
    expect(lint.brief).toBeNull();
    expect(lint.problems.some(p => p.level === "error")).toBe(true);
  });

  it.each([true, false])("a filled blank passes lint with Examples present: %s", include => {
    const source = include ? BRIEF_TEMPLATE : BRIEF_TEMPLATE.split("## Examples")[0]!;
    const fields: Record<string, string> = {
      "topic: ": "Depot hours", "due: ": "2030-10-12", "minutes: ": "4", "recommend: ": "b",
      "blocking: ": "false", "project: ": "Posters", "task: ": "T-12", "ref: ": "ny-depot",
      "# ": "Approve", "# <Verb> option ": "B", "Example: ": "Opening hours",
      "- [a] ": "Wait", "- [b] ": "Print", "| Factor | A · ": "Wait", "| Factor | A · <label> | B · ": "Print",
      "- [": "Trial notes",
    };
    const filled = source.replace(/<[^>]+>/g, (_, offset: number) => {
      const prefix = source.slice(source.lastIndexOf("\n", offset) + 1, offset);
      return fields[prefix] ?? "Print **2** signs by 2030-10-12.";
    }).replaceAll("| | |", "| None | Two |").replace("https://…", "https://depot.example/trial");
    const parsed = parseBriefMarkdown(filled);
    expect(parsed.problems).toEqual([]);
    const result = lintBrief(parsed.draft, NOW);
    expect(result.problems).toEqual([]);
    expect(result.brief?.blocks).toEqual(include ? [{ kind: "example", title: "Opening hours", text: "Print **2** signs by 2030-10-12." }] : undefined);
  });

  it("reads the guide's example with no errors and no warnings", () => {
    const parsed = parseBriefMarkdown(example());
    expect(parsed.problems).toEqual([]);
    const lint = lintBrief(parsed.draft, NOW);
    expect(lint.problems).toEqual([]);
    expect(lint.brief).toMatchObject({ topic: "Support inbox triage", recommend: "b", minutes: 4 });
  });

  it("an unknown heading is refused, and a missing column is table_columns", () => {
    const renamed = parseBriefMarkdown(example().replace("## Why now", "## Why soon"));
    const lint = lintBrief(renamed.draft, NOW);
    expect(lint.problems.map(p => `${p.code} ${p.where}`)).toContain("unknown_section Why soon");
    const dropped = example().replace(" | C · Buy a hosted add-on", "");
    const parsed = parseBriefMarkdown(dropped);
    expect(parsed.problems.map(p => p.code)).toContain("table_columns");
  });
});

describe("the last Examples section", () => {
  const fenced = (text: string) => ["```", text, "```"].join("\n");
  const read = (body: string) => parseBriefMarkdown(example() + "\n## Examples\n" + body);
  it("round trips headings, markdown, blank lines, spaces, tabs and fences as words", () => {
    const sample = "\n ## An ask\n## Evidence\n\t[raw](http://sample.example)\n```\n**yes**  \n";
    const blocks = [{ kind: "example", text: sample }, { kind: "copy", title: "Notice", text: "Done." },
      { kind: "comparison", title: "Status", today: { kind: "text", text: "Open" }, after: { kind: "text", text: "Closed" } }];
    const first = lintBrief({ ...parseBriefMarkdown(example()).draft, blocks }, NOW).brief!;
    const printed = briefMarkdown(first);
    expect(printed).toContain("## Examples");
    const parsed = parseBriefMarkdown((example().split("# ")[0] + printed).replaceAll("\n", "\r\n"));
    expect(parsed.problems).toEqual([]);
    expect(parsed.draft.blocks).toEqual(blocks);
    expect(lintBrief(parsed.draft, NOW).brief?.blocks).toEqual(blocks);
  });

  it.each(["Other:\n", "After:\n", "Today:\n", "Example:\n````\nopen\n", "Copy:\nmissing",
    "Today:\n" + fenced("A") + "\nToday:\n", "Today:\n" + fenced("A") + "\nAfter:\n" + fenced("B") + "\nAfter:\n"])(
    "names the broken block in %s", source => {
      const errors = read(source + fenced("value")).problems;
      expect(errors).toHaveLength(1);
      expect(errors[0]!.where).toMatch(/blocks\[0\]/);
      expect(errors[0]!.text).not.toContain("\n");
    });
});

it.each([0, 1, 2, 3])("accepts %i spaces on either fence and preserves four as literal text", indent => {
  const ticks = "```";
  const text = ["  first", "    " + ticks, "\tend  "].join("\n");
  for (const [open, close] of [[indent, 0], [0, indent], [indent, indent]] as const) {
    const parsed = parseBriefMarkdown([example(), "## Examples", "Example:", " ".repeat(open) + ticks,
      text, " ".repeat(close) + ticks].join("\n"));
    expect(parsed.problems).toEqual([]);
    expect(parsed.draft.blocks).toEqual([{ kind: "example", text }]);
  }
});

it("four spaces cannot open an example", () => {
  expect(parseBriefMarkdown([example(), "## Examples", "Copy:", "    ```", "one", "```"].join("\n")).problems).toHaveLength(1);
});
