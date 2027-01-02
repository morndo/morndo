import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { comparisonCode, verifyApproval } from "./post-home.ts";

// A home at the documented CLI boundary. The contract test runs the same trace against the Rust program.
type Row = {
  owner_approved?: boolean;
  accepted_at?: number;
  id: string; from: string; to: string; direction: string; state: string; digest: string | null;
  line?: string | null; thread?: string; text: string; about: string; reply_to: string | null; interrupted: boolean; time: number;
};
const path = join(process.env.MORNDO_POST_HOME!, "post.json");
const state = JSON.parse(readFileSync(path, "utf8")) as {
  letters: Row[]; stopped?: boolean; calls?: string[]; lines?: Record<string, string>;
  notices?: { time: number; sender: string; message: string; missing?: number }[]; unansweredSince?: number;
  ourLine?: string; theirLine?: string; ourKey?: string; theirKey?: string;
  approvals?: Record<string, unknown>;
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
const incoming = state.letters.filter(l => l.direction === "incoming" && l.owner_approved !== false);
const waiting = incoming.filter(l => l.state === "new" || l.state === "opening");
const positional = args.filter(arg => arg !== "--json" && arg !== "--no-retry" && arg !== "--");
const draft = state.letters.find(l => l.id === positional[0] && l.direction === "outgoing" && l.digest !== null);
const full = ({ owner_approved, ...l }: Row) => {
  const legacy = l.direction === "incoming" && owner_approved === false;
  const hidden = l.direction === "incoming" && l.state !== "read" && !legacy;
  return {
    ...l, bytes: Buffer.byteLength(l.text), line: l.line ?? null, thread: l.thread ?? null,
    about: hidden ? null : l.about, text: hidden ? null : l.text,
    state: legacy ? "legacy" : l.state === "opening" ? "new" : l.state,
    ...(legacy ? { verification: "from before signatures, not verified" } : {}), interrupted: l.interrupted || l.state === "opening",
  };
};
if (command === "release" && positional.length !== 1) fail(64);
if (state.stopped && ["list", "read", "release"].includes(command)) fail(70);
const snapshot = (l: Row) => ({
  purpose: "letter-send", version: 1, sender_line: l.from + "#" + state.ourLine!.split("#")[1], receiver_line: l.line!,
  id: l.id, thread: l.thread ?? l.id, subject: l.about, reply: l.reply_to, body: l.text,
});
switch (command) {
  case "stop": state.stopped = true; break;
  case "start": state.stopped = false; break;
  case "status": out({ name: "reed@cove", joined: true, drafts: true, stopped: !!state.stopped,
    line: state.ourLine ?? null, owner_key: state.ourKey ?? null, refused: {},
    correspondents: { "larch@fern": {
      line: state.theirLine ?? null, owner_key: state.theirKey ?? null,
      compare_code: state.ourLine && state.theirLine && state.ourKey && state.theirKey
        ? comparisonCode([state.ourLine, state.ourKey], [state.theirLine, state.theirKey]) : null,
      unanswered_since: state.unansweredSince ?? null,
    } },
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
    const visible = args.includes("--verified-only")
      ? state.letters.filter(l => l.direction !== "incoming" || l.owner_approved !== false) : state.letters;
    let sorted = limit === undefined ? visible : [...visible].sort(cmp);
    if (cursor !== undefined) {
      const [time, from, id, ...extra] = cursor.split("/");
      if (!time || !/^\d+$/.test(time) || !from || Buffer.byteLength(from) > 64 || !id || !validId(id) || extra.length) fail(65);
      sorted = sorted.filter(row => cmp(row, { time: Number(time), from, id }) > 0);
    }
    const rows = limit === undefined ? sorted : sorted.slice(0, limit);
    const last = rows.at(-1);
    const seen = new Map<string, number>();
    const notices = cursor ? [] : (state.notices ?? []).filter(notice => !notice.missing).map(({ time, message, sender }) => {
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
  case "approval":
    if (!draft || draft.state === "discarded") fail(66);
    out(snapshot(draft));
    break;
  case "release": {
    const input = readFileSync(0, "utf8");
    if (!input) fail(67);
    const approval: Parameters<typeof verifyApproval>[0] = JSON.parse(input);
    if (!draft || draft.state === "discarded") fail(66);
    if (!isDeepStrictEqual(approval.letter, snapshot(draft))) fail(68);
    if (!state.ourKey || !verifyApproval(approval, state.ourKey)) fail(67);
    if (draft.state === "sent" && !isDeepStrictEqual(state.approvals?.[draft.id], approval)) fail(67);
    (state.approvals ??= {})[draft.id] = approval;
    draft.state = "sent";
    state.unansweredSince ??= Math.floor(Date.now() / 1000);
    draft.accepted_at = state.unansweredSince;
    out({ id: draft.id, state: "sent", digest: null, accepted_at: draft.accepted_at });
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
