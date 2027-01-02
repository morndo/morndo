// morndo-decide, the agents' way to file a decision brief (ADR-0023): a thin client of the hub's /api/agent/decisions
// routes, plus `card`, `lint` and `template`, which need no hub: `lint` calls the same lintRequestForFiling the hub does, and
// `card` lints a short card and prints the lines to post. Pure of I/O: `run` takes the arguments, the environment,
// a fetch, a file reader and a way to learn this lane's name.
// Exit codes, as morndo-board: 0 done, 1 the hub (or the lint) refused, 2 usage, 3 the hub can't be reached.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { BRIEF_REF, briefPictures, pictureName, pictureHeader, PICTURE_LIMIT, PICTURE_TOTAL, briefMarkdown, lintCard, cardText, type BriefProblem, type DecisionBrief, type FiledBrief, type PictureFile } from "@morndo/domain";
import { lintExamplesForFiling, lintRequestForFiling, BRIEF_TEMPLATE, TASK_TEMPLATE, parseBriefMarkdown, CARD_TEMPLATE, parseCardMarkdown } from "@morndo/protocol";
import { parseArgs } from "./cli.ts";
import { decidePromptFor } from "./prompt.ts";

export type Io = {
  fetch: typeof fetch;
  lane: () => Promise<string | null>;
  read: (path: string) => Promise<string>;
  out: (line: string) => void;
  err: (line: string) => void;
  now?: () => number;
  timeZone?: string;
};
export type Env = { MORNDO_HUB?: string | undefined; MORNDO_AGENT_TOKEN?: string | undefined; MORNDO_LANE?: string | undefined };

export const HELP = `morndo-decide: a decision brief for the principal.

  template                                print the decision blank
  template --task                         print the blank for a task only the principal can do
  lint <file|-> [--json]                  check a brief; files nothing
  card <file|-> [--json]                  check a short card (outcome, 2 to 4 options, a recommendation, a default); prints the card to post
  card --template                         print the blank card
  new <file|-> [--json] [--dry] [--again <id>]  file it and print its id. --dry only checks it
  restate <id> <file|-> [--json] [--dry]  file the next version. Answers to the old one are refused
  show <id> [--json] [--pictures <folder>]     the brief as filed, its status, and the answer once given
  list [--open] [--drafts] [--json]       your requests (the manager: --drafts adds the lanes' drafts)
  list --capabilities --json              decision protocol capabilities
  list --letter-topic <topic> --json      first filing of a post bridge decision
  forward <id> [--again <id>]              manager: send a lane's draft to the principal
  decline <id> --why "…"                  manager: turn a lane's draft down
  withdraw <id> --why "…"                 the question went away
  letter-delivery <id> -                  post bridge: record the mailbox handoff from stdin
  settle <id> [--note "…"]                you acted on the answer; it leaves the principal's list
  prompt --role manager|worker            the instruction block for a lane's prompt

For lint, card, new and restate, --json reads the file as JSON. Leave it out for Markdown.
For show and list, --json prints the result as JSON.

Environment: MORNDO_HUB (the hub's address), MORNDO_AGENT_TOKEN (from \`morndo agent-token new\`), MORNDO_LANE (this
lane's name; without it, the tmux window's name). With none of them in the environment, the settings are read from
~/.config/morndo: agent-hub (the hub's address), agent-node (this machine's name), agent-lanes.token (the token the
lanes share) and agent-manager.token (used only for the window named manager); an environment setting always wins.
Between Why now and Options compared add optional ## Numbers with who checked each number and where.
After Evidence add optional ## Examples with literal Example:, Today: and After:, or Copy: blocks.
Use Picture: file | caption | alt alone or under Today: or After: in place of a fence.
If the change has a number, give both sides a \`Figure:\`. In ## Examples, put Figure: value | note directly
below each side's closing fence or Picture: line. The note is optional. Elsewhere and inside fences, Figure: is literal.
Crop to what matters. Remove names and secrets first because the hub cannot hide them in a picture.
The caption says why it matters. The alt says what the reader learns from it.
A worker's brief is a draft until the manager forwards it.
If new or forward shows an earlier answer, use it or pass --again <id> with one of the listed ids if the question is open again.
\`[untap <id>]\` in the manager's conversation: the principal took the answer back. Do not act on it; the question is
open again. A question he writes under a decision is answered with its \`[reply …]\` line, never by settling.`;

