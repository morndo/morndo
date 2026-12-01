import type { ModuleId } from "@morndo/cockpit-api";
import { owner } from "../application/cockpit-views/actors.ts";
import { isModule, type WorkModel } from "../application/work-model.ts";

const USAGE = `usage: morndo topics add <name> [--module dev|gtm] [--icon <icon>] [--intro <text>]
       morndo topics rename <id> <name> [--icon <icon>] [--intro <text>]
       morndo topics list [--module dev|gtm]`;

type Args =
  | { kind: "help" }
  | { kind: "invalid"; detail: string }
  | { kind: "add"; input: Record<string, unknown> }
  | { kind: "rename"; id: string; input: Record<string, unknown> }
  | { kind: "list"; module?: ModuleId };

export function parseTopicsArgs(argv: readonly string[]): Args {
  if (argv.includes("--help") || argv.includes("-h")) return { kind: "help" };
  const [cmd, ...args] = argv;
  const allowed = cmd === "add" ? ["module", "icon", "intro"] : cmd === "rename" ? ["icon", "intro"] : ["module"];
  const flags: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i]!;
    if (!value.startsWith("-")) { words.push(value); continue; }
    const key = value.slice(2);
    if (!value.startsWith("--") || !allowed.includes(key) || key in flags) return { kind: "invalid", detail: "Unknown or repeated topic option." };
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) return { kind: "invalid", detail: `${value} needs a value.` };
    flags[key] = next;
    i += 1;
  }
  const [first, second] = words;
  const module = flags.module;
  if (module !== undefined && !isModule(module)) return { kind: "invalid", detail: "Choose module dev or gtm." };
  if (cmd === "add" && first !== undefined && words.length === 1) return { kind: cmd, input: { ...flags, name: first } };
  if (cmd === "rename" && first !== undefined && second !== undefined && words.length === 2) {
    return { kind: cmd, id: first, input: { ...flags, name: second } };
  }
  if (cmd === "list" && words.length === 0) return { kind: cmd, ...(module === undefined ? {} : { module }) };
  return { kind: "invalid", detail: "Choose add, rename or list with its arguments." };
}

export function printTopicsUsage(args: Extract<Args, { kind: "help" | "invalid" }>): number {
  if (args.kind === "help") { process.stdout.write(`${USAGE}\n`); return 0; }
  process.stderr.write(`morndo topics: ${args.detail}\n${USAGE}\n`);
  return 2;
}

export function runTopics(args: Exclude<Args, { kind: "help" | "invalid" }>, work: WorkModel, ownerName: string): number {
  if (args.kind === "list") {
    const topics = work.list(args.module);
    process.stdout.write(topics.length === 0 ? "No topics.\n" : topics.map(topic => `${topic.id}  ${topic.module}  ${topic.name}\n`).join(""));
    return 0;
  }
  const actor = owner(ownerName);
  const result = args.kind === "add" ? work.open(args.input, actor) : work.rename(args.id, args.input, actor);
  if (!result.ok) {
    process.stderr.write(`morndo topics: ${result.detail}\n`);
    return result.status === 400 ? 2 : 1;
  }
  process.stdout.write(`${result.id}\n`);
  return 0;
}
