#!/usr/bin/env node
// A scripted Claude Code for the look captures of the Mac app's chat (apps/mac/scripts/look-capture.sh): it speaks the
// structured mode the session runtime drives (--input-format/--output-format stream-json with the control protocol), in
// the frame shapes of scripts/fixtures/fake-claude.mjs, and plays one made-up lane conversation that holds everything
// the chat draws: thinking, words and markdown with a code block, a tool call of each kind (read, list, search, shell,
// web, a subagent, to-dos, write, edit), a question, a permission for an edit, and a slow last answer, so a capture can
// take the open question, the open permission, the running turn and the finished one.
//
// The first message runs that script whatever it says; a later message gets a short reply. All names, folders and text
// are made up.

import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const flag = name => {
  const i = argv.findIndex(a => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  return argv[i].includes("=") ? argv[i].slice(argv[i].indexOf("=") + 1) : argv[i + 1];
};
const sessionId = flag("--session-id") ?? flag("--resume") ?? randomUUID();
const model = flag("--model") ?? "claude-sonnet-look";
let permissionMode = flag("--permission-mode") ?? "default";
const CAPABILITIES = ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "ask_user_question_unanswered_v1"];
const cwd = process.cwd();

let queue = Promise.resolve();
const out = obj => (queue = queue.then(() => new Promise(resolve => {
  if (process.stdout.write(JSON.stringify(obj) + "\n")) resolve(); else process.stdout.once("drain", resolve);
})));
const uuid = () => randomUUID();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const common = () => ({ session_id: sessionId, uuid: uuid() });
const msg = () => `msg_look_${uuid().slice(0, 10)}`;
const toolId = () => `toolu_look_${uuid().replace(/-/g, "").slice(0, 16)}`;

let turn = null;
let turns = 0;
const pending = new Map();
let busy = false;
const waiting = [];

const stream = event => out({ type: "stream_event", event, parent_tool_use_id: null, ...common() });

/** One assistant message: optional thinking streamed over `think` ms, then words streamed over `speak` ms. */
async function say(text, { thinking, think = 0, speak = 600 } = {}) {
  const id = msg();
  await stream({ type: "message_start", message: { id, role: "assistant", model } });
  let index = 0;
  if (thinking) {
    await stream({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
    const parts = thinking.match(/.{1,24}(\s|$)/g) ?? [thinking];
    for (const part of parts) {
      if (turn?.aborted) return;
      await stream({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: part } });
      await sleep(think / parts.length);
    }
    await stream({ type: "content_block_stop", index });
    await out({ type: "assistant", message: { id, role: "assistant", model, content: [{ type: "thinking", thinking }] }, parent_tool_use_id: null, ...common() });
    index += 1;
  }
  await stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
  const words = text.match(/\S+\s*/g) ?? [text];
  for (const word of words) {
    if (turn?.aborted) return;
    await stream({ type: "content_block_delta", index, delta: { type: "text_delta", text: word } });
    await sleep(speak / words.length);
  }
  await stream({ type: "content_block_stop", index });
  await out({ type: "assistant", message: { id, role: "assistant", model, content: [{ type: "text", text }] }, parent_tool_use_id: null, ...common() });
  await stream({ type: "message_delta", delta: { stop_reason: "end_turn" } });
  await stream({ type: "message_stop" });
}

async function use(name, input, parent = null) {
  const id = toolId();
  await out({ type: "assistant", message: { id: msg(), role: "assistant", model, content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: parent, ...common() });
  return id;
}

const result = (id, content, isError = false, parent = null) =>
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] }, parent_tool_use_id: parent, ...common() });

