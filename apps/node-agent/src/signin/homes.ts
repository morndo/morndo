import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { SIGNIN_ACCOUNT } from "@morndo/domain";
import type { LoginRuntime } from "./recipes.ts";

const exec = promisify(execFile);

export type ResolveOk = { claudeConfigDir: string | null; accountHome: string; createdHome: boolean };
export type ResolveErr = { code: "not_allowed" | "bad_args"; message: string };

export class AccountHomes {
  readonly home: string;
  readonly bins: { claude: string; cursor: string };
  readonly claudePool: string | null;

  constructor(o: { home: string; bins: { claude: string; cursor: string }; claudePool: string | null }) {
    this.home = o.home;
    this.bins = o.bins;
    this.claudePool = o.claudePool;
  }

  resolve(runtime: LoginRuntime, account: string, create: boolean): ResolveOk | ResolveErr {
    if (account === "main" && create) return { code: "bad_args", message: "bad_account" };
    if (runtime === "cursor") {
      if (account !== "main") return { code: "not_allowed", message: "cursor_main_only" };
      return { claudeConfigDir: null, accountHome: this.home, createdHome: false };
    }
    if (runtime === "codex") {
      if (account === "main") return { claudeConfigDir: null, accountHome: join(this.home, ".codex"), createdHome: false };
      const dir = join(this.home, ".codex-accounts", account);
      if (existsLink(dir)) return { code: "not_allowed", message: "bad_home" };
      const there = dirExists(dir);
      if (!there && !create) return { code: "not_allowed", message: "no_account" };
      if (there && create) return { code: "not_allowed", message: "exists" };
      return { claudeConfigDir: null, accountHome: dir, createdHome: false };
    }
    if (account === "main") return { claudeConfigDir: null, accountHome: join(this.home, ".claude"), createdHome: false };
    const dir = join(this.home, ".claude-accounts", account);
    if (existsLink(dir)) return { code: "not_allowed", message: "bad_home" };
    const there = dirExists(dir);
    if (!there && !create) return { code: "not_allowed", message: "no_account" };
    if (there && create) return { code: "not_allowed", message: "exists" };
    return { claudeConfigDir: dir, accountHome: dir, createdHome: false };
  }

  async ensure(runtime: LoginRuntime, account: string, create: boolean): Promise<ResolveOk | ResolveErr> {
    const r = this.resolve(runtime, account, create);
    if ("code" in r) return r;
    let createdHome = false;
    if (create && account !== "main" && runtime === "claude") {
      const dir = r.claudeConfigDir!;
      if (!dirExists(dir)) {
        if (this.claudePool) await exec(this.claudePool, ["add", account]);
        else mkdirSync(dir, { recursive: true });
        createdHome = true;
      }
    }
    if (create && account !== "main" && runtime === "codex" && !dirExists(r.accountHome)) {
      mkdirSync(r.accountHome, { recursive: true });
      createdHome = true;
    }
    if (runtime === "claude" && account !== "main" && r.claudeConfigDir) chmodSync(r.claudeConfigDir, 0o700);
    if (runtime === "codex" && account !== "main") chmodSync(r.accountHome, 0o700);
    return { ...r, createdHome };
  }

  listClaudeAccountNames(): string[] {
    return accountNames(join(this.home, ".claude-accounts"));
  }

  listCodexHomes(): { name: string; dir: string }[] {
    const root = join(this.home, ".codex-accounts");
    const main = join(this.home, ".codex");
    return [
      ...(dirExists(main) ? [{ name: "main", dir: main }] : []),
      ...accountNames(root).map(name => ({ name, dir: join(root, name) })),
    ];
  }
}

function accountNames(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory() && SIGNIN_ACCOUNT.test(d.name) && d.name !== "main")
      .map(d => d.name)
      .sort();
  } catch { return []; }
}

function dirExists(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function existsLink(p: string): boolean {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}
