import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cursorStatusCases } from "../../../test/fixtures/cursor-status.ts";
import { AccountHomes } from "../src/signin/homes.ts";
import { SignInRunner } from "../src/signin/runner.ts";
import { tmuxTerminal } from "../src/signin/terminal.ts";

const FAKE = join(import.meta.dirname, "../../../test/fixtures/fake-signin-cli.mjs");
const SOCKET = `signin-cur-unk-${process.pid}`;
const bins = { claude: FAKE, cursor: FAKE };

describe("sign-in cursor status unreadable", () => {
  let home = "";
  let cursor = "";
  let runner: SignInRunner;
  let approved: boolean;

  beforeEach(() => {
    approved = false;
    home = mkdtempSync(join(tmpdir(), "signin-cur-unk-home-"));
    cursor = join(home, "sample-cursor.mjs");
    writeStatus("not a status\n");
    runner = new SignInRunner({
      terminal: tmuxTerminal(SOCKET, (_bin, args) => Promise.resolve({
        stdout: args.includes("capture-pane") ? "https://cursor.com/loginDeepControl?challenge=sample"
          : args.includes("display-message") && approved ? "1 0" : "",
        stderr: "",
      })),
      homes: new AccountHomes({ home, bins, claudePool: null }),
      bins: { claude: FAKE, cursor },
      now: () => Date.now(),
    });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function writeStatus(stdout: string, stderr = "", exitCode = 0): void {
    writeFileSync(cursor, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.stderr.write(${JSON.stringify(stderr)});\nprocess.exitCode = ${exitCode};\n`);
    chmodSync(cursor, 0o755);
  }

  it("refuses cursor sign-in when agent status cannot be read", async () => {
    const started = await runner.start({ id: "si-cur-unk", runtime: "cursor", account: "main", create: false });
    expect(started.ok ? null : [started.error.code, started.error.message]).toEqual(["not_allowed", "cursor_status_unknown"]);
  });

  it("completes Cursor browser sign-in when the CLI cannot fetch the email", async () => {
    writeStatus("Not logged in. Run agent login\n");
    const id = "si-cur-approved";
    expect(await runner.start({ id, runtime: "cursor", account: "main", create: false })).toMatchObject({ ok: true });
    writeStatus("Login successful!\nLogged in (unable to fetch user details)\n");
    approved = true;
    expect(await runner.status({ id })).toEqual({ ok: true, result: {
      phase: "done", identity: { email: null, plan: null }, problem: null,
    } });
    expect(await runner.start({ id: "si-cur-again", runtime: "cursor", account: "main", create: false }))
      .toMatchObject({ ok: false, error: { code: "not_allowed", message: "already_signed_in" } });
  });

  it.each(cursorStatusCases)("reads Cursor status for %s", async (_name, signedIn, stdout, stderr: string = "", email: string | null = null, exitCode: number = 0) => {
    writeStatus(stdout, stderr, exitCode);
    expect(await runner.accounts({ runtime: "cursor" })).toMatchObject({
      ok: true, result: { accounts: [{ name: "main", signedIn, email, retired: false, plan: null }] },
    });
  });

  it.each(cursorStatusCases.filter(([, signedIn]) => signedIn === "missing"))(
    "starts Cursor sign-in for %s", async (_name, _signedIn, stdout, stderr: string = "", _email: string | null = null, exitCode: number = 0) => {
      writeStatus(stdout, stderr, exitCode);
      const id = "si-cur-retry";
      const started = await runner.start({ id, runtime: "cursor", account: "main", create: false });
      expect(started).toMatchObject({ ok: true });
      await runner.cancel({ id });
    },
  );
});
