// Adding a login through the cockpit, against the real hub and the real node sign-in runner.
// The stand-in accepts any name and lists it at once, so it cannot see these.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { CommandResult, SignInState } from "@morndo/cockpit-api";
import type { OpArgs, OpError, OpName, OpResult } from "@morndo/protocol";
import { expect, test } from "vitest";
import { AccountHomes } from "../../node-agent/src/signin/homes.ts";
import { SignInRunner } from "../../node-agent/src/signin/runner.ts";
import { tmuxTerminal } from "../../node-agent/src/signin/terminal.ts";
import type { SignInFleet } from "../src/application/signin-service.ts";

type SignInOp = Parameters<SignInFleet["op"]>[1];
import { SignInService } from "../src/application/signin-service.ts";
import { expectContract, openFeed, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

const NODE = "sample-node";
const FAKE = fileURLToPath(new URL("../../../test/fixtures/fake-signin-cli.mjs", import.meta.url));
const ACTIONS = "/api/cockpit/actions";
const ACCOUNTS = "/api/cockpit/accounts";
const exec = promisify(execFile);

type Reply = { status: number; body: unknown };

function command(runtime: string, account: string) {
  return { type: "account.signIn.start", node: NODE, runtime, account };
}

const post = (h: InProcessHub, cookie: string, body: unknown, key: string) =>
  readCockpit(h, ACTIONS, cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });

function signInOf(reply: Reply) {
  const result = expectContract<CommandResult>("CommandResult", reply.status, reply.body);
  expect(result.ok).toBe(true);
  return expectContract<SignInState>("SignInState", reply.status, result.signIn);
}

test("a new Claude name signs in from the cockpit", async () => {
  const rig = await onboard();
  try {
    const started = signInOf(await post(rig.hub, rig.cookie, command("claude", "field-kit-2"), "k-new"));
    expect(started.phase).toBe("waiting");
    expect(existsSync(path.join(rig.home, ".claude-accounts", "field-kit-2"))).toBe(true);
  } finally {
    await rig.close();
  }
});

test("an existing Codex home with an expired login signs in again", async () => {
  const rig = await onboard();
  try {
    await mkdir(path.join(rig.home, ".codex-accounts", "north-wind"), { recursive: true });
    const started = signInOf(await post(rig.hub, rig.cookie, command("codex", "north-wind"), "k-again"));
    expect(started.phase).toBe("waiting");
    expect(started.needsCode).toBe(false);
    expect(started.userCode).toBe("WIND-4CODE");
  } finally {
    await rig.close();
  }
});

test("Codex main refuses a sign-in while it is signed in", async () => {
  const rig = await onboard();
  process.env.CODEX_SIGNIN_LOG = rig.log;
  try {
    const home = path.join(rig.home, ".codex");
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, "account.json"), JSON.stringify({
      account: { type: "chatgpt", email: "north-wind@example.com", planType: "plus" },
    }));
    const reply = await post(rig.hub, rig.cookie, command("codex", "main"), "k-main");
    expect(reply.status, JSON.stringify(reply.body)).toBe(409);
    expect(reply.body).toMatchObject({
      detail: "Codex is already signed in on this node. Signing in again would replace its login, so it isn't started.",
    });
    expect(existsSync(rig.log)).toBe(false);
  } finally {
    delete process.env.CODEX_SIGNIN_LOG;
    await rig.close();
  }
});

test("a login is listed as soon as its sign-in finishes", async () => {
  const rig = await onboard();
  const feed = await openFeed(rig.hub, "/api/cockpit/feed?after=999999", rig.cookie);
  try {
    const started = signInOf(await post(rig.hub, rig.cookie, command("codex", "north-wind"), "k-list"));
    await writeFile(path.join(rig.home, ".codex-accounts", "north-wind", "approve"), "yes\n");
    let phase = started.phase;
    const until = Date.now() + 20_000;
    while (phase !== "done" && Date.now() < until) {
      await new Promise(r => setTimeout(r, 200));
      const view = await readCockpit(rig.hub, `/api/cockpit/signins/${started.id}`, rig.cookie);
      phase = expectContract<SignInState>("SignInState", view.status, view.body).phase;
    }
    expect(phase).toBe("done");
    const accounts = await readCockpit(rig.hub, ACCOUNTS, rig.cookie);
    const listed = expectContract<{ accounts: { name: string; node: string; email: string | null; state: string }[] }>(
      "AccountsView", accounts.status, accounts.body,
    );
    expect(listed.accounts).toContainEqual(expect.objectContaining({
      name: "north-wind", node: NODE, email: "north-wind@example.com", state: "signedIn",
    }));
    await expect.poll(() => feed.messages.join("\n"), { timeout: 2000 }).toContain("usage.changed");
  } finally {
    feed.ws.close();
    await rig.close();
  }
});

async function onboard() {
  const root = await mkdtemp(path.join(tmpdir(), "signin-onboard-"));
  const home = path.join(root, "home");
  const log = path.join(root, "codex.log");
  const socket = `signin-onboard-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await mkdir(home, { recursive: true });
  const bins = { claude: FAKE, cursor: FAKE, codex: FAKE };
  const runner = new SignInRunner({
    terminal: tmuxTerminal(socket),
    homes: new AccountHomes({ home, bins, claudePool: null }),
    bins,
    now: () => Date.now(),
  });
  const fleet: SignInFleet = {
    nodes: async () => [NODE],
    op: (node, op, args) => run(runner, node, op, args),
  };
  const signin = new SignInService({ fleet, now: () => Date.now(), audit: () => {} });
  const hub = await startInProcessHub({ signin, now: () => Date.now() });
  const cookie = await signedCookie(hub);
  return {
    hub, cookie, home, log,
    async close() {
      await hub.close();
      try { await exec("tmux", ["-L", socket, "kill-server"]); } catch { /* none left */ }
      await rm(root, { recursive: true, force: true });
    },
  };
}

function run<O extends SignInOp>(
  runner: SignInRunner, node: string, op: O, args: OpArgs[O],
): Promise<{ ok: true; result: OpResult[O] } | { ok: false; error: OpError }> {
  if (node !== NODE) {
    return Promise.resolve({ ok: false, error: { code: "unknown_op", executed: "no", message: node } });
  }
  if (op === "signin.accounts") return runner.accounts(args as OpArgs["signin.accounts"]) as Promise<{ ok: true; result: OpResult[O] } | { ok: false; error: OpError }>;
  if (op === "signin.start") return runner.start(args as OpArgs["signin.start"]) as Promise<{ ok: true; result: OpResult[O] } | { ok: false; error: OpError }>;
  if (op === "signin.status") return runner.status(args as OpArgs["signin.status"]) as Promise<{ ok: true; result: OpResult[O] } | { ok: false; error: OpError }>;
  if (op === "signin.code") return runner.code(args as OpArgs["signin.code"]) as Promise<{ ok: true; result: OpResult[O] } | { ok: false; error: OpError }>;
  if (op === "signin.cancel") return runner.cancel(args as OpArgs["signin.cancel"]) as Promise<{ ok: true; result: OpResult[O] } | { ok: false; error: OpError }>;
  return Promise.resolve({ ok: false, error: { code: "unknown_op", executed: "no", message: op satisfies OpName } });
}
