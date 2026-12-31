import { generateKeyPairSync, randomBytes } from "node:crypto";
import { report, sha, sign } from "@morndo/relay";
import { expect, test, vi } from "vitest";
import { Refused } from "../src/http.ts";
import { runPass } from "../src/pass.ts";

const talk = "2027-02-01/am";
const start = Date.parse("2027-02-01T06:30Z");
const body = { summary: "Grüne Laterne 🪲", posts: [{ url: "https://post.example/a", words: "Neblig." }] };
const form = { class: "free", post: 0, text: "Wie hell war die Laterne?" };
const delivery = "sample-delivery";
const unknown = { state: "none", report: false, called: false };
const ready = { ...unknown, report: true, next: "fetch" };
const ok = { yes: true };

function rig() {
  let now = start;
  const hub = vi.fn(async (_op: string, _args: object, _signal?: AbortSignal): Promise<unknown> => ready);
  const relay = vi.fn(async (op: string, _args: object): Promise<unknown> =>
    op === "relay_fetch"
      ? { message: { id: talk + "/report", kind: "report", from: "grok", delivery, body } }
      : { status: "confirmed", closed: false },
  );
  const model = vi.fn(async (_body: typeof body): Promise<{ question: object; instead?: object }> => ({ question: form }));
  const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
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

test("fetches a report the hub has read and hands in before confirming", async () => {
  const r = rig();
  r.hub.mockResolvedValueOnce(ready).mockResolvedValueOnce(ok)
    .mockResolvedValueOnce(ok).mockResolvedValueOnce({ state: "waiting" }).mockResolvedValueOnce(ok);
  expect(await r.run()).toEqual({ talk, step: "ack", code: "confirmed" });
  expect(r.hub.mock.calls.map(([op, args]) => [op, args])).toEqual([
    ["status", { talk }], ["may", { talk, step: "fetch" }],
    ["may", { talk, step: "call" }],
    ["submit", { talk, question: form }], ["may", { talk, step: "fetch" }],
  ]);
  expect(r.model).toHaveBeenCalledExactlyOnceWith(body, expect.any(Function));
  expect(r.relay.mock.calls).toEqual([["relay_fetch", {}], ["relay_ack", { delivery }]]);
  expect(r.hub.mock.invocationCallOrder[3]).toBeLessThan(r.relay.mock.invocationCallOrder[1]!);
});

test.each(["waiting", "dropped"])("a %s hand-in only needs confirmation", async (state) => {
  const r = rig();
  r.hub.mockResolvedValueOnce({ state, next: "fetch" }).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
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
    stop: 1, recall: 7, issued: start / 1000, until: start / 1000 + 100, nonce: randomBytes(16).toString("base64url"),
  }, generateKeyPairSync("ed25519").privateKey);
  r.hub.mockResolvedValueOnce({ state: "approved", approval, next: "send" }).mockResolvedValueOnce(ok);
  await r.run();
  expect(r.hub).toHaveBeenLastCalledWith("may", { talk, step: "send" });
  expect(r.relay).toHaveBeenCalledExactlyOnceWith("relay_send", { kind: "question", body: form, approval });
  expect(r.model).not.toHaveBeenCalled();
});

test("two days of idle minutes only ask the hub once per pass", async () => {
  const r = rig();
  r.hub.mockImplementation(async (op) => op === "status" ? { ...ready, next: "nothing" } : ok);
  for (let day = 0; day < 2; day++) {
    for (const [offset, length] of [[0, 240], [450, 240]] as const) {
      for (let minute = 0; minute < length; minute++) {
        r.set(start + (day * 1440 + offset + minute) * 60_000);
        await r.run();
      }
    }
  }
  expect(r.relay).not.toHaveBeenCalled();
  expect(r.model).not.toHaveBeenCalled();
  expect(r.hub.mock.calls).toEqual(Array.from({ length: 960 }, () => ["status", { talk: expect.any(String) }]));
});

