// What a real CLI run of the manager switch has to keep, and the folder-trust keys.
// The stand-in pane draws a recorded trust dialog that never moves its marker, and trusts on Down then Enter.
// A real CLI draws that dialog before it reads keys and drops a key sent in between, so Down is sent until
// "Yes, I trust this folder" is marked, then Enter, and a key that changes nothing is sent again once a second.
// Enter is never sent while "No, exit" is marked. Nothing here starts the real CLI; the drill does, and only
// when MORNDO_CLAUDE_BIN is set.
import { createConnection, type Socket } from "node:net";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { draftOnScreen, inputBoxOnScreen } from "@morndo/node-ops";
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

function markedLine(screen: string): string {
  return screen.split("\n").map(line => line.trim()).find(line => /^[❯>]/.test(line)) ?? "";
}

function noMarked(screen: string): boolean {
  return /^[❯>]\s*no\b/i.test(markedLine(screen));
}

function working(screen: string): boolean {
  return /esc to interrupt/i.test(screen) || /Working/.test(screen);
}

export function sessionReady(events: Event[]): boolean {
  return events.some(event => event.type === "claude.ready" || (event.type === "state" && event.state === "idle"));
}

export function repliedOk(screen: string): boolean {
  if (working(screen) || !inputBoxOnScreen(screen)) return false;
  return screen.split("\n").some(line => /^(?:[⏺●]\s*)?OK[.!]?$/.test(line.trim()));
}

export function wordBelowQuestion(screen: string): boolean {
  if (working(screen) || !inputBoxOnScreen(screen)) return false;
  const lines = screen.split("\n").map(line => line.trim());
  const at = lines.findIndex(line => line.includes("were you told"));
  return at >= 0 && lines.slice(at + 1).some(line => line.includes(WORD));
}

// The stand-in's recorded dialog trusts on Down then Enter and never moves the marker, so this does not wait
// for "Yes" to become the marked line. A box that is already up is left alone.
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

const KEY_AGAIN_MS = 1000;

// Down until "Yes, I trust this folder" is the marked line, then Enter. A key that leaves the screen as it
// was is sent again once a second. Enter while "No, exit" is marked would leave the program.
async function acceptRealTrust(tmux: TmuxServer, paneId: string, ms: number): Promise<void> {
  const screen = () => capture(tmux, paneId);
  const deadline = performance.now() + ms;
  let previous = "";
  let sentAt = 0;
  while (performance.now() < deadline) {
    const shown = screen();
    if (shown !== "" && inputBoxOnScreen(shown) && !trusting(shown)) return;
    if (!trusting(shown)) {
      await delay(50);
      continue;
    }
    const view = `trust:${markedLine(shown)}`;
    if (view === previous && sentAt !== 0 && performance.now() - sentAt < KEY_AGAIN_MS) {
      await delay(50);
      continue;
    }
    tmux.run("send-keys", "-t", paneId, yesMarked(shown) && !noMarked(shown) ? "Enter" : "Down");
    previous = view;
    sentAt = performance.now();
    await delay(50);
  }
  throw new Error(`timed out after ${ms} ms waiting to trust the folder\n${screen().slice(-1500)}`);
}

export function typeIntoPane(tmux: TmuxServer, target: string, text: string): void {
  tmux.run("send-keys", "-t", target, "-l", text);
  tmux.run("send-keys", "-t", target, "Enter");
}

function inputLineAt(screen: string): number {
  const lines = screen.split("\n");
  let end = lines.length;
  while (end > 0 && !lines[end - 1]?.trim()) end--;
  for (let i = end - 1; i >= Math.max(1, end - 12); i--) {
    const line = lines[i] ?? "";
    const above = lines[i - 1] ?? "";
    if (/^[\s│]*❯(?!\s*\d+\.)/.test(line) && /^\s*╭?─/.test(above)) return i;
  }
  return -1;
}

function draftText(screen: string): string {
  return (draftOnScreen(screen) ?? "").replace(/\s+/g, " ").trim();
}

