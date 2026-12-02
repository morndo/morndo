// A member's person id is the client of a session op (S9, A6): the node agent opens the session runtime's link under that id,
// carries the op out, and the runtime names that person as its client, as it names the owner. The runtime is the fake one on a
// socket, in this process. Every name and text here is made up.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeSessiond, type FakeSessiond } from "./fake-sessiond.ts";
import { tempHome } from "./helpers.ts";
import { opsHarness, type Harness } from "./ops-harness.ts";

const MEMBER = { personId: "p-1a2b3c4d5e6f" };
const OTHER = { personId: "p-6f5e4d3c2b1a" };
const OWNER = { personId: "owner" };
const stops: (() => Promise<void> | void)[] = [];
let snap: Record<string, string | undefined> = {};

beforeEach(() => {
  snap = { PATH: process.env.PATH, HOME: process.env.HOME, MORNDO_SESSIOND_SOCKET: process.env.MORNDO_SESSIOND_SOCKET };
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const [key, value] of Object.entries(snap)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function world(): Promise<{ daemon: FakeSessiond; h: Harness; sessionId: string }> {
  const { home, cleanup } = tempHome("morndo-person-");
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "morndo-sessiond"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  const daemon = await startFakeSessiond(join("/tmp", `sd-${randomBytes(3).toString("hex")}`, "s.sock"), { protocol: "1.5.0" });
  process.env.MORNDO_SESSIOND_SOCKET = daemon.socketPath;
  const h = opsHarness({ home, socket: `s${randomBytes(3).toString("hex")}` });
  stops.push(async () => { h.close(); await daemon.close(); cleanup(); });
  const made = await daemon.direct("session.create", { title: "notes", cwd: work, engine: "claude" }) as { sessionId: string };
  return { daemon, h, sessionId: made.sessionId };
}

it("a session op as a member's person id is carried out and named with it", async () => {
  const { daemon, h, sessionId } = await world();
  const sent = await h.call("session.send", { as: MEMBER, sessionId, text: "the member's note" }, { key: "hub:person-send" });
  expect(sent.ok, JSON.stringify(sent)).toBe(true);
  const answered = await h.call("session.answer", { as: MEMBER, sessionId, actionId: "req-1", answer: { kind: "allow" } }, { key: "hub:person-answer" });
  expect(answered.ok, JSON.stringify(answered)).toBe(true);
  const listed = await h.call("session.list", { as: MEMBER });
  expect(listed.ok, JSON.stringify(listed)).toBe(true);
  const got = await h.call("session.get", { as: MEMBER, sessionId });
  expect(got.ok, JSON.stringify(got)).toBe(true);

  // the runtime carried each of them out as that person, under a link of that person's own
  const as = (method: string) => daemon.acted.filter(call => call.method === method).map(call => call.by);
  expect([as("session.send"), as("session.answer")]).toEqual([[MEMBER.personId], [MEMBER.personId]]);
  expect(daemon.calls.filter(call => call.method === "session.list" || call.method === "session.get").map(call => call.by)).toEqual([MEMBER.personId, MEMBER.personId]);
  expect(daemon.names()).toContain(MEMBER.personId);

  // another person and the owner each have a link of their own, and one person's op is never named as another's
  expect((await h.call("session.send", { as: OTHER, sessionId, text: "another note" }, { key: "hub:other-send" })).ok).toBe(true);
  expect((await h.call("session.send", { as: OWNER, sessionId, text: "the owner's note" }, { key: "hub:owner-send" })).ok).toBe(true);
  expect(as("session.send")).toEqual([MEMBER.personId, OTHER.personId, OWNER.personId]);
  expect(new Set(daemon.names().filter(name => [MEMBER.personId, OTHER.personId, OWNER.personId].includes(name))).size).toBe(3);

  // the agent's own link is not a person
  const node = await h.call("session.send", { as: { personId: "morndo-node" }, sessionId, text: "no" }, { key: "hub:node-send" });
  expect(node.ok).toBe(false);
  expect(as("session.send")).toHaveLength(3);
});