function picturesOf(draft: unknown, path: string) {
  const { blocks, problems } = lintExamplesForFiling(draft);
  if (problems.length) throw new Refused(problems.map(problemLine).join("\n"));
  if (blocks) return readPictures({ blocks }, path);
}

function readPictures(brief: Pick<DecisionBrief<PictureFile>, "blocks">, path: string) {
  const pictures: Record<string, string> = Object.create(null);
  let total = 0;
  for (const picture of briefPictures(brief)) {
    const index = brief.blocks!.findIndex(b =>
      b === picture || (b.kind === "comparison" && (b.today === picture || b.after === picture)));
    const where = "blocks[" + index + "]";
    let bytes: Buffer;
    try {
      const root = path === "-" ? realpathSync(".") : dirname(realpathSync(path));
      const file = realpathSync(resolve(root, picture.file));
      const local = relative(root, file);
      if (local === ".." || local.startsWith(".." + sep) || !statSync(file).isFile()) throw new Error();
      const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const info = fstatSync(fd);
        if (!info.isFile()) throw new Error();
        bytes = Buffer.alloc(Math.min(info.size, PICTURE_LIMIT + 1));
        let offset = 0;
        while (offset < bytes.length) {
          const n = readSync(fd, bytes, offset, bytes.length - offset, null);
          if (!n) throw new Error();
          offset += n;
        }
      } finally { closeSync(fd); }
    } catch { throw new Refused(where + ": give a readable regular file inside the brief folder"); }
    try { pictureHeader(bytes); }
    catch (e) { throw new Refused(where + ": " + (e as Error).message); }
    total += bytes.length;
    if (total > PICTURE_TOTAL) throw new Refused(where + ": keep pictures within 8 MiB together");
    pictures[picture.file] = bytes.toString("base64");
  }
  return Object.keys(pictures).length ? pictures : undefined;
}

const ID = /^[A-Za-z0-9_-]{1,32}$/;

const REF_HINT = "use the id of an item already on the manager's list, such as ny-742, or leave out the ref line";

function badRef(draft: unknown) {
  return draft !== null && typeof draft === "object" && "ref" in draft && typeof draft.ref === "string" && !BRIEF_REF.test(draft.ref);
}

function explain(error: string, cmd: string): string {
  switch (error) {
    case "bad_ref": return cmd === "restate" ? "keep the same reference as the earlier version" : REF_HINT;
    case "not_allowed":
      if (cmd === "forward" || cmd === "decline") return `only the manager may ${cmd} a draft`;
      if (cmd === "restate" || cmd === "withdraw" || cmd === "settle") {
        return `only the lane that filed the request may ${cmd} it (the manager after forwarding)`;
      }
      return "you don't have permission to do that";
    case "unknown": return "no such request";
    case "due_past": return "the due date has passed; restate it before forwarding";
    case "no_ledger": return "this hub has no list to match references against, so leave out ref";
    case "ref_taken": return "another request already uses that reference";
    case "too_many_open": return "you have 20 open requests, so settle or withdraw one first";
    case "not_open":
      if (cmd === "forward" || cmd === "decline") return `you can only ${cmd} a draft`;
      if (cmd === "settle") return "you can only settle an open request";
      return `you can only ${cmd} an open request or a draft`;
    case "reason_needed": return "say why: --why \"…\"";
    case "too_long": return "keep the reason or note to 300 characters or fewer";
    case "bad_text": return "remove the control character from the reason or note";
    case "no_token": case "unknown_token": return "the hub doesn't know this token (MORNDO_AGENT_TOKEN)";
    case "revoked": return "this token was revoked";
    case "lane_needed": return "which lane? set MORNDO_LANE, or run in the lane's tmux window with TMUX_PANE set";
    case "rate_limited": return "too many calls; wait a moment";
    case "briefs_off": return "the hub has no decision briefs";
    default: return error;
  }
}

