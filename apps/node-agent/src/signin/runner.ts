import { execFile } from "node:child_process";
import { chmodSync, existsSync, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  SIGNIN_ACCOUNT, SIGNIN_TTL_MS, linkAllowed, type SignInIdentity, type SignInPhase,
} from "@morndo/domain";
import { Decrypter, generateX25519Identity, identityToRecipient } from "age-encryption";
import { SIGNIN_ACCOUNTS_MAX, type OpArgs, type OpResult } from "@morndo/protocol";
import { fail, ok, type Outcome } from "../ops/executor.ts";
import { codexAccounts, mistralAccounts } from "./account-probes.ts";
import type { AccountHomes } from "./homes.ts";
import { keyPoolAccounts } from "./key-pool-accounts.ts";
import { RECIPES, recipeFor, sessionCommand, type LoginRuntime } from "./recipes.ts";
import type { SignInTerminal } from "./terminal.ts";

const run = promisify(execFile);
const LINK_WAIT_MS = 30_000;
const POLL_MS = 150;
const MAX_LIVE = 4;
const ACCOUNT_CHECK_MS = 20_000;
const POOL_LIST_MS = 20_000;
const STATUS_RETRIES = 3;
const STATUS_RETRY_MS = 300;
const PATH_ENV = { PATH: process.env.PATH ?? "" };
const CURSOR_SIGNED_IN = /^[ \t]*(?:✓[ \t]*)?Logged in (?:as[ \t]+([^\s@()]+@[^\s@()]+)|\(unable to fetch user details\)[ \t]*$)/im;
const CURSOR_SIGNED_OUT = /^[ \t]*(?:✓[ \t]*)?Not logged in\b/im;
const CURSOR_API_KEY = /api[ \t_-]*key/i;

type AgeIdentity = Awaited<ReturnType<typeof generateX25519Identity>>;
type Bins = { claude: string; cursor: string; codex?: string | null; vibe?: string | null };

type Session = {
  id: string;
  runtime: LoginRuntime;
  account: string;
  create: boolean;
  createdHome: boolean;
  claudeConfigDir: string | null;
  credentialsPath: string;
  phase: SignInPhase;
  link: string;
  userCode: string | null;
  needsCode: boolean;
  recipient: string | null;
  expiresAt: number;
  identity: SignInIdentity | null;
  problem: string | null;
  ageIdentity: AgeIdentity | null;
  sentCode: boolean;
};

const targetSlotKey = (runtime: LoginRuntime, account: string): string => `${runtime}\0${account}`;

// The device login colours its link and its code. A function, not a regular expression with control characters.
function visible(screen: string): string {
  let out = "";
  for (let i = 0; i < screen.length; i++) {
    if (screen.charCodeAt(i) === 0x1b && screen[i + 1] === "[") {
      const end = screen.indexOf("m", i + 2);
      if (end !== -1) { i = end; continue; }
    }
    out += screen[i];
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

const execOut = (e: unknown): string => {
  const x = (typeof e === "object" && e !== null ? e : {}) as { stdout?: unknown };
  return typeof x.stdout === "string" ? x.stdout : "";
};

const codeOk = (text: string): boolean => {
  if (text.length === 0 || text.length > 512 || text.includes("\n")) return false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c === 127) return false;
  }
  return true;
};

// The email an account's own settings file last named (Claude Code's oauthAccount.emailAddress); no credential is read.
function lastEmail(settingsFile: string): string | null {
  try {
    const j = JSON.parse(readFileSync(settingsFile, "utf8")) as { oauthAccount?: { emailAddress?: unknown } };
    const e = j.oauthAccount?.emailAddress;
    return typeof e === "string" && e.length > 0 && e.length <= 320 ? e : null;
  } catch { return null; }
}

export class SignInRunner {
  readonly #terminal: SignInTerminal;
  readonly #homes: AccountHomes;
  readonly #bins: Bins;
  readonly #now: () => number;
  readonly #recordCreatedHome: ((row: { runtime: "claude" | "codex"; account: string }) => void) | null;
  readonly #onClaudeMainSignedIn: (() => void) | undefined;
  readonly #sessions = new Map<string, Session>();
  readonly #pendingTargets = new Set<string>();

