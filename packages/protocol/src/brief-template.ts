// The decision-brief template (ADR-0023 §5.2): front matter, the fixed headings in order, labelled lines and
// GFM tables. It reads only that template, by hand. It is not a general markdown parser. A heading it doesn't know
// is left on the draft so lintBrief reports unknown_section (DB6), and the domain then lints the result. JSON
// callers skip this adapter. The blank itself is brief-template-text.ts, the guide's fence byte for byte.
import {
  BRIEF_NUMBER_COLUMNS, BRIEF_NUMBER_LIMIT, TABLE_PIPE, numberChecker,
  type BriefBlock, type BriefNumber, type BriefProblem, type BriefSide, type PictureFile,
} from "@morndo/domain";
import { BRIEF_TEMPLATE, TASK_TEMPLATE } from "./brief-template-text.ts";

export { BRIEF_TEMPLATE, TASK_TEMPLATE };

export type ParsedTemplate = { draft: Record<string, unknown>; problems: BriefProblem[] };

const ORDER = [
  "The ask",
  "Why now",
  "Numbers",
  "Options compared",
  "Why the recommendation",
  "What would change the recommendation",
  "Main risk and control",
  "What approval authorizes",
  "If no decision by the due date",
  "Decision",
  "Evidence",
  "Examples",
] as const;
const KNOWN = new Set<string>(ORDER);
const TASK_HEADINGS = ["Why only you", "Steps", "If you do nothing", "Examples"] as const;
const TASK_FRONT = new Set(["kind", "topic", "due", "minutes", "done", "blocking", "project", "task", "ref"]);

const FRONT = new Set(["topic", "due", "minutes", "recommend", "blocking", "project", "task", "ref"]);
const LABEL = /^(Alternative|Main uncertainty|Note|Assumptions|Downside case|Risk|Control|Limits|Needs fresh approval|Review point):\s*(.*)$/;
const LISTS = new Set(["Assumptions", "Limits"]);
const NO_LABELS = new Set<string>();
const ASK_LABELS = new Set(["Alternative", "Main uncertainty"]);
const WHY_LABELS = new Set(["Assumptions", "Downside case"]);
const RISK_LABELS = new Set(["Risk", "Control"]);
const AUTH_LABELS = new Set(["Limits", "Needs fresh approval", "Review point"]);
const NOTE_LABELS = new Set(["Note"]);

const problem = (code: string, where: string, text: string): BriefProblem => ({ level: "error", code, where, text });
const numbersOrder = "put Numbers between Why now and Options compared";

// A date alone is 23:59:59 in one IANA zone, as UTC milliseconds. Any other string is an absolute time
// (`Date.parse`). An unknown zone is null, and lint then says bad_due.
export function briefDue(value: string, timeZone: string): number | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!day) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
  }
  try {
    const utcGuess = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 23, 59, 59);
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(utcGuess)).flatMap(p => p.type === "literal" ? [] : [[p.type, p.value]]));
    const asUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    return utcGuess - (asUTC - utcGuess);
  } catch {
    return null;
  }
}

// GFM tables, spec §4.10 (https://github.github.com/gfm/#tables-extension-, read 2026-10-13).
// A leading or trailing pipe is optional (example 199). A delimiter cell is one or more hyphens,
// with an optional colon on either side (`:-:`, `|-|`).
function cellsOf(line: string): string[] | null {
  const t = line.trim();
  const pipes = Array.from(t.matchAll(new RegExp(TABLE_PIPE, "g")), match => match.index + match[0].length - 1);
  if (!pipes.length) return null;
  const cells: string[] = [];
  let start = 0;
  for (const pipe of pipes) {
    if (pipe > 0) cells.push(t.slice(start, pipe).trim());
    start = pipe + 1;
  }
  if (start < t.length) cells.push(t.slice(start).trim());
  return cells;
}

function isRule(line: string): boolean {
  const cells = cellsOf(line);
  return cells !== null && cells.length > 0 && cells.every(c => /^:?-+:?$/.test(c));
}

