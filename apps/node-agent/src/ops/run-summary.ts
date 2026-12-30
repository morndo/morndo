import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { processStart, type SessionInfo } from "@morndo/node-ops";
import { projectPaneRun, type PaneRun } from "@morndo/protocol";
import type { Opened } from "./node-files.ts";
import type { PaneRow } from "./tmux-panes.ts";

export const RUN_SUMMARY_BYTES = 32 * 1024;
const SCAN_MS = 15_000;
const MAX_AGE_MS = 14 * 86_400_000;

type Candidate = { run: PaneRun; updated: number; sessionId: string | null; pane: string | null; mtime: number };
type FileEntry = { mtime: number; size: number; candidate: Candidate | null };
type Scan = {
  at: number;
  files: Map<string, FileEntry>;
  sessions: Map<string, Candidate[]>;
  panes: Map<string, Candidate[]>;
};
type Opener = (path: string) => Promise<Opened>;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function candidate(value: unknown, mtime: number): Candidate | null {
  if (!record(value) || value.v !== 1 || typeof value.repo !== "string" || typeof value.qa !== "boolean" ||
      !(value.report === null || (typeof value.report === "string" && !isAbsolute(value.report))) || !record(value.lane)) return null;
  const { sessionId, pane } = value.lane;
  if (sessionId != null && typeof sessionId !== "string") return null;
  if (pane != null && (typeof pane !== "string" || !/^%\d+$/.test(pane))) return null;
  if (!sessionId && !pane) return null;
  const run = projectPaneRun(value);
  if (!run) return null;
  return { run, updated: Date.parse(run.updatedAt), sessionId: sessionId || null, pane: pane ?? null, mtime };
}

async function gitMarker(path: string): Promise<string> {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > 8192) return "";
    const bytes = Buffer.alloc(st.size);
    const { bytesRead } = await fh.read(bytes, 0, bytes.length, 0);
    return bytes.subarray(0, bytesRead).toString("utf8").replace(/[\r\n]+$/, "");
  } finally { await fh.close(); }
}

async function mainCheckout(cwd: string): Promise<string | null> {
  if (!isAbsolute(cwd)) return null;
  for (let dir = await realpath(cwd); ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    const marker = await lstat(dotGit).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (marker?.isDirectory()) return dir;
    if (marker?.isFile()) {
      const gitdir = await gitMarker(dotGit);
      const prefix = "gitdir: ";
      if (!gitdir.startsWith(prefix) || gitdir.length === prefix.length) return null;
      const admin = await realpath(resolve(dir, gitdir.slice(prefix.length)));
      const common = dirname(dirname(admin));
      if (basename(common) !== ".git" || dirname(admin) !== join(common, "worktrees")) return null;
      if (resolve(admin, await gitMarker(join(admin, "commondir"))) !== common) return null;
      const backlink = await gitMarker(join(admin, "gitdir"));
      return backlink && await realpath(resolve(admin, backlink)) === dotGit ? dirname(common) : null;
    }
    if (marker || dir === dirname(dir)) return null;
  }
}

function sameFile(current: Stats, before: Stats): boolean {
  return current.dev === before.dev && current.ino === before.ino && current.size === before.size &&
    current.mtimeMs === before.mtimeMs && current.ctimeMs === before.ctimeMs;
}

// undefined leaves an unread or moving file eligible for the next scan. null is a stable, unusable summary.
async function readSummary(path: string, before: Stats, openFile: Opener): Promise<Candidate | null | undefined> {
  const file = await openFile(path);
  if (!file.ok) return undefined;
  try {
    if (file.real !== path || file.size !== before.size || file.size > RUN_SUMMARY_BYTES) return undefined;
    if (!sameFile(await file.fh.stat(), before)) return undefined;
    const bytes = Buffer.alloc(file.size);
    const { bytesRead } = await file.fh.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || !sameFile(await file.fh.stat(), before)) return undefined;
    try {
      return candidate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), before.mtimeMs);
    } catch { return null; }
  } finally { await file.fh.close(); }
}

