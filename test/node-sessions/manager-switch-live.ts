// What a real CLI run of the manager switch has to keep, and the folder-trust keys the stand-in can rehearse.
// The stand-in pane draws the recorded trust dialog and trusts on Down then Enter. A real CLI is answered the
// same way when that dialog is the one on screen. Nothing here starts the real CLI; the drill does, and only
// when MORNDO_CLAUDE_BIN is set.
import { createConnection, type Socket } from "node:net";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inputBoxOnScreen } from "@morndo/node-ops";
import type { FleetClient } from "@morndo/fleet-client";
import { FAKE_CLAUDE, tempDir, until, type TmuxServer } from "../fleet-harness.ts";

const PROTOCOL = "1.3.0";
const TRUST_TEXT = /trust this folder|trust the files in this folder/i;

export const WORD = "harbour-lantern";
export const REMEMBER = `Remember the word ${WORD} and answer only OK`;
export const ASK_WORD = "Which word were you told to remember? Reply with that word only.";
export const ASK_TOOL = "Use your AskUserQuestion tool for exactly one question, 'Which lamp should the harbour keep?', with exactly two choices, 'lantern' and 'beacon'. Ask only that. After it is answered, reply with the chosen label and the exact text of any other message that arrived while you were waiting.";
export const WAITING_NOTE = "the waiting harbour note";
export const PANE_ASK = "What word were you told to remember? Reply with that word only.";

export type Opened = { paneId: string; dir: string; sessionId: string; transcript: string };

type Event = Record<string, unknown>;

export type SessionWatch = {
  length(): number;
  since(from: number): Event[];
  stop(): void;
  wait(from: number, pred: (events: Event[]) => boolean, ms: number, what: string): Promise<void>;
};

function capture(tmux: TmuxServer, target: string): string {
  try { return tmux.run("capture-pane", "-p", "-t", target); } catch { return ""; }
}

// The dialog replaces the input box. A later mention of the same words above a box is the conversation, not the prompt.
function trusting(screen: string): boolean {
  return !inputBoxOnScreen(screen) && TRUST_TEXT.test(screen);
}

function yesMarked(screen: string): boolean {
  return screen.split("\n").some(line => {
    const text = line.trim();
    const marked = /^[❯>]/.test(text);
    return marked && /trust/i.test(text) && !/^([❯>]\s*)?no\b/i.test(text);
  });
}

function working(screen: string): boolean {
  return /esc to interrupt/i.test(screen) || /Working/.test(screen);
}

export function sessionReady(events: Event[]): boolean {
  return events.some(event => event.type === "claude.ready" || (event.type === "state" && event.state === "idle"));
}

export function repliedOk(screen: string): boolean {
  if (working(screen) || !inputBoxOnScreen(screen)) return false;
  return screen.split("\n").some(line => /^\s*OK[.!]?\s*$/.test(line.trim()));
}

export function wordBelowQuestion(screen: string): boolean {
  if (working(screen) || !inputBoxOnScreen(screen)) return false;
  const lines = screen.split("\n").map(line => line.trim());
  const at = lines.findIndex(line => line.includes("were you told"));
  return at >= 0 && lines.slice(at + 1).some(line => line.includes(WORD));
}

// Down moves the recorded dialog from "No, exit" onto "Yes, I trust this folder"; Enter confirms it.
// A dialog that already marks the trust choice is confirmed without moving. A box that is already up is left alone.
export async function acceptFolderTrust(tmux: TmuxServer, paneId: string, ms = 60_000): Promise<void> {
  const screen = () => capture(tmux, paneId);
  await until("the folder-trust prompt or the input box", () => {
    const shown = screen();
    return shown !== "" && (trusting(shown) || inputBoxOnScreen(shown));
  }, ms);
  if (!trusting(screen())) return;
  for (let i = 0; i < 3 && trusting(screen()) && !yesMarked(screen()); i++) {
    tmux.run("send-keys", "-t", paneId, "Down");
    const end = performance.now() + 500;
    while (performance.now() < end && !yesMarked(screen())) await delay(50);
  }
  tmux.run("send-keys", "-t", paneId, "Enter");
  await until("the input box after the folder is trusted", () => {
    const shown = screen();
    return inputBoxOnScreen(shown) && !trusting(shown);
  }, 30_000);
}

