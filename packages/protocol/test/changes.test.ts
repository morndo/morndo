import { AgentFrames, decodeValue } from "@morndo/protocol";
import { expect, it } from "vitest";

const at = "2026-04-04T11:00:00Z";
const row = {
  repo: "sample-repo", slug: "pack-sample", title: null, number: 7, url: null,
  openedAt: at, updatedAt: at, workerId: null, tests: null, review: null,
  qa: false, finished: null, waiting: 0,
};

it("accepts a changes event and discards malformed records individually", () => {
  const decoded = decodeValue(AgentFrames, {
    v: 1, t: "ev.changes", changes: [
      { ...row, number: 0 },
      { ...row, url: "https://github.com/sample-owner/sample-repo/pull/7?sample=1" },
      { ...row, slug: "🪁".repeat(160), title: "🪁".repeat(160) },
      { ...row, title: "Two\nlines" },
      { ...row, cwd: "/sample/tree" },
    ],
  });
  expect(decoded).toEqual({ kind: "ok", frame: { v: 1, t: "ev.changes", changes: [row] } });
});
