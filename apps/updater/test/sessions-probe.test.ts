// Ship slice S6: the sessions service is probed over its own socket. `initialize` is the probe: the daemon answers
// with the version it was built with (MORNDO_VERSION from the release), and probation and rollback judge that against
// the Version being applied, as for the other services. The daemon here is the test's own: a socket in a throwaway
// directory that speaks the session protocol's JSON-RPC lines (one JSON value per line).
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ServiceProbes } from "../src/adapters/probes.ts";

const V = "0.5.0";                                // a made-up target Version

let scratch = "";
let server: Server;
const open = new Set<Socket>();
type Handler = (request: { id: unknown; method: string; params: Record<string, unknown> }, reply: (line: unknown) => void) => void;
let handler: Handler = () => { /* set per test */ };
const seen: { method: string; params: Record<string, unknown> }[] = [];

const initializeAnswer = (id: unknown, over: { name?: string; version?: unknown } = {}): unknown => ({
  jsonrpc: "2.0", id,
  result: { protocolVersion: "1.3.0", server: { name: over.name ?? "morndo-sessiond", version: over.version ?? V }, engines: ["claude", "pty"] },
});

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "mu-"));
  server = createServer(socket => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => { /* a probe that gave up */ });
    let buffered = "";
    socket.on("data", chunk => {
      buffered += chunk.toString("utf8");
      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        const request = JSON.parse(line) as { id: unknown; method: string; params: Record<string, unknown> };
        seen.push({ method: request.method, params: request.params });
        handler(request, value => socket.write(`${JSON.stringify(value)}\n`));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(join(scratch, "sd.sock"), resolve));
});
afterEach(() => { handler = () => { /* silent */ }; seen.length = 0; });
afterAll(() => {
  for (const socket of open) socket.destroy();
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

const probes = (o: { socket?: string; timeoutMs?: number } = {}) =>
  new ServiceProbes({
    hubUrl: "http://127.0.0.1:9",
    fleetSocket: join(scratch, "no-fleet.sock"),
    nodeStatus: join(scratch, "no-status.json"),
    sessionsSocket: o.socket ?? join(scratch, "sd.sock"),
    timeoutMs: o.timeoutMs ?? 2_000,
  });

describe("the sessions probe (S6)", () => {
  it("asks `initialize` on the socket and reports the version the daemon says, ready", async () => {
    handler = (request, reply) => reply(initializeAnswer(request.id));
    expect(await probes().health("sessions")).toEqual({ service: "sessions", version: V, checks: { ready: true } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("initialize");
    expect(String(seen[0]!.params.protocolVersion)).toMatch(/^1\./);        // the major the daemon speaks
    expect(seen[0]!.params.client).toMatchObject({ name: expect.stringMatching(/\S/), version: expect.any(String) });
  });

  it("a daemon with nothing at the socket is no answer, never a throw", async () => {
    expect(await probes({ socket: join(scratch, "nobody-here.sock") }).health("sessions")).toBeNull();
  });

  it("a probe built without a sessions socket has no answer for it", async () => {
    const bare = new ServiceProbes({ hubUrl: "http://127.0.0.1:9", fleetSocket: join(scratch, "f.sock"), nodeStatus: join(scratch, "s.json") });
    expect(await bare.health("sessions")).toBeNull();
  });

  it("an error answer, another server's name, a version that is not a Version, and garbage are no answer", async () => {
    const p = probes();
    const cases: Handler[] = [
      (request, reply) => reply({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "protocol 2 not spoken" } }),
      (request, reply) => reply(initializeAnswer(request.id, { name: "some-other-daemon" })),
      (request, reply) => reply(initializeAnswer(request.id, { version: "not-a-version" })),
      (request, reply) => reply(initializeAnswer(request.id, { version: 5 })),
      (_request, reply) => reply("garbage"),
    ];
    for (const [index, answer] of cases.entries()) {
      handler = answer;
      expect(await p.health("sessions"), `case ${index}`).toBeNull();
    }
  });

  it("a daemon that does not answer within the wall is no answer", async () => {
    handler = () => { /* it never answers */ };
    expect(await probes({ timeoutMs: 80 }).health("sessions")).toBeNull();
  });

  it("an answer to another request id is not this probe's answer", async () => {
    handler = (request, reply) => reply(initializeAnswer(typeof request.id === "number" ? request.id + 1000 : "other"));
    expect(await probes({ timeoutMs: 150 }).health("sessions")).toBeNull();
  });

  it("every probe is a connection of its own, closed afterwards: the daemon is left with none", async () => {
    handler = (request, reply) => reply(initializeAnswer(request.id));
    const p = probes();
    for (let n = 0; n < 5; n += 1) expect(await p.health("sessions")).not.toBeNull();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(open.size).toBe(0);
  });

  it("lanes survive an update, so the service holds nothing in flight and sees any hold: no socket needed", async () => {
    const dead = probes({ socket: join(scratch, "nobody-here.sock") });
    expect(await dead.safePoint("sessions")).toEqual({ service: "sessions", blockers: [] });
    expect(await dead.seesHold("sessions")).toBe(true);
    handler = (request, reply) => reply(initializeAnswer(request.id));
    expect(await probes().safePoint("sessions")).toEqual({ service: "sessions", blockers: [] });
    expect(await probes().seesHold("sessions")).toBe(true);
    expect(seen.filter(s => s.method !== "initialize")).toEqual([]);          // it asks nothing but initialize, ever
  });
});
