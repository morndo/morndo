import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { briefFactLine, checkBriefCopy } from "../src/application/brief-copy.ts";

const factLink = "morndo://lane/sample-cover";
const fileFact = (line: string) => checkBriefCopy(
  `Ready.\n## Since the last brief\n${line}\n## Next\n- Check the cover.`,
);

it.each([
  ["Fix Promise<Result<Option<Item>>> decoding", "Fix Promise Result Option Item decoding"],
  ["Open: List<Set<Item>>", "Open: List Set Item"],
  ["Keep <span>sample</span>", "Keep span sample /span"],
  ["Keep \\<span\\>sample", "Keep span sample"],
  ["Check List<Item", "Check List Item"],
])("preserves the words in the fact title %s", (title, label) => {
  const line = briefFactLine(title, factLink);
  expect(line).toBe(`- [${label}](${factLink})`);
  expect(fileFact(line)).toMatchObject({ ok: true });
});

it("files fact bullets built from 2,000 seeded titles", () => {
  const parts = [
    "<", ">", "[", "]", "(", ")", "![", "|", "\\", "`", "&lt;", "&gt;", "&amp;", "&#62;",
    '"', "'", "https://sample.example.test", factLink, "\u0000", "\n", "\t", "\r", "\u007f",
    "<item>", "<<<", ">>>", "sample", "print", " cover ", "fix",
  ];
  let seed = 12_573;
  const pick = (limit: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor(seed * limit / 2 ** 32);
  };
  for (let i = 0; i < 2_000; i++) {
    const title = Array.from({ length: pick(100) }, () => parts[pick(parts.length)]).join("");
    const line = briefFactLine(title, factLink);
    const example = `Sample ${i}: ${JSON.stringify(title)}`;
    expect(line, example).not.toMatch(/[<>]/);
    expect(fileFact(line), example).toMatchObject({ ok: true });
  }
});

it("keeps ordinary punctuation, comparisons, inline code and wrapped bullets", () => {
  const raw = [
    "The deal with St. Brindle closed.", "", "## Since the last brief",
    "- Check less than 5 < 7 or > 5,000.",
    "  Keep the [sample](morndo://lane/sample-cover) with `sample <file>`.", "", "## Next",
    "- Run `sample --check`",
  ].join("\n");
  expect(checkBriefCopy(raw)).toEqual({ ok: true, warnings: ["line 8: add a link if there is one."], copy: {
    lede: "The deal with St. Brindle closed.",
    blocks: [
      { heading: "Since the last brief", markdown: "- Check less than 5 < 7 or > 5,000.\n  Keep the [sample](morndo://lane/sample-cover) with `sample <file>`." },
      { heading: "Next", markdown: "- Run `sample --check`" },
    ],
  } });
});

it("takes an opening line without terminal punctuation", () => {
  expect(checkBriefCopy("Sample ready\n## Since the last brief\n- Printed it\n## Next\n- Check the cover")).toMatchObject({ ok: true });
});

it.each(["  - Nested", "  1. Nested", "  > Quoted", "- A <span> tag", "- A <!-- comment -->", "- A <!--", "- A <!--\n  hidden\n  -->", "- A <?note\n  hidden ?>", "```sh"])(
  "still refuses unsupported Markdown %#",
  line => {
    expect(checkBriefCopy(`Sample ready.\n## Since the last brief\n- Printed it\n${line}\n## Next\n- Check the cover`))
      .toMatchObject({ ok: false, error: expect.stringContaining("line 4") });
  },
);

it.each(["<a" + " ".repeat(16384) + "x",
  Array.from({ length: 182 }, (_, i) => "`".repeat(i + 1) + "x").join(""),
  "[".repeat(16384), "](".repeat(8192),
])("avoids backtracking on worst-case brief input (%#)", pattern => {
  const head = "Ready.\n## Since the last brief\n- ";
  const tail = "\n## Next\n- Check the cover.";
  const budget = 16384 - head.length - tail.length;
  const raw = head + pattern.slice(0, budget - 1) + "x" + tail;
  expect(Buffer.byteLength(raw)).toBe(16384);
  const module = new URL("../src/application/brief-copy.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    import { checkBriefCopy } from ${JSON.stringify(module)};
    const raw = readFileSync(0, "utf8");
    checkBriefCopy(raw);
    let best = Infinity;
    for (let sample = 0; sample < 5; sample++) {
      const start = performance.now();
      checkBriefCopy(raw);
      best = Math.min(best, performance.now() - start);
    }
    process.stdout.write(String(best));
  `], { encoding: "utf8", input: raw, timeout: 10_000 });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(Number(result.stdout)).toBeLessThan(250);
});

it.each(["[sample](http://sample.example.test)", "![sample](https://sample.example.test)"])(
  "checks markup between escaped backticks (%#)", markup => {
    const raw = "Ready.\n## Since the last brief\n- \\`" + markup + "\\`\n## Next\n- Check it.";
    expect(checkBriefCopy(raw)).toMatchObject({ ok: false, error: expect.stringContaining("line 3") });
  },
);

it("takes an escaped-looking closer literally inside code and checks what follows", () => {
  const head = "Ready.\n## Since the last brief\n- ";
  const tail = "\n## Next\n- Check it.";
  expect(checkBriefCopy(head + "`![sample](http://sample.example.test)\\`" + tail)).toMatchObject({ ok: true });
  expect(checkBriefCopy(head + "`sample\\` ![sample](https://sample.example.test)\\`" + tail)).toMatchObject({ ok: false });
});
