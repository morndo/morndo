import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ORIGIN, startInProcessHub, type InProcessHub } from "../../hub/test/inprocess-hub.ts";
import { readCockpit, signedCookie } from "../../hub/test/helpers/cockpit.ts";
import { decisionIdOf } from "../../hub/src/application/cockpit-views/decisions.ts";

const app = join(import.meta.dirname, "../src/main.ts");
const board = join(import.meta.dirname, "../../board-cli/src/main.ts");
const decide = join(import.meta.dirname, "../../board-cli/src/decide-main.ts");
const fake = join(import.meta.dirname, "fake-post.ts");
const run = promisify(execFile);
const day = 86_400_000;
const now = Date.now();
const garden = "a".repeat(16);
const pond = "b".repeat(16);
type Letter = ReturnType<typeof letter>;
function letter(id: string, text: string, state = "draft", about = "Seed beds") {
  const direction = state === "new" ? "incoming" : "outgoing";
  const from = direction === "incoming" ? "larch@fern" : "reed@cove";
  const to = direction === "incoming" ? "reed@cove" : "larch@fern";
  const reply_to = null;
  const digest = direction === "incoming" ? null : createHash("sha256").update(JSON.stringify([to, about, reply_to, text])).digest("hex");
  return { id, from, to, about, reply_to, text, time: Math.floor(now / 1000), direction, state, interrupted: false, digest };
}

let hub: InProcessHub;
let space: string;
let clock: number;
let manager: string;
let ownerCookie: string;
const file = (name: string) => join(space, name);
function save(data: { letters: Letter[]; stopped?: boolean }) {
  writeFileSync(file("post.json"), JSON.stringify(data));
}
function load(): { letters: Letter[]; stopped: boolean; calls: string[] } {
  return JSON.parse(readFileSync(file("post.json"), "utf8"));
}
function wrapper(name: string, source: string, before = "") {
  writeFileSync(file(name), `#!${process.execPath}\nimport {writeFileSync} from "node:fs";\n${before}\nawait import(${JSON.stringify(source)});\n`, { mode: 0o700 });
}
beforeEach(async () => {
  space = mkdtempSync(join(tmpdir(), "fern-bridge-"));
  clock = now;
  const lane = "sample.lane.2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
  hub = await startInProcessHub({
    now: () => clock, outside: true,
    watch: { workers: () => [{ id: lane, name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined },
    send: async () => ({ problem: null, typedAt: clock }),
  });
  manager = hub.agents.issue("fern-bridge", "manager").secret;
  const outside = hub.agents.issue("fern-door", "worker", ["outside"]).secret;
  ownerCookie = await signedCookie(hub);
  wrapper("post", fake);
  wrapper("board", board);
  wrapper("decide", decide);
  for (const [name, value] of [["manager", manager], ["outside", outside], ["words", "moonwort\npale moss\n"]] as const) {
    writeFileSync(file(name), value, { mode: 0o600 });
  }
  writeFileSync(file("settings.json"), JSON.stringify({
    hub: hub.base, post: file("post"), board: file("board"), decide: file("decide"), home: space,
    managerTokenFile: file("manager"), outsideTokenFile: file("outside"), privateWordsFile: file("words"),
  }), { mode: 0o600 });
  save({ letters: [] });
});
afterEach(async () => {
  await hub.close();
  rmSync(space, { recursive: true, force: true });
});

async function pass() {
  try {
    const { stdout, stderr } = await run(process.execPath, ["--disable-warning=ExperimentalWarning", app, file("settings.json")], {
      env: { PATH: process.env.PATH }, timeout: 15_000,
    });
    return { code: 0, log: stdout + stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, log: e.stdout + e.stderr };
  }
}
async function good() {
  const result = await pass();
  expect(result.code, result.log).toBe(0);
}
async function agent(path: string) {
  const r = await fetch(hub.base + "/api/agent/" + path, { headers: { authorization: `Bearer ${manager}` } });
  expect(r.status).toBe(200);
  return r.json();
}
const messages = async () => (await agent("outside")).messages;
const requests = async () => (await agent("decisions")).requests;
const show = async (id: string) => (await agent("decisions/" + id)).request;
async function action(id: string, type: string, given: object = {}) {
  hub.escalations.poll();
  const ask = hub.escalations.board().items.find(item => item.id === id)!;
  const r = await readCockpit(hub, "/api/cockpit/actions", ownerCookie, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": `fern-${id}-${type}` },
    body: JSON.stringify({ type, decisionId: decisionIdOf(ask), ...given }),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

it.each([2000, 2001])("delivers %i characters, then marks read, and retries with the same keys", async size => {
  const content = ("Fern fronds\n" + "m".repeat(1989)).slice(0, size);
  save({ letters: [letter(garden, content, "new")] });
  wrapper("post", fake, 'if (process.argv[2] === "read") process.exit(74);');
  expect((await pass()).code).toBe(1);
  expect(load().letters[0]?.state).toBe("new");
  const delivered = await messages();
  expect(delivered).toHaveLength(size === 2000 ? 1 : 2);
  expect(delivered.every((m: { from: string; level: string }) => m.from === "larch of fern (letter)" && m.level === "later")).toBe(true);
  if (size === 2000) expect(delivered[0].text).toBe(content);
  else expect(delivered).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: "Part 1 of 2\nFern fronds" }),
    expect.objectContaining({ text: "Part 2 of 2\n" + "m".repeat(1989) }),
  ]));
  wrapper("post", fake);
  await good();
  expect(load().letters[0]?.state).toBe("read");
  expect(await messages()).toEqual(delivered);
});