test("an approved question already read by the hub is not sent again", async () => {
  const r = rig();
  r.hub.mockResolvedValueOnce({ state: "approved", next: "nothing" });
  await r.run();
  expect(r.hub).toHaveBeenCalledExactlyOnceWith("status", { talk });
  expect(r.relay).not.toHaveBeenCalled();
});

test("a broken report is confirmed closed before any call permission", async () => {
  const r = rig();
  r.hub.mockResolvedValueOnce({ ...unknown, next: "fetch" }).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
  r.relay.mockResolvedValueOnce({ message: { id: talk + "/report", kind: "report", from: "grok", delivery, body: {} } });
  await r.run();
  expect(r.hub.mock.calls.flatMap(([, arg]) => Reflect.get(arg, "step"))).not.toContain("call");
  expect(r.model).not.toHaveBeenCalled();
  expect(r.relay).toHaveBeenLastCalledWith("relay_ack", { delivery, close: true });
});

test("a valid report the hub cannot accept is confirmed closed without a model call", async () => {
  const r = rig();
  r.hub.mockResolvedValueOnce({ ...unknown, next: "fetch" }).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);

  expect(await r.run()).toEqual({ talk, step: "ack", code: "confirmed" });
  expect(r.hub.mock.calls.map(([op, args]) => [op, args])).toEqual([
    ["status", { talk }], ["may", { talk, step: "fetch" }], ["may", { talk, step: "fetch" }],
  ]);
  expect(r.model).not.toHaveBeenCalled();
  expect(r.relay).toHaveBeenLastCalledWith("relay_ack", { delivery, close: true });
});

test("retries only an unanswered submission and preserves its form", async () => {
  const r = rig();
  r.hub.mockImplementation(async (op) => op === "submit" ? undefined : op === "status" ? ready : ok);
  await r.run();
  expect(r.hub.mock.calls.filter(([op]) => op === "submit").map(([, args]) => args)).toEqual(
    Array.from({ length: 4 }, () => ({ talk, question: form })),
  );
  expect(r.model).toHaveBeenCalledTimes(1);
  expect(r.relay).toHaveBeenCalledTimes(1);
  expect(r.hub.mock.calls.filter(([op]) => op === "status")).toHaveLength(5);
});

test.each([
  ["the status has no reply", undefined],
  ["status says none and nothing", { state: "none", report: false, called: true, next: "nothing" }],
] as const)("retries a paid hand-in when %s", async (_reason, recovery) => {
  const r = rig();
  let submissions = 0;
  let reads = 0;
  r.hub.mockImplementation(async (op) => {
    if (op === "status") return ++reads === 1 ? ready : recovery;
    if (op === "submit") {
      if (++submissions === 1) return undefined;
      expect(r.sleep).toHaveBeenCalledTimes(1);
      return { state: "waiting" };
    }
    return ok;
  });

  expect(await r.run()).toEqual({ talk, step: "ack", code: "confirmed" });
  expect(r.hub.mock.calls.filter(([op]) => op === "submit").map(([, args]) => args))
    .toEqual(Array.from({ length: 2 }, () => ({ talk, question: form })));
  expect(r.sleep.mock.calls[0]?.[0]).toBeGreaterThan(0);
  expect(r.model).toHaveBeenCalledTimes(1);
  expect(r.relay).toHaveBeenLastCalledWith("relay_ack", { delivery });
});

test("a 409 with nothing saved spends four paced attempts and ends", async () => {
  const r = rig();
  let reads = 0;
  let conflicts = 0;
  r.hub.mockImplementation(async (op) => {
    if (op === "status") return ++reads === 1 ? ready : { ...ready, next: "nothing" };
    if (op !== "submit") return ok;
    expect(r.sleep).toHaveBeenCalledTimes(conflicts++);
    throw new Refused(409);
  });

  expect(await r.run()).toEqual({ talk, step: "submit", code: "unanswered" });
  expect(conflicts).toBe(4);
  expect(r.sleep).toHaveBeenCalledTimes(3);
  expect(r.model).toHaveBeenCalledTimes(1);
  expect(r.relay).toHaveBeenCalledExactlyOnceWith("relay_fetch", {});
});

