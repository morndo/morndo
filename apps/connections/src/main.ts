#!/usr/bin/env node
import { argvWantsVersion, exitAfterOutput, isReaderGone, buildLabel, quietBrokenPipe } from "@morndo/service-kit";
import { run } from "./cli.ts";
import { allBytes } from "./stdin-bytes.ts";

quietBrokenPipe();
if (argvWantsVersion(process.argv)) {
  process.stdout.write(`${buildLabel()}\n`);
  process.exit(0);
}

// Commands that take no input on stdin, by the command word (argv[2]) only: `add usage …` is an add, and reads its key.
const NO_STDIN = new Set(["helper", "run", "lease", "pin-claude", "usage", "pool"]);
const command = process.argv[2] ?? "";

// A reader that closes the pipe is told to the run, which stops its turn rather than let it spend on, unread (reader-gone.ts).
const readerGone = new AbortController();
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => { if (isReaderGone(error, stream)) readerGone.abort(); });
}

// `receive` gets its input as bytes: it holds a key, and a string cannot be wiped. Every other command gets text.
async function input(): Promise<{ stdin: string } | { stdinBytes: Uint8Array }> {
  if (command === "receive") return { stdinBytes: await allBytes(process.stdin) };
  if (process.stdin.isTTY || NO_STDIN.has(command)) return { stdin: "" };
  return { stdin: (await allBytes(process.stdin)).toString("utf8") };
}

const code = await run(process.argv.slice(2), process.env, {
  ...await input(),
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text),
  gone: readerGone.signal,
  tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
});
// Leave once the output is out (a pipe drains first, none is waited for after it); see service-kit's exit-after-output.ts.
await exitAfterOutput(code);