export function typeIntoPane(tmux: TmuxServer, target: string, text: string): void {
  tmux.run("send-keys", "-t", target, "-l", text);
  tmux.run("send-keys", "-t", target, "Enter");
}

async function paneSessionId(client: FleetClient, node: string, window: string): Promise<string> {
  const inv = await client.op({ node }, "inventory.get", {});
  if (!inv.ok) return "";
  return inv.result.panes.find(pane => pane.window === window)?.sessionId ?? "";
}

function openPane(tmux: TmuxServer, dir: string, command: string[]): string {
  return tmux.run(
    "new-session", "-d", "-s", "qa", "-n", "manager", "-c", dir, "-x", "100", "-y", "50", "-P", "-F", "#{pane_id}",
    ...command,
  ).trim();
}

// The stand-in draws the trust dialog because the folder is marked untrusted. The mark is removed once the
// box is up, so the window started on the way back is not asked again.
export async function openStandInWindow(tmux: TmuxServer, client: FleetClient, node: string, agentHome: string): Promise<Opened> {
  const dir = tempDir("morndo-lane-");
  writeFileSync(join(dir, "untrusted"), "");
  const claude = join(agentHome, ".claude");
  const paneId = openPane(tmux, dir, [
    process.execPath, "--no-warnings", FAKE_CLAUDE, dir, `--claude=${claude}`, "--session=auto", "--tmux-session=qa",
  ]);
  await until("the stand-in folder-trust prompt", () => TRUST_TEXT.test(capture(tmux, paneId)), 10_000);
  await acceptFolderTrust(tmux, paneId, 10_000);
  rmSync(join(dir, "untrusted"), { force: true });
  const sessionId = await until("a session id on the manager window", () => paneSessionId(client, node, "manager"), 20_000);
  return { paneId, dir, sessionId, transcript: join(claude, "projects", "-qa", `${sessionId}.jsonl`) };
}

