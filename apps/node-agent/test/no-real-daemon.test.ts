// A test that names no session socket must not reach the session daemon of the machine it runs on: the agent's own
// default is $XDG_RUNTIME_DIR/morndo-sessions/sessiond.sock, which on a machine that runs a node is the real one.
// vitest.config.ts names a path that never exists instead, and cleanEnv does for the processes the tests start.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanEnv } from "../../../test/fleet-harness.ts";
import { sessionSocketPath } from "../src/sessions/daemon.ts";

describe("the session socket of a test that names none", () => {
  it("is in the tests' own scratch, and nothing is there", () => {
    const path = sessionSocketPath();
    expect(path.startsWith(`${tmpdir()}/`)).toBe(true);
    expect(existsSync(dirname(path))).toBe(false);
  });

  it("is in the agent's own home for an agent started as a process, unless the test names one", () => {
    expect(sessionSocketPath(cleanEnv("/tmp/some-home")).startsWith("/tmp/some-home/")).toBe(true);
    expect(sessionSocketPath(cleanEnv("/tmp/some-home", { MORNDO_SESSIOND_SOCKET: "/tmp/named.sock" }))).toBe("/tmp/named.sock");
  });
});
