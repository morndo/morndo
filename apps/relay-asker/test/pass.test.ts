import { generateKeyPairSync, randomBytes } from "node:crypto";
import { report, sha, sign } from "@morndo/relay";
import { expect, test, vi } from "vitest";
import { runPass } from "../src/pass.ts";

const talk = "2027-02-01/am";
const start = Date.parse("2027-02-01T06:30Z");
const body = { summary: "Grüne Laterne 🪲", posts: [{ url: "https://post.example/a", words: "Neblig." }] };
const form = { class: "free", post: 0, text: "Wie hell war die Laterne?" };
const delivery = "sample-delivery";
const unknown = { state: "none", report: false, called: false };
const ready = { ...unknown, report: true };
const ok = { yes: true };

function rig() {
  let now = start;
  const hub = vi.fn(async (_op: string, _args: object): Promise<unknown> => ready);
  const relay = vi.fn(async (op: string, _args: object): Promise<unknown> =>
    op === "relay_fetch"
      ? { message: { id: talk + "/report", kind: "report", from: "grok", delivery, body } }
      : { status: "confirmed", closed: false },
  );
  const model = vi.fn(async (_body: typeof body): Promise<{ question: object; instead?: object }> => ({ question: form }));
  const sleep = vi.fn(async (ms: number) => { now += ms; });
  const deps = { hub, relay, model, sleep, now: () => now };
  return { hub, relay, model, sleep, run: () => runPass(deps), set: (ms: number) => { now = ms; } };
}

test.each(["2027-02-01T06:29:59Z", "2027-02-01T10:30Z", "2027-07-01T17:00Z"])(
  "outside the Berlin windows at %s makes no request", async (time) => {
    const r = rig();
    r.set(Date.parse(time));
    expect(await r.run()).toEqual({ talk: "-", step: "window", code: "outside" });
    expect(r.hub).not.toHaveBeenCalled();
    expect(r.relay).not.toHaveBeenCalled();
    expect(r.model).not.toHaveBeenCalled();
  },
);

test("waits for the hub to read the report and hands in before confirming", async () => {
  const r = rig();
  r.hub.mockResolvedValueOnce(unknown).mockResolvedValueOnce(ok)
    .mockResolvedValueOnce(unknown).mockResolvedValueOnce(ready)
    .mockResolvedValueOnce(ok).mockResolvedValueOnce({ state: "waiting" }).mockResolvedValueOnce(ok);
  expect(await r.run()).toEqual({ talk, step: "ack", code: "confirmed" });
  expect(r.sleep).toHaveBeenCalledTimes(1);
  expect(r.sleep.mock.calls[0]?.[0]).toBeGreaterThan(9900);
  expect(r.hub.mock.calls.map(([op, args]) => [op, args])).toEqual([
    ["status", { talk }], ["may", { talk, step: "fetch" }],
    ["status", { talk }], ["status", { talk }], ["may", { talk, step: "call" }],
    ["submit", { talk, question: form }], ["may", { talk, step: "fetch" }],
  ]);
  expect(r.model).toHaveBeenCalledExactlyOnceWith(body, expect.any(Function));
  expect(r.relay.mock.calls).toEqual([["relay_fetch", {}], ["relay_ack", { delivery }]]);
  expect(r.hub.mock.invocationCallOrder[5]).toBeLessThan(r.relay.mock.invocationCallOrder[1]!);
});

test.each(["waiting", "dropped"])("a %s hand-in only needs confirmation", async (state) => {
  const r = rig();
  r.hub.mockResolvedValueOnce({ state }).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
  await r.run();
  expect(r.model).not.toHaveBeenCalled();
  expect(r.relay).toHaveBeenLastCalledWith("relay_ack", { delivery });
});

test("approval is forwarded unchanged using its signed form", async () => {
  const r = rig();
  const approval = sign("relay-approve/1", {
    action: "send-question", to: "grok", talk, report: report(body).hash,
    class: form.class, post: form.post, table: 0, item: 0,
    text: Buffer.from(form.text).toString("base64url"), text_sha256: sha(form.text),
    stop: 1, issued: start / 1000, until: start / 1000 + 100, nonce: randomBytes(16).toString("base64url"),
  }, generateKeyPairSync("ed25519").privateKey);
  r.hub.mockResolvedValueOnce({ state: "approved", approval }).mockResolvedValueOnce(ok);
  await r.run();
  expect(r.hub).toHaveBeenLastCalledWith("may", { talk, step: "send" });
  expect(r.relay).toHaveBeenCalledExactlyOnceWith("relay_send", { kind: "question", body: form, approval });
  expect(r.model).not.toHaveBeenCalled();
});

test("an unread report can wait at most 40 seconds before call permission", async () => {
  const r = rig();
  r.hub.mockImplementation(async (op, args) =>
    op === "status" ? unknown : Reflect.get(args, "step") === "fetch" ? ok : { yes: false },
  );
  await r.run();
  expect(r.sleep).toHaveBeenCalledTimes(4);
  expect(r.model).not.toHaveBeenCalled();
  expect(r.relay).toHaveBeenLastCalledWith("relay_ack", { delivery, close: true });
});

test("a broken report is confirmed closed before any call permission", async () => {
  const r = rig();
  r.hub.mockResolvedValueOnce(unknown).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
  r.relay.mockResolvedValueOnce({ message: { id: talk + "/report", kind: "report", from: "grok", delivery, body: {} } });
  await r.run();
  expect(r.hub.mock.calls.flatMap(([, arg]) => Reflect.get(arg, "step"))).not.toContain("call");
  expect(r.model).not.toHaveBeenCalled();
  expect(r.relay).toHaveBeenLastCalledWith("relay_ack", { delivery, close: true });
});

test("retries only an unanswered submission and preserves its form", async () => {
  const r = rig();
  r.hub.mockImplementation(async (op) => op === "submit" ? undefined : op === "status" ? ready : ok);
  await r.run();
  expect(r.hub.mock.calls.filter(([op]) => op === "submit")).toEqual(
    Array.from({ length: 4 }, () => ["submit", { talk, question: form }]),
  );
  expect(r.model).toHaveBeenCalledTimes(1);
  expect(r.relay).toHaveBeenCalledTimes(1);
});

test("no hub answer at the first permission prevents fetch", async () => {
  const r = rig();
  r.hub.mockResolvedValueOnce(ready).mockResolvedValueOnce(undefined);
  await r.run();
  expect(r.relay).not.toHaveBeenCalled();
});

test.each(["asks_for_money", "owner", undefined])(
  "hands in the list choice once, only after an explicit money refusal (%s)", async (reason) => {
    const r = rig();
    const instead = { class: "list", table: 1, item: 3, post: 1 };
    const primary = { ...form, text: "Would you buy a paper lantern for me?" };
    r.model.mockResolvedValue({ question: primary, instead });
    let sent = 0;
    r.hub.mockImplementation(async (op) => {
      if (op === "status") return ready;
      if (op !== "submit") return ok;
      if (++sent === 1) return reason ? { state: "dropped", reason } : { state: "waiting" };
      return undefined;
    });
    await r.run();
    expect(r.hub.mock.calls.filter(([op]) => op === "submit")).toEqual([
      ["submit", { talk, question: primary }],
      ...(reason === "asks_for_money" ? [["submit", { talk, question: instead }]] : []),
    ]);
    expect(r.model).toHaveBeenCalledTimes(1);
  },
);