function ask(request) {
  const requestId = uuid();
  return new Promise(resolve => {
    pending.set(requestId, { resolve, toolUseId: request.tool_use_id });
    void out({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", ...request } });
  });
}

async function finish(text) {
  await out({
    type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0.0412, duration_ms: 48210,
    duration_api_ms: 40100, num_turns: 9, usage: { input_tokens: 2100, output_tokens: 640, cache_read_input_tokens: 18000, cache_creation_input_tokens: 0 },
    permission_denials: [], terminal_reason: "completed", queued_turn_count: 0, user_message_uuids: turn?.uuids ?? [], ...common(),
  });
}

async function theLane() {
  // A pause before the first thought, so a capture that opens the lane right after filing it sees the thought start.
  await sleep(7000);
  if (turn?.aborted) return;
  await say("I'll read the price list first, then ask you which partner the call is for.", {
    thinking: "Three parts: the price list, which partner, then the plan. The plan should quote the partner price, so the price list comes first.",
    think: 3600,
  });
  const read = await use("Read", { file_path: `${cwd}/prices.md` });
  await sleep(250);
  await result(read, "     1→# Prices\n     2→\n     3→| Plan | Seat | Partner |\n     4→|---|---|---|\n     5→| Team | €120 | €102 |\n     6→| Network | €95 | €81 |\n");
  const glob = await use("Glob", { pattern: "notes/*.md" });
  await sleep(150);
  await result(glob, `${cwd}/notes/partners.md\n${cwd}/notes/calls.md`);
  const grep = await use("Grep", { pattern: "Halden", path: `${cwd}/notes`, output_mode: "content" });
  await sleep(150);
  await result(grep, `${cwd}/notes/partners.md:3:Halden Freight: logistics network, 9,000 retailers\n${cwd}/notes/calls.md:12:Halden call on Thursday, 15:00`);
  const bash = await use("Bash", { command: "npm run check-prices", description: "Check the price list" });
  await sleep(500);
  await result(bash, "\n> tidewell-notes@1.0.0 check-prices\n> node scripts/check-prices.mjs\n\n12 prices checked, 0 problems\n");
  const web = await use("WebFetch", { url: "https://example.com/partners/halden", prompt: "What do Halden's retailers ask for most?" });
  await sleep(300);
  await result(web, "Halden's partner page says its retailers ask most about faster restocking and shared delivery slots.");
  const agent = await use("Agent", { description: "Count Halden's retailers", prompt: "Find how many retailers Halden Freight lists on its partner page.", subagent_type: "general-purpose" });
  await out({ type: "user", message: { role: "user", content: [{ type: "text", text: "Find how many retailers Halden Freight lists on its partner page." }] }, parent_tool_use_id: agent, ...common() });
  await sleep(200);
  const inner = toolId();
  await out({ type: "assistant", message: { id: msg(), role: "assistant", model, content: [{ type: "tool_use", id: inner, name: "WebFetch", input: { url: "https://example.com/partners/halden/retailers", prompt: "How many retailers?" } }] }, parent_tool_use_id: agent, ...common() });
  await sleep(200);
  await result(inner, "The page lists 9,012 retailers across four regions.", false, agent);
  await out({ type: "assistant", message: { id: msg(), role: "assistant", model, content: [{ type: "text", text: "Halden lists 9,012 retailers across four regions." }] }, parent_tool_use_id: agent, ...common() });
  await result(agent, "Halden lists 9,012 retailers across four regions.");
  await say([
    "## What I found",
    "",
    "- **Halden Freight** sells to about 9,000 small retailers; they ask most about faster restocking.",
    "- The Team plan is `€120` a seat, and partners pay **€102**.",
    "- The price check passed:",
    "",
    "```bash",
    "npm run check-prices",
    "# 12 prices checked, 0 problems",
    "```",
  ].join("\n"), { speak: 900 });

  const question = { question: "Which partner is the call for?", header: "Partner", multiSelect: false, options: [
    { label: "Halden Freight", description: "Logistics network, 9,000 retailers" },
    { label: "Northwind", description: "Regional carrier, 400 retailers" },
  ] };
  const asked = await use("AskUserQuestion", { questions: [question] });
  const answer = await ask({ tool_name: "AskUserQuestion", display_name: "AskUserQuestion", input: { questions: [question] }, tool_use_id: asked, requires_user_interaction: true });
  if (turn?.aborted) return;
  const chosen = answer.updatedInput?.answers?.[question.question] ?? "Halden Freight";
  await result(asked, `User has answered your questions: "${question.question}"="${chosen}". You can now continue with the user's answers in mind.`);

  const todos = await use("TodoWrite", { todos: [
    { content: "Read the price list", status: "completed", activeForm: "Reading the price list" },
    { content: "Ask which partner", status: "completed", activeForm: "Asking which partner" },
    { content: "Write notes/plan.md", status: "in_progress", activeForm: "Writing the plan" },
    { content: "Add the follow-up date", status: "pending", activeForm: "Adding the follow-up date" },
  ] });
  await result(todos, "Todos have been modified successfully.");
  const plan = "# Call plan: Halden Freight\n\n1. Open with what Halden's retailers ask for most: faster restocking.\n2. Walk through the partner price, €102 a seat.\n3. Close with the next step.\n";
  const write = await use("Write", { file_path: `${cwd}/notes/plan.md`, content: plan });
  await sleep(200);
  await result(write, `File created successfully at: ${cwd}/notes/plan.md`);
  await say("The plan is written. One change before I finish: the next step gets a date.", { speak: 500 });

  const edit = { file_path: `${cwd}/notes/plan.md`, old_string: "3. Close with the next step.\n", new_string: "3. Close with the next step: a follow-up call on Friday 20 November.\n4. Send the deck the same day.\n" };
  const edited = await use("Edit", edit);
  const allowed = await ask({
    tool_name: "Edit", display_name: "Edit", description: "notes/plan.md", input: edit, tool_use_id: edited,
    permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Edit", ruleContent: "notes/**" }], behavior: "allow", destination: "session" }],
  });
  if (turn?.aborted) return;
  if (allowed.behavior !== "allow") {
    await result(edited, allowed.message ?? "The person said no.", true);
    await say("Understood, I left the plan as it was.");
    await finish("Understood, I left the plan as it was.");
    return;
  }
  await result(edited, `The file ${cwd}/notes/plan.md has been updated.`);
  const last = "Done. The plan in notes/plan.md has four steps: open with restocking, walk through the partner price of €102 a seat, close with a follow-up call on Friday 20 November, and send the deck the same day. Tell me if the call moves and I will change the date.";
  await say(last, { speak: 14000 });
  if (turn?.aborted) return;
  await finish(last);
}

async function runTurn(messages) {
  busy = true;
  turns += 1;
  turn = { aborted: false, uuids: messages.map(m => m.uuid).filter(Boolean) };
  await out({ type: "system", subtype: "init", cwd, model, permissionMode, claude_code_version: "2.1.332-look", capabilities: CAPABILITIES,
    tools: ["Bash", "Edit", "Read", "Write", "Glob", "Grep", "WebFetch", "TodoWrite", "AskUserQuestion", "Agent"], mcp_servers: [], apiKeySource: "none", output_style: "default", ...common() });
  await out({ type: "system", subtype: "status", status: "requesting", ...common() });
  try {
    if (turns === 1) await theLane();
    else {
      const text = messages.map(m => typeof m.message?.content === "string" ? m.message.content : (m.message?.content ?? []).filter(x => x.type === "text").map(x => x.text).join("")).join("\n");
      const reply = `Noted: ${text.trim().slice(0, 200)}`;
      await say(reply);
      await finish(reply);
    }
  } finally {
    turn = null;
    busy = false;
    const next = waiting.splice(0);
    if (next.length) void runTurn(next);
  }
}

async function onLine(line) {
  if (!line.trim()) return;
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "control_request") {
    const request = frame.request ?? {};
    const reply = response => out({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response } });
    if (request.subtype === "initialize") {
      await reply({
        account: { subscriptionType: "Claude Max", apiProvider: "firstParty" },
        models: [{ value: "default", displayName: "Default" }, { value: "opus", displayName: "Opus" }, { value: "sonnet", displayName: "Sonnet" }],
        current_permission_mode: permissionMode, capabilities: CAPABILITIES, claude_code_version: "2.1.332-look",
        session_state: busy ? "running" : "idle", pending_permission_requests: [], pid: process.pid,
      });
    } else if (request.subtype === "interrupt") {
      if (turn) {
        turn.aborted = true;
        for (const [id, waiter] of pending) { pending.delete(id); waiter.resolve({ behavior: "deny", message: "interrupted" }); }
        await reply({ still_queued: [] });
        await out({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, parent_tool_use_id: null, ...common() });
        await out({ type: "result", subtype: "error_during_execution", is_error: true, total_cost_usd: 0.03, duration_ms: 1000, duration_api_ms: 900, num_turns: 1,
          usage: {}, permission_denials: [], terminal_reason: "aborted_streaming", queued_turn_count: 0, user_message_uuids: [], ...common() });
      } else await reply({ still_queued: [] });
    } else if (request.subtype === "set_permission_mode") { permissionMode = request.mode; await reply({}); }
    else if (request.subtype === "set_model") await reply({});
    else await out({ type: "control_response", response: { subtype: "error", request_id: frame.request_id, error: `look does not handle ${request.subtype}` } });
    return;
  }
  if (frame.type === "control_response") {
    const response = frame.response ?? {};
    const waiter = pending.get(response.request_id);
    if (!waiter) return;
    pending.delete(response.request_id);
    waiter.resolve(response.subtype === "success" ? response.response : { behavior: "deny", message: response.error ?? "error" });
    return;
  }
  if (frame.type === "user") {
    if (busy) { waiting.push(frame); return; }
    void runTurn([frame]);
  }
}
createInterface({ input: process.stdin }).on("line", line => { void onLine(line); });
process.stdin.on("close", () => { void queue.then(() => process.exit(0)); });
process.on("SIGTERM", () => process.exit(143));
