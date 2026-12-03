// A daemon restart must be reported up when the daemon answers initialize, not when its socket file appears
// and not at the next health interval. Announcing up early lets the fleet resubscribe before the node can
// subscribe, and the real up is then the same state, so nothing is sent until the health tick.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionDaemon } from "../src/sessions/daemon.ts";

const stops: (() => void)[] = [];
const saved = new Map<string, string | undefined>();

function setEnv(key: string, value: string) {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  process.env[key] = value;
}

afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

describe("the session daemon coming back", () => {
  it("reports up only once the daemon has answered, and then at once", async () => {
    const dir = mkdtempSync(join("/tmp", "sdr-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, "h");
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const sock = join(dir, "s.sock");
    setEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    setEnv("MORNDO_SESSIOND_SOCKET", sock);

    const seen: string[] = [];
    const daemon = new SessionDaemon({ node: "pc", home, stateDir: join(dir, "state"), log: { warn() {} } });
    stops.push(() => daemon.stop());
    daemon.attach({
      spool: { append: () => ({ ok: true as const, seq: 1 }) },
      kick() {}, emit() {}, now: () => 0,
      pulse: () => { const health = daemon.health(); if (health) seen.push(health.state); },
    });
    daemon.watch();

    const conns: Socket[] = [];
    const answer = (socket: Socket, id: number) => {
      if (socket.destroyed) return;
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "1.3.0", server: { name: "probe", version: "9.9.9-test" } } })}\n`);
    };
    const server = createServer(socket => {
      conns.push(socket);
      let buf = "";
      socket.on("data", chunk => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "initialize" && typeof msg.id === "number") answer(socket, msg.id);
          else if (typeof msg.id === "number") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
          nl = buf.indexOf("\n");
        }
      });
    });
    stops.push(() => { for (const c of conns) c.destroy(); server.close(); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(sock, () => resolve()); });
    const first = Date.now() + 1500;
    while (Date.now() < first && seen.at(-1) !== "up") await new Promise(r => setTimeout(r, 10));
    expect(seen.at(-1)).toBe("up");
    server.close();
    for (const c of conns) c.destroy();
    conns.length = 0;
    rmSync(sock, { force: true });
    const down = Date.now() + 1500;
    while (Date.now() < down && seen.at(-1) !== "down") await new Promise(r => setTimeout(r, 10));
    expect(seen.at(-1)).toBe("down");

    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const again = createServer(socket => {
      conns.push(socket);
      let buf = "";
      socket.on("data", chunk => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "initialize" && typeof msg.id === "number") {
            const id = msg.id;
            void gate.then(() => answer(socket, id));
          }
          nl = buf.indexOf("\n");
        }
      });
    });
    stops.push(() => again.close());
    await new Promise<void>((resolve, reject) => { again.once("error", reject); again.listen(sock, () => resolve()); });
    await new Promise(r => setTimeout(r, 100));
    expect(seen.at(-1), "up before the daemon has answered").not.toBe("up");
    const answered = Date.now();
    release();
    const end = Date.now() + 1500;
    while (Date.now() < end && seen.at(-1) !== "up") await new Promise(r => setTimeout(r, 10));
    expect(seen.at(-1)).toBe("up");
    expect(Date.now() - answered).toBeLessThan(1000);
  });

  it("reports up within a second once a present socket starts accepting, after refusals", async () => {
    const random = Math.random;
    Math.random = () => 0.999;
    const dir = mkdtempSync(join("/tmp", "sdr-"));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, "h");
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const sock = join(dir, "s.sock");
    setEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    setEnv("MORNDO_SESSIOND_SOCKET", sock);
    const seen: string[] = [];
    const daemon = new SessionDaemon({ node: "pc", home, stateDir: join(dir, "state"), log: { warn() {} } });
    stops.push(() => daemon.stop());
    daemon.attach({
      spool: { append: () => ({ ok: true as const, seq: 1 }) },
      kick() {}, emit() {}, now: () => 0,
      pulse: () => { const health = daemon.health(); if (health) seen.push(health.state); },
    });
    let accept = false;
    let connects = 0;
    const conns: Socket[] = [];
    const server = createServer(socket => {
      connects += 1;
      conns.push(socket);
      if (!accept) { socket.destroy(); return; }
      let buf = "";
      socket.on("data", chunk => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "initialize" && typeof msg.id === "number") {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.3.0", server: { name: "probe", version: "9.9.9-test" } } })}\n`);
          }
          nl = buf.indexOf("\n");
        }
      });
    });
    stops.push(() => { for (const c of conns) c.destroy(); server.close(); });
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(sock, () => resolve()); });
      daemon.watch();
      const third = Date.now() + 8_000;
      while (Date.now() < third && connects < 3) await new Promise(r => setTimeout(r, 20));
      expect(connects).toBeGreaterThanOrEqual(3);
      await new Promise(r => setTimeout(r, 50));
      accept = true;
      const flipped = Date.now();
      const end = flipped + 1_500;
      while (Date.now() < end && seen.at(-1) !== "up") await new Promise(r => setTimeout(r, 20));
      expect(seen.at(-1)).toBe("up");
      expect(Date.now() - flipped).toBeLessThan(1_500);
    } finally {
      Math.random = random;
    }
  });
});
