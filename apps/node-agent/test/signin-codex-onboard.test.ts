// Codex sign-in rules the device-code recipe does not cover: a login file that is not private, and a login
// the app server reports with no email. Neither runs a real `codex login`.
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AccountHomes } from "../src/signin/homes.ts";
import { SignInRunner } from "../src/signin/runner.ts";
import type { SignInTerminal } from "../src/signin/terminal.ts";
import { expect, test } from "vitest";

const FAKE = path.join(import.meta.dirname, "../../../test/fixtures/fake-signin-cli.mjs");
const exec = promisify(execFile);

test("a Codex login file that is not private does not count as signed in", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-mode-"));
  const home = path.join(root, "home");
  const auth = path.join(home, ".codex-accounts", "north-wind", "auth.json");
  const one = runner(home);
  try {
    const started = await one.start({
      id: "si-mode", runtime: "codex", account: "north-wind", create: true,
    });
    expect(started.ok).toBe(true);
    await writeFile(path.join(home, ".codex-accounts", "north-wind", "account.json"), JSON.stringify({
      account: { type: "chatgpt", email: "north-wind@example.com", planType: "plus" },
    }));
    const unlock = await keepUnprivate(auth);
    try {
      const status = await one.status({ id: "si-mode" });
      expect(status.ok && status.result.phase).not.toBe("done");
      expect(status.ok && status.result.identity).toBeNull();
    } finally {
      await unlock();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Codex login with no email still counts as signed in", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-mail-"));
  const home = path.join(root, "home");
  const one = runner(home);
  try {
    const started = await one.start({
      id: "si-mail", runtime: "codex", account: "north-wind", create: true,
    });
    expect(started.ok).toBe(true);
    await writeFile(path.join(home, ".codex-accounts", "north-wind", "account.json"), JSON.stringify({
      account: { type: "chatgpt", planType: "plus" },
    }));
    await writeFile(path.join(home, ".codex-accounts", "north-wind", "auth.json"), "{}\n", { mode: 0o600 });
    const status = await one.status({ id: "si-mail" });
    expect(status.ok && status.result.phase).toBe("done");
    expect(status.ok && status.result.identity).toEqual({ email: null, plan: "plus" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A login file this process cannot make private: not root, so a symlink to a system file whose mode is not 0600
// (chmod fails and the target is left alone); root, an immutable file of our own.
async function keepUnprivate(auth: string): Promise<() => Promise<void>> {
  if (process.getuid?.() === 0) {
    await writeFile(auth, "{}\n");
    await chmod(auth, 0o644);
    if (process.platform === "darwin") await exec("chflags", ["uchg", auth]);
    else await exec("chattr", ["+i", auth]);
    return async () => {
      if (process.platform === "darwin") await exec("chflags", ["nouchg", auth]).catch(() => undefined);
      else await exec("chattr", ["-i", auth]).catch(() => undefined);
    };
  }
  const target = ["/bin/ls", "/usr/bin/ls"].find(file => existsSync(file));
  if (!target || (statSync(target).mode & 0o777) === 0o600) throw new Error("no unprivate file this process cannot change");
  await symlink(target, auth);
  return async () => {};
}

function runner(home: string): SignInRunner {
  const bins = { claude: FAKE, cursor: FAKE, codex: FAKE };
  return new SignInRunner({
    terminal: stub(),
    homes: new AccountHomes({ home, bins, claudePool: null }),
    bins,
    now: () => Date.now(),
  });
}

function stub(): SignInTerminal {
  let exits = 0;
  return {
    async open() {},
    async screen() { return "https://auth.openai.com/codex/device\none-time code\nWIND-4CODE\n"; },
    async exit() {
      exits += 1;
      return exits === 1 ? { dead: false, status: null } : { dead: true, status: 0 };
    },
    async type() {},
    async enter() {},
    async close() {},
  };
}
