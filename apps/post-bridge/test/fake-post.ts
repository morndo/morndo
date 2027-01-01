import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A home at the documented CLI boundary. The contract test runs the same trace against the Rust program.
const path = join(process.env.MORNDO_POST_HOME!, "post.json");
const state = JSON.parse(readFileSync(path, "utf8")) as {
  letters: Record<string, unknown>[]; stopped?: boolean; calls?: string[];
};
const [command = "", ...args] = process.argv.slice(2);
(state.calls ??= []).push(command);
const save = () => writeFileSync(path, JSON.stringify(state));
function fail(code: number): never {
  save();
  process.stderr.write("post command refused\n");
  process.exit(code);
}
const out = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const incoming = state.letters.filter(l => l.direction === "incoming" && l.state === "new");
const letter = state.letters.find(l => l.id === args[0]);
if (state.stopped && ["list", "read", "release"].includes(command)) fail(70);
switch (command) {
  case "stop": state.stopped = true; break;
  case "start": state.stopped = false; break;
  case "status": out({ name: "reed@cove", joined: true, drafts: true, stopped: !!state.stopped }); break;
  case "list": out({ letters: incoming.map(l => ({
    id: l.id, from: l.from, about: l.about, time: l.time, interrupted: l.interrupted, bytes: Buffer.byteLength(String(l.text)),
  })), notices: [] }); break;
  case "history": out({ letters: state.letters.filter(l => !state.stopped || l.state !== "new"), notices: [] }); break;
  case "drafts": out({ letters: state.letters.filter(l => l.state === "draft") }); break;
  case "read": {
    const found = args[0] === "--json" ? incoming[0] : letter;
    if (!found && args[0] !== "--json") fail(66);
    if (found && (found.direction !== "incoming" || !["new", "read"].includes(String(found.state)))) fail(66);
    if (found) found.state = "read";
    out({ letter: found ?? null, notices: [] });
    break;
  }
  case "release": {
    if (!letter || !letter.digest || letter.direction !== "outgoing") fail(66);
    const digest = createHash("sha256").update(JSON.stringify([letter.to, letter.about, letter.reply_to, letter.text])).digest("hex");
    if (args[1] !== digest || args[1] !== letter.digest) fail(68);
    if (letter.state === "discarded") fail(66);
    letter.state = "sent";
    out({ id: letter.id, state: "sent", digest: null });
    break;
  }
  case "discard":
    if (!letter || !letter.digest || letter.direction !== "outgoing") fail(66);
    if (!["draft", "discarded"].includes(String(letter.state))) fail(67);
    letter.state = "discarded";
    break;
  default: fail(64);
}
save();
