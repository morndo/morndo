import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { mapLimit } from "@morndo/service-kit";
import { SIGNIN_ACCOUNTS_MAX, type AccountRow, type ApiKeyAccount } from "@morndo/protocol";
import type { AccountHomes } from "./homes.ts";

const run = promisify(execFile);
const MAX_RPC_BYTES = 256 * 1024;
const MAX_CODEX_READ_MS = 5_000;
const DISCOVERY_MS = 12_000;
const connected = { signedIn: "ok", retired: false } as const;
const clientInfo = { name: "morndo", title: "Morndo", version: "1" };

function cliEnv(home: string): NodeJS.ProcessEnv {
  const { PATH, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR } = process.env;
  return { PATH, DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME: home };
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

// Both CLIs use newline-delimited JSON-RPC on stdio. Read only the requested reply and keep their output local.
function ask(input: {
  bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeout: number; jsonRpc?: boolean;
  method: string; params: object;
}): Promise<Record<string, unknown> | null> {
  return new Promise(resolve => {
    const child = spawn(input.bin, input.args, { cwd: input.cwd, env: input.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
    const lines = createInterface({ input: child.stdout });
    let answered = false;
    let initialized = false;
    let bytes = 0;
    const finish = (result: Record<string, unknown> | null): void => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      // Kill the process group so a helper that inherited stdout cannot keep the probe open.
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already stopped */ }
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), input.timeout);
    const send = (message: object): void => {
      if (!answered) child.stdin.write(`${JSON.stringify(input.jsonRpc ? { jsonrpc: "2.0", ...message } : message)}\n`);
    };
    child.stdin.on("error", () => finish(null));
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdout.prependListener("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_RPC_BYTES) finish(null);
    });
    lines.on("line", line => {
      let message: Record<string, unknown> | null;
      try { message = record(JSON.parse(line)); } catch { return; }
      if (!message || answered) return;
      if (typeof message.method === "string") {
        if (typeof message.id === "number" || typeof message.id === "string") {
          send({ id: message.id, error: { code: -32601, message: "Method not supported" } });
        }
      } else if (message.id === 0 && !initialized) {
        if ("error" in message || !record(message.result)) { finish(null); return; }
        initialized = true;
        send({ method: "initialized", params: {} });
        send({ id: 1, method: input.method, params: input.params });
      } else if (message.id === 1 && initialized) {
        finish("error" in message ? null : record(message.result));
      }
    });
    send({ id: 0, method: "initialize", params: { clientInfo: input.jsonRpc ? { ...clientInfo, entrypoint: "cli" } : clientInfo } });
  });
}

async function codexKeyHint(bin: string, cwd: string, env: NodeJS.ProcessEnv, timeout: number): Promise<string | undefined> {
  if (timeout <= 0) return undefined;
  try {
    const { stderr } = await run(bin, ["login", "status"], { cwd, env, timeout, killSignal: "SIGKILL", maxBuffer: 8 * 1024 });
    // Codex prints a masked preview with five trailing characters. Older versions name the status differently.
    const preview = /^(?:Logged in using an API key|API key configured) - [^*\s]+\*{3}([!-~]{4,5})\r?$/m.exec(stderr);
    return preview?.[1]?.slice(-4);
  } catch { return undefined; }
}

export async function codexAccounts(bin: string | null | undefined, homes: AccountHomes): Promise<AccountRow[]> {
  if (!bin) return [];
  const deadline = performance.now() + DISCOVERY_MS;
  const remaining = () => Math.min(MAX_CODEX_READ_MS, Math.floor(deadline - performance.now()));
  const rows = await mapLimit(homes.listCodexHomes().slice(0, SIGNIN_ACCOUNTS_MAX), 4, async ({ name, dir }): Promise<AccountRow | null> => {
    const timeout = remaining();
    if (timeout <= 0) return null;
    const env = { ...cliEnv(homes.home), CODEX_HOME: dir };
    const reply = await ask({ bin, args: ["app-server", "--listen", "stdio://"], cwd: dir, env, timeout,
      method: "account/read", params: { refreshToken: false } });
    if (reply?.account === null) return { name, signedIn: "missing", retired: false, email: null, plan: null };
    const account = record(reply?.account);
    if (account?.type === "apiKey") {
      const hint = await codexKeyHint(bin, dir, env, remaining());
      return { name, ...connected, kind: "apiKey", provider: "OpenAI", plan: null, email: null, ...(hint === undefined ? {} : { hint }) } satisfies ApiKeyAccount;
    }
    if (account?.type !== "chatgpt") return null;
    const email = typeof account.email === "string" && account.email.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(account.email) ? account.email : null;
    const plan = typeof account.planType === "string" && /^[a-z0-9_]{1,80}$/.test(account.planType) ? account.planType : null;
    return { name, ...connected, email, plan };
  });
  return rows.filter(row => row !== null);
}

export async function mistralAccounts(bin: string | null | undefined, home: string): Promise<AccountRow[]> {
  if (!bin) return [];
  const { VIBE_HOME, VIBE_CLI_OIDC_ENABLED, VIBE_CUSTOM_CONSOLE_URL } = process.env;
  const env = { ...cliEnv(home), VIBE_HOME, VIBE_CLI_OIDC_ENABLED, VIBE_CUSTOM_CONSOLE_URL };
  // The sessionless setup status identifies browser sign-in separately from API keys in the environment or vault.
  const reply = await ask({ bin, args: [], cwd: home, env, jsonRpc: true, timeout: DISCOVERY_MS,
    method: "setup/status", params: {} });
  if (reply?.activeCredentialSource !== "cli_oidc" && reply?.mistralActiveCredentialSource !== "cli_oidc") return [];
  return [{ name: "main", ...connected, plan: null, email: null }];
}