function showsDraft(screen: string, text: string): boolean {
  return draftText(screen) === text.replace(/\s+/g, " ").trim();
}

// The line was taken when the box is empty and the same text is on screen above it.
function messageTaken(screen: string, text: string): boolean {
  if (draftText(screen) !== "") return false;
  const at = inputLineAt(screen);
  const lines = screen.split("\n");
  const above = (at >= 0 ? lines.slice(0, at) : lines).join(" ").replace(/\s+/g, " ");
  return above.includes(text.replace(/\s+/g, " ").trim());
}

async function seenWithin(ms: number, pred: () => boolean): Promise<boolean> {
  const end = performance.now() + Math.max(0, ms);
  while (performance.now() < end) {
    if (pred()) return true;
    await delay(50);
  }
  return pred();
}

// The real CLI draws the box before it reads keys, so a line sent as the box appears is lost.
// The text has to be on the input line before Enter. If it is still absent after two seconds, the line is
// cleared and sent again, once a second, for up to thirty seconds. Enter counts only once the line is empty
// and the same text stands above the box.
async function typeIntoRealPane(tmux: TmuxServer, target: string, text: string): Promise<void> {
  const screen = () => capture(tmux, target);
  const deadline = performance.now() + 30_000;
  let attempt = 0;
  while (performance.now() < deadline) {
    const shown = screen();
    if (messageTaken(shown, text)) return;
    if (!showsDraft(shown, text)) {
      if (attempt > 0) tmux.run("send-keys", "-t", target, "C-u");
      tmux.run("send-keys", "-t", target, "-l", text);
      attempt += 1;
      const look = Math.min(attempt === 1 ? 2_000 : 1_000, deadline - performance.now());
      const landed = await seenWithin(look, () => showsDraft(screen(), text) || messageTaken(screen(), text));
      if (messageTaken(screen(), text)) return;
      if (!landed || !showsDraft(screen(), text)) continue;
    }
    tmux.run("send-keys", "-t", target, "Enter");
    const look = Math.min(2_000, deadline - performance.now());
    if (await seenWithin(look, () => messageTaken(screen(), text))) return;
  }
  throw new Error(`timed out after 30000 ms waiting to type into the pane\n${screen()}`);
}

export function paneScreen(tmux: TmuxServer, target: string): string {
  return capture(tmux, target);
}

