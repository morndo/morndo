// S25, narrowed by S30: a manual rollback is refused while sessions run only when the version it returns
// to ships no session runtime. The refusal says how many would end and waits for --force. A rollback to a
// version that ships the runtime goes ahead without --force. A daemon that does not answer is said, and
// that refusal also waits for --force, only when the runtime would be retired.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DirsInstaller } from "../src/adapters/installer-dirs.ts";
import { updaterPaths } from "../src/adapters/paths.ts";
import { runUpdater } from "../src/cli.ts";
import { A, Die, FakeProbe, FakeServices, NOW, versionFixture, SCHEMAS_A } from "./helpers/apply-fakes.ts";
import { FakeFeed, wipe } from "./helpers/fakes.ts";
import { releaseFixture } from "./helpers/release-fixtures.ts";

const scratch = mkdtempSync(join(tmpdir(), "morndo-upd-"));
afterAll(() => { wipe(scratch); });

let n = 0;

async function machine(): Promise<{ home: string; services: FakeServices; run(argv: string[], env?: Record<string, string>): Promise<{ code: number; out: string; err: string }> }> {
  const home = join(scratch, `home-${(n += 1)}`);
  const paths = updaterPaths(home);
  const installer = new DirsInstaller({ releases: paths.releases });
  const a = releaseFixture({ version: A, now: NOW });
  const archive = join(scratch, `a-${n}.tar.gz`);
  writeFileSync(archive, a.archive);
  const unpacked = await installer.unpack(archive, A, { filesSha256: a.filesSha256, maxBytes: 1 << 20 });
  if (!unpacked.ok) throw new Error(unpacked.reason);
  installer.promote(A, { manifestSha256: a.manifestSha256, filesSha256: a.filesSha256, at: NOW });
  const stale = versionFixture({ version: "0.0.9", schemas: SCHEMAS_A });
  const staleArchive = join(scratch, `stale-${n}.tar.gz`);
  writeFileSync(staleArchive, stale.archive);
  const old = await installer.unpack(staleArchive, "0.0.9", { filesSha256: stale.filesSha256, maxBytes: 1 << 20 });
  if (!old.ok) throw new Error(old.reason);
  installer.promote("0.0.9", { manifestSha256: stale.manifestSha256, filesSha256: stale.filesSha256, at: NOW });
  installer.swap({ current: A, previous: "0.0.9" });
  rmSync(archive, { force: true });
  rmSync(staleArchive, { force: true });
  const services = new FakeServices({ tape: [], die: new Die(), currentOf: () => installer.layout().current });
  const probe = new FakeProbe({ tape: [], die: new Die(), currentOf: () => installer.layout().current });
  return {
    home, services,
    run: async (argv, env = {}) => {
      const out: string[] = [], err: string[] = [];
      const code = await runUpdater(argv, { HOME: home, PATH: process.env.PATH, ...env }, {
        out: s => out.push(s), err: s => err.push(s),
      }, { services, probe, feed: new FakeFeed() });
      return { code, out: out.join(""), err: err.join("") };
    },
  };
}

function listen(sessions: number, states: string[] = []): Promise<{ socket: string; close(): Promise<void> }> {
  const socket = `/tmp/m06s-${process.pid}-${(n += 1)}.sock`;
  rmSync(socket, { force: true });
  const server: Server = createServer(conn => {
    let buf = "";
    conn.on("data", chunk => {
      buf += String(chunk);
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const msg = JSON.parse(line) as { id: number; method: string };
        const result = msg.method === "session.list"
          ? { sessions: Array.from({ length: sessions }, (_, i) => ({ sessionId: `s${i}`, ...(states[i] === undefined ? {} : { state: states[i] }) })) }
          : { protocolVersion: "1.0", server: { name: "morndo-sessiond", version: "0.1.0" }, engines: ["claude"] };
        conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
        nl = buf.indexOf("\n");
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => resolve({
      socket,
      close: () => new Promise(done => { server.close(() => { rmSync(socket, { force: true }); done(); }); }),
    }));
  });
}

function plantSessiond(releases: string, version: string): void {
  const root = join(releases, version);
  const bin = join(root, "bin");
  chmodSync(root, 0o755);
  chmodSync(bin, 0o755);
  writeFileSync(join(bin, "morndo-sessiond"), "", { mode: 0o755 });
  chmodSync(bin, 0o555);
  chmodSync(root, 0o555);
}

describe("a manual rollback while sessions run (S25)", () => {
  it("refuses, names how many would end, and does not start the unit", async () => {
    const w = await machine();
    const daemon = await listen(2);
    try {
      const r = await w.run(["update", "--rollback", "--yes"], { MORNDO_SESSIOND_SOCKET: daemon.socket });
      expect(r.err).toMatch(/2 sessions/);
      expect(r.err).toMatch(/--force/);
      expect(r.code).toBe(64);
      expect(w.services.calls.some(c => c.op === "runApply")).toBe(false);
    } finally {
      await daemon.close();
    }
  });

  it("does not count an exited session as one that would end", async () => {
    const w = await machine();
    const daemon = await listen(2, ["exited", "failed"]);
    try {
      const r = await w.run(["update", "--rollback", "--yes"], { MORNDO_SESSIOND_SOCKET: daemon.socket });
      expect(r.err).not.toMatch(/would end/);
      expect(w.services.calls.some(c => c.op === "runApply" && c.version === "rollback")).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  it("goes ahead when --force is given", async () => {
    const w = await machine();
    const daemon = await listen(2);
    try {
      const r = await w.run(["update", "--rollback", "--yes", "--force"], { MORNDO_SESSIOND_SOCKET: daemon.socket });
      expect(r.err).not.toMatch(/usage/i);
      expect(w.services.calls.some(c => c.op === "runApply" && c.version === "rollback")).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  it("goes ahead without --force when the version rolled back to ships the runtime", async () => {
    const w = await machine();
    plantSessiond(updaterPaths(w.home).releases, "0.0.9");
    const daemon = await listen(2);
    try {
      const r = await w.run(["update", "--rollback", "--yes"], { MORNDO_SESSIOND_SOCKET: daemon.socket });
      expect(r.err).not.toMatch(/would end/);
      expect(r.code).not.toBe(64);
      expect(w.services.calls.some(c => c.op === "runApply" && c.version === "rollback")).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  it("says so when the daemon does not answer, and still refuses without --force", async () => {
    const w = await machine();
    const missing = `/tmp/m06s-${process.pid}-none.sock`;
    const r = await w.run(["update", "--rollback", "--yes"], { MORNDO_SESSIOND_SOCKET: missing });
    expect(r.err).toMatch(/did not answer/);
    expect(r.err).toMatch(/--force/);
    expect(r.code).toBe(64);
    expect(w.services.calls.some(c => c.op === "runApply")).toBe(false);
  });
});
