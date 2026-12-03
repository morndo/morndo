import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { validate } from "../src/index.ts";

function checkExample(file: URL, definition: string, valid: boolean): void {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  const result = validate(definition, value);
  expect(result.ok, result.ok ? undefined : result.errors.join("\n")).toBe(valid);
}

for (const [category, definition] of [["commands", "Command"], ["events", "Event"]] as const) {
  for (const verdict of ["valid", "invalid"]) {
    const dir = new URL(`../examples/${category}/${verdict}/`, import.meta.url);
    for (const name of readdirSync(dir)) {
      it(`${category}/${name} is ${verdict}`, () => checkExample(new URL(name, dir), definition, verdict === "valid"));
    }
  }
}

it.each([
  ["sign-in-states/valid/waiting.json", "SignInState"],
  ["command-results/valid/sign-in.json", "CommandResult"],
])("%s is a valid %s", (path, definition) => {
  checkExample(new URL(`../examples/${path}`, import.meta.url), definition, true);
});
