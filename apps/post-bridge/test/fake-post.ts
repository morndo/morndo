import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A home at the documented CLI boundary. The contract test runs the same trace against the Rust program.
type Row = {
  id: string; from: string; to: string; direction: string; state: string; digest: string | null;
  line?: string | null; thread?: string; text: string; about: string; reply_to: string | null; interrupted: boolean; time: number;
};
const path = join(process.env.MORNDO_POST_HOME!, "post.json");
const state = JSON.parse(readFileSync(path, "utf8")) as {
  letters: Row[]; stopped?: boolean; calls?: string[]; lines?: Record<string, string>;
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
const incoming = state.letters.filter(l => l.direction === "incoming");
const waiting = incoming.filter(l => l.state === "new" || l.state === "opening");
const draft = state.letters.find(l => l.id === args[0] && l.direction === "outgoing" && l.digest !== null);
const full = ({ thread: _thread, ...l }: Row) => {
  const hidden = l.direction === "incoming" && l.state !== "read";
  return {
    ...l, bytes: Buffer.byteLength(l.text), line: l.line ?? null,
    about: hidden ? null : l.about, text: hidden ? null : l.text,
    state: l.state === "opening" ? "new" : l.state, interrupted: l.interrupted || l.state === "opening",
  };
};
if (state.stopped && ["list", "read", "release"].includes(command)) fail(70);
switch (command) {
  case "stop": state.stopped = true; break;
  case "start": state.stopped = false; break;
  case "status": out({ name: "reed@cove", joined: true, drafts: true, stopped: !!state.stopped }); break;
  case "list": out({ letters: waiting.map(l => ({
    id: l.id, from: l.from, about: l.about, time: l.time, interrupted: full(l).interrupted, bytes: Buffer.byteLength(l.text),
  })), notices: [] }); break;
  case "history": out({ letters: state.letters.map(full), notices: [] }); break;
  case "drafts": out({ letters: state.letters.filter(l => l.state === "draft").map(full) }); break;
  case "read": {
    const ref = args.find(arg => arg !== "--json");
    let found: Row | undefined;
    if (ref !== undefined) {
      if (!/^(?:[a-z0-9._-]+@[a-z0-9._-]+\/)?[a-f0-9]{16}$/i.test(ref)) fail(65);
      const matches = incoming.filter(l => ref === l.id || ref === l.from + "/" + l.id);
      if (matches.length > 1) fail(65);
      found = matches[0];
      if (!found || !["new", "opening", "read"].includes(found.state)) fail(66);
    } else found = waiting.find(l => l.state === "new");
    if (found) {
      found.interrupted ||= found.state === "opening";
      found.state = "read";
    }
    out({ letter: found ? full(found) : null, notices: [] });
    break;
  }
  case "release": {
    if (!draft) fail(66);
    const digest = createHash("sha256").update(JSON.stringify([draft.line, draft.about, draft.reply_to, draft.text])).digest("hex");
    if (!draft.line || args[1] !== digest || args[1] !== draft.digest) fail(68);
    if (state.lines && state.lines[draft.to] !== draft.line) fail(67);
    if (draft.state === "discarded") fail(66);
    draft.state = "sent";
    out({ id: draft.id, state: "sent", digest: null });
    break;
  }
  case "discard":
    if (!draft) fail(66);
    if (!["draft", "discarded"].includes(draft.state)) fail(67);
    draft.state = "discarded";
    break;
  default: fail(64);
}
save();
