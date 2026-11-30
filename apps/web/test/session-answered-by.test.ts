// Who settled a lane request (web slice round 06). The hub's principal is the person reading, so that id
// reads "you". Another name stays the name the hub sent, with the same capitals the lane already uses.
import { expect, it } from "vitest";
import { plain, resolutionNote } from "../src/lib/session/plain.ts";

it("keeps complete emoji while exposing hidden characters outside them", () => {
  expect(plain("⚠️ Deploy to production? 👩🏽‍💻 1️⃣")).toBe("⚠️ Deploy to production? 👩🏽‍💻 1️⃣");
  expect(plain("\u001b[31mred\u001b[0m\n\t\u0007a\u202Eb\u200Bc\u200Dd\uFE0F\u2028\u2029"))
    .toBe("red a\\u{202E}b\\u{200B}c\\u{200D}d\\u{FE0F}\\u{2028}\\u{2029}");
});

it("reads an answer by the hub's principal as you, and another name as the hub names it", () => {
  expect(resolutionNote("owner", "answered")).toBe("Answered by you.");
  expect(resolutionNote("Owner", "answered")).toBe("Answered by you.");
  expect(resolutionNote("ada", "answered")).toBe("Answered by Ada.");
  expect(resolutionNote("Ada", "answered")).toBe("Answered by Ada.");
  expect(resolutionNote(null, "cancelled")).toBe("Request cancelled.");
  expect(resolutionNote("owner", "withdrawn")).toBe("Request withdrawn.");
  expect(resolutionNote(null, "answered")).toBe("Request answered.");
});
