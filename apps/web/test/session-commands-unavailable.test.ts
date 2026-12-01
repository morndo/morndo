// A hub that is updating answers a write 503 `unavailable` (Retry-After: 1), and on the relay -32053 (data.code
// "unavailable"). The web sends the same call again after the wait (at most 5 s per wait, 60 s in all); every other
// answer is returned as before (hub RL9; contract 1.7.0).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelaySocketEvents, SessionRelay } from "../src/lib/session/relay.ts";

const commands = () => import("../src/lib/session/session-commands.ts");
const SID = "example-session";
const AT = "2026-01-01T00:00:00Z";
const SERVER = { protocolVersion: "1.0", engines: ["claude", "pty"], server: { name: "Example", version: "1" } };
const snapshot = {
  session: { sessionId: SID, engine: "claude", title: "Notes", cwd: "/example/notes", state: "idle", createdAt: AT, lastSeq: 7, pendingActions: 0 },
  items: [], pendingActions: [],
};
const problem = (code: string, status: number) => JSON.stringify({
  type: `urn:morndo:cockpit:problem:${code}`, title: code, status, detail: "The hub is updating.", code, errors: [],
});
const unavailable = () => new Response(problem("unavailable", 503), { status: 503, headers: { "Retry-After": "1", "content-type": "application/problem+json" } });
const done = () => new Response(JSON.stringify({ ok: true }), { status: 200 });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a lane command answered 503 unavailable is sent again with its key", () => {
  it("changeSessionLife resolves after one 503; both requests carry the same Idempotency-Key", async () => {
    const { changeSessionLife } = await commands();
    const request = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(done());
    const result = changeSessionLife("sample-lane", "stop", "same-retry-key", request);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(request, "it waits the second the hub asked for").toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeUndefined();
    expect(request.mock.calls.map(([, init]) => new Headers(init.headers).get("Idempotency-Key"))).toEqual(["same-retry-key", "same-retry-key"]);
    expect(request.mock.calls.map(([, init]) => init.body)).toEqual([request.mock.calls[0]![1].body, request.mock.calls[0]![1].body]);
  });

  it("gives the 503 up after sixty seconds of them, each wait at most five", async () => {
    const { changeSessionLife } = await commands();
    const request = vi.fn().mockImplementation(async () => new Response(problem("unavailable", 503), { status: 503, headers: { "Retry-After": "120" } }));
    const result = changeSessionLife("sample-lane", "stop", "same-retry-key", request);
    const settled = result.then(() => "resolved", error => error as { code: string });
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(settled).resolves.toMatchObject({ code: "unavailable" });
    expect(request.mock.calls.length, "one send each five seconds, then the answer").toBeGreaterThanOrEqual(12);
    expect(request.mock.calls.length).toBeLessThanOrEqual(14);
  });

  it("returns any other answer as it did, after one request", async () => {
    const { changeSessionLife } = await commands();
    for (const [code, status] of [["internal", 503], ["conflict", 409], ["forbidden", 403]] as const) {
      const request = vi.fn().mockResolvedValue(new Response(problem(code, status), { status, headers: { "Retry-After": "1" } }));
      await expect(changeSessionLife("sample-lane", "stop", "same-retry-key", request)).rejects.toMatchObject({ code });
      expect(request).toHaveBeenCalledTimes(1);
    }
  });
});

describe("a relay call answered -32053 is sent again", () => {
  const active: SessionRelay[] = [];
  afterEach(() => { for (const client of active.splice(0)) client.close(); });

  type Request = { id: number; method: string; params: Record<string, unknown> };
  async function open() {
    const { SessionRelay } = await import("../src/lib/session/relay.ts") as typeof import("../src/lib/session/relay.ts");
    const link = { handlers: undefined as RelaySocketEvents | undefined, calls: [] as Request[] };
    const relay = new SessionRelay({
      sessionId: SID, onStatus: vi.fn(), onSnapshot: vi.fn(), onEvent: vi.fn(),
      connect: handlers => {
        link.handlers = handlers;
        return { send: (data: string) => link.calls.push(JSON.parse(data) as Request), close: vi.fn() };
      },
    });
    active.push(relay);
    relay.start();
    const reply = (index: number, result: unknown) => link.handlers!.message(JSON.stringify({ jsonrpc: "2.0", id: link.calls[index]?.id, result }));
    link.handlers!.open();
    reply(0, SERVER);
    reply(1, { mode: "snapshot", snapshot, nextSeq: 8 });
    return { relay, link, reply };
  }

  it("relay.call returns the second answer", async () => {
    const { relay, link, reply } = await open();
    const sent = relay.call("session.send", { sessionId: SID, text: "Draft the note" });
    await vi.advanceTimersByTimeAsync(0);
    expect(link.calls[2]).toMatchObject({ method: "session.send", params: { sessionId: SID, text: "Draft the note" } });
    link.handlers!.message(JSON.stringify({ jsonrpc: "2.0", id: link.calls[2]!.id, error: { code: -32053, message: "The hub is updating.", data: { code: "unavailable" } } }));
    await vi.advanceTimersByTimeAsync(999);
    expect(link.calls, "it waits a second").toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(link.calls[3]).toMatchObject({ method: "session.send", params: { sessionId: SID, text: "Draft the note" } });
    reply(3, { ok: true });
    await expect(sent).resolves.toEqual({ ok: true });
  });

  it("does not send other errors again", async () => {
    const { relay, link } = await open();
    const sent = relay.call("session.send", { sessionId: SID, text: "Draft the note" });
    const refused = sent.then(() => "resolved", error => error as { code: number });
    await vi.advanceTimersByTimeAsync(0);
    link.handlers!.message(JSON.stringify({ jsonrpc: "2.0", id: link.calls[2]!.id, error: { code: -32050, message: "No.", data: { code: "forbidden" } } }));
    await vi.advanceTimersByTimeAsync(5000);
    await expect(refused).resolves.toMatchObject({ code: -32050 });
    expect(link.calls).toHaveLength(3);
  });
});
