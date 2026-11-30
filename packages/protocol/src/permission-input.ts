// How a permission's input is shown, shared by the hub's board and the lane's approval card. The tool's main field
// is laid out for it, every other field follows as `name: value`, and a field that loosens a safeguard is the first
// line. Characters a screen would not show are written as \u{…}; line breaks stay.

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const block = (label: string, body: string) => `${label}\n${body}`;

// A field that loosens a safeguard, by its name (dangerouslyDisableSandbox; one that bypasses, disables or skips a
// check), set to anything but off.
const LOOSENS = /^dangerous|unsafe|insecure|bypass|disable|skip|no[-_]?verify/i;
const loosens = (name: string, value: unknown) => LOOSENS.test(name) && value !== false && value !== null && value !== "" && value !== 0;
const field = (name: string, value: unknown) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value) ?? String(value)}`;

// Control, format and default-ignorable characters, written out. A line break and a tab stay, so the layout's lines
// remain lines. Unicode line and paragraph separators are written out with the rest.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

/** Characters a screen would not show, as `\u{HEX}`, with line breaks and tabs kept. */
export const writeUnseen = (s: string) => s.replace(UNSEEN, ch => (ch === "\n" || ch === "\t" ? ch : `\\u{${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`));

/**
 * What a permission will run, and the line that names it: the tool's main field laid out for it, then every other
 * field of the input as `name: value`, a field that loosens a safeguard first of all. `description` is the action's
 * own, so a Bash input's equal `description` is not repeated.
 */
export function shownInput(toolName: string, input: unknown, description: string | null = null): { lines: string; headline: string } {
  const main = mainInput(toolName, input);
  if (!isRecord(input)) return { lines: main.lines, headline: main.headline };
  const rest = Object.entries(input).filter(([name, value]) => !main.shown.has(name) && !(toolName === "Bash" && name === "description" && value === description));
  const first = rest.filter(([name, value]) => loosens(name, value)).map(([name, value]) => field(name, value));
  const after = main.shown.size === 0 ? [] : rest.filter(([name, value]) => !loosens(name, value)).map(([name, value]) => field(name, value));
  return { lines: [...first, main.lines, ...after].join("\n"), headline: main.headline };
}

function mainInput(toolName: string, input: unknown): { lines: string; headline: string; shown: Set<string> } {
  const inp = isRecord(input) ? input : null;
  const path = inp ? str(inp.file_path) : null;
  if (toolName === "Bash" && inp && str(inp.command) !== null) {
    const command = str(inp.command) ?? "";
    return { lines: command, headline: command.split("\n")[0] ?? "", shown: new Set(["command"]) };
  }
  if (toolName === "Write" && inp && path !== null && str(inp.content) !== null) {
    const content = str(inp.content) ?? "";
    return { lines: `File: ${path}\n${block("Content:", content.length > 0 ? content : "(empty)")}`, headline: path, shown: new Set(["file_path", "content"]) };
  }
  if (toolName === "Edit" && inp && path !== null && str(inp.old_string) !== null && str(inp.new_string) !== null && (inp.replace_all === undefined || typeof inp.replace_all === "boolean")) {
    const every = inp.replace_all === true ? " (every occurrence)" : "";
    return {
      lines: `File: ${path}\n${block(`Replace${every}:`, str(inp.old_string) ?? "")}\n${block("With:", str(inp.new_string) ?? "")}`, headline: path,
      shown: new Set(["file_path", "old_string", "new_string", "replace_all"]),
    };
  }
  const plainEdit = (e: unknown) => isRecord(e) && str(e.old_string) !== null && str(e.new_string) !== null
    && (e.replace_all === undefined || typeof e.replace_all === "boolean") && Object.keys(e).every(k => k === "old_string" || k === "new_string" || k === "replace_all");
  if (toolName === "MultiEdit" && inp && path !== null && Array.isArray(inp.edits) && inp.edits.every(plainEdit)) {
    const edits = inp.edits as Record<string, unknown>[];
    const parts = edits.map((e, i) => {
      const every = e.replace_all === true ? " (every occurrence)" : "";
      return `${block(`Edit ${i + 1} of ${edits.length}, replace${every}:`, str(e.old_string) ?? "")}\n${block("With:", str(e.new_string) ?? "")}`;
    });
    return { lines: [`File: ${path}`, ...parts].join("\n"), headline: path, shown: new Set(["file_path", "edits"]) };
  }
  if (toolName === "NotebookEdit" && inp && str(inp.notebook_path) !== null && str(inp.new_source) !== null) {
    const notebook = str(inp.notebook_path) ?? "";
    const head = [`Notebook: ${notebook}`, ...(str(inp.cell_id) !== null ? [`Cell: ${str(inp.cell_id)}`] : []), ...(str(inp.edit_mode) !== null ? [`Mode: ${str(inp.edit_mode)}`] : [])];
    const shown = new Set(["notebook_path", "new_source", ...(str(inp.cell_id) !== null ? ["cell_id"] : []), ...(str(inp.edit_mode) !== null ? ["edit_mode"] : [])]);
    return { lines: [...head, block("Source:", str(inp.new_source) ?? "")].join("\n"), headline: notebook, shown };
  }
  const json = input === undefined ? "(no input)" : JSON.stringify(input) ?? "(no input)";
  return { lines: json, headline: json, shown: new Set() };
}
