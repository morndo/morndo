import { expect, it } from "vitest";
import { checkBriefCopy } from "../src/application/brief-copy.ts";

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

it.each(["  - Nested", "  1. Nested", "  > Quoted", "- A <span> tag", "- A <!-- comment -->", "```sh"])(
  "still refuses unsupported Markdown %#",
  line => {
    expect(checkBriefCopy(`Sample ready.\n## Since the last brief\n- Printed it\n${line}\n## Next\n- Check the cover`))
      .toMatchObject({ ok: false, error: expect.stringContaining("line 4") });
  },
);
