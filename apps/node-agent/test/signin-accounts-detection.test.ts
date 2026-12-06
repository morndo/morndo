import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OP_RESULTS, parseVendorCatalog } from "@morndo/protocol";
import { run as keysCli } from "../../connections/src/cli.ts";
import { AccountHomes } from "../src/signin/homes.ts";
import { SignInRunner } from "../src/signin/runner.ts";
import { tmuxTerminal } from "../src/signin/terminal.ts";

const fakeSignIn = join(import.meta.dirname, "../../../test/fixtures/fake-signin-cli.mjs");
const codexFixtures = join(import.meta.dirname, "../../connections/test/fixtures");
const fakeAppServer = pathToFileURL(join(codexFixtures, "fake-codex-app-server.mjs")).href;
const vendorCatalog = join(import.meta.dirname, "../../../packages/protocol/catalog/vendors.json");
const pools = [
  { vendor: "anthropic", provider: "Anthropic", runtime: "claude", name: "cedar", keys: ["sk-sample-0000aaaa1111", "sk-sample-0000bbbb2222"] },
  { vendor: "openai", provider: "OpenAI", runtime: "codex", name: "maple", keys: ["sk-sample-0000cccc3333"] },
  { vendor: "mistral", provider: "Mistral", runtime: "codex", name: "birch", keys: ["sk-sample-0000dddd4444"] },
  { vendor: "zai", provider: "Z.ai", runtime: "claude", name: "willow", keys: ["sk-sample-0000eeee5555"] },
];

const codexKey = "sk-sample-0000ffff6666";
const codexTokens = { access_token: "sample-codex-access", refresh_token: "sample-codex-refresh", id_token: "sample-codex-id" };
const fileEmail = "file-only@example.com";
const filePlan = "file-only-plan";
const connected = { signedIn: "ok", retired: false } as const;

