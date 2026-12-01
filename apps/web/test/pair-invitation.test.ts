import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const pair = readFileSync(new URL("../src/routes/pair/+page.svelte", import.meta.url), "utf8");
const home = readFileSync(new URL("../src/routes/+page.svelte", import.meta.url), "utf8");

it("the pair page names the workspace and the person and asks for the code the owner gave; a member signed in on the web sees the page that sends them to the Mac app", () => {
  expect(/invitation\s*=.*\.invitation/.test(pair), "pair page reads the invitation metadata").toBe(true);
  expect(pair).toContain("{invitation.workspaceName}");
  expect(pair).toContain("{invitation.personName}");
  expect(pair).toContain("Code the owner gave you");
  expect(home).toMatch(/me\.person\?\.id\s*!==\s*"owner"/);
  expect(home).toContain('view.kind === "member"');
  expect(home).toContain("Open Morndo for Mac");
  expect(home).toContain('href="morndo://');
});
