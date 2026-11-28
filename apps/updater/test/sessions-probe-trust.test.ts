// S19: the sessions probe trusts a socket only in a folder owned by this user with no group or other access.
// Anything else is no answer, even when whatever is listening speaks the daemon's initialize.
import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ServiceProbes } from "../src/adapters/probes.ts";

const V = "0.5.0";
const scratch = mkdtempSync(join(tmpdir(), "morndo-upd-"));
const open = new Set<Socket>();
let server: Server | null = null;

afterAll(() => {
  for (const socket of open) socket.destroy();
  server?.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe("the sessions probe trusts only a private folder (S19)", () => {
  it("a socket in a folder group and others can enter is no answer", async () => {
    const dir = join(scratch, "open");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    const socketPath = join(dir, "sd.sock");
    server = createServer(socket => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
      socket.on("data", () => {
        socket.write(`${JSON.stringify({
          jsonrpc: "2.0", id: 1,
          result: { protocolVersion: "1.3.0", server: { name: "morndo-sessiond", version: V }, engines: ["pty"] },
        })}\n`);
      });
    });
    await new Promise<void>(resolve => server!.listen(socketPath, resolve));
    const probes = new ServiceProbes({
      hubUrl: "http://127.0.0.1:9",
      fleetSocket: join(scratch, "no-fleet.sock"),
      nodeStatus: join(scratch, "no-status.json"),
      sessionsSocket: socketPath,
      timeoutMs: 1_000,
    });
    expect(await probes.health("sessions")).toBeNull();
  });
});
