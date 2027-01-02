import type { LetterReason } from "@morndo/domain";
import { spawn } from "node:child_process";
import { constants, lstatSync, openSync, fstatSync, readFileSync, closeSync } from "node:fs";
import { isAbsolute, dirname, join, resolve } from "node:path";

export class Failure extends Error {}
export class CommandFailure extends Failure {
  letterReason?: LetterReason;
  readonly code: number | null;

  constructor(label: string, code: number | null, reason: string | null) {
    super(`${label} ${reason ?? "exit " + code}`);
    this.code = code;
  }
}

export function present(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function privateFile(path: string, label: string, cap: number): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || info.size > cap || info.uid !== process.getuid?.()) throw new Error();
      const bytes = readFileSync(fd);
      if (bytes.length > cap) throw new Error();
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } finally { closeSync(fd); }
  } catch {
    throw new Failure(label + " refused");
  }
}

export function settings(path: string) {
  const raw = privateFile(path, "settings", 16 * 1024);
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const getPath = (key: string) => {
      const field = value[key];
      if (typeof field !== "string" || !isAbsolute(field) || field.includes("\0")) throw new Error();
      return field;
    };
    if (typeof value.hub !== "string") throw new Error();
    const hub = new URL(value.hub);
    if (!["http:", "https:"].includes(hub.protocol) || hub.username || hub.password ||
        hub.pathname !== "/" || hub.search || hub.hash) throw new Error();
    return {
      dir: dirname(resolve(path)), hub: hub.origin, home: getPath("home"),
      post: getPath("post"), board: getPath("board"), decide: getPath("decide"),
      managerTokenFile: getPath("managerTokenFile"), outsideTokenFile: getPath("outsideTokenFile"),
      privateWordsFile: getPath("privateWordsFile"),
    };
  } catch { throw new Failure("settings invalid"); }
}

type Settings = ReturnType<typeof settings>;
type Tool = "post" | "board" | "decide";
const OUTPUT_LIMIT = 12 * 1024 * 1024;

export const markers = (config: Settings) => join(config.dir, "stop");
export class Stop extends Error {}

function token(path: string): string {
  const value = privateFile(path, "credential", 4096).trim();
  if (!/^[!-~]+$/.test(value)) throw new Failure("credential invalid");
  return value;
}

export function privateWords(config: Settings) {
  return privateFile(config.privateWordsFile, "private word list", 128 * 1024).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

export function credentials(config: Settings) {
  return {
    manager: token(config.managerTokenFile), outside: token(config.outsideTokenFile),
    words: privateWords(config),
  };
}

export function commands(config: Settings) {
  const stop = markers(config);
  const check = () => { if (present(stop)) throw new Stop(); };
  const run = async (tool: Tool, args: string[], input?: string, credential?: string, timeout = 8_000): Promise<string> => {
    const stopping = tool === "post" && args[0] === "stop";
    if (!stopping) check();
    const label = tool + " " + args[0];
    const env = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      ...(tool === "post" ? { MORNDO_POST_HOME: config.home } :
        { MORNDO_HUB: config.hub, MORNDO_AGENT_TOKEN: credential, MORNDO_LANE: "manager" }),
    };
    return new Promise((resolve, reject) => {
      const child = spawn(config[tool], args, { env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      let reason: string | undefined;
      let size = 0;
      const stdout: Buffer[] = [];
      let releaseError = "";
      const end = (why: string) => {
        reason ??= why;
        // The configured CLI may launch a helper that inherits its pipes.
        if (child.pid === undefined) return;
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
        }
      };
      const count = (data: Buffer) => {
        size += data.length;
        if (size > OUTPUT_LIMIT) end("output-limit");
      };
      const watch = stopping ? undefined : setInterval(() => {
        try { check(); }
        catch (error) { end(error instanceof Stop ? "stop" : "stop-check"); }
      }, 25);
      const timer = setTimeout(() => end("timeout"), timeout);
      child.stdout.on("data", (chunk: Buffer) => {
        count(chunk);
        if (!reason) stdout.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        count(chunk);
        if (label === "post release" && releaseError.length < 512) releaseError += chunk.subarray(0, 512).toString("utf8");
      });
      child.stdin.on("error", () => {});
      child.once("error", () => { reason ??= "spawn-failed"; });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        clearInterval(watch);
        if (reason === "stop") reject(new Stop());
        else if (reason || code !== 0) {
          const error = new CommandFailure(label, reason ? null : code, reason ?? signal);
          if (label === "post release" && code === 67) {
            error.letterReason = releaseError.includes("the owner approval expired") ? "signature_expired"
              : releaseError.includes("the owner's signature does not match") || releaseError.includes("an owner key is unpinned")
                ? "wrong_owner" : "approval_refused";
          }
          if (label === "post release" && code === 76 && releaseError.includes("the mailbox did not give a timed receipt")) {
            error.letterReason = "mailbox_receipt_pending";
          }
          reject(error);
        }
        else resolve(Buffer.concat(stdout).toString("utf8"));
      });
      child.stdin.end(input);
    });
  };
  return { check, run };
}