  constructor(o: {
    terminal: SignInTerminal;
    homes: AccountHomes;
    bins: Bins;
    now: () => number;
    recordCreatedHome?: (row: { runtime: "claude" | "codex"; account: string }) => void;
    onClaudeMainSignedIn?: () => void;
  }) {
    this.#terminal = o.terminal;
    this.#homes = o.homes;
    this.#bins = o.bins;
    this.#now = o.now;
    this.#recordCreatedHome = o.recordCreatedHome ?? null;
    this.#onClaudeMainSignedIn = o.onClaudeMainSignedIn;
  }

  async reap(): Promise<void> {
    await this.#reapExpired();
    this.#reapExpiredHomes();
  }

  async accounts(a: OpArgs["signin.accounts"]): Promise<Outcome<"signin.accounts">> {
    await this.#reapExpired();
    switch (a.runtime) {
      case "claude": return this.#claudeAccounts();
      case "cursor": return this.#cursorAccounts();
      case "codex": return ok<"signin.accounts">({ accounts: await codexAccounts(this.#bins.codex, this.#homes) });
      case "apiKey": return ok<"signin.accounts">({ accounts: await keyPoolAccounts(this.#homes.home) });
      case "mistral": return ok<"signin.accounts">({ accounts: await mistralAccounts(this.#bins.vibe, this.#homes.home) });
    }
  }

  async start(a: OpArgs["signin.start"]): Promise<Outcome<"signin.start">> {
    await this.#reapExpired();
    if (!SIGNIN_ACCOUNT.test(a.account)) return fail("bad_args", "bad_account");
    if (a.create && a.account === "main") return fail("bad_args", "bad_account");
    if (a.runtime === "cursor" && a.account !== "main") return fail("not_allowed", "cursor_main_only");

    const existing = this.#sessions.get(a.id);
    if (existing && this.#isLive(existing)) return ok<"signin.start">(this.#startView(existing));

    if (this.#busyTarget(a.runtime, a.account)) return fail("busy", "a sign-in is already running for this account");
    if (this.#liveCount() >= MAX_LIVE) return fail("busy", "too many sign-ins at once");

    const slot = targetSlotKey(a.runtime, a.account);
    this.#pendingTargets.add(slot);
    try {
      if (a.runtime === "cursor") {
        const signedIn = await this.#cursorSignedIn();
        if (signedIn === "ok") return fail("not_allowed", "already_signed_in");
        if (signedIn !== "missing") return fail("not_allowed", "cursor_status_unknown");
      }
      if (a.runtime === "codex" && !this.#bins.codex) return fail("not_allowed", "codex_missing");
      if (a.runtime === "codex" && a.account === "main") {
        const rows = await codexAccounts(this.#bins.codex, this.#homes);
        const main = rows.find(row => row.name === "main");
        if (main?.signedIn === "ok") return fail("not_allowed", "codex_already_signed_in");
      }

      const recipe = recipeFor(a.runtime);
      if (!recipe) return fail("not_allowed", "bad_runtime");

      const resolved = await this.#homes.ensure(a.runtime, a.account, a.create);
      if ("code" in resolved) return fail(resolved.code, resolved.message);

      if (a.runtime === "claude" && a.account !== "main" && resolved.claudeConfigDir) {
        try { statSync(resolved.claudeConfigDir); } catch { return fail("not_allowed", "no_account"); }
      }

      const argv = recipe.argv(this.#bins);
      if (!argv[0]) {
        await this.#abortStart(a.id, a.runtime, a.account, resolved);
        return fail("internal", "could not start sign-in terminal");
      }
      const accountDir = a.runtime === "codex" ? resolved.accountHome : resolved.claudeConfigDir;
      const cmd = sessionCommand(this.#homes.home, argv[0], argv.slice(1), recipe.extraEnv(this.#homes.home, accountDir));

      try { await this.#terminal.open(a.id, cmd); }
      catch {
        await this.#abortStart(a.id, a.runtime, a.account, resolved);
        return fail("internal", "could not start sign-in terminal");
      }

      let linkOut: { ok: true; link: string; screen: string } | { ok: false; code: "timeout" | "internal"; message: string };
      try { linkOut = await this.#waitForLink(a.id, a.runtime, recipe.link); }
      catch {
        await this.#abortStart(a.id, a.runtime, a.account, resolved);
        return fail("internal", "could not start sign-in terminal");
      }
      if (!linkOut.ok) {
        await this.#abortStart(a.id, a.runtime, a.account, resolved);
        return fail(linkOut.code, linkOut.message);
      }

      if (resolved.createdHome && this.#recordCreatedHome && (a.runtime === "claude" || a.runtime === "codex")) {
        this.#recordCreatedHome({ runtime: a.runtime, account: a.account });
      }

      const needsCode = recipe.codePrompt !== null && recipe.codePrompt.test(linkOut.screen);
      const userCode = recipe.userCode?.exec(linkOut.screen)?.[1] ?? null;
      let recipient: string | null = null;
      let ageIdentity: AgeIdentity | null = null;
      if (needsCode) {
        ageIdentity = await generateX25519Identity();
        recipient = await identityToRecipient(ageIdentity);
      }

      const credentialsPath = a.runtime === "claude"
        ? join(resolved.accountHome, ".credentials.json")
        : a.runtime === "codex"
          ? join(resolved.accountHome, "auth.json")
          : join(this.#homes.home, ".config", "cursor", "auth.json");

      const session: Session = {
        id: a.id,
        runtime: a.runtime,
        account: a.account,
        create: a.create,
        createdHome: resolved.createdHome,
        claudeConfigDir: resolved.claudeConfigDir,
        credentialsPath,
        phase: "waiting",
        link: linkOut.link,
        userCode,
        needsCode,
        recipient,
        expiresAt: this.#now() + SIGNIN_TTL_MS,
        identity: null,
        problem: null,
        ageIdentity,
        sentCode: false,
      };
      this.#sessions.set(a.id, session);
      return ok<"signin.start">(this.#startView(session));
    } finally {
      this.#pendingTargets.delete(slot);
    }
  }

  async code(a: OpArgs["signin.code"]): Promise<Outcome<"signin.code">> {
    await this.#reapExpired();
    const s = this.#sessions.get(a.id);
    if (!s) return fail("no_session", "no such sign-in");
    await this.#expireIfNeeded(s);
    if (!this.#acceptsCode(s)) return ok<"signin.code">({ accepted: false });

    let plain: string;
    try {
      if (!s.ageIdentity) return ok<"signin.code">({ accepted: false });
      const dec = new Decrypter();
      dec.addIdentity(s.ageIdentity);
      plain = await dec.decrypt(Uint8Array.from(Buffer.from(a.sealed, "base64")), "text");
    } catch {
      return ok<"signin.code">({ accepted: false });
    }
    if (!codeOk(plain)) return ok<"signin.code">({ accepted: false });

    try {
      await this.#terminal.type(a.id, plain);
      await this.#terminal.enter(a.id);
    } catch {
      await this.#failFromTerminal(s, "node_lost");
      return ok<"signin.code">({ accepted: false });
    }
    s.sentCode = true;
    s.phase = "checking";
    return ok<"signin.code">({ accepted: true });
  }

  async status(a: OpArgs["signin.status"]): Promise<Outcome<"signin.status">> {
    await this.#reapExpired();
    const s = this.#sessions.get(a.id);
    if (!s) return fail("no_session", "no such sign-in");
    await this.#expireIfNeeded(s);
    try {
      await this.#refresh(s);
    } catch {
      await this.#failFromTerminal(s, "node_lost");
    }
    return ok<"signin.status">(this.#statusView(s));
  }

  async cancel(a: OpArgs["signin.cancel"]): Promise<Outcome<"signin.cancel">> {
    await this.#reapExpired();
    const s = this.#sessions.get(a.id);
    if (!s) return fail("no_session", "no such sign-in");
    if (this.#isFinal(s.phase)) return ok<"signin.cancel">({ cancelled: false });
    try { await this.#terminal.close(a.id); } catch { /* session may be gone */ }
    s.ageIdentity = null;
    s.phase = "cancelled";
    this.#maybeRemoveCreatedHome(s.runtime, s.account, s.createdHome, "cancelled");
    return ok<"signin.cancel">({ cancelled: true });
  }

  async #refresh(s: Session): Promise<void> {
    await this.#expireIfNeeded(s);
    if (!this.#isLive(s)) return;
    let ex: { dead: boolean; status: number | null };
    try {
      ex = await this.#terminal.exit(s.id);
    } catch {
      return;   // a busy tmux said nothing about the sign-in: ask again on the next status (the deadline still ends it)
    }
    if (!ex.dead) return;
    await this.#finish(s, ex.status);
  }

  async #failFromTerminal(s: Session, problem: string): Promise<void> {
    if (this.#isFinal(s.phase)) return;
    s.phase = "failed";
    s.problem = problem;
    s.ageIdentity = null;
    try { await this.#terminal.close(s.id); } catch { /* already gone */ }
    this.#maybeRemoveCreatedHome(s.runtime, s.account, s.createdHome, "failed");
  }

  async #finish(s: Session, exitStatus: number | null): Promise<void> {
    // tmux can mark a pane dead before it has the exit status: an unknown status is no verdict, the CLI's own status is.
    const known = exitStatus !== null && Number.isFinite(exitStatus);
    if (known && exitStatus !== 0) {
      s.phase = "failed";
      s.problem = s.sentCode ? "code_refused" : "not_signed_in";
      try { await this.#terminal.close(s.id); } catch { /* session may be gone */ }
      s.ageIdentity = null;
      this.#maybeRemoveCreatedHome(s.runtime, s.account, s.createdHome, "failed");
      return;
    }
    const id = await this.#loginIdentity(s);
    if (this.#isFinal(s.phase)) return;
    if (!id) {
      s.phase = "failed";
      s.problem = s.sentCode ? "code_refused" : "not_signed_in";
      try { await this.#terminal.close(s.id); } catch { /* session may be gone */ }
      s.ageIdentity = null;
      this.#maybeRemoveCreatedHome(s.runtime, s.account, s.createdHome, "failed");
      return;
    }
    if (s.runtime === "claude" || s.runtime === "codex") {
      try {
        let mode = statSync(s.credentialsPath).mode & 0o777;
        if (mode !== 0o600) {
          chmodSync(s.credentialsPath, 0o600);
          mode = statSync(s.credentialsPath).mode & 0o777;
        }
        if (mode !== 0o600) {
          s.phase = "failed";
          s.problem = "credentials_mode";
          s.identity = null;
          try { await this.#terminal.close(s.id); } catch { /* session may be gone */ }
          s.ageIdentity = null;
          this.#maybeRemoveCreatedHome(s.runtime, s.account, s.createdHome, "failed");
          return;
        }
      } catch {
        s.phase = "failed";
        s.problem = "not_signed_in";
        try { await this.#terminal.close(s.id); } catch { /* session may be gone */ }
        s.ageIdentity = null;
        this.#maybeRemoveCreatedHome(s.runtime, s.account, s.createdHome, "failed");
        return;
      }
    }
    s.phase = "done";
    s.identity = id;
    s.problem = null;
    if (s.runtime === "claude" && s.account === "main") this.#onClaudeMainSignedIn?.();
    try { await this.#terminal.close(s.id); } catch { /* session may be gone */ }
    s.ageIdentity = null;
  }

  async #reapExpired(): Promise<void> {
    for (const s of this.#sessions.values()) {
      if (this.#isFinal(s.phase)) continue;
      if (this.#now() >= s.expiresAt) await this.#expireIfNeeded(s);
    }
  }

  #reapExpiredHomes(): void {
    for (const s of this.#sessions.values()) {
      if (s.phase === "expired") this.#maybeRemoveCreatedHome(s.runtime, s.account, s.createdHome, "expired");
    }
  }

  #maybeRemoveCreatedHome(runtime: LoginRuntime, account: string, createdHome: boolean, phase: SignInPhase): void {
    if (!createdHome || account === "main" || phase === "done") return;
    if (runtime !== "claude" && runtime !== "codex") return;
    if (!SIGNIN_ACCOUNT.test(account)) return;
    const root = runtime === "codex" ? ".codex-accounts" : ".claude-accounts";
    const kept = runtime === "codex" ? "auth.json" : ".credentials.json";
    const dir = join(this.#homes.home, root, account);
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      if (existsSync(join(dir, kept))) return;
      rmSync(dir, { recursive: true, force: true });
    } catch { /* leave anything else alone */ }
  }

  async #expireIfNeeded(s: Session): Promise<void> {
    if (this.#isFinal(s.phase)) return;
    if (this.#now() >= s.expiresAt && (s.phase === "waiting" || s.phase === "checking")) {
      try { await this.#terminal.close(s.id); } catch { /* session may be gone */ }
      s.ageIdentity = null;
      s.phase = "expired";
    }
  }

  #isLive(s: Session): boolean {
    return (s.phase === "waiting" || s.phase === "checking") && this.#now() < s.expiresAt;
  }

  #isFinal(phase: SignInPhase): boolean {
    return phase === "done" || phase === "failed" || phase === "expired" || phase === "cancelled";
  }

  #acceptsCode(s: Session): boolean {
    return s.phase === "waiting" && s.needsCode && s.recipient !== null && this.#now() < s.expiresAt;
  }

  #liveCount(): number {
    let n = 0;
    for (const s of this.#sessions.values()) if (this.#isLive(s)) n++;
    return n;
  }

  #busyTarget(runtime: LoginRuntime, account: string): boolean {
    if (this.#pendingTargets.has(targetSlotKey(runtime, account))) return true;
    for (const s of this.#sessions.values()) {
      if (this.#isLive(s) && s.runtime === runtime && s.account === account) return true;
    }
    return false;
  }

  #startView(s: Session): OpResult["signin.start"] {
    return { link: s.link, userCode: s.userCode, needsCode: s.needsCode, recipient: s.recipient, expiresAt: s.expiresAt };
  }

  #statusView(s: Session): OpResult["signin.status"] {
    return { phase: s.phase, identity: s.identity, problem: s.problem };
  }

  async #abortStart(id: string, runtime: LoginRuntime, account: string, resolved: { createdHome: boolean }): Promise<void> {
    try { await this.#terminal.close(id); } catch { /* session may be gone */ }
    this.#maybeRemoveCreatedHome(runtime, account, resolved.createdHome, "failed");
  }

  async #waitForLink(id: string, runtime: LoginRuntime, pattern: RegExp):
    Promise<{ ok: true; link: string; screen: string } | { ok: false; code: "timeout" | "internal"; message: string }> {
    const end = this.#now() + LINK_WAIT_MS;
    while (this.#now() < end) {
      let ex: { dead: boolean; status: number | null };
      try { ex = await this.#terminal.exit(id); }
      catch { await sleep(POLL_MS); continue; }
      if (ex.dead) return { ok: false, code: "timeout", message: "no_link" };
      const screen = visible(await this.#terminal.screen(id));
      const m = pattern.exec(screen);
      if (m) {
        const link = m[0]!;
        if (!linkAllowed(runtime, link)) return { ok: false, code: "internal", message: "no_link" };
        return { ok: true, link, screen };
      }
      await sleep(POLL_MS);
    }
    return { ok: false, code: "timeout", message: "no_link" };
  }

  async #loginIdentity(s: Session): Promise<SignInIdentity | null> {
    if (s.runtime === "claude") return this.#claudeIdentity(s.claudeConfigDir);
    if (s.runtime === "codex") return this.#codexIdentity(s.account);
    return this.#cursorIdentity();
  }

  async #codexIdentity(account: string): Promise<SignInIdentity | null> {
    const rows = await codexAccounts(this.#bins.codex, this.#homes);
    const row = rows.find(r => r.name === account && !("kind" in r));
    if (!row || row.signedIn !== "ok") return null;
    return { email: row.email, plan: row.plan };
  }

  async #claudeIdentity(claudeConfigDir: string | null): Promise<SignInIdentity | null> {
    const recipe = RECIPES.claude;
    const argv = recipe.argv(this.#bins);
    const cmd = sessionCommand(this.#homes.home, argv[0]!, ["auth", "status", "--json"], recipe.extraEnv(this.#homes.home, claudeConfigDir));
    try {
      const { stdout } = await run(cmd[0]!, cmd.slice(1), { encoding: "utf8", timeout: ACCOUNT_CHECK_MS, env: PATH_ENV });
      const j = JSON.parse(stdout) as { loggedIn?: boolean; email?: string; subscriptionType?: string };
      if (j.loggedIn !== true || typeof j.email !== "string") return null;
      return { email: j.email, plan: j.subscriptionType ?? null };
    } catch { return null; }
  }

  async #cursorIdentity(): Promise<SignInIdentity | null> {
    const recipe = RECIPES.cursor;
    const argv = recipe.argv(this.#bins);
    const cmd = sessionCommand(this.#homes.home, argv[0]!, ["status"], recipe.extraEnv(this.#homes.home, null));
    try {
      const { stdout, stderr } = await run(cmd[0]!, cmd.slice(1), { encoding: "utf8", timeout: ACCOUNT_CHECK_MS, env: PATH_ENV });
      if (CURSOR_API_KEY.test(`${stdout}\n${stderr}`)) return null;
      const email = CURSOR_SIGNED_IN.exec(stdout)?.[1];
      return email ? { email, plan: null } : null;
    } catch { return null; }
  }

  async #claudeAccounts(): Promise<Outcome<"signin.accounts">> {
    const retired = await this.#poolRetired();
    const names = ["main", ...this.#homes.listClaudeAccountNames().slice(0, SIGNIN_ACCOUNTS_MAX - 1)];
    const rows = await Promise.all(names.map(async name => {
      const dir = name === "main" ? null : join(this.#homes.home, ".claude-accounts", name);
      const signedIn = await this.#claudeSignedIn(dir);
      // Signed in: the CLI's own email and plan, in one status call. Otherwise the last email the account's own settings
      // file holds (its oauthAccount), so the principal knows which account a folder was.
      const id = signedIn === "ok" ? await this.#claudeIdentity(dir) : null;
      return {
        name,
        signedIn,
        retired: name === "main" ? false : (retired.get(name) ?? false),
        plan: id?.plan ?? null,
        email: id?.email ?? lastEmail(dir === null ? join(this.#homes.home, ".claude.json") : join(dir, ".claude.json")),
      };
    }));
    return ok<"signin.accounts">({ accounts: rows });
  }

  async #cursorAccounts(): Promise<Outcome<"signin.accounts">> {
    const signedIn = await this.#cursorSignedIn();
    const id = signedIn === "ok" ? await this.#cursorIdentity() : null;
    return ok<"signin.accounts">({ accounts: [{ name: "main", signedIn, retired: false, plan: null, email: id?.email ?? null }] });
  }

  async #claudeSignedIn(claudeConfigDir: string | null): Promise<"ok" | "missing" | "unknown"> {
    const recipe = RECIPES.claude;
    const argv = recipe.argv(this.#bins);
    const cmd = sessionCommand(this.#homes.home, argv[0]!, ["auth", "status", "--json"], recipe.extraEnv(this.#homes.home, claudeConfigDir));
    for (let i = 0; i < STATUS_RETRIES; i++) {
      try {
        const { stdout } = await run(cmd[0]!, cmd.slice(1), { encoding: "utf8", timeout: ACCOUNT_CHECK_MS, env: PATH_ENV });
        const j = JSON.parse(stdout) as { loggedIn?: boolean };
        return j.loggedIn === true ? "ok" : "missing";
      } catch (e) {
        const out = execOut(e);
        if (out) {
          try {
            const j = JSON.parse(out) as { loggedIn?: boolean };
            if (j.loggedIn === false) return "missing";
            if (j.loggedIn === true) return "ok";
          } catch { /* not json */ }
        }
        const msg = typeof e === "object" && e !== null && "message" in e ? String((e as { message: unknown }).message) : "";
        if (/not logged in/i.test(out) || /not logged in/i.test(msg)) return "missing";
        if (i < STATUS_RETRIES - 1) await sleep(STATUS_RETRY_MS);
      }
    }
    return "unknown";
  }

  async #cursorSignedIn(): Promise<"ok" | "missing" | "unknown"> {
    const recipe = RECIPES.cursor;
    const argv = recipe.argv(this.#bins);
    const cmd = sessionCommand(this.#homes.home, argv[0]!, ["status"], recipe.extraEnv(this.#homes.home, null));
    for (let i = 0; i < STATUS_RETRIES; i++) {
      try {
        const { stdout, stderr } = await run(cmd[0]!, cmd.slice(1), { encoding: "utf8", timeout: ACCOUNT_CHECK_MS, env: PATH_ENV });
        if (CURSOR_SIGNED_IN.test(stdout) && !CURSOR_API_KEY.test(`${stdout}\n${stderr}`)) return "ok";
        if (CURSOR_SIGNED_OUT.test(stdout)) return "missing";
      } catch {
        if (i < STATUS_RETRIES - 1) await sleep(STATUS_RETRY_MS);
      }
    }
    return "unknown";
  }

  async #poolRetired(): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>();
    if (!this.#homes.claudePool) return out;
    try {
      const { stdout } = await run(this.#homes.claudePool, ["list", "--json"], { encoding: "utf8", timeout: POOL_LIST_MS, env: { ...PATH_ENV, HOME: this.#homes.home } });
      const today = new Date(this.#now()).toISOString().slice(0, 10);
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        const row = JSON.parse(line) as { name?: string; retired?: string; expires?: string | null };
        if (typeof row.name !== "string") continue;
        const retired = (typeof row.retired === "string" && row.retired.length > 0)
          || (typeof row.expires === "string" && row.expires < today);
        out.set(row.name, retired);
      }
    } catch { /* no pool */ }
    return out;
  }
}
