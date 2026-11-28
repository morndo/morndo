// The versioned-directories installer (design §4.6 Installer, §5, §6.1 steps 4–6): one directory per Version
// under the releases directory, a .staging-<version>/ while a Version is unpacked and checked, and rename(2)
// — atomic — to promote. It never throws for a bad archive: the staging tree goes and the reason comes back
// (RL1 file_list: every file against the signed list, nothing extra, no path outside). Digests come from the
// SSH-signature verifier, node:crypto's one door (§4.7); this adapter adds no crypto of its own.
import { execFile } from "node:child_process";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, symlinkSync, writeFileSync, type Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseVersion, type UpdateService } from "@morndo/domain";
import { FileListSchema } from "@morndo/protocol";
import type { Installer, Layout, TreeFinding } from "../application/ports.ts";
import { extractTar, TarRefused, type TarEntry } from "./tar-read.ts";
import { SshSigVerifier } from "./verifier-sshsig.ts";

// What the self-test runs: the staged launcher, no shell, and PATH the only thing it inherits.
export type Run = (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string }>;

// A native executable is a regular file that can be run and does not start with a shell shebang. Launchers are scripts.
function nativeExecutable(path: string): boolean {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(path); } catch { return false; }
  if (!st.isFile() || (st.mode & 0o111) === 0) return false;
  const head = readFileSync(path).subarray(0, 2);
  return !(head.length >= 2 && head[0] === 0x23 && head[1] === 0x21);
}

function pointsAtReleases(resolved: string, releases: string): boolean {
  if (resolved.split(sep).includes("morndo-releases")) return true;
  const rel = relative(releases, resolved);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// A link we may re-point: it dangles, or it points into this releases directory or another morndo-releases folder.
function repointLink(link: string, releases: string): boolean {
  let raw = "";
  try { raw = readlinkSync(link); } catch { return true; }
  if (raw.split(/[/\\]/).includes("morndo-releases")) return true;
  try { return pointsAtReleases(realpathSync(link), releases); } catch { return true; }
}

const execFileRun: Run = (cmd, args, timeoutMs) =>
  new Promise(resolve => {
    execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs, env: { PATH: process.env.PATH ?? "" } }, (error, stdout) => {
      // a non-zero exit is a number; a spawn failure (ENOENT, ETIMEDOUT) is not, and reads as 127
      resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 127, stdout: stdout ?? "" });
    });
  });