// A labelled line, then its continuation (wrapped prose joined with a space; a list stays items). The prose before
// the first label is the section's own text.
function splitLabels(body: string, allowed: ReadonlySet<string>): { prose: string; labels: Map<string, string>; lists: Map<string, string[]> } {
  const labels = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const prose: string[] = [];
  let current: string | null = null;
  let mode: "prose" | "label" | "list" = "prose";
  for (const line of body.split("\n")) {
    const m = LABEL.exec(line.trim());
    if (m && allowed.has(m[1] ?? "")) {
      current = m[1] ?? "";
      const rest = (m[2] ?? "").trim();
      if (LISTS.has(current)) {
        lists.set(current, rest ? [rest] : []);
        mode = "list";
      } else {
        labels.set(current, rest);
        mode = "label";
      }
      continue;
    }
    if (mode === "list" && current) {
      const item = /^[-*]\s+(.*)$/.exec(line.trim());
      if (item) { lists.get(current)?.push((item[1] ?? "").trim()); continue; }
      if (!line.trim()) continue;
      // A wrapped list item is indented (GFM). It stays on the item. A new paragraph ends the list.
      if (/^\s+\S/.test(line)) {
        const items = lists.get(current);
        const last = items?.length ? items.length - 1 : -1;
        if (items && last >= 0) items[last] = `${items[last]} ${line.trim()}`.trim();
        continue;
      }
      mode = "prose";
      current = null;
    }
    if (mode === "label" && current && line.trim()) {
      labels.set(current, `${labels.get(current) ?? ""} ${line.trim()}`.trim());
      continue;
    }
    if (mode === "label" && !line.trim()) { mode = "prose"; current = null; continue; }
    prose.push(line);
  }
  return { prose: prose.join("\n").trim(), labels, lists };
}

function parseTable(body: string): { headers: string[]; rows: { factor: string; cells: string[] }[]; rest: string } | null {
  const lines = body.split("\n");
  const start = lines.findIndex(l => cellsOf(l) !== null);
  if (start === -1) return null;
  const header = cellsOf(lines[start] ?? "");
  const rule = lines[start + 1] ?? "";
  if (!header || !isRule(rule)) return null;
  const rows: { factor: string; cells: string[] }[] = [];
  let i = start + 2;
  for (; i < lines.length; i++) {
    const c = cellsOf(lines[i] ?? "");
    if (!c) break;
    const [factor, ...cells] = c;
    rows.push({ factor: factor ?? "", cells });
  }
  const rest = [...lines.slice(0, start), ...lines.slice(i)].join("\n");
  return { headers: header.slice(1), rows, rest };
}

function numbersOf(body: string, problems: BriefProblem[]): BriefNumber[] | undefined {
  function fail(where: string, text: string) {
    problems.push(problem("bad_numbers_table", `Numbers ${where}`, text));
    return undefined;
  }
  const [header = "", rule = "", ...rows] = body.trim().split("\n");
  const columns = cellsOf(header);
  if (columns?.length !== BRIEF_NUMBER_COLUMNS.length || BRIEF_NUMBER_COLUMNS.some((name, i) => columns[i] !== name)) {
    return fail("header", "use the columns Number, Value, Checked by and Where in that order");
  }
  if (!isRule(rule) || cellsOf(rule)?.length !== BRIEF_NUMBER_COLUMNS.length) {
    return fail("delimiter", "write four delimiter cells under the header");
  }
  if (!rows.length) return fail("row 1", "write at least one number or omit Numbers");
  if (rows.length > BRIEF_NUMBER_LIMIT) return fail(`row ${BRIEF_NUMBER_LIMIT + 1}`, `keep at most ${BRIEF_NUMBER_LIMIT} rows`);
  const numbers: BriefNumber[] = [];
  for (const [i, line] of rows.entries()) {
    const row = `row ${i + 1}`;
    const cells = cellsOf(line);
    if (cells?.length !== BRIEF_NUMBER_COLUMNS.length) return fail(row, "write four cells");
    const [label, value, checker, where] = cells;
    if (!label || !value) return fail(row, `fill in the ${label ? "Value" : "Number"} cell`);
    const checkedBy = numberChecker(checker!);
    if (checkedBy !== null && !where) return fail(row, "fill in Where when someone checked the number");
    numbers.push({ label, value, checkedBy, where: checkedBy === null ? null : where! });
  }
  return numbers;
}