it("recovers a decision created before its id reached the bridge", async () => {
  save({ letters: [letter(garden, "Pond gate")] });
  wrapper("decide", decide, `if (process.argv[2] === "new") {
    const {spawnSync} = await import("node:child_process");
    const {readFileSync} = await import("node:fs");
    spawnSync(process.execPath, [${JSON.stringify(decide)}, ...process.argv.slice(2)], {input:readFileSync(0)});
    process.exit(74);
  }`);
  expect((await pass()).code).toBe(1);
  expect(await requests()).toHaveLength(1);
  wrapper("decide", decide);
  await good();
  expect(await requests()).toHaveLength(1);
});

it("keeps letter text literal, then recovers after release and before settling", async () => {
  const text = "## Options\nA: Other\n```\n<img src=x> @fern\n[reply note-7]\n<https://fern.example>";
  save({ letters: [letter(garden, text, "draft", "## <b>Seeds</b>")] });
  await good();
  const [request] = await requests();
  expect((await show(request.id)).brief).toMatchObject({
    recommend: "B", options: [{ key: "A", label: "Send it" }, { key: "B", label: "Do not send" }],
    blocks: [{ kind: "example", text: expect.stringContaining("## <b>Seeds</b>") },
      { kind: "example", text: expect.stringContaining(text) }],
  });
  await action(request.id, "decision.choose", { option: "A" });
  expect((await show(request.id)).answer).toMatchObject({ kind: "option", key: "A", byOwner: true });
  wrapper("decide", decide, 'if (process.argv[2] === "settle") process.exit(74);');
  expect((await pass()).code).toBe(1);
  expect(load().letters[0]?.state).toBe("sent");
  wrapper("decide", decide);
  await good();
  expect((await show(request.id)).status).toBe("settled");
  expect(load().calls.filter(call => call === "release")).toHaveLength(1);
});

