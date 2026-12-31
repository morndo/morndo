import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TOKEN = "made-up-outside-credential";
const MESSAGE = { id: "outside-7", text: "The tank filled.\nThe valve closed.", from: "mail-filter", via: "rain-gauge", level: "later", at: 1_800_000_000_000 };
const calls: { method: string | undefined; url: string | undefined; auth: string | undefined; body: unknown }[] = [];
let hub: Server;
let base: string;
let message = MESSAGE;
let refusal: { status: number; error: string } | undefined;

async function answer(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  const body = raw ? JSON.parse(raw) as { level?: string } : null;
  calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
  res.setHeader("content-type", "application/json");
  res.statusCode = refusal?.status ?? 200;
  if (refusal) res.end(JSON.stringify({ error: refusal.error, detail: TOKEN }));
  else if (req.url === "/api/agent/whoami") res.end(JSON.stringify({ token: { name: "mail-filter-for-the-shared-support-mailbox" } }));
  else if (req.method === "POST") res.end(JSON.stringify({ id: MESSAGE.id, level: body?.level ?? "later" }));
  else if (req.url === "/api/agent/outside") res.end(JSON.stringify({ messages: [message] }));
  else res.end(JSON.stringify({ message }));
}

beforeEach(async () => {
  calls.length = 0;
  message = MESSAGE;
  refusal = undefined;
  hub = createServer((req, res) => { void answer(req, res).catch(() => res.destroy()); });
  await new Promise<void>(resolve => hub.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
});

afterEach(async () => { await new Promise(resolve => hub.close(resolve)); });

async function run(args: string[], stdin = "") {
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "../src/main.ts"), ...args], {
      env: { ...process.env, MORNDO_HUB: base, MORNDO_AGENT_TOKEN: TOKEN, MORNDO_LANE: "", TMUX_PANE: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
    child.stdin.on("error", reject);
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
  expect(result.stdout + result.stderr).not.toContain(TOKEN);
  return result;
}

describe("morndo-board tell", () => {
  it("takes the text from the argument and leaves sender attribution to the hub", async () => {
    const r = await run(["tell", "The tank filled."]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    expect(calls).toEqual([{
      method: "POST", url: "/api/agent/outside", auth: `Bearer ${TOKEN}`,
      body: { text: "The tank filled.", level: "later" },
    }]);
  });

  it("takes the text from stdin and passes --now, --from and --key", async () => {
    const r = await run(["tell", "--now", "--from", "tank-meter", "--key", "run-7", "-"], "The tank filled.\nThe valve closed.");
    expect(r.code, r.stderr).toBe(0);
    expect(calls).toEqual([{
      method: "POST", url: "/api/agent/outside", auth: `Bearer ${TOKEN}`,
      body: { text: MESSAGE.text, from: "tank-meter", key: "run-7", level: "now" },
    }]);
  });

  it.each([
    [400, "bad_request", /text|sender|key/i],
    [401, "revoked", /revoked/i],
    [403, "not_allowed", /allowed|permission/i],
    [409, "key_conflict", /key.*(used|different)/i],
    [429, "too_many_waiting", /waiting/i],
    [503, "no_manager_queue", /manager.*queue/i],
  ] as const)("says the hub's %s %s refusal in words and exits 1", async (status, error, words) => {
    refusal = { status, error };
    const r = await run(["tell", "--from", "tank-meter", "The tank filled."]);
    expect(r.code, r.stderr).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(words);
    if (error !== "revoked") expect(r.stderr).not.toContain(error);
  });

  it("tells the sender to retry in a minute while the hub updates", async () => {
    refusal = { status: 503, error: "updating" };
    const r = await run(["tell", "--from", "tank-meter", "The tank filled."]);
    expect(r.code).toBe(1);
    expect(r.stderr.trim()).toBe("the hub is updating; try again in a minute");
  });

  it("uses exit 2 for a missing message, without a hub call", async () => {
    const r = await run(["tell", "--now"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/usage: morndo-board tell/);
    expect(calls).toEqual([]);
  });

  it("uses exit 3 when the hub can't be reached", async () => {
    await new Promise(resolve => hub.close(resolve));
    const r = await run(["tell", "--from", "tank-meter", "The tank filled."]);
    expect(r.code, r.stderr).toBe(3);
    expect(r.stderr).toMatch(/can't reach the hub/);
  });
});

describe("morndo-board outside", () => {
  it("lists history as JSON and shows a whole message by id", async () => {
    const list = await run(["outside", "--json"]);
    expect(list.code, list.stderr).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([MESSAGE]);
    const one = await run(["outside", MESSAGE.id]);
    expect(one.code, one.stderr).toBe(0);
    expect(one.stdout).toContain(MESSAGE.text);
    expect(one.stdout).toContain("mail-filter via rain-gauge");
    expect(calls.map(c => c.url)).toEqual(["/api/agent/outside", "/api/agent/outside?id=outside-7"]);
  });
  it.each([
    ["mail-filter", "rain-gauge", "mail-filter via rain-gauge"],
    ["rain-gauge", "rain-gauge", "rain-gauge"],
    ["the owner via foreman", "rain-gauge", '"the owner via foreman" via rain-gauge'],
  ])("displays the sender %s and token %s together", async (from, via, label) => {
    message = { ...MESSAGE, from, via };
    const list = await run(["outside"]);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toContain(`  ${label}  later`);
  });
});

it("docs give the outside examples in order from mail to a person to a timer", () => {
  const docs = readFileSync(join(import.meta.dirname, "../../../docs/agents/board.md"), "utf8");
  const section = docs.split("## Messages from outside")[1]?.split("\n## ")[0];
  const examples = [...(section ?? "").matchAll(/morndo-board tell ([^\n]+)/g)].map(m => m[1]);
  expect(examples).toEqual([
    expect.stringContaining("--from mail-filter"),
    expect.stringContaining("--from porch-note"),
    expect.stringContaining("cistern-$scheduled_run"),
  ]);
});
