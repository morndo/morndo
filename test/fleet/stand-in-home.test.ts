// A stand-in pane writes into the Claude directory it is given. That directory is never the account's own.
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertStandInClaude, fakeLane, stopAll, tempDir, type TmuxServer } from "../fleet-harness.ts";

describe("a stand-in stays out of the account's Claude home", () => {
  afterEach(stopAll);

  it("refuses to start one there", async () => {
    expect(() => assertStandInClaude(join(userInfo().homedir, ".claude"))).toThrow(/Claude home/);
    expect(() => assertStandInClaude(tempDir("morndo-claude-"))).not.toThrow();
    let started = false;
    const tmux = { run: () => { started = true; return ""; } } as unknown as TmuxServer;
    await expect(fakeLane(tmux, { window: "box", claudeHome: userInfo().homedir })).rejects.toThrow(/Claude home/);
    expect(started).toBe(false);
  });
});
