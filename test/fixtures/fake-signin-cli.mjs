#!/usr/bin/env node
// A stand-in for the sign-in CLIs the app drives (ADR-0039), for tests only. Locked by the keryx run app-sign-in
// and the accounts-usage-onboard slice.
// - As Claude Code: `auth login --claudeai` prints a sign-in link and waits at "Paste code here if prompted > ". The code
//   "good-code" writes a login into $CLAUDE_CONFIG_DIR (else ~/.claude): .credentials.json (0600) and .claude.json;
//   anything else prints an error and exits 1. `auth status --json` reports that login.
// - As the Cursor agent: `login` prints a link and finishes once the file "approve" appears in its config folder (what
//   the browser's approval does for the real CLI). `status` reports the login.
// - As Codex: `login --device-auth` prints the ChatGPT device page and the one-time code (the shape of `codex login
//   --device-auth`), then finishes once "approve" appears in $CODEX_HOME (else ~/.codex). It writes auth.json (0600)
//   and account.json there. `login status` reports that login on stderr and as JSON on stdout. `app-server` answers
//   account/read from that home. When CODEX_SIGNIN_LOG is set, the device-auth launch appends one JSON line (argv,
//   CODEX_HOME, HOME). Made-up values only: the link, the code, the email and the plan are not anyone's.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const HOME = process.env.HOME ?? homedir();
const EMAIL = "person@example.com";
const DEVICE_LINK = "https://auth.openai.com/codex/device";
const DEVICE_CODE = "WIND-4CODE";

function codexDir() {
  return process.env.CODEX_HOME ?? join(HOME, ".codex");
}

function codexAccountName(dir) {
  const base = basename(dir);
  return base === ".codex" ? "main" : base;
}

function codexIdentity(dir) {
  return { type: "chatgpt", email: `${codexAccountName(dir)}@example.com`, planType: "plus" };
}

function recordCodexLaunch() {
  const log = process.env.CODEX_SIGNIN_LOG;
  if (!log) return;
  appendFileSync(log, `${JSON.stringify({ argv: args, codexHome: process.env.CODEX_HOME ?? null, home: HOME })}\n`);
}

if (args[0] === "auth") {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? join(HOME, ".claude");
  const creds = join(dir, ".credentials.json");
  if (args[1] === "status") {
    if (existsSync(creds)) {
      const plan = JSON.parse(readFileSync(creds, "utf8")).claudeAiOauth.subscriptionType;
      process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: EMAIL, subscriptionType: plan }) + "\n");
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: "none" }) + "\n");
    process.exit(1);
  }
  if (args[1] === "login") {
    const state = Math.random().toString(36).slice(2);
    process.stdout.write("Opening browser to sign in…\n");
    process.stdout.write(`If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=fake&state=${state}\n`);
    process.stdout.write("Paste code here if prompted > ");
    const rl = createInterface({ input: process.stdin });
    rl.once("line", line => {
      rl.close();
      if (line.trim() !== "good-code") {
        process.stdout.write("\nOAuth error: Invalid code\n");
        process.exit(1);
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "fake-access", refreshToken: "fake-refresh", subscriptionType: "max" } }));
      chmodSync(creds, 0o600);
      writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: EMAIL } }));
      process.stdout.write("\nLogin successful\n");
      process.exit(0);
    });
  }
} else if (args[0] === "login" && args[1] === "--device-auth") {
  const dir = codexDir();
  recordCodexLaunch();
  mkdirSync(dir, { recursive: true });
  process.stdout.write("Welcome to Codex [v0.0.0-fixture]\n\n");
  process.stdout.write("Follow these steps to sign in with ChatGPT using device code authorization:\n\n");
  process.stdout.write("1. Open this link in your browser and sign in to your account\n");
  process.stdout.write(`${DEVICE_LINK}\n\n`);
  process.stdout.write("2. Enter this one-time code (expires in 15 minutes)\n");
  process.stdout.write(`${DEVICE_CODE}\n\n`);
  process.stdout.write("Device codes are a common phishing target. Never share this code.\n");
  const started = Date.now();
  const wait = setInterval(() => {
    if (!existsSync(join(dir, "approve"))) {
      if (Date.now() - started > 120_000) {
        clearInterval(wait);
        process.stdout.write("Login timed out\n");
        process.exit(1);
      }
      return;
    }
    clearInterval(wait);
    const auth = join(dir, "auth.json");
    writeFileSync(auth, JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "sample-device-access", refresh_token: "sample-device-refresh", id_token: "sample-device-id" },
    }));
    chmodSync(auth, 0o600);
    writeFileSync(join(dir, "account.json"), JSON.stringify({ account: codexIdentity(dir), requiresOpenaiAuth: true }));
    process.stdout.write("\nSuccessfully logged in\n");
    process.exit(0);
  }, 200);
} else if (args[0] === "login" && args[1] === "status") {
  const dir = codexDir();
  if (!existsSync(join(dir, "auth.json")) && !existsSync(join(dir, "account.json"))) {
    process.stderr.write("Not logged in\n");
    process.exit(1);
  }
  const identity = codexIdentity(dir);
  process.stderr.write("Logged in using ChatGPT\n");
  process.stdout.write(`${JSON.stringify({ loggedIn: true, ...identity })}\n`);
  process.exit(0);
} else if (args[0] === "app-server") {
  const dir = codexDir();
  globalThis.__FAKE_CODEX = { dir };
  await import(pathToFileURL(join(import.meta.dirname, "../../apps/connections/test/fixtures/fake-codex-app-server.mjs")).href);
} else if (args[0] === "login" || args[0] === "status") {
  const dir = join(process.env.XDG_CONFIG_HOME ?? join(HOME, ".config"), "cursor");
  const auth = join(dir, "auth.json");
  if (args[0] === "status") {
    process.stdout.write(existsSync(auth) ? `✓ Logged in as ${EMAIL}\n` : "Not logged in\n");
    process.exit(0);
  }
  mkdirSync(dir, { recursive: true });
  process.stdout.write("Starting login process...\nWaiting for browser authentication...\n");
  process.stdout.write(`Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=fake&uuid=${Math.random().toString(36).slice(2)}&mode=login\n`);
  const started = Date.now();
  const wait = setInterval(() => {
    if (existsSync(join(dir, "approve"))) {
      clearInterval(wait);
      writeFileSync(auth, JSON.stringify({ accessToken: "fake-session" }));
      chmodSync(auth, 0o600);
      process.stdout.write(`✓ Logged in as ${EMAIL}\nAuthentication tokens stored securely.\n`);
      process.exit(0);
    }
    if (Date.now() - started > 120_000) { clearInterval(wait); process.stdout.write("Login timed out\n"); process.exit(1); }
  }, 200);
} else {
  process.stderr.write(`fake-signin-cli: unknown command ${args.join(" ")}\n`);
  process.exit(2);
}
