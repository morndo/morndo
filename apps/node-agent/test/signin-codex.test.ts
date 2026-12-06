// Codex sign-in (accounts-usage-onboard): the node runs `codex login --device-auth` in the login's own home and reports
// the ChatGPT device page and the one-time code. A cancelled sign-in of a new name leaves no home. Real tmux; the CLI
// is test/fixtures/fake-signin-cli.mjs. These fail until Codex is a sign-in recipe.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SignInRuntime } from "@morndo/domain";
import type { Failure } from "../src/ops/executor.ts";
import { AccountHomes } from "../src/signin/homes.ts";
import { SignInRunner } from "../src/signin/runner.ts";
import { tmuxTerminal } from "../src/signin/terminal.ts";

const FAKE = join(import.meta.dirname, "../../../test/fixtures/fake-signin-cli.mjs");
const SOCKET = `signin-codex-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const bins = { claude: FAKE, cursor: FAKE, codex: FAKE };
const LINK = "https://auth.openai.com/codex/device";
const USER_CODE = "WIND-4CODE";
let home = "";
let log = "";
let clock = Date.now();
let runner: SignInRunner;

const mode = (p: string) => statSync(p).mode & 0o777;

async function until<T>(what: string, f: () => Promise<T | null>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 150));
  }
}

const finished = (id: string) => until(`${id} to finish`, async () => {
  const s = await runner.status({ id });
  if (!s.ok) throw new Error(`status ${id}: ${s.error.code} ${s.error.message}`);
  return s.result.phase === "waiting" || s.result.phase === "checking" ? null : s.result;
});

async function startCodex(input: { id: string; account: string; create: boolean }): Promise<Awaited<ReturnType<SignInRunner["start"]>>> {
  try {
    return await runner.start({ ...input, runtime: "codex" as SignInRuntime });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed: Failure = { ok: false, error: { code: "internal", executed: "no", message } };
    return failed;
  }
}

function offered(started: Awaited<ReturnType<typeof startCodex>>) {
  if (!started.ok) return started.error;
  const { link, userCode, needsCode, recipient } = started.result;
  return { link, userCode, needsCode, recipient };
}

function launches(): { argv: string[]; codexHome: string | null; home: string }[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(line => line.length > 0)
    .map(line => JSON.parse(line) as { argv: string[]; codexHome: string | null; home: string });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "signin-codex-home-"));
  log = join(home, "codex-signin.log");
  process.env.CODEX_SIGNIN_LOG = log;
  clock = Date.now();
  runner = new SignInRunner({ terminal: tmuxTerminal(SOCKET), homes: new AccountHomes({ home, bins, claudePool: null }), bins, now: () => clock });
});

afterEach(() => {
  delete process.env.CODEX_SIGNIN_LOG;
});

afterAll(() => {
  try { execFileSync("tmux", ["-L", SOCKET, "kill-server"], { stdio: "ignore" }); } catch { /* none left */ }
});

describe("Codex device-code sign-in", () => {
  it("a node signs a Codex login in with the device code into its own home and reports the link and the code", async () => {
    const named = await startCodex({ id: "si-codex-north", account: "north-wind", create: true });
    expect(offered(named)).toEqual({ link: LINK, userCode: USER_CODE, needsCode: false, recipient: null });
    if (!named.ok) return;
    const dir = join(home, ".codex-accounts", "north-wind");
    expect(launches()[0]).toEqual({ argv: ["login", "--device-auth"], codexHome: dir, home });
    expect(existsSync(dir)).toBe(true);
    writeFileSync(join(dir, "approve"), "");
    const end = await finished("si-codex-north");
    expect(end).toEqual({ phase: "done", identity: { email: "north-wind@example.com", plan: "plus" }, problem: null });
    expect(mode(join(dir, "auth.json"))).toBe(0o600);
    expect(existsSync(join(dir, ".credentials.json"))).toBe(false);
    expect(existsSync(join(home, ".claude", ".credentials.json"))).toBe(false);
    for (const shown of [JSON.stringify(named), JSON.stringify(end)]) expect(shown).not.toContain("sample-device-access");

    const mainHome = join(home, ".codex");
    const main = await startCodex({ id: "si-codex-main", account: "main", create: false });
    expect(offered(main)).toEqual({ link: LINK, userCode: USER_CODE, needsCode: false, recipient: null });
    if (!main.ok) return;
    expect(launches().at(-1)).toEqual({ argv: ["login", "--device-auth"], codexHome: mainHome, home });
  });

  it("a cancelled Codex sign-in of a new name leaves no home behind", async () => {
    const dir = join(home, ".codex-accounts", "south-wind");
    const started = await startCodex({ id: "si-codex-south", account: "south-wind", create: true });
    expect(started.ok ? "started" : started.error.message).toBe("started");
    if (!started.ok) return;
    expect(existsSync(dir)).toBe(true);
    expect(await runner.cancel({ id: "si-codex-south" })).toEqual({ ok: true, result: { cancelled: true } });
    expect(existsSync(dir)).toBe(false);
    const retried = await startCodex({ id: "si-codex-south-2", account: "south-wind", create: true });
    expect(retried.ok ? "started" : retried.error.message).toBe("started");
    if (!retried.ok) return;
    expect(existsSync(dir)).toBe(true);
    expect(await runner.cancel({ id: "si-codex-south-2" })).toEqual({ ok: true, result: { cancelled: true } });
    expect(existsSync(dir)).toBe(false);
  });
});
