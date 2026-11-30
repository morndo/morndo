// Who settled a lane request (web slice round 06). The hub's principal is the person reading, so that id
// reads "you". Another name stays the name the hub sent, with the same capitals the lane already uses.
import { expect, it } from "vitest";
import { resolutionNote } from "../src/lib/session/plain.ts";

it("reads an answer by the hub's principal as you, and another name as the hub names it", () => {
  expect(resolutionNote("owner", "answered")).toBe("Answered by you.");
  expect(resolutionNote("Owner", "answered")).toBe("Answered by you.");
  expect(resolutionNote("ada", "answered")).toBe("Answered by Ada.");
  expect(resolutionNote("Ada", "answered")).toBe("Answered by Ada.");
  expect(resolutionNote(null, "cancelled")).toBe("Request cancelled.");
  expect(resolutionNote("owner", "withdrawn")).toBe("Request withdrawn.");
  expect(resolutionNote(null, "answered")).toBe("Request answered.");
});