async function scan(repo: string, previous: Scan | undefined, at: number, oldest: number, openFile: Opener): Promise<Scan> {
  const next: Scan = { at, files: new Map(), sessions: new Map(), panes: new Map() };
  const root = join(repo, ".keryx", "runs");
  if (await realpath(root).catch(() => null) !== root) return next;
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const path = join(root, dir.name, "summary.json");
    const st = await lstat(path).catch(() => null);
    if (!st?.isFile() || st.size > RUN_SUMMARY_BYTES || st.mtimeMs < oldest) continue;
    const prior = previous?.files.get(path);
    const found = prior?.mtime === st.mtimeMs && prior.size === st.size ? prior.candidate :
      await readSummary(path, st, openFile).catch(() => undefined);
    if (found === undefined) continue;
    next.files.set(path, { mtime: st.mtimeMs, size: st.size, candidate: found });
    if (!found) continue;
    const index = found.sessionId === null ? next.panes : next.sessions;
    const key = found.sessionId ?? found.pane;
    if (key === null) continue;
    const list = index.get(key);
    if (list) list.push(found);
    else index.set(key, [found]);
  }
  for (const index of [next.sessions, next.panes]) {
    for (const list of index.values()) list.sort((a, b) => b.updated - a.updated || b.mtime - a.mtime);
  }
  return next;
}

export class RunSummaries {
  #checkouts = new Map<string, { at: number; repo: string | null }>();
  #repos = new Map<string, Scan>();

  #openFile: Opener;

  constructor(openFile: Opener) { this.#openFile = openFile; }

  // Inventory serializes refreshes. One scan is shared by the main checkout and all its linked worktrees.
  async read(rows: readonly PaneRow[], sessions: ReadonlyMap<string, SessionInfo>): Promise<Map<string, PaneRun>> {
    const at = performance.now();
    const oldest = Date.now() - MAX_AGE_MS;
    const activeCwds = new Set(rows.map(row => row.cwd));
    const activeRepos = new Set<string>();
    const runs = new Map<string, PaneRun>();
    for (const row of rows) {
      if (!row.cwd) continue;
      let checkout = this.#checkouts.get(row.cwd);
      if (!checkout || at - checkout.at >= SCAN_MS) {
        checkout = { at: performance.now(), repo: await mainCheckout(row.cwd).catch(() => null) };
        this.#checkouts.set(row.cwd, checkout);
      }
      if (!checkout.repo) continue;
      const repo = checkout.repo;
      let view = this.#repos.get(repo);
      if (!view || (!activeRepos.has(repo) && at - view.at >= SCAN_MS)) {
        view = await scan(repo, view, performance.now(), oldest, this.#openFile);
        this.#repos.set(repo, view);
      }
      activeRepos.add(repo);
      const sessionId = sessions.get(row.pane)?.sessionId;
      const exact = sessionId ? view.sessions.get(sessionId)?.find(entry => entry.mtime >= oldest) : undefined;
      if (exact) {
        runs.set(row.pane, exact.run);
        continue;
      }
      const fallbacks = view.panes.get(row.pane);
      if (!fallbacks?.length || row.panePid === null) continue;
      // Use the latest possible start when the OS can only give a range.
      const start = await processStart(row.panePid).catch(() => null);
      const fallback = start && fallbacks.find(entry => entry.mtime >= oldest && entry.mtime > start.latest && entry.updated > start.latest);
      if (fallback) runs.set(row.pane, fallback.run);
    }
    for (const [cwd, checkout] of this.#checkouts) if (!activeCwds.has(cwd) && at - checkout.at >= SCAN_MS) this.#checkouts.delete(cwd);
    for (const [repo, view] of this.#repos) if (!activeRepos.has(repo) && at - view.at >= SCAN_MS) this.#repos.delete(repo);
    return runs;
  }
}