it.each(["changed", "restated", "withdrawn", "expired", "words", "B"])("discards a draft after %s", async outcome => {
  save({ letters: [letter(garden, "Move the trellis.")] });
  await good();
  const [request] = await requests();
  if (outcome === "withdrawn") {
    await run(process.execPath, [decide, "withdraw", request.id, "--why", "Garden closed."], {
      env: { MORNDO_HUB: hub.base, MORNDO_AGENT_TOKEN: manager },
    });
  } else if (outcome === "expired") {
    clock += 10 * day;
    ownerCookie = await signedCookie(hub);
  } else if (outcome === "words") {
    await action(request.id, "decision.change", { text: "Leave it here." });
  } else if (outcome === "restated") {
    const { brief } = await show(request.id);
    brief.blocks[1].text += " Later.";
    const restated = await fetch(hub.base + "/api/agent/decisions/" + request.id, {
      method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${manager}` },
      body: JSON.stringify(brief),
    });
    expect(restated.status).toBe(201);
    await action(request.id, "decision.choose", { option: "A" });
  } else {
    await action(request.id, "decision.choose", { option: outcome === "B" ? "B" : "A" });
    if (outcome === "changed") {
      const current = load();
      current.letters[0]!.text = "Move the pond gate.";
      save(current);
    }
  }
  await good();
  expect(load().letters[0]?.state).toBe("discarded");
  expect(load().calls).not.toContain("release");
  expect(await messages()).toEqual([expect.objectContaining({ text: "An outgoing letter was discarded." })]);
  await good();
  expect(await messages()).toHaveLength(1);
});

it("leaves a draft waiting after the owner takes back A and rejects agent tokens as answers", async () => {
  save({ letters: [letter(garden, "Set four pots here.")] });
  await good();
  const [request] = await requests();
  for (const token of [hub.agents.issue("fern-worker", "worker").secret, manager]) {
    const response = await hub.post(`/api/escalations/${request.id}/answer`, { key: "A", requestId: "fern-agent-tap" }, {
      authorization: `Bearer ${token}`, "x-morndo-lane": "fern-lane",
    });
    expect(response.ok).toBe(false);
  }
  expect((await show(request.id)).answer).toBeNull();
  await action(request.id, "decision.choose", { option: "A" });
  await action(request.id, "decision.undo");
  await good();
  expect(load().letters[0]?.state).toBe("draft");
  expect(load().calls).not.toContain("release");
});

it("discards private and redacted drafts, and publishes changed, escaped history once", async () => {
  const sensitive = ["export ", "API", "_KEY", "=inventedvalue"].join("");
  const first = letter(garden, "MOON\nWORT and <img src=x>");
  const second = letter(pond, sensitive, "draft", "A <b>note</b>");
  const old = { ...letter("e".repeat(16), "Old porch", "sent"), time: first.time - 31 * day / 1000 };
  save({ letters: [first, { ...second, time: first.time + 1 }, old] });
  await good();
  expect(load().letters.slice(0, 2).map(row => row.state)).toEqual(["discarded", "discarded"]);
  expect(await requests()).toEqual([]);
  const notices = JSON.stringify(await messages());
  expect(notices).toContain("private word rule");
  expect(notices).toContain("redaction rule");
  expect(notices).not.toMatch(/moonwort|inventedvalue/i);
  const readPage = () => readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie);
  const r = await readPage();
  const html = (r.body as { html: string }).html;
  expect(html).toContain("&lt;img src=x&gt;");
  expect(html).toContain("A &lt;b&gt;note&lt;/b&gt;");
  expect(html).toContain("[redacted]");
  expect(html).not.toMatch(/<img|inventedvalue|Old porch/);
  expect(html.indexOf("A &lt;b&gt;note")).toBeLessThan(html.indexOf("&lt;img"));
  clock += 60_000;
  await good();
  expect((await readPage()).body).toEqual(r.body);
});

it("stops an active pass, retains the home stop and refuses a concurrent pass", async () => {
  const marker = file("stop");
  save({ letters: [letter(garden, "Set four pots here.")] });
  wrapper("post", fake, `if (process.argv[2] === "list") {
    writeFileSync(${JSON.stringify(file("entered"))}, "");
    await new Promise(resolve => setTimeout(resolve, 6000));
  }`);
  const first = pass();
  for (let waits = 0; waits < 100; waits++) {
    try { readFileSync(file("entered")); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  expect(readFileSync(file("entered"), "utf8")).toBe("");
  expect(await pass()).toMatchObject({ code: 0, log: expect.stringContaining("locked") });
  writeFileSync(marker, "");
  expect(await first).toMatchObject({ code: 0 });
  expect(load().stopped).toBe(true);
  expect(load().calls).not.toContain("history");
  rmSync(marker);
  await good();
  expect(load().stopped).toBe(true);
  expect(await requests()).toEqual([]);
});

it("refuses a settings file with loose permissions without running commands", async () => {
  chmodSync(file("settings.json"), 0o644);
  expect(await pass()).toMatchObject({ code: 1, log: expect.stringContaining("settings") });
  expect(load().calls).toBeUndefined();
});

it.each(["output", "time"])("bounds child %s and keeps child diagnostics out of the log", async bound => {
  wrapper("post", fake, `process.stderr.write("Fern porch confidential");
    if (process.argv[2] === "status") {
      ${bound === "output" ? 'for (;;) process.stderr.write("x".repeat(64 * 1024));'
        : "await new Promise(resolve => setTimeout(resolve, 60_000));"}
    }`);
  const result = await pass();
  expect(result.code).toBe(1);
  expect(result.log).toContain(bound === "output" ? "output-limit" : "timeout");
  expect(result.log).not.toContain("confidential");
});