const problemLine = (p: BriefProblem) => `${p.level} ${p.code} (${p.where}): ${p.text}`;
// A task's show output includes the brief and its read-only request status.
function filingJson(raw: string): unknown {
  const value = JSON.parse(raw) as { id?: unknown; version?: unknown; brief?: { kind?: unknown } } | null;
  if (typeof value?.id === "string" && typeof value.version === "number" && value.brief?.kind === "task") {
    return value.brief;
  }
  return value;
}

const asText = (v: unknown) => typeof v === "string" || typeof v === "number" ? String(v) : "";

class Usage extends Error {}
class Refused extends Error { constructor(message: string) { super(message); this.name = "Refused"; } }
class Unreachable extends Error { constructor(message: string) { super(message); this.name = "Unreachable"; } }

type Answer = { kind: "option"; key: string; label: string } | { kind: "words" } | null;
type Summary = {
  picturesRemoved?: boolean;
  id: string; version: number; topic: string; headline: string; status: string;
  answer: Answer; draftedBy: string | null; asker: { kind: string; name: string }; resolution: string | null;
};

function isProblem(v: unknown): v is BriefProblem {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Record<string, unknown>;
  return (p.level === "error" || p.level === "warning") && typeof p.code === "string" && typeof p.where === "string" && typeof p.text === "string";
}

function answerText(a: Answer): string {
  if (a === null) return "no answer yet";
  if (a.kind === "words") return "in words";
  return `${a.key} · ${a.label}`;
}

// Whether this call needs no settings: it prints text or lints a file without asking the hub. Read from the same parse and
// the same command word the dispatch below uses.
export function runsOffline(argv: readonly string[]): boolean {
  const { positional, flags } = parseArgs(argv, ["task", "dry"]);
  const [cmd = "help"] = positional;
  return cmd === "help" || flags.help === true || cmd === "template" || cmd === "prompt" || cmd === "lint" || (cmd === "card" && flags.template === true);
}

