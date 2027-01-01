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
  notices?: { time: number; sender: string; message: string }[]; unansweredSince?: number;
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
const validId = (id: string) => /^[a-fA-F0-9]{16}$/.test(id);
const validAddress = (address: string) =>
  address.length <= 64 && /^[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9._-]*$/.test(address);
const incoming = state.letters.filter(l => l.direction === "incoming");
const waiting = incoming.filter(l => l.state === "new" || l.state === "opening");
const positional = args.filter(arg => arg !== "--json" && arg !== "--");
const draft = state.letters.find(l => l.id === positional[0] && l.direction === "outgoing" && l.digest !== null);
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
  case "status": out({ name: "reed@cove", joined: true, drafts: true, stopped: !!state.stopped,
    correspondents: { "larch@fern": { unanswered_since: state.unansweredSince ?? null } },
  }); break;
  case "list": out({ letters: waiting.map(l => ({
    id: l.id, from: l.from, about: l.about, time: l.time, interrupted: full(l).interrupted, bytes: Buffer.byteLength(l.text),
  })), notices: [] }); break;
  case "history": {
    const limitAt = args.indexOf("--limit");
    const limit = limitAt < 0 ? undefined : Number(args[limitAt + 1]);
    const afterAt = args.indexOf("--after");
    const cursor = afterAt < 0 ? undefined : args[afterAt + 1];
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 128)) fail(65);
    const order = (a: string, b: string) => a < b ? -1 : a === b ? 0 : 1;
    const cmp = (a: Pick<Row, "time" | "from" | "id">, b: Pick<Row, "time" | "from" | "id">) =>
      b.time - a.time || order(a.from, b.from) || order(a.id, b.id);
    let sorted = limit === undefined ? state.letters : [...state.letters].sort(cmp);
    if (cursor !== undefined) {
      const [time, from, id, ...extra] = cursor.split("/");
      if (!time || !/^\d+$/.test(time) || !from || Buffer.byteLength(from) > 64 || !id || !validId(id) || extra.length) fail(65);
      sorted = sorted.filter(row => cmp(row, { time: Number(time), from, id }) > 0);
    }
    const rows = limit === undefined ? sorted : sorted.slice(0, limit);
    const last = rows.at(-1);
    const seen = new Map<string, number>();
    const notices = cursor ? [] : (state.notices ?? []).map(({ time, message, sender }) => {
      const identity = [time, sender, message];
      const key = JSON.stringify(identity);
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      const id = createHash("sha256").update(JSON.stringify([identity, n])).digest("hex");
      return { id, time, message };
    });
    out({ letters: rows.map(full), notices, next: last && rows.length < sorted.length ? last.time + "/" + last.from + "/" + last.id : null });
    break;
  }
  case "drafts": out({ letters: state.letters.filter(l => l.state === "draft").map(full) }); break;
  case "read": {
    const ref = positional[0];
    let found: Row | undefined;
    if (ref !== undefined) {
      const slash = ref.indexOf("/");
      if (slash < 0 ? !validId(ref) : !validAddress(ref.slice(0, slash)) || !validId(ref.slice(slash + 1))) fail(65);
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
    if (!draft.line || positional[1] !== digest || positional[1] !== draft.digest) fail(68);
    if (state.lines && state.lines[draft.to] !== draft.line) fail(67);
    if (draft.state === "discarded") fail(66);
    draft.state = "sent";
    state.unansweredSince ??= Math.floor(Date.now() / 1000);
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