function decisionOptions(body: string): { key: string; label: string }[] {
  const out: { key: string; label: string }[] = [];
  for (const line of body.split("\n")) {
    const m = /^[-*]\s+\[([^\]]*)\]\s*(.*)$/.exec(line.trim());
    if (m) out.push({ key: (m[1] ?? "").trim(), label: (m[2] ?? "").trim() });
  }
  return out;
}

function evidenceOf(body: string, problems: BriefProblem[]): { label: string; url: string }[] {
  const out: { label: string; url: string }[] = [];
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    const m = /^[-*]\s+\[([^\]]*)\]\(([^)]*)\)\s*$/.exec(line.trim());
    if (m) out.push({ label: (m[1] ?? "").trim(), url: (m[2] ?? "").trim() });
    else problems.push(problem("bad_evidence", "evidence", `an evidence line is "- [label](https://…)", not ${JSON.stringify(line.trim())}`));
  }
  return out;
}

function frontMatter(text: string, draft: Record<string, unknown>, problems: BriefProblem[], timeZone: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") {
    problems.push(problem("missing_section", "front matter", "the brief starts with a --- block of topic, due, minutes and recommend"));
    return text;
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i]?.trim() === "---") { end = i; break; }
  if (end === -1) {
    problems.push(problem("missing_section", "front matter", "the --- block is not closed"));
    return text;
  }
  const front = lines.slice(1, end);
  const task = front.some(line => /^kind:\s*task$/.test(line.trim()));
  const seen = new Set<string>();
  for (const line of front) {
    if (!line.trim()) continue;
    const m = /^([A-Za-z][A-Za-z0-9]*):\s*(.*)$/.exec(line.trim());
    if (!m) {
      problems.push(problem("unknown_section", "front matter", `a front-matter line is "key: value"; ${JSON.stringify(line.trim())} is not`));
      continue;
    }
    const key = m[1] ?? "";
    const value = (m[2] ?? "").trim();
    if (task) {
      if (!TASK_FRONT.has(key)) {
        problems.push(problem("unknown_section", key, "remove it from the task front matter. Use morndo-decide template --task"));
        continue;
      }
      if (seen.has(key)) problems.push(problem("unknown_section", key, "write this task field once"));
      seen.add(key);
    }
    if (!FRONT.has(key)) { draft[key] = value; continue; }   // lint names the unknown key
    if (key === "due") {
      const t = briefDue(value, timeZone);
      draft.due = t ?? value;
    } else if (key === "minutes") {
      draft.minutes = /^-?\d+$/.test(value) ? Number(value) : value;
    } else if (key === "blocking") {
      draft.blocking = value === "true" ? true : value === "false" ? false : value;
    } else if (value) {
      draft[key] = value;
    }
  }
  return lines.slice(end + 1).join("\n");
}

const figurePlacement = "put Figure: immediately below the words or picture of each Today: and After: side";