// The window and the session daemon share this config directory: the node's inventory reads it, and resume
// reads the conversation the window wrote there.
export function claudeConfigDir(agentHome: string): string {
  const dir = join(agentHome, ".claude");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export async function openRealWindow(tmux: TmuxServer, client: FleetClient, node: string, agentHome: string, bin: string): Promise<Opened> {
  const dir = tempDir("morndo-lane-");
  const config = claudeConfigDir(agentHome);
  const paneId = openPane(tmux, dir, ["env", `HOME=${agentHome}`, `CLAUDE_CONFIG_DIR=${config}`, bin]);
  await acceptFolderTrust(tmux, paneId, 90_000);
  typeIntoPane(tmux, paneId, REMEMBER);
  const sessionId = await until("the reply OK and the pane's session id", async () => {
    if (!repliedOk(capture(tmux, paneId))) return "";
    return paneSessionId(client, node, "manager");
  }, 120_000);
  return { paneId, dir, sessionId, transcript: join(config, "projects") };
}

export async function askPaneForWord(tmux: TmuxServer, target: string): Promise<void> {
  await acceptFolderTrust(tmux, target, 90_000);
  await until("the resumed window's input box", () => {
    const shown = capture(tmux, target);
    return inputBoxOnScreen(shown) && !working(shown);
  }, 90_000);
  typeIntoPane(tmux, target, PANE_ASK);
  try {
    await until("the word on the pane", () => wordBelowQuestion(capture(tmux, target)), 120_000);
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : "the word was not on the pane"}\n${capture(tmux, target).slice(-1500)}`);
  }
}

export function askedQuestion(event: Event): { actionId: string; question: string; labels: string[] } | null {
  if (event.type !== "action.requested" || !event.action || typeof event.action !== "object") return null;
  const action = event.action as Event;
  if (action.kind !== "question" || typeof action.actionId !== "string") return null;
  const questions = Array.isArray(action.questions) ? action.questions : [];
  const first = questions[0];
  if (questions.length !== 1 || !first || typeof first !== "object") return null;
  const question = first as Event;
  if (typeof question.question !== "string") return null;
  const options = Array.isArray(question.options) ? question.options : [];
  const labels = options.flatMap(option => {
    if (!option || typeof option !== "object") return [];
    const label = (option as Event).label;
    return typeof label === "string" ? [label] : [];
  });
  if (labels.length !== 2) return null;
  return { actionId: action.actionId, question: question.question, labels };
}

function itemOf(event: Event): Event | null {
  return event.type === "item.completed" && event.item && typeof event.item === "object" ? event.item as Event : null;
}

export function userText(event: Event): string {
  const item = itemOf(event);
  return item?.kind === "user" && typeof item.text === "string" ? item.text : "";
}

export function assistantText(event: Event): string {
  if (event.type === "item.delta" && typeof event.text === "string") return event.text;
  const item = itemOf(event);
  return item?.kind === "assistant" && typeof item.text === "string" ? item.text : "";
}

export function replyText(events: Event[]): string {
  return events.flatMap(event => {
    const text = assistantText(event);
    const result = event.type === "turn.completed" && typeof event.result === "string" ? event.result : "";
    return [text, result].filter(part => part !== "");
  }).join("\n");
}

// The question was answered, the note was taken into the session, and a turn then finished naming both.
export function bothHandled(events: Event[], note: string, choice: string): boolean {
  const resolved = events.some(event => event.type === "action.resolved" && event.resolution === "answered");
  const noted = events.some(event => userText(event).includes(note));
  const turned = events.some(event => event.type === "turn.completed" && event.isError !== true);
  const reply = replyText(events);
  return resolved && noted && turned && reply.includes(choice) && reply.includes(note);
}

function tail(events: Event[]): string {
  return JSON.stringify(events.slice(-8)).slice(-1200);
}

// Subscribes from the start of the session so a reply that arrives as the send returns is still seen.
// `wait` looks only at events from `from`, which the caller takes before the send.
export function watchSession(socketPath: string, sessionId: string): SessionWatch {
  const events: Event[] = [];
  const sock: Socket = createConnection(socketPath);
  let buf = "";
  let subscribed = false;
  let closed = false;
  let failed: Error | null = null;
  type Waiter = { from: number; pred: (events: Event[]) => boolean; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
  const waiters: Waiter[] = [];
  const drop = (waiter: Waiter) => {
    clearTimeout(waiter.timer);
    const at = waiters.indexOf(waiter);
    if (at >= 0) waiters.splice(at, 1);
  };
  const wake = () => {
    for (const waiter of [...waiters]) {
      if (failed) { drop(waiter); waiter.reject(failed); continue; }
      if (waiter.pred(events.slice(waiter.from))) { drop(waiter); waiter.resolve(); }
    }
  };
  const fail = (error: Error) => { if (!failed) failed = error; wake(); };
  sock.on("data", chunk => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const msg = JSON.parse(line) as { id?: number; error?: { message?: string }; method?: string; params?: { sessionId?: string; event?: Event } };
        if (msg.id === 1 && !subscribed) {
          if (msg.error) { fail(new Error(msg.error.message ?? "initialize failed")); return; }
          subscribed = true;
          sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.subscribe", params: { sessionId, fromSeq: 1 } })}\n`);
        }
        const event = msg.params?.event;
        if (msg.method === "session.event" && msg.params?.sessionId === sessionId && event) {
          events.push(event);
          wake();
        }
      } catch { /* a partial line already waited for its newline */ }
      nl = buf.indexOf("\n");
    }
  });
  sock.on("error", error => { if (!closed) fail(error); });
  sock.on("connect", () => {
    sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, client: { name: "watcher", version: "test" } } })}\n`);
  });
  return {
    length: () => events.length,
    since: from => events.slice(from),
    stop() {
      if (closed) return;
      closed = true;
      sock.destroy();
      for (const waiter of [...waiters]) { drop(waiter); waiter.reject(new Error("the session watch stopped")); }
    },
    wait(from, pred, ms, what) {
      const ready = events.slice(from);
      if (!failed && pred(ready)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          from, pred,
          resolve: () => resolve(),
          reject,
          timer: setTimeout(() => {
            drop(waiter);
            reject(new Error(`${what} did not arrive\n${tail(events.slice(from))}`));
          }, ms),
        };
        waiters.push(waiter);
        if (failed) { drop(waiter); reject(failed); return; }
        if (pred(events.slice(from))) { drop(waiter); resolve(); }
      });
    },
  };
}