let home: string;
let runner: SignInRunner;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "account-detection-"));
  const codex = join(home, "codex.mjs");
  // The fake app-server reads its answers from the selected CODEX_HOME, independently of auth.json.
  writeFileSync(codex, String.raw`#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.CODEX_HOME ?? join(process.env.HOME, ".codex");
const [command, subcommand] = process.argv.slice(2);
if (command === "login" && subcommand === "status") {
  const file = join(dir, "account.json");
  const account = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).account : null;
  process.stderr.write(account?.type === "chatgpt" ? "Logged in using ChatGPT\n" :
    account?.type === "apiKey" ? "Logged in using an API key\n" : "Not logged in\n");
  process.exit(account ? 0 : 1);
}
if (command !== "app-server" || !existsSync(dir)) process.exit(1);
globalThis.__FAKE_CODEX = { dir };
await import(${JSON.stringify(fakeAppServer)});
`, { mode: 0o700 });
  const vibe = join(home, "vibe");
  writeFileSync(vibe, "#!/bin/sh\nprintf '%s\\n' 'Not logged in'\nexit 1\n", { mode: 0o700 });
  const bins = { claude: fakeSignIn, cursor: fakeSignIn, codex, vibe };
  runner = new SignInRunner({
    terminal: tmuxTerminal(`account-detection-${process.pid}`),
    homes: new AccountHomes({ home, bins, claudePool: null }),
    bins,
    now: () => Date.now(),
  });
  vi.stubEnv("MORNDO_CONNECTIONS_HOME", join(home, ".config", "morndo-connections"));
  vi.stubEnv("MORNDO_VAULT", "file");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function codexHome(name: string, account: { type: "chatgpt"; email: string; planType: string } | { type: "apiKey" }) {
  const dir = name === "main" ? join(home, ".codex") : join(home, ".codex-accounts", name);
  mkdirSync(dir, { recursive: true });
  const auth = account.type === "chatgpt"
    ? { auth_mode: "chatgpt", tokens: codexTokens, email: fileEmail, plan: filePlan }
    : { auth_mode: "apikey", OPENAI_API_KEY: codexKey };
  writeFileSync(join(dir, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
  writeFileSync(join(dir, "account.json"), JSON.stringify({ account, requiresOpenaiAuth: account.type === "chatgpt" }));
  copyFileSync(join(codexFixtures, "codex", "rate-limits-pool.json"), join(dir, "limits.json"));
}

async function seedKeyPools() {
  const catalogDir = join(home, "catalog");
  mkdirSync(catalogDir);
  const catalog = join(catalogDir, "vendors.json");
  copyFileSync(vendorCatalog, catalog);
  // The shipped catalog enables Anthropic pools. Enable each vendor just for this fixture so the real CLI can seed its store.
  writeFileSync(join(catalogDir, "key-pools.json"), JSON.stringify(pools.map(({ vendor }) => ({
    vendor, errorDialect: "anthropic", termsRevision: "sample", termsLine: "Sample key pool terms.",
  }))));
  const env = { HOME: home, MORNDO_CATALOG: catalog, MORNDO_VAULT: "file" };
  const cli = async (args: string[], stdin?: string) => {
    let error = "";
    const code = await keysCli(args, env, { ...(stdin === undefined ? {} : { stdin }), stdout: () => {}, stderr: text => { error += text; } });
    expect(code, `fixture command ${args.slice(0, 3).join(" ")} ${error}`).toBe(0);
  };
  for (const { vendor, runtime, name, keys } of pools) {
    const members = keys.map((_, i) => `${name}-${i + 1}`);
    for (const [i, key] of keys.entries()) {
      await cli(["add", members[i]!, "--vendor", vendor, "--runtime", runtime, "--billing", "metered", "--budget", "10"], key);
    }
    await cli(["keypool", "create", name, "--vendor", vendor, "--runtime", runtime, "--by", "owner", "--confirm-own-account", ...members]);
  }
}

type AccountRequest = Parameters<SignInRunner["accounts"]>[0];
type ReportKind = AccountRequest["runtime"] | "codex" | "apiKey" | "mistral";

async function report(runtime: ReportKind) {
  // The base's request type only knows Claude and Cursor. Keep the cast at the existing runner entry point.
  const reply = await runner.accounts({ runtime } as AccountRequest);
  if (!reply.ok) throw new Error(reply.error.message);
  return reply;
}

const accountRows = async (runtime: ReportKind) => (await report(runtime)).result.accounts;

it("a node reports each Codex home with the plan and email its app-server gives", async () => {
  codexHome("main", { type: "chatgpt", email: "main@example.com", planType: "plus" });
  codexHome("studio", { type: "chatgpt", email: "studio@example.com", planType: "pro" });
  codexHome("spare", { type: "chatgpt", email: "spare@example.com", planType: "team" });

  const rows = await accountRows("codex");
  expect([...rows].sort((a, b) => a.name.localeCompare(b.name))).toMatchObject([
    { name: "main", ...connected, plan: "plus", email: "main@example.com" },
    { name: "spare", ...connected, plan: "team", email: "spare@example.com" },
    { name: "studio", ...connected, plan: "pro", email: "studio@example.com" },
  ]);
});

it("a Codex home signed in with an API key reports as an OpenAI key, not a plan", async () => {
  codexHome("key-only", { type: "apiKey" });

  const rows = [...await accountRows("codex"), ...await accountRows("apiKey")];
  expect(rows.filter(row => row.name === "key-only")).toMatchObject([
    { kind: "apiKey", provider: "OpenAI", name: "key-only", ...connected, plan: null, email: null },
  ]);
});

it("a node reports each key in its key pools with its provider, its pool's name and only the last four characters", async () => {
  await seedKeyPools();

  const rows = await accountRows("apiKey");
  const expected = pools.flatMap(({ provider, name, keys }) => keys.map(key =>
    expect.objectContaining({ kind: "apiKey", provider, name, hint: key.slice(-4), ...connected }),
  ));
  expect(rows).toEqual(expect.arrayContaining(expected));
  expect(rows).toHaveLength(expected.length);
  expect(await accountRows("mistral")).toEqual([]);
});

it("no key value and no login file content leaves the node", async () => {
  await seedKeyPools();
  codexHome("main", { type: "chatgpt", email: "main@example.com", planType: "plus" });
  codexHome("key-only", { type: "apiKey" });

  const codex = await report("codex");
  const keys = await report("apiKey");
  const serialized = JSON.stringify({ codex, keys });
  const keyValues = [codexKey, ...pools.flatMap(pool => pool.keys)];
  for (const value of [...keyValues.map(key => key.slice(0, -4)), ...Object.values(codexTokens), fileEmail, filePlan]) {
    expect.soft(serialized).not.toContain(value);
  }
  // Require both kinds of detection so an empty or legacy-only report cannot satisfy the privacy check.
  expect([...codex.result.accounts, ...keys.result.accounts]).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "main", plan: "plus", email: "main@example.com" }),
    expect.objectContaining({ name: "key-only", kind: "apiKey", provider: "OpenAI" }),
    expect.objectContaining({ name: "cedar", kind: "apiKey", provider: "Anthropic", hint: "1111" }),
  ]));
});

