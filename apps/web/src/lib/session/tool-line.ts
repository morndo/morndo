// What a tool row says, in the words the lane shows: the act and its target, never the raw tool name.
// A path is relative to the lane's folder. A tool this table does not know keeps its name.
import { plain } from "./plain.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

export function lanePath(path: string, cwd: string | null): string {
  const file = path.replaceAll("\\", "/");
  const root = (cwd ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
  if (root.length > 0 && (file === root || file.startsWith(`${root}/`))) {
    const rest = file.slice(root.length + 1);
    return rest.length > 0 ? rest : file;
  }
  return file;
}

function lineCounts(before: string, after: string): { added: number; removed: number } {
  const bag = new Map<string, number>();
  for (const line of before.split("\n")) bag.set(line, (bag.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of after.split("\n")) {
    const n = bag.get(line) ?? 0;
    if (n > 0) bag.set(line, n - 1);
    else added += 1;
  }
  let removed = 0;
  for (const n of bag.values()) removed += n;
  return { added, removed };
}

function field(input: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = text(input[key]);
    if (value) return value;
  }
  return null;
}

function pageOf(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/$/, "");
}

function edited(input: Record<string, unknown>, cwd: string | null): string | null {
  const path = field(input, ["file_path", "path", "notebook_path"]);
  const edits = Array.isArray(input.edits) ? input.edits.filter(isRecord) : [input];
  let added = 0;
  let removed = 0;
  let counted = false;
  for (const edit of edits) {
    if (typeof edit.old_string === "string" && typeof edit.new_string === "string") {
      const delta = lineCounts(edit.old_string, edit.new_string);
      added += delta.added;
      removed += delta.removed;
      counted = true;
    }
  }
  const where = path ? lanePath(path, cwd) : null;
  if (!where && !counted) return null;
  const stat = counted ? ` +${added} \u2212${removed}` : "";
  return `Edited${where ? ` ${where}` : ""}${stat}`;
}

export function toolLine(name: string, input: unknown, cwd: string | null): string {
  const fields = isRecord(input) ? input : null;
  if (!fields) return name;
  const file = () => {
    const value = field(fields, ["file_path", "path"]);
    return value ? lanePath(value, cwd) : null;
  };
  switch (name) {
    case "Bash":
    case "Shell": {
      const command = field(fields, ["command"]);
      return command ? `Ran ${plain(command)}` : name;
    }
    case "Read": {
      const path = file();
      return path ? `Read ${path}` : name;
    }
    case "Write": {
      const path = file();
      return path ? `Wrote ${path}` : name;
    }
    case "Edit":
    case "StrReplace":
    case "MultiEdit":
    case "NotebookEdit":
      return edited(fields, cwd) ?? name;
    case "Grep": {
      const pattern = field(fields, ["pattern", "query"]);
      return pattern ? `Searched for \u201C${plain(pattern)}\u201D` : name;
    }
    case "Glob": {
      const pattern = field(fields, ["pattern", "glob"]);
      return pattern ? `Found files matching ${plain(pattern)}` : name;
    }
    case "WebFetch": {
      const url = field(fields, ["url"]);
      return url ? `Read ${pageOf(plain(url))}` : name;
    }
    case "AskUserQuestion": {
      const questions = Array.isArray(fields.questions) ? fields.questions.length : 0;
      if (questions < 1) return name;
      return questions === 1 ? "Asked 1 question" : `Asked ${questions} questions`;
    }
    case "TodoWrite": {
      const todos = Array.isArray(fields.todos) ? fields.todos.filter(isRecord) : [];
      if (todos.length === 0) return name;
      const done = todos.filter(todo => todo.status === "completed" || todo.status === "done").length;
      return `Updated the to-do list, ${done} of ${todos.length} done`;
    }
    case "ExitPlanMode":
      return "Proposed a plan";
    default:
      return name;
  }
}

/** One quiet line. Both times are the event envelopes; a snapshot row has neither. */
export function thoughtLine(start: string | null | undefined, end: string | null | undefined): string {
  if (!start || !end) return "Thought";
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return "Thought";
  return `Thought for ${Math.round(ms / 1000)} s`;
}