// Markdown in the guide's template → the draft lintBrief checks. Problems here are the ones the draft cannot say
// (a heading out of order, a column whose label isn't the option's). An unknown heading is a key on the draft.
export function parseBriefMarkdown(text: string, timeZone = "UTC"): ParsedTemplate {
  const draft: Record<string, unknown> = {};
  const problems: BriefProblem[] = [];
  const body = frontMatter(text, draft, problems, timeZone);
  const lines = body.split("\n");
  type Section = { level: number; title: string; body: string };
  const sections: Section[] = [];
  let current: Section | null = null;
  const loose: string[] = [];
  for (const line of lines) {
    // Examples is last. Its own reader handles every following line, even a heading inside a fence.
    if (current?.level === 2 && current.title === "Examples") {
      current.body += line + "\n";
      continue;
    }
    if (/^Figure:/.test(line)) {
      problems.push(problem("bad_block", "blocks", figurePlacement));
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      if (current) sections.push(current);
      current = { level: (h[1] ?? "").length, title: (h[2] ?? "").trim(), body: "" };
      continue;
    }
    if (current) current.body += `${line}\n`;
    else if (line.trim()) loose.push(line);
  }
  if (current) sections.push(current);
  if (loose.length) draft.preamble = loose.join("\n");
  if (draft.kind === "task") {
    const titles = sections.filter(s => s.level === 1);
    if (titles.length !== 1 || sections[0]?.level !== 1) {
      problems.push(problem("missing_section", "headline", "start with one # headline that says what to do"));
    } else {
      draft.headline = titles[0]!.title;
      if (titles[0]!.body.trim()) problems.push(problem("unknown_section", "headline", "put the text below its task heading"));
    }
    let last = -1;
    for (const section of sections.filter(s => s.level !== 1)) {
      const index = TASK_HEADINGS.findIndex(title => title === section.title);
      if (section.level !== 2 || index < 0 || index <= last) {
        problems.push(problem("unknown_section", section.title, "use the task template's ## headings once and in order"));
        continue;
      }
      last = index;
      const body = section.body.trim();
      switch (section.title) {
        case "Why only you": draft.whyOnlyYou = body; break;
        case "If you do nothing": draft.ifNoAnswer = body; break;
        case "Steps": {
          const steps: string[] = [];
          for (const line of body.split("\n").filter(line => line.trim())) {
            const step = /^ {0,3}\d{1,9}\.\s+(.+)$/.exec(line);
            if (step) steps.push(step[1]!.trim());
            else problems.push(problem("bad_steps", "Steps", "write a numbered list, one step per line, like 1. Call the shop"));
          }
          draft.steps = steps;
          break;
        }
        case "Examples":
          if (!body) problems.push(problem("empty_section", "Examples", "add an example or remove this heading"));
          else draft.blocks = examplesOf(section.body, problems);
          break;
      }
    }
    return { draft, problems };
  }

  const h1 = sections.filter(s => s.level === 1);
  if (h1.length === 1) draft.headline = h1[0]?.title ?? "";
  else if (h1.length === 0) problems.push(problem("missing_section", "headline", "the brief needs one heading: \"# <Verb> option <KEY>: …\""));
  else {
    draft.headline = h1[0]?.title ?? "";
    problems.push(problem("unknown_section", "headline", "the brief has one headline, the single # heading"));
  }

  const h2 = sections.filter(s => s.level !== 1);
  let last = -1;
  let sawNumbers = false;
  for (const s of h2) {
    if (s.level !== 2 || !KNOWN.has(s.title)) {
      draft[s.title || "(blank heading)"] = s.body.trim();
      continue;
    }
    const at = ORDER.indexOf(s.title as (typeof ORDER)[number]);
    if (s.title === "Numbers") {
      if (sawNumbers || last !== at - 1) {
        problems.push(problem("unknown_section", "Numbers", sawNumbers ? "write Numbers only once" : numbersOrder));
        sawNumbers = true;
        continue;
      }
      sawNumbers = true;
    }
    if (at <= last) {
      problems.push(problem("unknown_section", s.title, `"${s.title}" is out of order; keep the template's headings in their order`));
    }
    last = at;
    fill(draft, s.title, s.body, problems);
  }
  checkColumns(draft, problems);
  return { draft, problems };
}

function labelsFor(title: string): ReadonlySet<string> {
  if (title === "The ask") return ASK_LABELS;
  if (title === "Why the recommendation") return WHY_LABELS;
  if (title === "Main risk and control") return RISK_LABELS;
  if (title === "What approval authorizes") return AUTH_LABELS;
  return NO_LABELS;
}