test("Stop during the retry delay lets the hub refuse the next hand-in", async () => {
  const r = rig();
  let stopped = false;
  let submissions = 0;
  let saved = false;
  r.sleep.mockImplementation(async () => { stopped = true; });
  r.hub.mockImplementation(async (op) => {
    if (op === "status") return ready;
    if (op !== "submit") return ok;
    if (++submissions === 1) return undefined;
    if (stopped) throw new Refused(403);
    saved = true;
    return { state: "waiting" };
  });

  expect(await r.run()).toEqual({ talk, step: "submit", code: "denied" });
  expect(submissions).toBe(2);
  expect(saved).toBe(false);
  expect(r.relay).toHaveBeenCalledExactlyOnceWith("relay_fetch", {});
});

test("the free and list hand-ins share a deadline under 60 seconds", async () => {
  const r = rig();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  r.model.mockResolvedValue({ question: form, instead: { class: "list", table: 1, item: 3, post: 1 } });
  const omitted = { state: "dropped", reason: "asks_for_money", next: "fetch" };
  let reads = 0;
  let submissions = 0;
  r.sleep.mockImplementation(async () => { deadline.abort(); });
  r.hub.mockImplementation(async (op) => {
    if (op === "status") return ++reads === 1 ? ready : omitted;
    if (op !== "submit") return ok;
    return ++submissions === 1 ? omitted : undefined;
  });
  try {
    expect(await r.run()).toEqual({ talk, step: "submit", code: "unanswered" });
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout.mock.calls[0]?.[0]).toBeLessThan(60_000);
    expect(r.hub.mock.calls.filter(([op]) => op === "submit").map(([, , signal]) => signal))
      .toEqual([deadline.signal, deadline.signal]);
    expect(r.sleep.mock.calls[0]?.[1]).toBe(deadline.signal);
    expect(r.relay).toHaveBeenCalledExactlyOnceWith("relay_fetch", {});
  } finally { timeout.mockRestore(); }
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
      return { state: "waiting" };
    });
    await r.run();
    expect(r.hub.mock.calls.filter(([op]) => op === "submit").map(([, args]) => args)).toEqual([
      { talk, question: primary },
      ...(reason === "asks_for_money" ? [{ talk, question: instead }] : []),
    ]);
    expect(r.model).toHaveBeenCalledTimes(1);
  },
);

test.each([false, true])("a lost refusal recovers the list and reads its lost receipt (409: %s)", async (conflict) => {
  const r = rig();
  const instead = { class: "list", table: 1, item: 3, post: 1 };
  const omitted = { state: "dropped", reason: "asks_for_money", next: "fetch" };
  let reads = 0;
  let submissions = 0;
  r.model.mockResolvedValue({ question: form, instead });
  r.hub.mockImplementation(async (op) => {
    if (op === "status") {
      reads++;
      if (reads <= 1 + Number(conflict)) return ready;
      if (reads === 2 + Number(conflict)) return omitted;
      return { state: "waiting", next: "fetch" };
    }
    if (op !== "submit") return ok;
    submissions++;
    if (conflict && submissions === 2) throw Object.assign(new Refused(), { status: 409 });
    return undefined;
  });
  await r.run();
  expect(r.hub.mock.calls.filter(([op]) => op === "submit").map(([, args]) => args)).toEqual(
    [...Array.from({ length: 1 + Number(conflict) }, () => ({ talk, question: form })), { talk, question: instead }],
  );
  expect(r.relay).toHaveBeenLastCalledWith("relay_ack", { delivery });
  expect(r.model).toHaveBeenCalledTimes(1);
});
