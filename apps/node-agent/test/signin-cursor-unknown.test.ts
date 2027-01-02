import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountHomes } from "../src/signin/homes.ts";
import { SignInRunner } from "../src/signin/runner.ts";
import { tmuxTerminal } from "../src/signin/terminal.ts";

const FAKE = join(import.meta.dirname, "../../../test/fixtures/fake-signin-cli.mjs");
const SOCKET = `signin-cur-unk-${process.pid}`;
const bins = { claude: FAKE, cursor: FAKE };

describe("sign-in cursor status unreadable", () => {
  let cursor = "";
  let runner: SignInRunner;

  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), "signin-cur-unk-home-"));
    cursor = join(home, "sample-cursor.mjs");
    writeStatus("not a status\n");
    runner = new SignInRunner({
      terminal: tmuxTerminal(SOCKET),
      homes: new AccountHomes({ home, bins, claudePool: null }),
      bins: { claude: FAKE, cursor },
      now: () => Date.now(),
    });
  });

  function writeStatus(stdout: string, stderr = ""): void {
    writeFileSync(cursor, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.stderr.write(${JSON.stringify(stderr)});\n`);
    chmodSync(cursor, 0o755);
  }

  it("refuses cursor sign-in when agent status cannot be read", async () => {
    const started = await runner.start({ id: "si-cur-unk", runtime: "cursor", account: "main", create: false });
    expect(started.ok ? null : [started.error.code, started.error.message]).toEqual(["not_allowed", "cursor_status_unknown"]);
  });

  it.each([
    ["login without user details", "✓ Login successful!\nLogged in (unable to fetch user details)\n", "ok", null],
    ["login with an indented tick", "  ✓  LOGGED IN (UNABLE TO FETCH USER DETAILS)\n", "ok", null],
    ["login with email", "✓ Logged in as demo@example.com\n", "ok", "demo@example.com"],
    ["an expired session", "Logged in (session expired; please log in again)\n", "unknown", null],
    ["an API key in brackets", "Logged in (API key)\n", "unknown", null],
    ["an email inside other bracket text", "Logged in (sample notice: Logged in as demo@example.com)\n", "unknown", null],
    ["a suffix on the fallback status", "Logged in (unable to fetch user details) (expired)\n", "unknown", null],
    ["an empty identity", "Logged in as \n", "unknown", null],
    ["an email and an API key on stdout", "Logged in as demo@example.com\nUsing an API key\n", "unknown", null],
    ["fallback status and an API key on stderr", "Logged in (unable to fetch user details)\n", "unknown", null, "WARNING: API_KEY mode\n"],
    ["signed out", "Not logged in. Run agent login\n", "missing", null],
    ["status words inside a line", "Expected output: Logged in as demo@example.com\n", "unknown", null],
    ["bare status words", "Logged in\n", "unknown", null],
  ] as const)("reads Cursor status for %s", async (_name, stdout, signedIn, email, stderr: string = "") => {
    writeStatus(stdout, stderr);
    expect(await runner.accounts({ runtime: "cursor" })).toMatchObject({
      ok: true, result: { accounts: [{ name: "main", signedIn, email, retired: false, plan: null }] },
    });
  });
});