async function untilPane<T>(tmux: TmuxServer, target: string, what: string, f: () => T | Promise<T>, ms: number): Promise<NonNullable<T>> {
  try {
    return await until(what, f, ms);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new Error(`${detail}\n${capture(tmux, target)}`);
  }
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

// Names a parent Claude session would otherwise point at its own config. HOME is left as it is.
export function claudeEnvNames(): string[] {
  return Object.keys(process.env).filter(name => /^CLAUDE[A-Z0-9_]*$/.test(name));
}

const cliFolders: string[] = [];
let reported = false;
let bridged: { agentHome: string; folder: string } | null = null;

function rememberCliFolder(folder: string): void {
  if (folder !== "" && !cliFolders.includes(folder)) cliFolders.push(folder);
}

// One line at the end of a real run: the working directory and the transcript directory, so those transcripts can be purged.
export function reportCliFolders(): void {
  if (reported) return;
  reported = true;
  if (cliFolders.length === 0) return;
  process.stdout.write(`cli folders:\n${cliFolders.join("\n")}\n`);
}

// Claude Code's project directory is the working directory with every other character written as "-".
function encodeFolder(folder: string): string {
  return folder.replace(/[^a-zA-Z0-9]/g, "-");
}

function folderEncodings(folder: string): string[] {
  let real = folder;
  try { real = realpathSync(folder); } catch { /* the path as given */ }
  const names = [encodeFolder(real)];
  const given = encodeFolder(folder);
  if (given !== names[0]) names.push(given);
  return names;
}

function linkExact(at: string, to: string): void {
  try {
    if (lstatSync(at).isSymbolicLink() && readlinkSync(at) === to) return;
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  try { symlinkSync(to, at); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

// The account home holds the transcript. The rig's project directory for this folder is a link to that one
// directory, created first when it is missing. The inventory reads sessions/<pid>.json for the pane's session
// id, so the one session file whose cwd is this folder is linked too. Nothing else under the account's Claude folder is.
function linkDrillTranscript(agentHome: string, folder: string): string {
  bridged = { agentHome, folder };
  const projects = join(homedir(), ".claude", "projects");
  let first = "";
  for (const enc of folderEncodings(folder)) {
    const realDir = join(projects, enc);
    mkdirSync(realDir, { recursive: true });
    mkdirSync(join(agentHome, ".claude", "projects"), { recursive: true });
    linkExact(join(agentHome, ".claude", "projects", enc), realDir);
    rememberCliFolder(realDir);
    if (first === "") first = realDir;
  }
  linkDrillSession();
  return first;
}

function folderNames(folder: string): Set<string> {
  const names = new Set<string>([folder]);
  if (folder.endsWith("/") && folder !== "/") names.add(folder.slice(0, -1));
  try { names.add(realpathSync(folder)); } catch { /* the path as given */ }
  return names;
}

function linkDrillSession(): void {
  if (!bridged) return;
  const { agentHome, folder } = bridged;
  const wanted = folderNames(folder);
  const realSessions = join(homedir(), ".claude", "sessions");
  if (!existsSync(realSessions)) return;
  const rigSessions = join(agentHome, ".claude", "sessions");
  mkdirSync(rigSessions, { recursive: true });
  let names: string[] = [];
  try { names = readdirSync(realSessions); } catch { return; }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const src = join(realSessions, name);
    let cwd = "";
    try {
      const data = JSON.parse(readFileSync(src, "utf8")) as { cwd?: unknown };
      if (typeof data.cwd !== "string" || data.cwd === "") continue;
      cwd = data.cwd;
    } catch { continue; }
    const resolved = folderNames(cwd);
    if ([...resolved].every(path => !wanted.has(path))) continue;
    linkExact(join(rigSessions, name), src);
  }
}

function realCliArgv(bin: string): string[] {
  return ["env", ...claudeEnvNames().flatMap(name => ["-u", name]), bin];
}

export async function openRealWindow(tmux: TmuxServer, client: FleetClient, node: string, agentHome: string, bin: string): Promise<Opened> {
  const dir = tempDir("morndo-lane-");
  rememberCliFolder(realpathSync(dir));
  const transcript = linkDrillTranscript(agentHome, dir);
  const paneId = openPane(tmux, dir, realCliArgv(bin));
  await acceptRealTrust(tmux, paneId, 90_000);
  await typeIntoRealPane(tmux, paneId, REMEMBER);
  const sessionId = await untilPane(tmux, paneId, "the reply OK and the pane's session id", async () => {
    linkDrillSession();
    if (!repliedOk(capture(tmux, paneId))) return "";
    return paneSessionId(client, node, "manager");
  }, 120_000);
  return { paneId, dir, sessionId, transcript };
}

export async function askPaneForWord(tmux: TmuxServer, target: string): Promise<void> {
  linkDrillSession();
  await acceptRealTrust(tmux, target, 90_000);
  await untilPane(tmux, target, "the resumed window's input box", () => {
    const shown = capture(tmux, target);
    return inputBoxOnScreen(shown) && !working(shown);
  }, 90_000);
  await typeIntoRealPane(tmux, target, PANE_ASK);
  await untilPane(tmux, target, "the word on the pane", () => wordBelowQuestion(capture(tmux, target)), 120_000);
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
            reject(new Error(`${what} did not arrive\n${tail(events)}`));
          }, ms),
        };
        waiters.push(waiter);
        if (failed) { drop(waiter); reject(failed); return; }
        if (pred(events.slice(from))) { drop(waiter); resolve(); }
      });
    },
  };
}