// The same time the signed documents write (scripts/release/json.ts): UTC, a Z, no fraction.
const isoUtc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export class DirsInstaller implements Installer {
  private readonly releases: string;
  private readonly binDir: string | null;
  private readonly run: Run;
  private readonly hashes = new SshSigVerifier();

  /** `binDir` is where the launcher links live (~/.local/bin): a swap links every bin/ name of the Version it makes
   *  current there, through `current`. Without it nothing is linked (a checkout's, a test's installer). */
  constructor(o: { releases: string; binDir?: string; run?: Run }) {
    this.releases = o.releases;
    this.binDir = o.binDir ?? null;
    this.run = o.run ?? execFileRun;
  }

  private staging(version: string): string { return join(this.releases, `.staging-${version}`); }

  layout(): Layout {
    // ours only: a link whose target is a plain sibling name that parses as a Version (§5). Anything else —
    // ../elsewhere, a name that is not a Version, a missing link — is not this updater's install.
    const read = (name: "current" | "previous" | "good"): string | null => {
      let target: string;
      try { target = readlinkSync(join(this.releases, name)); } catch { return null; }
      if (target === "" || target === "." || target === ".." || target.includes("/")) return null;
      return parseVersion(target) === null ? null : target;
    };
    const current = read("current");
    return { method: current !== null ? "updater" : "checkout", current, previous: read("previous"), good: read("good") };
  }

  shippedKeySet(): Uint8Array | null {
    try { return readFileSync(join(this.releases, "current", "trust", "keys.json")); } catch { return null; }
  }

  sweep(): void {
    let entries: Dirent[];
    try { entries = readdirSync(this.releases, { withFileTypes: true }); }
    catch (error) {
      // a machine with nothing installed yet has no releases directory: nothing to sweep, never a failure
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(".staging-")) continue;
      this.removeTree(join(this.releases, entry.name));
    }
  }

  has(version: string): boolean {
    try { return lstatSync(join(this.releases, version)).isDirectory(); } catch { return false; }
  }

  async unpack(archive: string, version: string, o: { filesSha256: string; maxBytes: number }):
    Promise<{ ok: true } | { ok: false; reason: string }> {
    if (parseVersion(version) === null) return { ok: false, reason: `${version}: not a Version` };
    const staging = this.staging(version);
    this.removeTree(staging);               // a leftover from a killed run, if the sweep did not get it
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    let entries: TarEntry[];
    try {
      entries = await extractTar(archive, staging, { maxBytes: o.maxBytes });
    } catch (error) {
      this.removeTree(staging);
      // Only the archive's fault is a refusal (RL1 file_list). An I/O error is thrown on, so the check records a
      // failure to try again later (exit 75), not a verdict on the release.
      if (error instanceof TarRefused) return { ok: false, reason: error.reason };
      throw error;
    }
    const fault = this.checkAgainstList(staging, entries, o.filesSha256);
    if (fault !== null) { this.removeTree(staging); return { ok: false, reason: fault }; }
    return { ok: true };
  }

  // RL1 file_list: the staging tree against files.json, and files.json against the signed digest. The content
  // is hashed as scripts/release/files.ts lists it — file bytes, link target text, the empty string for a
  // directory — and the modes may only be the pipeline's own kinds (files 0444 or 0555; links and directories
  // 0555, an executable file's 0555 being the only executable mode there is).
  private checkAgainstList(staging: string, entries: readonly TarEntry[], filesSha256: string): string | null {
    const filesEntry = entries.find(e => e.path === "files.json");
    if (filesEntry === undefined || filesEntry.type !== "file") return "files.json: not a file in the archive";
    const listBytes = readFileSync(join(staging, "files.json"));
    if (this.hashes.sha256(listBytes) !== filesSha256) return "files.json: file list digest mismatch";
    let list: { path: string; mode: string; sha256: string }[];
    try { list = FileListSchema.parse(JSON.parse(listBytes.toString("utf8"))); }
    catch { return "files.json: not the wire's shape"; }

    const byPath = new Map(entries.map(e => [e.path, e]));
    const listed = new Set(list.map(e => e.path));
    for (const entry of list) {
      const onDisk = byPath.get(entry.path);
      if (onDisk === undefined) return `${entry.path}: in the file list, not in the archive`;
      if (onDisk.type === "file") {
        if (entry.mode !== "0444" && entry.mode !== "0555") return `${entry.path}: mode ${entry.mode} is not 0444 or 0555`;
        if (this.hashes.sha256(readFileSync(join(staging, entry.path))) !== entry.sha256) return `${entry.path}: content digest mismatch`;
      } else if (onDisk.type === "symlink") {
        if (entry.mode !== "0555") return `${entry.path}: mode ${entry.mode} is not 0555`;
        if (this.hashes.sha256(Buffer.from(readlinkSync(join(staging, entry.path)))) !== entry.sha256) return `${entry.path}: content digest mismatch`;
      } else if (this.hashes.sha256(new Uint8Array(0)) !== entry.sha256) {
        return `${entry.path}: a directory listed with a digest`;
      }
    }
    for (const entry of entries) {
      if (entry.path === "files.json" || listed.has(entry.path)) continue;
      // a directory that only carries listed paths is the tree's own shape; anything else was never signed
      const parent = entry.type === "dir" && list.some(l => l.path.startsWith(`${entry.path}/`));
      if (!parent) return `${entry.path}: not in the file list`;
    }
    // the modes come from the list, never the archive: files now, directories at promotion
    for (const entry of list) {
      if (byPath.get(entry.path)!.type === "file") chmodSync(join(staging, entry.path), parseInt(entry.mode, 8));
    }
    return null;
  }

  async selftest(version: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const bin = join(this.staging(version), "bin");
    const names = ["morndo"];
    let listed: string[] = [];
    try { listed = readdirSync(bin); } catch { listed = []; }
    for (const name of listed) {
      if (name !== "morndo" && nativeExecutable(join(bin, name))) names.push(name);
    }
    for (const name of names) {
      const done = await this.run(join(bin, name), ["--version"], 20_000);
      if (done.code !== 0) return { ok: false, reason: `bin/${name} --version exited ${done.code}` };
      // The launcher prints the Version alone. A native binary prints its name and then the Version
      // (`morndo-keeper 0.1.0`), so the Version is that line's last word. A build stamp (`+<commit>`,
      // service-kit's buildLabel) is not part of the Version (SemVer 2.0.0 §10).
      const printed = done.stdout.trim();
      const word = name === "morndo" ? printed : (printed.split(/\s+/).findLast(part => part !== "") ?? "");
      const stamp = word.startsWith(`${version}+`) ? word.slice(version.length + 1) : null;
      const ours = word === version || (stamp !== null && /^[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*$/.test(stamp));
      if (!ours) return { ok: false, reason: `bin/${name} --version printed ${JSON.stringify(printed)}, not ${version}` };
    }
    return { ok: true };
  }

  shipsSessionRuntime(version: string): boolean {
    return existsSync(join(this.releases, version, "bin", "morndo-sessiond"))
      || existsSync(join(this.staging(version), "bin", "morndo-sessiond"));
  }

  shipsService(version: string, service: UpdateService): boolean | null {
    const released = join(this.releases, version);
    const staged = this.staging(version);
    const root = existsSync(released) ? released : existsSync(staged) ? staged : null;
    if (root === null) return null;
    if (service === "sessions") return existsSync(join(root, "bin", "morndo-sessiond"));
    // A tree with no units directory is not a full release (a test fixture). Hub, fleet and node cannot be
    // told apart from one, so the caller treats them as shipped. A real release always has the directory.
    const units = join(root, "units");
    if (!existsSync(units)) return null;
    return existsSync(join(units, `morndo-${service}.service`));
  }

  binLinks(): { name: string; problem: "missing" | "elsewhere" }[] {
    if (this.binDir === null) return [];
    const current = this.layout().current;
    if (current === null) return [];
    let names: string[];
    try { names = readdirSync(join(this.releases, current, "bin")); } catch { return []; }
    const out: { name: string; problem: "missing" | "elsewhere" }[] = [];
    for (const name of names) {
      const link = join(this.binDir, name);
      const wanted = relative(this.binDir, join(this.releases, "current", "bin", name));
      let st: ReturnType<typeof lstatSync> | null = null;
      try { st = lstatSync(link); } catch { st = null; }
      if (st === null || !st.isSymbolicLink()) {
        out.push({ name, problem: st === null ? "missing" : "elsewhere" });
        continue;
      }
      let raw = "";
      try { raw = readlinkSync(link); } catch { out.push({ name, problem: "missing" }); continue; }
      if (raw === wanted) continue;
      let resolved: string | null = null;
      try { resolved = realpathSync(link); } catch { resolved = null; }
      if (resolved === null) { out.push({ name, problem: "missing" }); continue; }
      if (!pointsAtReleases(resolved, this.releases)) out.push({ name, problem: "elsewhere" });
    }
    return out;
  }

  promote(version: string, record: { manifestSha256: string; filesSha256: string; at: number }): void {
    const staging = this.staging(version);
    const target = join(this.releases, version);
    if (existsSync(target)) throw new Error(`${version}: already installed`);   // promotion renames, never overwrites
    writeFileSync(join(staging, "install.json"), `${JSON.stringify({
      method: "updater",
      installedAt: isoUtc(record.at),
      manifestSha256: record.manifestSha256,
      filesSha256: record.filesSha256,
    }, null, 2)}\n`);
    chmodSync(join(staging, "install.json"), 0o444);
    // read-only from here (§5): every directory 0555, deepest first
    for (const dir of dirsDeepestFirst(staging)) chmodSync(dir, 0o555);
    renameSync(staging, target);
    this.syncDir();   // the rename is not the directory's until the directory itself is on disk
  }

  // The releases directory is not its contents' until it is synced itself — what survives a power loss is what
  // reached the disk, not what the cache holds.
  private syncDir(): void {
    const fd = openSync(this.releases, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  // One atomic relink (§6.2 step 6): a new link beside the old under a dotted temp name, rename(2) over the old
  // one — a reader resolves the name before or after, never without it — and the directory synced. A leftover
  // temp from a killed run goes first; a directory squatting on the name is an error, not something to remove.
  private relink(name: "current" | "previous" | "good", target: string): void {
    const temp = join(this.releases, `.${name}.new`);
    rmSync(temp, { force: true });
    symlinkSync(target, temp);
    renameSync(temp, join(this.releases, name));
    this.syncDir();
  }

  // §6.2 step 6. `previous` goes first, so a crash between the two renames leaves both links on the old Version:
  // the machine runs what it ran, and recovery (§6.6) reads the same layout it would have read before the swap.
  swap(pair: { current: string; previous: string | null }): void {
    if (pair.previous === null) rmSync(join(this.releases, "previous"), { force: true });
    else this.relink("previous", pair.previous);
    this.relink("current", pair.current);
    this.linkBins(pair.current);
  }

  linkLaunchers(version: string): void {
    this.linkBins(version);
  }

  // Every name in the new Version's bin/ has its link in the link folder, through `current`, so a name a later Version
  // adds is reachable after the update that brings it. A missing name gets a link. A link that points into a releases
  // folder, or that points nowhere, is pointed back. A person's own symlink, and a file that is not a link, stay.
  // The swap itself is already done, so a name that cannot be linked never undoes it.
  private linkBins(version: string): void {
    if (this.binDir === null) return;
    let names: string[];
    try { names = readdirSync(join(this.releases, version, "bin")); } catch { return; }
    try { mkdirSync(this.binDir, { recursive: true }); } catch { return; }
    for (const name of names) {
      const link = join(this.binDir, name);
      const target = relative(this.binDir, join(this.releases, "current", "bin", name));
      try {
        let st: ReturnType<typeof lstatSync> | null = null;
        try { st = lstatSync(link); } catch { st = null; }
        if (st !== null && !st.isSymbolicLink()) continue;
        if (st !== null && readlinkSync(link) === target) continue;
        if (st !== null && !repointLink(link, this.releases)) continue;
        rmSync(link, { force: true });
        symlinkSync(target, link);
      } catch { /* the swap stands; the doctor's reading of the links is where a failure shows */ }
    }
  }

  // Versions a running keeper was started from (S7): a keeper's executable lies in <releases>/<version>/bin. Linux reads
  // /proc/<pid>/exe; where there is no /proc nothing is found, and prune is as it was.
  private keepersRunFrom(): Set<string> {
    const found = new Set<string>();
    let root: string;
    try { root = realpathSync(this.releases); } catch { return found; }
    let pids: string[];
    try { pids = readdirSync("/proc").filter(n => /^\d+$/.test(n)); } catch { return found; }
    for (const pid of pids) {
      let exe: string;
      try { exe = readlinkSync(`/proc/${pid}/exe`); } catch { continue; }
      const rel = relative(root, exe);
      const parts = rel.split(sep);
      if (rel.startsWith("..") || parts.length !== 3 || parts[1] !== "bin" || parts[2] !== "morndo-keeper") continue;
      found.add(parts[0]!);
    }
    return found;
  }

  // §6.5 step 2, the rollback's own order: `current` first, then `previous`, so a crash between the two renames
  // leaves both links on the pre-update Version — the known-good one — and the pair goes back as it was recorded,
  // not as the update's swap had left it.
  swapBack(pair: { current: string; previous: string | null }): void {
    this.relink("current", pair.current);
    if (pair.previous === null) rmSync(join(this.releases, "previous"), { force: true });
    else this.relink("previous", pair.previous);
  }

  setGood(version: string): void {
    this.relink("good", version);
  }

  // §6.2 step 10: every installed <version>/ not named goes, except the ones the links still point at — current
  // runs it, previous and good are the rollback and the recovery floor (§5). Not a Version's name, not ours.
  prune(keep: readonly string[]): void {
    const links = this.layout();
    const held = new Set([links.current, links.previous, links.good, ...this.keepersRunFrom()]);
    let entries: Dirent[];
    try { entries = readdirSync(this.releases, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;   // nothing installed: nothing to prune
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (parseVersion(entry.name) === null) continue;
      if (held.has(entry.name) || keep.includes(entry.name)) continue;
      this.removeTree(join(this.releases, entry.name));
    }
  }

  discard(version: string): void { this.removeTree(this.staging(version)); }

  // A Version a link still points at (§5: current runs it, previous and good are kept for rollback and recovery)
  // is never removed. Anything else — a leftover whose record never made it — is made writable and goes.
  removeVersion(version: string): void {
    const links = this.layout();
    for (const name of ["current", "previous", "good"] as const) {
      if (links[name] === version) {
        throw new Error(`${version}: ${name} points at it; a Version in use is never removed`);
      }
    }
    this.removeTree(join(this.releases, version));
  }

  async verifyTree(version: string, filesSha256: string | null): Promise<TreeFinding[]> {
    return await this.verifyTreeAt(join(this.releases, version), filesSha256);
  }

  /** The SHA-256 of a tree's files.json as it reads now, or null when it cannot be read: the digest `morndo install`
   *  pins between verifying the tree and copying it. */
  listDigestAt(dir: string): string | null {
    try { return this.hashes.sha256(readFileSync(join(dir, "files.json"))); } catch { return null; }
  }

  /** A listed file's bytes from a tree whose files.json must still hash to `filesSha256`, only if they hash to the
   *  list's own entry for it: what a caller parses is exactly what was checked, however the tree changes meanwhile. */
  readListed(dir: string, filesSha256: string, path: string): Buffer {
    const listBytes = readFileSync(join(dir, "files.json"));
    if (this.hashes.sha256(listBytes) !== filesSha256) throw new Error("files.json: list digest mismatch (the tree changed after it was verified)");
    const entry = FileListSchema.parse(JSON.parse(listBytes.toString("utf8"))).find(e => e.path === path);
    if (entry === undefined) throw new Error(`${path}: not in the file list`);
    const bytes = readFileSync(join(dir, path));
    if (this.hashes.sha256(bytes) !== entry.sha256) throw new Error(`${path}: changed since the tree was verified`);
    return bytes;
  }

  /** The same verification against any tree directory, by path: `morndo install`'s door to it (§10.3), which
   *  checks the unpacked archive it runs from — a tree no link points at yet. */
  async verifyTreeAt(dir: string, filesSha256: string | null): Promise<TreeFinding[]> {
    const findings: TreeFinding[] = [];
    let listBytes: Buffer;
    try { listBytes = readFileSync(join(dir, "files.json")); } catch { return [{ path: "files.json", problem: "unreadable" }]; }
    if (filesSha256 !== null && this.hashes.sha256(listBytes) !== filesSha256) {
      // the list on disk is not the signed one, so nothing it says can be judged — this, exactly, is the finding
      return [{ path: "files.json", problem: "list_digest" }];
    }
    let list: { path: string; mode: string; sha256: string }[];
    try { list = FileListSchema.parse(JSON.parse(listBytes.toString("utf8"))); }
    catch { return [{ path: "files.json", problem: "unreadable" }]; }
    for (const entry of list) {
      const full = join(dir, entry.path);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { findings.push({ path: entry.path, problem: "missing" }); continue; }
      if (st.isDirectory()) {
        if (entry.sha256 !== this.hashes.sha256(new Uint8Array(0))) findings.push({ path: entry.path, problem: "changed" });
        else if ((st.mode & 0o777) !== 0o555) findings.push({ path: entry.path, problem: "mode" });
      } else if (st.isSymbolicLink()) {
        // a symlink carries no mode of its own here (lstat always says 0777), so the list's 0555 has nothing to check
        let target: string;
        try { target = readlinkSync(full); } catch { findings.push({ path: entry.path, problem: "unreadable" }); continue; }
        if (this.hashes.sha256(Buffer.from(target)) !== entry.sha256) findings.push({ path: entry.path, problem: "changed" });
      } else {
        let digest: string;
        try { digest = await this.hashes.sha256File(full); } catch { findings.push({ path: entry.path, problem: "unreadable" }); continue; }
        if (digest !== entry.sha256) findings.push({ path: entry.path, problem: "changed" });
        else if ((st.mode & 0o777) !== parseInt(entry.mode, 8)) findings.push({ path: entry.path, problem: "mode" });
      }
    }
    // extra: anything in the tree the list does not name — files.json and install.json aside, and directories
    // that only carry listed paths (morndo doctor reports exactly these)
    const listed = new Set(list.map(e => e.path));
    const walk = (rel: string): void => {
      let dirents: Dirent[];
      try { dirents = readdirSync(join(dir, rel), { withFileTypes: true }); }
      catch { findings.push({ path: rel, problem: "unreadable" }); return; }
      for (const dirent of dirents) {
        const path = rel === "" ? dirent.name : `${rel}/${dirent.name}`;
        if (listed.has(path) || path === "files.json" || path === "install.json") continue;
        if (dirent.isDirectory()) {
          if (list.some(l => l.path.startsWith(`${path}/`))) { walk(path); continue; }
        }
        findings.push({ path, problem: "extra" });
      }
    };
    walk("");
    findings.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return findings;
  }

  /** §10.3's first install: the tree `morndo install` runs from, already verified against its own files.json
   *  (verifyTreeAt), copied into the releases directory read-only — the same layout promote leaves: files at
   *  the modes the list names, directories 0555, install.json beside them. A leftover directory of the same
   *  name (a first install that died before its links) is made writable and replaced; the manifest's digest is
   *  unknown on this path — install.sh verified the Manifest, and this records only what it can check itself.
   *  The tree is user-writable and was verified by an earlier call, so nothing is trusted from that call: the list
   *  must still be the one `filesSha256` names, and every file and link is hashed from the very bytes written. */
  installTree(o: { tree: string; version: string; at: number; filesSha256: string }): void {
    if (parseVersion(o.version) === null) throw new Error(`${o.version}: not a Version`);
    const listBytes = readFileSync(join(o.tree, "files.json"));
    if (this.hashes.sha256(listBytes) !== o.filesSha256) throw new Error("files.json: list digest mismatch (the tree changed after it was verified)");
    const list = FileListSchema.parse(JSON.parse(listBytes.toString("utf8")));
    const target = join(this.releases, o.version);
    if (existsSync(target)) this.removeTree(target);       // nothing links at it on a first install
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const entry of list) {
      const from = join(o.tree, entry.path);
      const to = join(target, entry.path);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(from); } catch { this.removeTree(target); throw new Error(`${entry.path}: not in the tree`); }
      if (st.isDirectory()) mkdirSync(to, { recursive: true, mode: 0o755 });
      else if (st.isSymbolicLink()) {
        const link = readlinkSync(from);
        if (this.hashes.sha256(Buffer.from(link)) !== entry.sha256) { this.removeTree(target); throw new Error(`${entry.path}: changed since the tree was verified`); }
        mkdirSync(dirname(to), { recursive: true, mode: 0o755 });
        symlinkSync(link, to);
      } else {
        // read once, hash what was read, write those bytes, then the list's mode: the modes come from the list,
        // never the tree this ran from
        const bytes = readFileSync(from);
        if (this.hashes.sha256(bytes) !== entry.sha256) { this.removeTree(target); throw new Error(`${entry.path}: changed since the tree was verified`); }
        mkdirSync(dirname(to), { recursive: true, mode: 0o755 });
        writeFileSync(to, bytes);
        chmodSync(to, parseInt(entry.mode, 8));
      }
    }
    // files.json is not an entry of its own list (scripts/release/files.ts), so the loop above never copied it; promote
    // keeps it with the staged tree, and verifyTree (morndo doctor) reads it from the installed Version.
    writeFileSync(join(target, "files.json"), listBytes);
    chmodSync(join(target, "files.json"), 0o444);
    writeFileSync(join(target, "install.json"), `${JSON.stringify({
      method: "updater",
      installedAt: isoUtc(o.at),
      manifestSha256: null,
      filesSha256: this.hashes.sha256(listBytes),
    }, null, 2)}\n`);
    chmodSync(join(target, "install.json"), 0o444);
    // read-only from here (§5): every directory 0555, deepest first, then the whole rename onto the disk
    for (const dir of dirsDeepestFirst(target)) chmodSync(dir, 0o555);
    this.syncDir();
  }

  installRecord(version: string): { manifestSha256: string | null } | null {
    try {
      const doc: unknown = JSON.parse(readFileSync(join(this.releases, version, "install.json"), "utf8"));
      if (typeof doc !== "object" || doc === null || !("manifestSha256" in doc)) return null;
      const sha = doc.manifestSha256;
      return sha === null || typeof sha === "string" ? { manifestSha256: sha } : null;
    } catch { return null; }
  }

  freeBytes(): number {
    // A machine with nothing installed yet has no releases directory (a checkout, a fresh first check): the file
    // system that would hold it is the nearest one up the tree that exists — the root always does.
    let dir = this.releases;
    for (;;) {
      try {
        const stats = statfsSync(dir);
        return Number(stats.bavail) * Number(stats.bsize);   // blocks an unprivileged user may fill × block size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const parent = dirname(dir);
        if (parent === dir) throw error;
        dir = parent;
      }
    }
  }

  // Adds the owner's write bit through a tree, so a read-only Version (files 0444, directories 0555) can be
  // removed: deleting a file needs write on its directory, not on the file. Symlinks are skipped — chmod
  // follows a link, and removing one needs its parent's permission only.
  private makeWritable(root: string): void {
    let dirents: Dirent[];
    try { dirents = readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const dirent of dirents) {
      const full = join(root, dirent.name);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isDirectory()) {
        this.makeWritable(full);
        chmodSync(full, st.mode | 0o200);
      } else if (st.isFile()) {
        chmodSync(full, st.mode | 0o200);
      }
    }
    try { chmodSync(root, lstatSync(root).mode | 0o200); } catch { /* already gone */ }
  }

  private removeTree(path: string): void {
    this.makeWritable(path);
    rmSync(path, { recursive: true, force: true });
  }
}

// Every directory under root, deepest first: pre-order reversed, so a parent always follows its children.
function dirsDeepestFirst(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    out.push(dir);
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      if (dirent.isDirectory()) walk(join(dir, dirent.name));
    }
  };
  walk(root);
  return out.reverse();
}
