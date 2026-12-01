// The journal of removed people (ADR-0049, RL10's rule for a person): `morndo people remove` appends the removal here,
// beside morndo.db, before it writes it, and every start applies what the file holds (application/revocations.ts). A
// database restored from an older copy (an update's rollback, or a confirmed restore) then does not make a removed
// person "invited" again, and their old link and code pair nothing. One JSON line per removal, fsynced before the call
// returns, so a crash between the journal and the database leaves a removal the next start finishes.
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { BadLine } from "@morndo/service-kit";

export type RemovalEntry = { kind: "person"; id: string; at: number };

const asEntry = (v: unknown): RemovalEntry | string => {
  if (typeof v !== "object" || v === null) return "not an object";
  const e = v as Record<string, unknown>;
  if (e.kind !== "person") return "its kind is not person";
  if (typeof e.id !== "string" || e.id.length === 0 || typeof e.at !== "number") return "it has no id or at";
  return { kind: "person", id: e.id, at: e.at };
};

export class RemovalJournal {
  readonly #path: string;
  constructor(path: string) { this.#path = path; }

  append(entry: RemovalEntry): void {
    const made = !existsSync(this.#path);
    const fd = openSync(this.#path, "a+", 0o600);
    try {
      // A torn last line (a crash cut an earlier append short) must not be glued to this one: start a new line.
      const size = fstatSync(fd).size;
      let prefix = "";
      if (size > 0) {
        const tail = Buffer.alloc(1);
        readSync(fd, tail, 0, 1, size - 1);
        if (tail[0] !== 0x0a) prefix = "\n";
      }
      const line = Buffer.from(`${prefix}${JSON.stringify(entry)}\n`, "utf8");
      for (let at = 0; at < line.length;) at += writeSync(fd, line, at);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (made) {
      chmodSync(this.#path, 0o600);
      const dir = openSync(dirname(this.#path), "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
  }

  // Every whole line, in order, and the lines that are not (skipped and reported, never thrown: a start that refused on
  // one would lose every removal the rest holds). An absent file holds nothing.
  read(): { entries: RemovalEntry[]; bad: BadLine[] } {
    let text: string;
    try { text = readFileSync(this.#path, "utf8"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], bad: [] };
      throw e;
    }
    const entries: RemovalEntry[] = [];
    const bad: BadLine[] = [];
    text.split("\n").slice(0, -1).forEach((line, i) => {
      if (line.length === 0) return;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch (e) { bad.push({ line: i + 1, why: (e as Error).message }); return; }
      const entry = asEntry(parsed);
      if (typeof entry === "string") bad.push({ line: i + 1, why: entry });
      else entries.push(entry);
    });
    return { entries, bad };
  }
}
