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
const numbersHeader = "| Number | Value | Checked by | Where |";
const numbersRule = "|---|---|---|---|";
const sampleRow = "| Trial size | 27 | Aster Vale | Trial log |";
const numbersSection = (...rows: string[]) => ["## Numbers", numbersHeader, numbersRule, ...rows, "", ""].join("\n");
const withoutNumbers = () => example().replace(/## Numbers\n[\s\S]*?(?=## Options compared)/, "");
const withNumbers = (section: string) => withoutNumbers().replace("## Options compared", section + "## Options compared");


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
    expect(result.brief).toHaveProperty("numbers", [expect.objectContaining({ value: "Print **2** signs by 2030-10-12." })]);
    expect(result.brief?.blocks).toEqual(include ? [{ kind: "example", title: "Opening hours", text: "Print **2** signs by 2030-10-12." }] : undefined);
  });

  it("reads the guide's example with no errors and no warnings", () => {
    const parsed = parseBriefMarkdown(example());
    expect(parsed.problems).toEqual([]);
    const lint = lintBrief(parsed.draft, NOW);
    expect(lint.problems).toEqual([]);
    expect(lint.brief).toMatchObject({ topic: "Support inbox triage", recommend: "b", minutes: 4 });
  });

  const figureLine = "Figure: see the table below.";
  it.each([figureLine, ["```", figureLine, "```"].join("\n")])("keeps literal text in Why now: %s", text => {
    const { draft } = parseBriefMarkdown(example());
    const parsed = parseBriefMarkdown(example().replace("## Why now\n", "## Why now\n" + text + "\n"));
    expect(parsed.problems).toEqual([]);
    expect(parsed.draft).toEqual({ ...draft, whyNow: text + "\n" + draft.whyNow });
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
  it("reads the guide's comparison figures", () => {
    const body = doc.slice(doc.indexOf("Today: The first line"), doc.indexOf("Copy:", doc.indexOf("Today: The first line")));
    const parsed = read(body);
    expect(parsed.problems).toEqual([]);
    expect(parsed.draft.blocks).toMatchObject([{ today: { figure: { value: "52 of 100 leave", note: "Last 14 days" } },
      after: { figure: { value: "About 38 leave", note: "Estimate, small test" } } }]);
  });

  for (const content of [fenced("Figure: literal"), "Picture: sample.png | One dot | A circle"]) {
    for (const suffix of ["", " | Trial \\| day one"]) {
      it("round trips figures on " + content + suffix, () => {
        const parsed = read(["Today:", content, "Figure: 2 \\| 3" + suffix, "After:", content, "Figure: 4" + suffix].join("\n"));
        expect(parsed.problems).toEqual([]);
        expect(parsed.draft.blocks).toMatchObject([{ today: { figure: { value: "2 | 3" } }, after: { figure: { value: "4" } } }]);
        const brief = lintBrief(parsed.draft, NOW).brief!;
        const again = parseBriefMarkdown(example().split("# ")[0] + briefMarkdown(brief));
        expect(again.problems).toEqual([]);
        expect(lintBrief(again.draft, NOW).brief).toEqual(brief);
      });
    }
  }

  it("explains where a stray figure belongs", () => {
    const pair = ["Today:", fenced("A"), "Figure: 2", "After:", fenced("B"), "Figure: 3"].join("\n");
    expect(read(pair.replace("Figure: 3", "Figure: 3 | a | b")).problems[0]?.text).toContain("Figure: value | note");
    for (const body of ["Figure: 1\n" + pair, pair + "\nFigure: 4"]) {
      expect(read(body).problems[0]?.text).toMatch(/Figure:.*Today:.*After:/);
    }
  });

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

describe("the optional Numbers table", () => {
  it("reads rows in order and keeps an escaped pipe in a cell", () => {
    const { draft, problems } = parseBriefMarkdown(withNumbers(numbersSection(
      sampleRow, String.raw`| Saved time | 8 h | Aster Vale | Trial \| appendix |`,
      "| Queue size | 11 | | Ignore this |", "| Files | 31 | - | |",
      "| Weeks | 3 | No | |", "| Reviews | 5 | not checked | |",
    )));
    expect(problems).toEqual([]);
    expect(draft.numbers).toEqual([
      { label: "Trial size", value: "27", checkedBy: "Aster Vale", where: "Trial log" },
      { label: "Saved time", value: "8 h", checkedBy: "Aster Vale", where: String.raw`Trial \| appendix` },
      { label: "Queue size", value: "11", checkedBy: null, where: null },
      { label: "Files", value: "31", checkedBy: null, where: null },
      { label: "Weeks", value: "3", checkedBy: null, where: null },
      { label: "Reviews", value: "5", checkedBy: null, where: null },
    ]);
  });

  it.each([
    ["wrong columns", numbersSection(sampleRow).replace("| Number |", "| Metric |"), /header/i, /Number.*Value.*Checked by.*Where/i],
    ["wrong delimiter width", numbersSection(sampleRow).replace(numbersRule, "|---|---|---|"), /delimiter/i, /four|4/i],
    ["no rows", numbersSection(), /row 1/i, /at least one|1 to 6/i],
    ["seven rows", numbersSection(...Array<string>(7).fill(sampleRow)), /row 7/i, /six|6/i],
    ["empty number", numbersSection(sampleRow, "| | 8 | | |"), /row 2/i, /number/i],
    ["empty value", numbersSection(sampleRow, "| Saved time | | | |"), /row 2/i, /value/i],
    ["checker without a source", numbersSection(sampleRow, "| Time | 8 | Aster Vale | |"), /row 2/i, /where/i],
    ["short row", numbersSection(sampleRow, "| Time | 8 |"), /row 2/i, /four|4/i],
    ["row without pipes", numbersSection(sampleRow, "Time 8"), /row 2/i, /four|4/i],
    ["duplicate heading", numbersSection(sampleRow) + numbersSection(sampleRow), /Numbers/i, /once|twice/i],
  ])("reports one problem for %s", (_, section, where, message) => {
    const { problems } = parseBriefMarkdown(withNumbers(section));
    expect(problems).toEqual([{ level: "error", code: expect.any(String),
      where: expect.stringMatching(where), text: expect.stringMatching(message) }]);
  });

  it.each(["## The ask", "## Why now", "## Why the recommendation", "## Evidence"])(
    "refuses Numbers before %s", heading => {
      const parsed = parseBriefMarkdown(withoutNumbers().replace(heading, numbersSection(sampleRow) + heading));
      expect(parsed.problems).toEqual([{ level: "error", code: expect.any(String),
        where: "Numbers", text: expect.stringMatching(/Why now.*Options compared/) }]);
    });

  it("round trips the Numbers table in display markdown that starts at the headline", () => {
    const { draft } = parseBriefMarkdown(withNumbers(numbersSection(
      String.raw`| Trial size | 27 | Aster Vale | Trial \| appendix |`, "| Files | 31 | - | |",
    )));
    const first = lintBrief(draft, NOW);
    expect(first.problems).toEqual([]);
    expect(first.brief).not.toBeNull();
    const printed = briefMarkdown(first.brief!);
    const table = /^## Numbers\n[\s\S]+?(?=\n\n## )/m.exec(printed)?.[0];
    expect(table).toContain(numbersHeader);
    const parsed = parseBriefMarkdown(withNumbers(table + "\n\n"));
    expect(parsed.problems).toEqual([]);
    expect(parsed.draft.numbers).toEqual(first.brief!.numbers);
    expect(printed).toMatch(/^# Approve option B:/);
  });
});
