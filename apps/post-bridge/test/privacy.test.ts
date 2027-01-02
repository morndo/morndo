import { expect, it } from "vitest";
import { hiddenCharacter } from "../src/privacy.ts";

it.each(["\u{e000}", "\u{f0000}", "\u{10fffd}"])("refuses private-use text", character => {
  expect(hiddenCharacter(character)).toBe(true);
});
