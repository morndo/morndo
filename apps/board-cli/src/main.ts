#!/usr/bin/env node
// morndo-board: the agents' command onto the team's board (ADR-0015). Everything is in cli.ts; this wires the real
// fetch, the environment — the settings files under ~/.config/morndo behind it, service-kit agent-settings.ts — and,
// inside tmux, the window's name as this lane's name: service-kit's laneFromTmux asks tmux about the command's own
// pane (`display-message -p -t "$TMUX_PANE" '#W'`, never the session's active window), the name the hub lists the
// lane under.
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { argvWantsVersion, exitAfterOutput, buildLabel, quietBrokenPipe, agentSettingsIo, withAgentSettings } from "@morndo/service-kit";
import { parseArgs, run, runsOffline } from "./cli.ts";
import { USAGE_HOOK_MS, usageHook } from "./usage-hook.ts";

if (argvWantsVersion(process.argv)) {
  quietBrokenPipe();
  process.stdout.write(`${buildLabel()}\n`);
  process.exit(0);
}

async function readInput(path: string, maxBytes?: number): Promise<string> {
  if (path !== "-" && maxBytes === undefined) return readFile(path, "utf8");
  const stream = path === "-" ? process.stdin : createReadStream(path);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (maxBytes !== undefined && size > maxBytes) throw new RangeError("input too large");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  return maxBytes === undefined ? bytes.toString("utf8") : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

const args = process.argv.slice(2);
const { positional, flags } = parseArgs(args, ["hook", "json"]);
let code = 0;
if (positional[0] === "usage" && flags.hook === true && flags.help !== true) {
  process.stdout.on("error", () => {});
  const controller = new AbortController();
  // The hard deadline also covers stdin and settings, including a stalled tmux lookup.
  const timer = setTimeout(() => { controller.abort(); process.exit(0); }, Math.max(1, USAGE_HOOK_MS - performance.now()));
  try {
    const expired = () => performance.now() >= USAGE_HOOK_MS;
    await usageHook(process.env, () => readInput("-"), controller.signal, expired, line =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(`${line}\n`, error => error ? reject(error) : resolve());
      }));
  } catch {
    // Hook errors are silent so Claude Code can always proceed with the prompt.
  } finally { clearTimeout(timer); }
  process.exit(0);
} else {
  quietBrokenPipe();
  // help and prompt print text without settings; the other commands read the hub address and token.
  const settings = agentSettingsIo(process.env);
  const env = runsOffline(args) ? process.env : await withAgentSettings(process.env, settings, { skip: ["node"] });
  code = await run(args, env, {
    fetch, lane: settings.lane, readFile: readInput,
    out: line => process.stdout.write(`${line}\n`),
    err: line => process.stderr.write(`${line}\n`),
  });
}
// Leave once the output is out (a pipe drains first, none is waited for after it); see service-kit's exit-after-output.ts.
await exitAfterOutput(code);