it("a node with no Codex, no key pools and no Vibe sign-in reports none, and nothing else changes", async () => {
  const claude = join(home, ".claude");
  const cursor = join(home, ".config", "cursor");
  mkdirSync(claude);
  mkdirSync(cursor, { recursive: true });
  writeFileSync(join(claude, ".credentials.json"), JSON.stringify({ claudeAiOauth: { subscriptionType: "max" } }), { mode: 0o600 });
  writeFileSync(join(cursor, "auth.json"), "{}", { mode: 0o600 });

  expect(await accountRows("claude")).toEqual([{ name: "main", ...connected, plan: "max", email: "person@example.com" }]);
  expect(await accountRows("cursor")).toEqual([{ name: "main", ...connected, plan: null, email: "person@example.com" }]);
  for (const kind of ["codex", "apiKey", "mistral"] as const) {
    expect.soft(await accountRows(kind), `${kind} accounts on the node`).toEqual([]);
  }
});

it("a signed-out Codex home is reported as signed out", async () => {
  const dir = join(home, ".codex-accounts", "lapsed");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "account.json"), JSON.stringify({ account: null, requiresOpenaiAuth: true }));
  mkdirSync(join(home, ".codex-accounts", "unreadable"));
  writeFileSync(join(home, ".codex-accounts", "unreadable", "account.json"), "not an app-server response");

  expect(await accountRows("codex")).toEqual([
    { name: "lapsed", signedIn: "missing", retired: false, email: null, plan: null },
  ]);
});

it("a key pool of a vendor the catalog names reports the catalog's provider name", async () => {
  const vendor = parseVendorCatalog(JSON.parse(readFileSync(vendorCatalog, "utf8")))?.find(preset => preset.id === "deepseek");
  if (!vendor) throw new Error("fixture catalog lacks the expected preset");
  const catalogDir = join(home, "sample-catalog");
  mkdirSync(catalogDir);
  const catalog = join(catalogDir, "vendors.json");
  writeFileSync(catalog, JSON.stringify([{ ...vendor, label: "Sample Compute" }]));
  writeFileSync(join(catalogDir, "key-pools.json"), JSON.stringify([
    { vendor: vendor.id, errorDialect: "anthropic", termsRevision: "sample", termsLine: "Sample key pool terms." },
  ]));
  vi.stubEnv("MORNDO_CATALOG", catalog);
  const env = { HOME: home, MORNDO_CATALOG: catalog, MORNDO_VAULT: "file" };
  const vendorOptions = ["--vendor", vendor.id, "--runtime", "claude"];
  const commands = [
    ["add", "spruce-key", ...vendorOptions, "--billing", "metered", "--budget", "10"],
    ["keypool", "create", "spruce", ...vendorOptions, "--by", "owner", "--confirm-own-account", "spruce-key"],
  ];
  for (const [index, args] of commands.entries()) {
    let error = "";
    expect(await keysCli(args, env, {
      ...(index === 0 ? { stdin: "sk-sample-0000aaaa7890" } : {}), stdout: () => {}, stderr: text => { error += text; },
    }), `${args[0]} fixture: ${error}`).toBe(0);
  }

  const { result } = await report("apiKey");
  expect(OP_RESULTS["signin.accounts"].parse(result).accounts).toEqual([
    { kind: "apiKey", vendor: vendor.id, provider: "Sample Compute", name: "spruce", hint: "7890", ...connected, email: null, plan: null },
  ]);
});
