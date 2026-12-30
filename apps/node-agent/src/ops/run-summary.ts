import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { processStart, type SessionInfo } from "@morndo/node-ops";
import {
  classifyCheckResult, cleanRunLine, fitsChange, latestPaneChecks, MAX_CHANGES, parseBody,
  parseRunSource, projectParsedPaneRun, pullUrl, PullNumber, runTimestamp, type Change, type PaneRun,
} from "@morndo/protocol";
import type { Opened } from "./node-files.ts";
import type { PaneRow } from "./tmux-panes.ts";

export const RUN_SUMMARY_BYTES = 32 * 1024;
const SCAN_MS = 15_000;
const MAX_AGE_MS = 14 * 86_400_000;

type ChangeFields = Omit<Change, "workerId">;
type Candidate = { run: PaneRun; change: ChangeFields | null; updated: number; sessionId: string | null; pane: string | null; mtime: number };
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

function changeOf(
  repoName: string, qa: boolean, pull: unknown, title: unknown, raw: PaneRun,
): ChangeFields | null {
  if (!record(pull) || (title != null && typeof title !== "string")) return null;
  const number = parseBody(PullNumber, pull.number);
  const openedAt = parseBody(runTimestamp, pull.at);
  if (number === null || openedAt === null) return null;
  const repo = cleanRunLine(repoName);
  const slug = cleanRunLine(raw.slug);
  if (!repo || !slug) return null;
  const results = latestPaneChecks(raw.checks).map(check => classifyCheckResult(check.result));
  const tests = results.includes("failed") ? "failed" : results.includes("passed") ? "passed" : null;
  const review = raw.review;
  return {
    repo, slug, title: typeof title === "string" ? cleanRunLine(title) || null : null, number,
    url: pullUrl(pull.url, number), openedAt, updatedAt: raw.updatedAt, tests,
    review: review && { p0: review.p0, p1: review.p1, p2: review.p2, rounds: review.rounds },
    qa, finished: raw.finished && { at: raw.finished.at, text: cleanRunLine(raw.finished.text) },
    waiting: raw.waiting,
  };
}

function boundedChange(fields: ChangeFields, workerId: string | null): Change | null {
  const change = { ...fields, workerId };
  if (fitsChange(change)) return change;
  // Keep the repository identity, pull metadata and counts. Use the same code-point clipping as the lane summary.
  for (let limit = 80; limit >= 1; limit = Math.floor(limit / 2)) {
    const shorter = {
      ...change,
      slug: Array.from(change.slug).slice(0, limit).join(""),
      title: change.title && Array.from(change.title).slice(0, limit).join(""),
      finished: change.finished && { ...change.finished, text: Array.from(change.finished.text).slice(0, limit).join("") },
    };
    if (fitsChange(shorter)) return shorter;
  }
  return null;
}

function candidate(value: unknown, mtime: number): Candidate | null {
  if (!record(value) || value.v !== 1 || typeof value.repo !== "string" || typeof value.qa !== "boolean" ||
      !(value.report === null || (typeof value.report === "string" && !isAbsolute(value.report))) ||
      (value.lane != null && !record(value.lane))) return null;
  const { sessionId, pane } = value.lane ?? {};
  if (sessionId != null && typeof sessionId !== "string") return null;
  if (pane != null && (typeof pane !== "string" || !/^%\d+$/.test(pane))) return null;
  const raw = parseRunSource(value);
  if (!raw) return null;
  const change = changeOf(value.repo, value.qa, value.pull, value.title, raw);
  if (!sessionId && !pane && !change) return null;
  const run = projectParsedPaneRun(raw);
  if (!run) return null;
  return { run, change, updated: Date.parse(run.updatedAt), sessionId: sessionId || null, pane: pane ?? null, mtime };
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
  async read(
    rows: readonly PaneRow[], sessions: ReadonlyMap<string, SessionInfo>, workers: ReadonlyMap<string, string>,
  ): Promise<{ runs: Map<string, PaneRun>; changes: Change[] }> {
    const at = performance.now();
    const oldest = Date.now() - MAX_AGE_MS;
    const activeCwds = new Set(rows.map(row => row.cwd));
    const activeRepos = new Set<string>();
    const runs = new Map<string, PaneRun>();
    const sessionWorkers = new Map<string, string>();
    const matchedPanes = new Map<Candidate, string>();
    for (const row of rows) {
      const workerId = workers.get(row.pane);
      const sessionId = sessions.get(row.pane)?.sessionId;
      if (workerId && sessionId) sessionWorkers.set(sessionId, workerId);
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
      if (!workerId) continue;
      const exact = sessionId ? view.sessions.get(sessionId)?.find(entry => entry.mtime >= oldest) : undefined;
      if (exact) runs.set(row.pane, exact.run);
      const fallbacks = view.panes.get(row.pane);
      if (!fallbacks?.length || row.panePid === null) continue;
      if (exact && !fallbacks.some(entry => entry.change)) continue;
      // Use the latest possible start when the OS can only give a range.
      const start = await processStart(row.panePid).catch(() => null);
      if (!start) continue;
      for (const entry of fallbacks) {
        if (entry.mtime < oldest || entry.mtime <= start.latest || entry.updated <= start.latest) continue;
        if (!runs.has(row.pane)) runs.set(row.pane, entry.run);
        if (entry.change) matchedPanes.set(entry, workerId);
      }
    }
    for (const [cwd, checkout] of this.#checkouts) if (!activeCwds.has(cwd) && at - checkout.at >= SCAN_MS) this.#checkouts.delete(cwd);
    for (const [repo, view] of this.#repos) if (!activeRepos.has(repo) && at - view.at >= SCAN_MS) this.#repos.delete(repo);
    const recent: { entry: Candidate; fields: ChangeFields }[] = [];
    for (const repo of activeRepos) {
      const view = this.#repos.get(repo);
      if (!view) continue;
      for (const { candidate } of view.files.values()) {
        if (candidate?.change && candidate.mtime >= oldest) recent.push({ entry: candidate, fields: candidate.change });
      }
    }
    recent.sort((a, b) => b.entry.updated - a.entry.updated || b.entry.mtime - a.entry.mtime ||
      a.fields.repo.localeCompare(b.fields.repo) || a.fields.number - b.fields.number || a.fields.slug.localeCompare(b.fields.slug));
    const changes: Change[] = [];
    for (const { entry, fields } of recent) {
      // An exact session keeps its identity when its pane changes checkouts.
      const workerId = entry.sessionId === null ? matchedPanes.get(entry) : sessionWorkers.get(entry.sessionId);
      const change = boundedChange(fields, workerId ?? null);
      if (change) changes.push(change);
      if (changes.length === MAX_CHANGES) break;
    }
    return { runs, changes };
  }
}
