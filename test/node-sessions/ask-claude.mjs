#!/usr/bin/env node
// A stand-in Claude Code for the lane-answer checks. It speaks the same stream-json control protocol as
// scripts/fixtures/fake-claude.mjs, and only the turns those checks ask for. Made-up questions and a made-up
// assignment; nothing here is a real credential.
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const argv = process.argv.slice(2);
const flag = name => {
  const i = argv.findIndex(a => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  const a = argv[i];
  return a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[i + 1];
};
const sessionId = flag("--session-id") ?? flag("--resume") ?? randomUUID();
const model = flag("--model") ?? "claude-haiku-5-5";
let permissionMode = flag("--permission-mode") ?? "default";
const CAPABILITIES = ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "ask_user_question_unanswered_v1"];

let outQueue = Promise.resolve();
function out(obj) {
  const line = JSON.stringify(obj) + "\n";
  outQueue = outQueue.then(() => new Promise(resolve => { if (process.stdout.write(line)) resolve(); else process.stdout.once("drain", resolve); }));
  return outQueue;
}
const uuid = () => randomUUID();
const common = () => ({ session_id: sessionId, uuid: uuid() });

let turn = null;
const pending = new Map();
const queue = [];
let busy = false;

function systemInit() {
  return out({
    type: "system", subtype: "init", cwd: "/work/sample", model, permissionMode, claude_code_version: "2.1.332-fake",
    capabilities: CAPABILITIES, tools: ["Bash", "Write", "AskUserQuestion"],
    mcp_servers: [], apiKeySource: "none", output_style: "default", ...common(),
  });
}
async function streamText(text) {
  const msgId = `msg_${uuid().slice(0, 12)}`;
  await out({ type: "assistant", message: { id: msgId, role: "assistant", model, content: [{ type: "text", text }] }, parent_tool_use_id: null, ...common() });
}
async function toolUse(name, input) {
  const id = `toolu_${uuid().replace(/-/g, "").slice(0, 20)}`;
  await out({ type: "assistant", message: { id: `msg_${uuid().slice(0, 12)}`, role: "assistant", model, content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null, ...common() });
  return id;
}
function toolResult(toolUseId, content, isError = false) {
  return out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }] }, parent_tool_use_id: null, ...common() });
}
function ask(request) {
  const requestId = uuid();
  return new Promise(resolve => {
    pending.set(requestId, { resolve, toolUseId: request.tool_use_id });
    void out({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", ...request } });
  });
}
async function result(text) {
  await out({
    type: "result", subtype: "success", is_error: false, result: text,
    total_cost_usd: 0.001, duration_ms: 10, duration_api_ms: 10, num_turns: 1,
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    permission_denials: [], terminal_reason: "completed", queued_turn_count: queue.length, user_message_uuids: turn?.uuids ?? [], ...common(),
  });
}

const SECRET_Q = "Where should API_TOKEN=abc123literal be kept?";
const QUESTIONS = [
  { question: "Which file name should I use?", header: "File", options: [{ label: "alpha.txt", description: "The first" }, { label: "beta.txt", description: "The second" }], multiSelect: false },
  { question: "Which sections should the file have?", header: "Sections", options: [{ label: "Intro", description: "An opening" }, { label: "Summary", description: "A closing" }], multiSelect: true },
  { question: "What should the note say?", header: "Note", options: [], multiSelect: false },
  { question: SECRET_Q, header: "Secret", options: [{ label: "the sample vault", description: "A made-up place" }], multiSelect: false },
];
const COLLIDE = [
  { question: "Keep API_TOKEN=abc123literal", header: "One", options: [{ label: "the sample vault", description: "A made-up place" }], multiSelect: false },
  { question: "Keep API_TOKEN=zzz999literal", header: "Two", options: [{ label: "the sample vault", description: "A made-up place" }], multiSelect: false },
];

function answered(answer) {
  const pairs = Object.entries(answer.updatedInput?.answers ?? {}).map(([q, a]) => `${q}=${Array.isArray(a) ? a.join(", ") : a}`);
  return pairs.join("; ");
}

const scenarios = {
  async echo(text) { await streamText(text || "echo"); await result(text || "echo"); },
  async questions() {
    const input = { questions: QUESTIONS };
    const tid = await toolUse("AskUserQuestion", input);
    const answer = await ask({ tool_name: "AskUserQuestion", display_name: "AskUserQuestion", input, tool_use_id: tid, requires_user_interaction: true });
    if (turn?.aborted) return;
    const text = answer.behavior === "allow" ? `answers: ${answered(answer)}` : "no answers";
    await toolResult(tid, text, answer.behavior !== "allow");
    await streamText(text);
    await result(text);
  },
  async collide() {
    const input = { questions: COLLIDE };
    const tid = await toolUse("AskUserQuestion", input);
    const answer = await ask({ tool_name: "AskUserQuestion", display_name: "AskUserQuestion", input, tool_use_id: tid, requires_user_interaction: true });
    if (turn?.aborted) return;
    const text = answer.behavior === "allow" ? `answers: ${answered(answer)}` : "no answers";
    await toolResult(tid, text, answer.behavior !== "allow");
    await streamText(text);
    await result(text);
  },
  async cut() {
    const content = "y".repeat(80 * 1024);
    const input = { file_path: "/work/sample/big.txt", content };
    const tid = await toolUse("Write", input);
    const answer = await ask({ tool_name: "Write", display_name: "Write", description: "big.txt", input, tool_use_id: tid });
    if (turn?.aborted) return;
    const intact = answer.updatedInput?.content === content;
    const text = answer.behavior === "allow" ? `content intact: ${intact}` : "not written";
    await toolResult(tid, text, answer.behavior !== "allow");
    await streamText(text);
    await result(text);
  },
};

const textOf = msg => { const c = msg.message?.content; return typeof c === "string" ? c : (c ?? []).filter(x => x.type === "text").map(x => x.text).join(""); };

async function runTurn(msgs) {
  busy = true;
  const text = msgs.map(textOf).join("\n");
  const m = /^SCENARIO\s+(\S+)/.exec(text.trim());
  const name = m && Object.hasOwn(scenarios, m[1]) ? m[1] : "echo";
  turn = { aborted: false, text, uuids: msgs.map(msg => msg.uuid).filter(Boolean) };
  try {
    await systemInit();
    await out({ type: "system", subtype: "status", status: "requesting", ...common() });
    await scenarios[name](text);
  } finally {
    turn = null;
    busy = false;
    const next = queue.splice(0);
    if (next.length) void runTurn(next);
  }
}

const rl = createInterface({ input: process.stdin });
async function onLine(line) {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "control_request") {
    const req = msg.request ?? {};
    if (req.subtype === "initialize") {
      await out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {
        account: { email: "owner@example.test", organization: "Example Org", subscriptionType: "Claude Max", apiProvider: "firstParty" },
        models: [{ value: "haiku" }], current_permission_mode: permissionMode,
        capabilities: CAPABILITIES, claude_code_version: "2.1.332-fake", session_state: busy ? "running" : "idle", pending_permission_requests: [], pid: process.pid,
      } } });
      return;
    }
    if (req.subtype === "interrupt") {
      if (turn) {
        turn.aborted = true;
        for (const [rid, p] of pending) { pending.delete(rid); p.resolve({ behavior: "deny", message: "interrupted" }); }
      }
      await out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { still_queued: [] } } });
      return;
    }
    if (req.subtype === "set_permission_mode" || req.subtype === "set_model") {
      if (req.subtype === "set_permission_mode") permissionMode = req.mode;
      await out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
      return;
    }
    await out({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: `unhandled ${req.subtype}` } });
    return;
  }
  if (msg.type === "control_response") {
    const r = msg.response ?? {};
    const p = pending.get(r.request_id);
    if (!p) return;
    pending.delete(r.request_id);
    p.resolve(r.subtype === "success" ? r.response : { behavior: "deny", message: r.error ?? "error" });
    return;
  }
  if (msg.type === "user") {
    if (busy) { queue.push(msg); return; }
    void runTurn([msg]);
  }
}
rl.on("line", line => { void onLine(line); });
rl.on("close", () => { void outQueue.then(() => process.exit(0)); });
process.on("SIGTERM", () => process.exit(143));
process.on("SIGINT", () => { if (turn) turn.aborted = true; });
