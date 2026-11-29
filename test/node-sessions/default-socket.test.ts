// The agent finds the daemon at its default socket. Nothing here sets MORNDO_SESSIOND_SOCKET.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionSocketPath } from "../../apps/node-agent/src/sessions/daemon.ts";
import { sessionsBin } from "./bin.ts";

const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the default session socket", () => {
  it("is where the agent looks when MORNDO_SESSIOND_SOCKET is unset", async () => {
    const runtime = mkdtempSync(join("/tmp", "mn-"));
    chmodSync(runtime, 0o700);
    dirs.push(runtime);
    const data = mkdtempSync(join("/tmp", "mn-"));
    chmodSync(data, 0o700);
    dirs.push(data);
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_RUNTIME_DIR: runtime, HOME: data };
    delete env.MORNDO_SESSIOND_SOCKET;
    const expected = sessionSocketPath(env);
    const bin = sessionsBin();
    const child = spawn(join(bin, "morndo-sessiond"), [
      "--data-dir", data, "--keeper-bin", join(bin, "morndo-keeper"),
    ], { detached: true, stdio: ["ignore", "pipe", "pipe"], env });
    children.push(child);
    let out = "";
    const ready = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`morndo-sessiond did not become ready\n${out.slice(-500)}`)), 30_000);
      child.on("exit", code => { clearTimeout(timer); reject(new Error(`morndo-sessiond exited ${code ?? "unknown"}\n${out.slice(-500)}`)); });
      child.stdout?.on("data", (b: Buffer) => {
        out += b.toString("utf8");
        const line = out.split("\n").find(row => row.includes('"ready":true'));
        if (!line) return;
        clearTimeout(timer);
        const msg = JSON.parse(line) as { socket?: string };
        resolve(msg.socket ?? "");
      });
    });
    expect(ready).toBe(expected);
    await new Promise<void>((resolve, reject) => {
      const sock = createConnection(expected);
      const timer = setTimeout(() => { sock.destroy(); reject(new Error("the default socket did not accept a connection")); }, 5_000);
      sock.on("connect", () => {
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1.3.0", client: { name: "probe", version: "test" } } })}\n`);
      });
      let buf = "";
      sock.on("data", (b: Buffer) => {
        buf += b.toString("utf8");
        if (!buf.includes("\n")) return;
        clearTimeout(timer);
        sock.destroy();
        const msg = JSON.parse(buf.slice(0, buf.indexOf("\n"))) as { result?: { protocolVersion?: string } };
        expect(msg.result?.protocolVersion?.startsWith("1.")).toBe(true);
        resolve();
      });
      sock.on("error", e => { clearTimeout(timer); reject(e); });
    });
  });
});