// Consume exactly one physical line for each label and delimiter. Interior lines
// never pass through the prose reader, which trims and folds continuations.
function examplesOf(raw: string, problems: BriefProblem[]) {
  const lines = raw.split("\n");
  const blocks: BriefBlock<PictureFile>[] = [];
  let at = 0;
  let error = false;
  function fail(text: string, index = blocks.length) {
    problems.push(problem("bad_block", "blocks[" + index + "]", text));
    error = true;
  }
  function skipBlank() {
    while (at < lines.length && !lines[at]!.trim()) at++;
  }
  function misplaced() { return /^Figure:/.test(lines[at] ?? ""); }
  function fenceOf(line: string) {
    return /^ {0,3}(`{3,})[ \t]*$/.exec(line)?.[1];
  }
  function fieldsOf(line: string) {
    return line.split(/(?<!\\)\|/).map(s => s.trim().replaceAll("\\|", "|"));
  }
  function picture(line: string): PictureFile {
    const fields = fieldsOf(line);
    if (fields.length !== 3) fail("write Picture: file | caption | alt");
    const [file = "", caption = "", alt = ""] = fields;
    return { kind: "picture", file, caption, alt };
  }
  function side(label: string): BriefSide<PictureFile> {
    skipBlank();
    const line = /^Picture:[ \t]*(.*)$/.exec(lines[at] ?? "");
    let part: BriefSide<PictureFile>;
    if (line) { at++; part = picture(line[1]!); }
    else part = { kind: "text", text: words(label) };
    const figure = /^Figure:[ \t]*(.*)$/.exec(lines[at] ?? "");
    if (figure && !error) {
      at++;
      const fields = fieldsOf(figure[1]!);
      if (fields.length > 2) fail("write Figure: value | note and escape a literal bar as \\|");
      const [value = "", note] = fields;
      part.figure = note === undefined ? { value } : { value, note };
    }
    return part;
  }
  function words(label: string): string {
    skipBlank();
    if (misplaced()) { fail(figurePlacement); return ""; }
    const fence = fenceOf(lines[at++] ?? "");
    if (!fence) {
      fail(label + " needs a fence of at least three backticks on its own line");
      return "";
    }
    const from = at;
    while (at < lines.length && fenceOf(lines[at]!) !== fence) at++;
    if (at === lines.length) {
      fail("close " + label + " with the same number of backticks");
      return "";
    }
    return lines.slice(from, at++).join("\n");
  }
  skipBlank();
  while (at < lines.length) {
    if (/^##\s+Numbers\s*$/.test(lines[at]!)) {
      problems.push(problem("unknown_section", "Numbers", numbersOrder));
      return undefined;
    }
    if (misplaced()) { fail(figurePlacement); break; }
    const label = /^(Example|Copy|Picture|Today|After):[ \t]*(.*)$/.exec(lines[at++]!);
    if (!label || label[1] === "After") {
      const previous = blocks.at(-1);
      if (label && previous?.kind === "comparison") fail("this pair already has an After side", blocks.length - 1);
      else fail(label ? "After needs Today first" : "start with Example:, Copy:, Picture: or Today: followed by After:");
      break;
    }
    let title = label[2]!.trim();
    if (label[1] === "Picture") {
      blocks.push(picture(title));
    } else if (label[1] === "Today") {
      const today = side("Today");
      if (error) break;
      skipBlank();
      if (misplaced()) { fail(figurePlacement); break; }
      const after = /^After:[ \t]*(.*)$/.exec(lines[at++] ?? "");
      if (!after) { fail("Today needs one After side immediately after it"); break; }
      if (title && after[1]!.trim()) { fail("give the pair only one title"); break; }
      title ||= after[1]!.trim();
      const next = side("After");
      if (error) break;
      blocks.push({ kind: "comparison", ...(title ? { title } : {}),
        today, after: next });
    } else {
      const text = words(label[1]!);
      if (error) break;
      blocks.push({ kind: label[1] === "Copy" ? "copy" : "example", ...(title ? { title } : {}), text });
    }
    skipBlank();
  }
  return error ? undefined : blocks;
}

function fill(draft: Record<string, unknown>, title: string, raw: string, problems: BriefProblem[]): void {
  if (title === "Numbers") {
    const numbers = numbersOf(raw, problems);
    if (numbers) draft.numbers = numbers;
    return;
  }
  if (title === "Options compared") {
    const table = parseTable(raw);
    const labels = splitLabels(table ? table.rest : raw, NOTE_LABELS);
    const note = labels.labels.get("Note");
    draft.comparison = {
      ...(table ? { rows: table.rows.map(r => ({ factor: r.factor, cells: r.cells })) } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(table ? { __headers: table.headers } : {}),
    };
    return;
  }
  if (title === "Decision") {
    draft.options = decisionOptions(raw);
    return;
  }
  if (title === "Examples") {
    const blocks = examplesOf(raw, problems);
    if (blocks) draft.blocks = blocks;
    return;
  }
  if (title === "Evidence") {
    draft.evidence = evidenceOf(raw, problems);
    return;
  }
  const { prose, labels, lists } = splitLabels(raw, labelsFor(title));
  if (title === "The ask") {
    draft.ask = {
      ...(prose ? { text: prose } : {}),
      ...(labels.has("Alternative") ? { alternative: labels.get("Alternative") } : {}),
      ...(labels.has("Main uncertainty") ? { uncertainty: labels.get("Main uncertainty") } : {}),
    };
    return;
  }
  if (title === "Why now") { if (prose) draft.whyNow = prose; return; }
  if (title === "What would change the recommendation") { if (prose) draft.changeIf = prose; return; }
  if (title === "If no decision by the due date") { if (prose) draft.ifNoAnswer = prose; return; }
  if (title === "Why the recommendation") {
    draft.why = {
      ...(prose ? { text: prose } : {}),
      ...(lists.has("Assumptions") ? { assumptions: lists.get("Assumptions") } : {}),
      ...(labels.has("Downside case") ? { downside: labels.get("Downside case") } : {}),
    };
    return;
  }
  if (title === "Main risk and control") {
    draft.risk = {
      ...(labels.has("Risk") ? { risk: labels.get("Risk") } : {}),
      ...(labels.has("Control") ? { control: labels.get("Control") } : {}),
    };
    return;
  }
  if (title === "What approval authorizes") {
    draft.authorizes = {
      ...(lists.has("Limits") ? { limits: lists.get("Limits") } : {}),
      ...(labels.has("Needs fresh approval") ? { freshApproval: labels.get("Needs fresh approval") } : {}),
      ...(labels.has("Review point") ? { reviewPoint: labels.get("Review point") } : {}),
    };
  }
}

// The table's columns are the Decision list: same keys, same labels, same order (DB4). Lint sees cell counts; the
// headings are only in the markdown, so the mismatch is named here and the header list is not part of the draft.
function checkColumns(draft: Record<string, unknown>, problems: BriefProblem[]): void {
  const comparison = draft.comparison;
  if (!comparison || typeof comparison !== "object") return;
  const box = comparison as Record<string, unknown>;
  const headers = box.__headers;
  delete box.__headers;
  if (!Array.isArray(headers)) return;
  const options = Array.isArray(draft.options) ? draft.options : [];
  const parsed = headers.map(h => {
    const m = /^([A-Za-z0-9_-]{1,16})\s*·\s*(.+)$/.exec(String(h).trim());
    return m ? { key: m[1] ?? "", label: (m[2] ?? "").trim() } : null;
  });
  const opts = options.map(o => (o && typeof o === "object" ? o as { key?: unknown; label?: unknown } : {}));
  const same = parsed.length === opts.length && parsed.every((h, i) => {
    const o = opts[i];
    return h !== null && typeof o?.key === "string" && typeof o.label === "string"
      && h.key.toLowerCase() === o.key.toLowerCase() && h.label === o.label;
  });
  if (!same) {
    const got = headers.map(h => String(h)).join(", ") || "none";
    problems.push(problem("table_columns", "comparison", `the table's columns are ${got}; they must be the Decision list, in its order, each "KEY · label"`));
  }
}