export async function run(argv: readonly string[], env: Env, io: Io): Promise<number> {
  const { positional, flags } = parseArgs(argv, ["task", "dry"]);
  const [cmd = "help", ...rest] = positional;
  const text = (f: string) => (typeof flags[f] === "string" ? (flags[f] as string) : undefined);
  try {
    if (cmd === "help" || flags.help === true) { io.out(HELP); return 0; }
    if (cmd === "template") { io.out((flags.task === true ? TASK_TEMPLATE : BRIEF_TEMPLATE).replace(/\n$/, "")); return 0; }
    if (cmd === "prompt") {
      const role = text("role");
      if (role !== "manager" && role !== "worker") throw new Usage("usage: morndo-decide prompt --role manager|worker");
      io.out(decidePromptFor(role).trimEnd());
      return 0;
    }
    const checkBrief = (raw: string) => {
      const parsed = flags.json === true
        ? { draft: filingJson(raw), problems: [] as BriefProblem[] }
        : parseBriefMarkdown(raw, io.timeZone ?? "UTC");
      const invalid = badRef(parsed.draft);
      // The hub owns date-only deadlines. Only run the full local lint on a filing if the ref already prevents it.
      if (cmd !== "lint" && !invalid) {
        const errors = parsed.problems.filter(p => p.level === "error" && p.where.startsWith("blocks"));
        return { draft: parsed.draft, errors, warnings: [], brief: null };
      }
      const lint = lintRequestForFiling(parsed.draft, (io.now ?? Date.now)());
      const errors = [...parsed.problems, ...lint.problems].filter(p => p.level === "error");
      if (invalid) errors.push({ level: "error", code: "bad_ref", where: "ref", text: explain("bad_ref", cmd) });
      const warnings = errors.length ? [] : lint.problems.filter(p => p.level === "warning");
      return { draft: parsed.draft, errors, warnings, brief: lint.brief };
    };
    if (cmd === "lint") {
      const path = rest[0];
      if (!path) throw new Usage("usage: morndo-decide lint <file|-> [--json]");
      const raw = await io.read(path);
      const { brief, errors, warnings } = checkBrief(raw);
      for (const p of [...errors, ...warnings]) io.err(problemLine(p));
      if (!errors.length && brief) readPictures(brief, path);
      return errors.length ? 1 : 0;
    }
    if (cmd === "card") {
      if (flags.template === true) { io.out(CARD_TEMPLATE.replace(/\n$/, "")); return 0; }
      const path = rest[0];
      if (!path) throw new Usage("usage: morndo-decide card <file|-> [--json] | card --template");
      const raw = await io.read(path);
      const parsed = flags.json === true ? { draft: JSON.parse(raw) as unknown, problems: [] as BriefProblem[] } : parseCardMarkdown(raw);
      const lint = lintCard(parsed.draft);
      const errors = [...parsed.problems.filter(p => p.level === "error"), ...lint.problems.filter(p => p.level === "error")];
      const warnings = errors.length ? [] : lint.problems.filter(p => p.level === "warning");
      for (const p of [...errors, ...warnings]) io.err(problemLine(p));
      if (errors.length) return 1;
      for (const line of cardText(lint.card!)) io.out(line);
      return 0;
    }

    const hub = (env.MORNDO_HUB ?? "").replace(/\/+$/, "");
    const token = env.MORNDO_AGENT_TOKEN ?? "";
    if (!hub || !token) throw new Usage("set MORNDO_HUB (the hub's address) and MORNDO_AGENT_TOKEN (from `morndo agent-token new`)");
    const lane = env.MORNDO_LANE?.trim() || (await io.lane());
    const call = async (method: "GET" | "POST" | "PUT", path: string, body?: { json?: unknown; markdown?: string; pictures?: Record<string, string> }): Promise<{ status: number; data: Record<string, unknown> }> => {
      let res: Response;
      const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(lane ? { "x-morndo-lane": lane } : {}) };
      let payload: string | undefined;
      if (body?.pictures) {
        headers["content-type"] = "application/vnd.morndo.brief+json";
        const { pictures, ...brief } = body;
        payload = JSON.stringify({ brief, pictures });
      } else if (body?.markdown !== undefined) { headers["content-type"] = "text/markdown"; payload = body.markdown; }
      else if (body?.json !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body.json); }
      try { res = await io.fetch(`${hub}${path}`, { method, headers, ...(payload === undefined ? {} : { body: payload }) }); }
      catch (e) { throw new Unreachable(`can't reach the hub at ${hub}: ${(e as Error).message}`); }
      if (res.status === 415 && body?.pictures) throw new Refused("This hub cannot take pictures yet. Update it, or file the decision without them.");
      const type = res.headers.get("content-type") ?? "";
      if (type.startsWith("text/markdown")) return { status: res.status, data: { text: await res.text() } };
      let data: unknown;
      try { data = await res.json(); } catch { throw new Unreachable(`the hub at ${hub} answered ${res.status} without JSON`); }
      if (typeof data !== "object" || data === null) throw new Unreachable(`the hub answered ${res.status} in a shape this CLI doesn't know`);
      return { status: res.status, data: data as Record<string, unknown> };
    };
    const problemsOf = (data: Record<string, unknown>) => (Array.isArray(data.problems) ? data.problems.filter(isProblem) : []);
    const refused = (data: Record<string, unknown>) => {
      const problems = problemsOf(data);
      const badAgain = problems.find(p => p.where === "again" && p.code === "bad_again");
      if (badAgain) throw new Usage(badAgain.text);
      if (problems.some(p => p.where === "kind" && p.code === "unknown_section"
        && p.text === "the template has no section by that name; check its spelling")) {
        throw new Refused("This hub does not support owner tasks yet. Update it before filing.");
      }
      if (problems.length) throw new Refused(problems.map(problemLine).join("\n"));
      throw new Refused(explain(typeof data.error === "string" ? data.error : "refused", cmd));
    };
    const idOf = (s: string | undefined) => {
      if (!s || !ID.test(s)) throw new Usage(`which request? give its id, like d-12${s ? ` (got ${JSON.stringify(s)})` : ""}`);
      return s;
    };
    const load = async (path: string | undefined) => {
      if (!path) throw new Usage("which file? give a path, or - for stdin");
      const raw = await io.read(path);
      const { draft, errors } = checkBrief(raw);
      if (errors.length) throw new Refused(errors.map(problemLine).join("\n"));
      const pictures = picturesOf(draft, path);
      const body = flags.json === true ? { json: draft } : { markdown: raw };
      return pictures ? { ...body, pictures } : body;
    };
    const warn = (data: Record<string, unknown>) => {
      if (!Array.isArray(data.warnings)) return;
      for (const p of data.warnings) if (isProblem(p)) io.err(problemLine(p));
    };
    const showText = (request: Summary & { brief?: FiledBrief }) => {
      if (flags.json === true) { io.out(JSON.stringify(request, null, 2)); return; }
      const drafted = request.draftedBy ? `  drafted by ${request.draftedBy}` : "";
      io.out(`${request.id}  v${request.version}  ${request.status}${drafted}`);
      io.out(request.topic);
      io.out(request.headline);
      if (request.resolution) io.out(`  ${request.resolution}`);
      if (request.brief) { io.out(""); io.out(briefMarkdown(request.brief)); }
      if (request.picturesRemoved) io.out("picture no longer stored");
      io.out("");
      io.out(`Answer: ${answerText(request.answer)}`);
    };

    const dry = flags.dry === true ? "?dry=1" : "";
    const filingQuery = (query = "") => {
      if (flags.again === undefined) return query;
      const id = text("again");
      if (!id?.trim()) throw new Usage("give the earlier decision's id after --again");
      const params = new URLSearchParams(query);
      params.set("again", id);
      return `?${params.toString()}`;
    };
    switch (cmd) {
      case "new": {
        const query = filingQuery(dry);
        const body = await load(rest[0]);
        const { status, data } = await call("POST", "/api/agent/decisions" + query, body);
        if (status === 422 || !status.toString().startsWith("2")) refused(data);
        warn(data);
        io.out(data.dry === true ? "Would file" : asText(data.id));
        return 0;
      }
      case "restate": {
        const id = idOf(rest[0]);
        const body = await load(rest[1]);
        const { status, data } = await call("PUT", `/api/agent/decisions/${id}${dry}`, body);
        if (status === 422 || !status.toString().startsWith("2")) refused(data);
        warn(data);
        io.out(data.dry === true ? "Would restate" : `${asText(data.id)}  v${asText(data.version)}`);
        return 0;
      }
      case "show": {
        const { status, data } = await call("GET", `/api/agent/decisions/${idOf(rest[0])}`);
        if (status !== 200) refused(data);
        const request = data.request as Summary & { brief: FiledBrief };
        if (flags.pictures === true || flags.pictures === "") throw new Usage("give an existing folder after --pictures");
        const folder = text("pictures");
        if (folder) {
          if (request.picturesRemoved) throw new Refused("picture no longer stored");
          try {
            if (!statSync(folder).isDirectory()) throw new Error();
          } catch { throw new Refused("choose an existing folder for --pictures"); }
          for (const [index, picture] of briefPictures(request.brief).entries()) {
            const name = pictureName(index + 1, picture);
            const url = hub + "/api/agent/decisions/" + request.id + "/pictures/" + (index + 1);
            const headers = { authorization: "Bearer " + token, ...(lane ? { "x-morndo-lane": lane } : {}) };
            let response: Response;
            try { response = await io.fetch(url, { headers }); }
            catch { throw new Unreachable("cannot download " + name); }
            if (!response.ok || response.headers.get("x-picture-id") !== picture.id) throw new Refused("cannot read " + name);
            let bytes: Buffer;
            try { bytes = Buffer.from(await response.arrayBuffer()); }
            catch { throw new Unreachable("download interrupted for " + name); }
            try { writeFileSync(join(folder, name), bytes, { flag: "wx", mode: 0o600 }); }
            catch { throw new Refused("choose an existing folder without " + name); }
          }
        }
        showText(request);
        return 0;
      }
      case "list": {
        if (flags.capabilities === true) {
          const { status, data } = await call("GET", "/api/agent/decisions?capabilities=1");
          if (status !== 200) refused(data);
          io.out(JSON.stringify({ postBridgeDecisionVersion: data.postBridgeDecisionVersion ?? null }));
          return 0;
        }
        const topic = text("letter-topic");
        if (topic !== undefined) {
          const { status, data } = await call("GET", "/api/agent/decisions?" + new URLSearchParams({ letter_topic: topic }));
          if (status !== 200) refused(data);
          io.out(JSON.stringify(data));
          return 0;
        }
        const q = `${flags.open === true ? "open=1" : ""}${flags.open === true && flags.drafts === true ? "&" : ""}${flags.drafts === true ? "drafts=1" : ""}`;
        const { status, data } = await call("GET", `/api/agent/decisions${q ? `?${q}` : ""}`);
        if (status !== 200) refused(data);
        const requests = data.requests as Summary[];
        if (flags.json === true) { io.out(JSON.stringify(requests, null, 2)); return 0; }
        if (!requests.length) { io.out("no requests"); return 0; }
        for (const r of requests) io.out(`${r.id.padEnd(8)} v${String(r.version).padEnd(3)} ${r.status.padEnd(10)} ${r.topic}${r.draftedBy ? `  drafted by ${r.draftedBy}` : ""}`);
        return 0;
      }
      case "forward": {
        const { status, data } = await call("POST", `/api/agent/decisions/${idOf(rest[0])}/forward${filingQuery()}`);
        if (status !== 200) refused(data);
        warn(data);
        io.out(`${rest[0]} forwarded`);
        return 0;
      }
      case "decline": {
        const why = text("why");
        if (!why) throw new Usage('usage: morndo-decide decline <id> --why "…"');
        const { status, data } = await call("POST", `/api/agent/decisions/${idOf(rest[0])}/decline`, { json: { why } });
        if (status !== 200) refused(data);
        io.out(`${rest[0]} declined`);
        return 0;
      }
      case "withdraw": {
        const why = text("why");
        if (!why) throw new Usage('usage: morndo-decide withdraw <id> --why "…"');
        const { status, data } = await call("POST", `/api/agent/decisions/${idOf(rest[0])}/withdraw`, { json: { why } });
        if (status !== 200) refused(data);
        io.out(`${rest[0]} withdrawn`);
        return 0;
      }
      case "letter-delivery": {
        const id = idOf(rest[0]);
        if (rest[1] !== "-") throw new Usage("read the letter delivery record from stdin");
        const { status, data } = await call("POST", `/api/agent/decisions/${id}/letter-delivery`, { json: JSON.parse(await io.read("-")) });
        if (status !== 200) refused(data);
        io.out(JSON.stringify(data));
        return 0;
      }
      case "settle": {
        const note = text("note");
        const { status, data } = await call("POST", `/api/agent/decisions/${idOf(rest[0])}/settle`, { json: note === undefined ? {} : { note } });
        if (status !== 200) refused(data);
        io.out(`${rest[0]} settled`);
        return 0;
      }
      default:
        throw new Usage(`unknown command ${JSON.stringify(cmd)}; try morndo-decide help`);
    }
  } catch (e) {
    if (e instanceof Usage) { io.err(e.message); return 2; }
    if (e instanceof Refused) { io.err(e.message.startsWith("This hub ") || e.message.startsWith("error ") || e.message.startsWith("warning ") ? e.message : `refused: ${e.message}`); return 1; }
    if (e instanceof Unreachable) { io.err(e.message); return 3; }
    if (e instanceof SyntaxError) {
      io.err("--json reads the file as JSON; leave it out for a Markdown " + (cmd === "card" ? "card" : "brief"));
      return 2;
    }
    throw e;
  }
}
