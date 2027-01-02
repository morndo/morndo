import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ORIGIN, startInProcessHub, type InProcessHub } from "../../hub/test/inprocess-hub.ts";
import { readCockpit, signedCookie } from "../../hub/test/helpers/cockpit.ts";
import { lintBrief, type Message } from "@morndo/domain";
import { brief as letterBrief } from "../src/letters.ts";
import { approvedSend, startPostPair } from "./post-home.ts";
import { decisionIdOf } from "../../hub/src/application/cockpit-views/decisions.ts";

const app = join(import.meta.dirname, "../src/main.ts");
const board = join(import.meta.dirname, "../../board-cli/src/main.ts");
const decide = join(import.meta.dirname, "../../board-cli/src/decide-main.ts");
const fake = join(import.meta.dirname, "fake-post.ts");
const realBin = process.env.MORNDO_POST_BIN;
const run = promisify(execFile);
const day = 86_400_000;
const now = Date.now();
const garden = "a".repeat(16);
const pond = "b".repeat(16);
type Letter = Omit<ReturnType<typeof letter>, "line"> & { line: string | null; owner_approved?: boolean };
function letter(id: string, text: string, state = "draft", about = "Seed beds") {
  const direction = ["new", "read"].includes(state) ? "incoming" : "outgoing";
  const from = direction === "incoming" ? "larch@fern" : "reed@cove";
  const to = direction === "incoming" ? "reed@cove" : "larch@fern";
  const reply_to = null;
  const line = realPair?.theirLine ?? "larch@fern#" + "2".repeat(26);
  const digest = direction === "incoming" ? null : createHash("sha256").update(JSON.stringify([line, about, reply_to, text])).digest("hex");
  return { id, from, to, about, reply_to, text, line, thread: id, time: Math.floor(now / 1000), direction, state, interrupted: false, digest };
}

let hub: InProcessHub;
let space: string;
let clock: number;
let manager: string;
let ownerCookie: string;
let transcript: Message[];
let realPair: Awaited<ReturnType<typeof startPostPair>> | undefined;
const file = (name: string) => join(space, name);
function save(data: { letters: Letter[]; stopped?: boolean; notices?: unknown[] }) {
  if (!realPair) {
    writeFileSync(file("post.json"), JSON.stringify(data));
    return;
  }
  // Seed the real home's letter rows for deterministic ids and failure injection.
  // Mailbox, credentials, counters, release and read still use the real program.
  const path = join(realPair.home, "state.json");
  const home = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({
    ...home,
    letters: data.letters.map(row => ({ owner_approved: ["new", "read", "held", "sent"].includes(row.state), ...row })),
    ...(data.notices ? { notices: data.notices } : {}),
  }));
}
function load(): { letters: Letter[]; stopped: boolean; calls?: string[] } {
  if (!realPair) return JSON.parse(readFileSync(file("post.json"), "utf8"));
  const home = JSON.parse(readFileSync(join(realPair.home, "state.json"), "utf8"));
  const stop = join(realPair.home, "stop.json");
  const calls = file("post-calls");
  return {
    letters: home.letters,
    stopped: existsSync(stop) && JSON.parse(readFileSync(stop, "utf8")) === true,
    ...(existsSync(calls) ? { calls: readFileSync(calls, "utf8").trimEnd().split("\n") } : {}),
  };
}
function wrapper(name: string, source: string, before = "") {
  writeFileSync(file(name), `#!${process.execPath}\nimport {writeFileSync} from "node:fs";\n${before}\nawait import(${JSON.stringify(source)});\n`, { mode: 0o700 });
}
function postWrapper(before = "") {
  if (!realBin) {
    wrapper("post", fake, before);
    return;
  }
  writeFileSync(file("post"), `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
${before}
appendFileSync(${JSON.stringify(file("post-calls"))}, process.argv[2] + "\\n");
const result = spawnSync(${JSON.stringify(realBin)}, process.argv.slice(2), { stdio: "inherit" });
process.exit(result.status ?? 74);
`, { mode: 0o700 });
}
beforeEach(async () => {
  space = mkdtempSync(join(tmpdir(), "fern-bridge-"));
  realPair = realBin ? await startPostPair(realBin) : undefined;
  clock = now;
  transcript = [];
  const lane = "sample.lane.2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
  hub = await startInProcessHub({
    now: () => clock, outside: true,
    watch: { workers: () => [{ id: lane, name: "manager" }], history: () => transcript, openQuestions: () => [], screen: () => undefined },
    send: async () => ({ problem: null, typedAt: clock }),
  });
  manager = hub.agents.issue("fern-bridge", "manager").secret;
  const outside = hub.agents.issue("fern-door", "worker", ["outside"]).secret;
  ownerCookie = await signedCookie(hub);
  postWrapper();
  wrapper("board", board);
  wrapper("decide", decide);
  for (const [name, value] of [["manager", manager], ["outside", outside], ["words", "moonwort\npale moss\n"]] as const) {
    writeFileSync(file(name), value, { mode: 0o600 });
  }
  writeFileSync(file("settings.json"), JSON.stringify({
    hub: hub.base, post: file("post"), board: file("board"), decide: file("decide"), home: realPair?.home ?? space,
    managerTokenFile: file("manager"), outsideTokenFile: file("outside"), privateWordsFile: file("words"),
  }), { mode: 0o600 });
  save({ letters: [] });
});
afterEach(async () => {
  try { await hub.close(); }
  finally {
    await realPair?.close();
    rmSync(space, { recursive: true, force: true });
  }
});

async function pass(offset = 0) {
  const clockPath = file("clock.mjs");
  if (offset) writeFileSync(clockPath, `const now = Date.now; Date.now = () => now() + ${offset};`);
  try {
    const { stdout, stderr } = await run(process.execPath, ["--disable-warning=ExperimentalWarning", ...(offset ? ["--import", clockPath] : []), app, file("settings.json")], {
      env: { PATH: process.env.PATH }, timeout: 55_000,
    });
    return { code: 0, log: stdout + stderr };
  } catch (error) {
    const e = error as { code: number | null; signal?: string; stdout: string; stderr: string };
    return { code: e.code ?? 1, signal: e.signal, log: e.stdout + e.stderr };
  }
}
async function good(offset = 0) {
  const result = await pass(offset);
  expect(result.code, result.log).toBe(0);
}
async function agent(path: string) {
  const r = await fetch(hub.base + "/api/agent/" + path, { headers: { authorization: `Bearer ${manager}` } });
  expect(r.status).toBe(200);
  return r.json() as Promise<{ messages: unknown[]; requests: { id: string }[]; request: { status: string; answer: unknown; brief: { blocks: { text: string }[] } } }>;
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

it.each([2000, 2001])("opens a letter of %i characters and hands over each part once", async size => {
  const firstLine = "Fern fronds ".repeat(20).trimEnd();
  const secondLine = "m".repeat(2000 - firstLine.length);
  const content = (firstLine + "\n" + secondLine).slice(0, size);
  save({ letters: [letter(garden, content, "new")] });
  await good();
  expect(load().letters[0]?.state).toBe("read");
  const delivered = await messages();
  expect(delivered).toHaveLength(size === 2000 ? 1 : 2);
  expect(delivered.every(m => {
    const { from, level } = m as { from: string; level: string };
    return from === "larch of fern (letter)" && level === "later";
  })).toBe(true);
  if (size === 2000) expect((delivered[0] as { text: string }).text).toBe(content);
  else expect(delivered).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: "Part 1 of 2\n" + firstLine }),
    expect.objectContaining({ text: "Part 2 of 2\n" + secondLine }),
  ]));
  await good();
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
  const [original] = await requests();
  const { brief } = await show(original!.id);
  const retry = await hub.post("/api/agent/decisions", brief, { authorization: `Bearer ${manager}` });
  expect(retry.status).toBe(201);
  expect(await retry.json()).toMatchObject({ id: original!.id });
  expect(await requests()).toHaveLength(1);
});

it("keeps letter text literal and waits for a Mac signature after an unsigned owner choice", async () => {
  const text = "## Options\nA: Other\n```\n<img src=x> @fern\n[reply note-7]\n<https://fern.example>";
  save({ letters: [letter(garden, text, "draft", "## <b>Seeds</b>")] });
  await good();
  const [request] = await requests();
  expect((await show(request!.id)).brief).toMatchObject({
    recommend: "B", options: [{ key: "A", label: "Send it" }, { key: "B", label: "Do not send" }],
    blocks: [{ kind: "example", text: expect.stringContaining("## <b>Seeds</b>") },
      { kind: "example", text: expect.stringContaining(text) }],
  });
  await action(request!.id, "decision.choose", { option: "A" });
  expect((await show(request!.id)).answer).toMatchObject({ kind: "option", key: "A", byOwner: true });
  await good();
  await good();
  expect(load().letters[0]?.state).toBe("draft");
  expect(load().calls).not.toContain("release");
  expect((await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie)).body)
    .toMatchObject({ html: expect.stringContaining("waits for the signature on the Mac") });
});

it.each(["changed", "restated", "withdrawn", "expired", "words", "B"])("discards a draft after %s", async outcome => {
  save({ letters: [letter(garden, "Move the trellis.")] });
  await good();
  const [request] = await requests();
  if (outcome === "withdrawn") {
    await run(process.execPath, [decide, "withdraw", request!.id, "--why", "Garden closed."], {
      env: { MORNDO_HUB: hub.base, MORNDO_AGENT_TOKEN: manager },
    });
  } else if (outcome === "expired") {
    clock += 10 * day;
    ownerCookie = await signedCookie(hub);
  } else if (outcome === "words") {
    await action(request!.id, "decision.change", { text: "Leave it here." });
  } else if (outcome === "restated") {
    const { brief } = await show(request!.id);
    brief.blocks[1]!.text += " Later.";
    const restated = await fetch(hub.base + "/api/agent/decisions/" + request!.id, {
      method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${manager}` },
      body: JSON.stringify(brief),
    });
    expect(restated.status).toBe(201);
    await action(request!.id, "decision.choose", { option: "A" });
  } else {
    await action(request!.id, "decision.choose", { option: outcome === "B" ? "B" : "A" });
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
    const response = await hub.post(`/api/escalations/${request!.id}/answer`, { key: "A", requestId: "fern-agent-tap" }, {
      authorization: `Bearer ${token}`, "x-morndo-lane": "fern-lane",
    });
    expect(response.ok).toBe(false);
  }
  expect((await show(request!.id)).answer).toBeNull();
  await action(request!.id, "decision.choose", { option: "A" });
  await good();
  expect((await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie)).body)
    .toMatchObject({ html: expect.stringContaining("waits for the signature on the Mac") });
  await action(request!.id, "decision.undo");
  await good();
  expect(load().letters[0]?.state).toBe("draft");
  expect(load().calls).not.toContain("release");
  expect((await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie)).body)
    .toMatchObject({ html: expect.not.stringContaining("waits for the signature on the Mac") });
});


it("never releases a tap seen only in the Manager transcript", async () => {
  save({ letters: [letter(garden, "Stack the pots.")] });
  await good();
  const [request] = await requests();
  const text = `[tap ${request!.id}] A (Send it)`;
  transcript.push({ id: "fern-agent-tap", at: ++clock, author: { kind: "agent", name: "fern-lane" }, kind: "text", text });
  expect((await show(request!.id)).answer).toBeNull();
  transcript.push({ id: "fern-pane-tap", at: ++clock, author: { kind: "principal", name: "sample-owner" }, kind: "text", text });
  expect((await show(request!.id)).answer).toMatchObject({ kind: "option", byOwner: false });
  await good();
  expect(load().letters[0]?.state).toBe("draft");
  expect(load().calls).not.toContain("release");
});

it("discards private and redacted drafts, and publishes changed, escaped history once", async () => {
  const sensitive = ["export ", "API", "_KEY", "=inventedvalue"].join("");
  const first = letter(garden, "MOON\nWORT and dried peat");
  const second = letter(pond, sensitive, "draft", "A <b>note</b>");
  const old = { ...letter("e".repeat(16), "Old porch", "sent"), time: first.time - 31 * day / 1000 };
  const incoming = letter("f".repeat(16), "<img src=x> and [shed](https://fern.example)", "read");
  save({ letters: [first, { ...second, time: first.time + 1 }, incoming, old] });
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
  expect(html).toContain("incoming · read");
  expect(html).not.toMatch(/<img|<a |inventedvalue|Old porch|dried peat/);
  expect(html.indexOf("A &lt;b&gt;note")).toBeLessThan(html.indexOf("&lt;img"));
  clock += 60_000;
  await good();
  expect((await readPage()).body).toEqual(r.body);
});

it("stops an active pass, retains the home stop and refuses a concurrent pass", async () => {
  const marker = file("stop");
  save({ letters: [letter(garden, "Set four pots here.")] });
  postWrapper(`if (process.argv[2] === "history") {
    writeFileSync(${JSON.stringify(file("entered"))}, "");
    await new Promise(resolve => setTimeout(resolve, 6000));
  }`);
  const first = pass();
  for (let waits = 0; waits < 200; waits++) {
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

it("only calls post stop when the stop file already exists", async () => {
  writeFileSync(file("stop"), "");
  await good();
  expect(load()).toMatchObject({ stopped: true, calls: ["stop"] });
});

it("refuses a settings file with loose permissions without running commands", async () => {
  chmodSync(file("settings.json"), 0o644);
  expect(await pass()).toMatchObject({ code: 1, log: expect.stringContaining("settings") });
  expect(load().calls).toBeUndefined();
});

it.each(["output", "time"])("bounds child %s and keeps child diagnostics out of the log", async bound => {
  postWrapper(`process.stderr.write("Fern porch confidential");
    if (process.argv[2] === "status") {
      ${bound === "output" ? 'await new Promise(resolve => process.stderr.write("x".repeat(13 * 1024 * 1024), resolve)); process.exit(0);'
        : "await new Promise(resolve => setTimeout(resolve, 60_000));"}
    }`);
  const result = await pass();
  expect(result.code).toBe(1);
  expect(result.log).toContain(bound === "output" ? "output-limit" : "timeout");
  expect(result.log).not.toContain("confidential");
});

it.skipIf(!realBin)("runs both directions with the real post and mailbox", async () => {
  const { home, ours, theirs, ourOwner, theirOwner } = realPair!;
  const config = JSON.parse(readFileSync(file("settings.json"), "utf8"));
  writeFileSync(file("settings.json"), JSON.stringify({ ...config, home, post: realBin }));
  await approvedSend(theirs, theirOwner, ["reed@cove", "The sample shed is open."]);
  const draft = await ours(["send", "larch@fern", "The sample pots will come tomorrow.", "--json"]);
  expect(draft.code).toBe(0);
  const { id } = JSON.parse(draft.stdout);
  await good();
  expect(await messages()).toEqual([expect.objectContaining({ text: "The sample shed is open.", level: "later" })]);
  const [request] = await requests();
  const exportedDraft = JSON.parse((await ours(["approval", id, "--json"])).stdout);
  expect(await show(request!.id)).toMatchObject({ letter: exportedDraft, letterDelivery: { state: "open" } });
  await action(request!.id, "decision.choose", { option: "A" });
  await good();
  expect(JSON.parse((await theirs(["read", "--json"])).stdout).letter).toBeNull();
  const exported = await ours(["approval", id, "--json"]);
  expect(exported.code).toBe(0);
  const signed = ourOwner.approve(JSON.parse(exported.stdout));
  expect((await ours(["release", id], JSON.stringify(signed))).code).toBe(0);
  expect(JSON.parse((await theirs(["read", "--json"])).stdout).letter).toMatchObject({
    text: "The sample pots will come tomorrow.", state: "read",
  });
  await good();
  expect((await show(request!.id)).status).toBe("settled");
});

it("keeps pre-signature history out of the bridge and owner page", async () => {
  save({ letters: [{ ...letter(garden, "Old private garden words.", "read"), owner_approved: false }] });
  await good();
  expect(await messages()).toEqual([]);
  const result = await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie);
  expect((result.body as { html: string }).html).not.toContain("Old private garden words.");
});

it.each([0, 1, 2])("recovers an opened letter after a crash at door part %i", async accepted => {
  const firstLine = "Fern fronds ".repeat(20).trimEnd();
  const secondLine = "m".repeat(2000 - firstLine.length);
  save({ letters: [letter(garden, firstLine + "\n" + secondLine, "new")] });
  const calls = file("door-attempts");
  wrapper("board", board, `if (process.argv[2] === "tell") {
    const {appendFileSync, readFileSync} = await import("node:fs");
    const {spawnSync} = await import("node:child_process");
    appendFileSync(${JSON.stringify(calls)}, "1");
    const attempt = readFileSync(${JSON.stringify(calls)}, "utf8").length;
    if (${accepted} > 0) {
      const result = spawnSync(process.execPath, [${JSON.stringify(board)}, ...process.argv.slice(2)],
        {input:readFileSync(0)});
      if (result.status !== 0) process.exit(74);
    }
    if (attempt >= ${accepted}) process.kill(process.ppid, "SIGKILL");
    process.exit(0);
  }`);
  expect(await pass()).toMatchObject({ signal: "SIGKILL" });
  expect(load().letters[0]?.state).toBe("read");
  expect(await messages()).toHaveLength(accepted);
  wrapper("board", board);
  if (accepted === 1) clock += 8 * day;
  const firstReceipts = await messages();
  await good();
  if (accepted === 1) {
    expect(firstReceipts).toHaveLength(0);
    expect(hub.store.db.prepare("SELECT count(*) AS n FROM outside_messages").get()).toEqual({ n: 2 });
  } else expect(await messages()).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: "Part 1 of 2\n" + firstLine }),
    expect.objectContaining({ text: "Part 2 of 2\n" + secondLine }),
  ]));
  wrapper("board", board, 'if (process.argv[2] === "tell") process.exit(74);');
  await good();
  expect(await messages()).toHaveLength(accepted === 1 ? 1 : 2);
});

it("recovers a letter opened by hand and distinguishes a second sender with the same id", async () => {
  const one = letter(garden, "The first shed is open.", "read");
  const two = { ...letter(garden, "The second shed is open.", "new"), from: "rush@mere", line: null };
  save({ letters: [one, two] });
  await good();
  expect(await messages()).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: one.text, from: "larch of fern (letter)" }),
    expect.objectContaining({ text: two.text, from: "rush of mere (letter)" }),
  ]));
  expect(load().letters.map(row => row.state)).toEqual(["read", "read"]);
  await good();
  expect(await messages()).toHaveLength(2);
});

it("files distinct decision topics when a different local sender uses the same id", async () => {
  save({ letters: [letter(garden, "The first draft.")] });
  await good();
  const [first] = await requests();
  save({ letters: [{ ...letter(garden, "The second draft."), from: "elm@dell" }] });
  await good();
  const rows = await requests() as { id: string; topic?: string }[];
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map(row => row.topic)).size).toBe(2);
  expect((await show(first!.id)).status).toBe("settled");
});

it("shows the full receiver line and discards when only that line changes", async () => {
  const draft = letter(garden, "Set four pots here.");
  save({ letters: [draft] });
  await good();
  const [request] = await requests();
  const line = draft.line;
  expect((await show(request!.id)).brief.blocks[0]?.text).toContain(line);
  const ask = hub.escalations.board().items.find(item => item.id === request!.id)!;
  const detail = await readCockpit(hub, "/api/cockpit/decisions/" + decisionIdOf(ask), ownerCookie);
  expect(detail.body).toMatchObject({
    blocks: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(line) })]),
  });
  await action(request!.id, "decision.choose", { option: "A" });
  const current = load();
  Object.assign(current.letters[0]!, { line: draft.to + "#" + "3".repeat(26) });
  save(current);
  await good();
  expect(load().letters[0]?.state).toBe("discarded");
  expect(load().calls).not.toContain("release");
});

it.each([[67, "The letter home or mailbox refused an operation."], [75, "The letter home or mailbox reached a limit."], [77, "The letter home or mailbox reached a limit."]])(
  "reports post exit %i once while it persists", async (code, sentence) => {
    save({ letters: [letter(garden, "Unopened sample.", "new")] });
    postWrapper(`if (process.argv[2] === "list") { process.stderr.write("Sample private words"); process.exit(${code}); }`);
    await good();
    await good();
    expect(await messages()).toEqual([expect.objectContaining({ text: sentence })]);
    const page = await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie);
    expect(page.body).toMatchObject({ html: expect.stringContaining("[Unopened letter, 16 bytes]") });
    expect((page.body as { html: string }).html).not.toContain("Unopened sample.");
  },
);

it("reads cached opened mail even when the mailbox is unavailable", async () => {
  save({ letters: [letter(garden, "An opened letter.", "read")] });
  postWrapper('if (process.argv[2] === "list") process.exit(76);');
  const result = await pass();
  expect(result).toMatchObject({ code: 1, log: expect.stringContaining("exit 76") });
  expect(await messages()).toEqual([expect.objectContaining({ text: "An opened letter." })]);
});

it("keeps the newest escaped letters under 4 MiB and counts the omissions", async () => {
  const rows = Array.from({ length: 140 }, (_, i) => ({
    ...letter(i.toString(16).padStart(16, "0"), "&".repeat(8000), "discarded", "Sample " + i),
    time: Math.floor(now / 1000) - 140 + i,
  }));
  save({ letters: rows });
  await good();
  const r = await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie);
  const { html } = r.body as { html: string };
  expect(Buffer.byteLength(html)).toBeLessThanOrEqual(4 * 1024 * 1024);
  const included = Array.from(html.matchAll(/Subject: Sample (\d+)/g), match => Number(match[1]));
  expect(included.length).toBeGreaterThan(0);
  expect(included).toEqual(rows.slice(-included.length).reverse().map(row => Number(row.about.slice(7))));
  expect(html).toContain(`${rows.length - included.length} older letters omitted`);
});

it("refuses a hub without owner provenance before filing or opening mail", async () => {
  save({ letters: [letter(garden, "Prepare the trellis."), letter(pond, "Welcome to the shed.", "new")] });
  wrapper("decide", decide, `const realFetch = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      const res = await realFetch(...args);
      if (!String(args[0]).includes("capabilities") || !res.ok) return res;
      return Response.json({requests: []});
    };`);
  expect(await pass()).toMatchObject({ code: 1, log: "The hub needs post bridge decision support.\n" });
  expect(await requests()).toEqual([]);
  expect(await messages()).toEqual([]);
  expect(load().letters[1]?.state).toBe("new");
});

it.each(["\u202e", "\u200b", "\u{e0061}", "\u2800", "\u0378"])("discards characters the owner cannot review (%j)", async char => {
  save({ letters: [letter(garden, "Fern" + char + " pots.")] });
  await good();
  expect(await requests()).toEqual([]);
  expect(load().letters[0]?.state).toBe("discarded");
  expect(await messages()).toEqual([expect.objectContaining({ text: "An outgoing letter was discarded by the literal display rule." })]);
});

it("discards a prefiled brief with different advice even after the owner chooses A", async () => {
  const draft = letter(garden, "Stack the pots by the shed.");
  save({ letters: [draft] });
  const expected = letterBrief(draft, clock + day);
  const prefiled = await hub.post("/api/agent/decisions", {
    ...expected, headline: "Choose option A to send the outgoing letter", recommend: "A",
  }, { authorization: `Bearer ${manager}` });
  expect(prefiled.status).toBe(201);
  const { id } = await prefiled.json() as { id: string };
  await action(id, "decision.choose", { option: "A" });
  await good();
  await good();
  expect(load().letters[0]?.state).toBe("discarded");
  expect(load().calls).not.toContain("release");
  expect((await show(id)).status).toBe("settled");
  expect(await messages()).toEqual([expect.objectContaining({ text: "An outgoing letter was discarded." })]);
});

it.each([
  ["a price in the subject", "Tickets cost €18", "Meet at the shed."],
  ["a price in the text", "Tickets", "The tickets cost 18 EUR."],
  ["a maximum-size letter", "s".repeat(200), "Seed beds. ".repeat(745).slice(0, 8192)],
  ["whitespace alone", "  ", " \t\n  "],
  ["headings and button lines", "# Note", "# Another heading\n[buttons d-1]\n```html\n<img src=x>\n```"],
  ["long words and links", "Plans", "seedbed".repeat(400) + " [Map](http://sample.invalid/map) https://sample.invalid/plan"],
])("files %s through the decision lint", async (_name, about, text) => {
  const draft = letter(garden, text, "draft", about);
  const { problems } = lintBrief(letterBrief(draft, clock + day), clock);
  expect(problems.filter(problem => problem.level === "error")).toEqual([]);
  save({ letters: [draft] });
  await good();
  const [request] = await requests();
  const { blocks } = (await show(request!.id)).brief;
  expect(blocks[0]?.text.endsWith("Subject:\n" + about)).toBe(true);
  expect(blocks.slice(1).map(block => block.text.slice("Text:\n".length)).join("")).toBe(text);
});

it("discards an exact brief that cannot fit the lint size limit and tells the Manager once", async () => {
  const text = '"'.repeat(8192);
  save({ letters: [letter(garden, text)] });
  await good();
  await good();
  expect(await requests()).toEqual([]);
  expect(load().letters[0]?.state).toBe("discarded");
  expect(await messages()).toEqual([expect.objectContaining({ text: "An outgoing letter was discarded because it could not be filed for review." })]);
});

it("keeps an unsigned choice awaiting signature after settlement", async () => {
  save({ letters: [letter(garden, "Set four pots here.")] });
  await good();
  const [request] = await requests();
  await action(request!.id, "decision.choose", { option: "A" });
  await settle(request!.id);
  await good();
  expect(load().letters[0]?.state).toBe("draft");
});

it("reports a discard when a decision is settled without an owner answer", async () => {
  save({ letters: [letter(garden, "Use the empty shed.")] });
  await good();
  const [request] = await requests();
  await settle(request!.id);
  await good();
  expect(load().letters[0]?.state).toBe("discarded");
  expect(await messages()).toEqual([expect.objectContaining({ text: "An outgoing letter was discarded." })]);
  // The settled row and its notice remain harmless on replay.
  await good();
  expect(await messages()).toHaveLength(1);
});

it("alerts once for a letter taken out of draft mode outside the bridge", async () => {
  save({ letters: [letter(garden, "The outside gate is open.")] });
  await good();
  const current = load();
  current.letters[0]!.state = "sent";
  current.letters.push(letter(pond, "Between two passes.", "sent"));
  save(current);
  await good();
  await good();
  expect(await messages()).toEqual(Array.from({ length: 2 }, () =>
    expect.objectContaining({ text: "An outgoing letter was sent without a bridge release." })));
  const result = await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie);
  expect((result.body as { html: string }).html.match(/sent without release/g)).toHaveLength(2);
});

it("checks private words added after filing before it releases", async () => {
  save({ letters: [letter(garden, "Use the cedar shelf.")] });
  await good();
  const [request] = await requests();
  writeFileSync(file("words"), "cedar shelf\n");
  await action(request!.id, "decision.choose", { option: "A" });
  await good();
  expect(load().letters[0]?.state).toBe("discarded");
  expect(load().calls).not.toContain("release");
  expect((await show(request!.id)).status).toBe("settled");
  expect(await messages()).toEqual([expect.objectContaining({ text: "An outgoing letter was discarded by the private word rule." })]);
});

it.each(["approval", "page scan"])("publishes with private words changed during the %s", async phase => {
  save({ letters: [
    letter(garden, "Use the cedar shelf.", "draft", "Cedar shelf"),
    letter(pond, "The cedar shelf is ready.", "read"),
  ] });
  await good();
  const [request] = await requests();
  await action(request!.id, "decision.choose", { option: "A" });
  const update = `writeFileSync(${JSON.stringify(file("words"))}, "cedar shelf\\n");`;
  if (phase === "approval") wrapper("decide", decide, `if (process.argv[2] === "show") ${update}`);
  else postWrapper(`if (process.argv[2] === "history") {
    const { existsSync } = await import("node:fs");
    const marker = ${JSON.stringify(file("first-history"))};
    if (existsSync(marker)) { ${update} }
    else writeFileSync(marker, "");
  }`);
  await good();
  expect(load().letters.find(l => l.id === garden)?.state).toBe(phase === "approval" ? "discarded" : "draft");
  const { body } = await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie);
  const { html } = body as { html: string };
  expect(html).toContain("[redacted]");
  expect(html).not.toMatch(/cedar shelf/i);
});

it("normalizes private words and ignores independent wrapping between and within words", async () => {
  writeFileSync(file("words"), "pale moss\nGrüne Straße\n");
  save({ letters: [letter(garden, "PA\nLE\nmoss"), letter(pond, "ＧＲＵ\u0308ＮＥ\tSTRASSE")] });
  await good();
  expect(await requests()).toEqual([]);
  expect(load().letters.map(l => l.state)).toEqual(["discarded", "discarded"]);
});

it("holds an unfiled draft through outages and starts its day at filing", async () => {
  save({ letters: [letter(garden, "Wait for the potting bench.")] });
  wrapper("decide", decide, 'if (process.argv[2] === "new") process.exit(1);');
  await pass();
  expect(await messages()).toEqual([expect.objectContaining({ text: "An outgoing letter is waiting for its owner decision to be filed." })]);
  clock += 2 * day;
  await pass(2 * day);
  expect(load().letters[0]?.state).toBe("draft");
  expect(await messages()).toHaveLength(1);
  wrapper("decide", decide);
  await good(2 * day);
  const [request] = await requests();
  expect((await show(request!.id)).brief).toMatchObject({ due: clock + day });
});

it("keeps running over a history larger than a child can return in one response", async () => {
  const many = Array.from({ length: 1700 }, (_, i) =>
    letter(i.toString(16).padStart(16, "0"), "x".repeat(8192), "discarded"));
  save({ letters: [...many, letter(garden, "A fresh draft.")] });
  await good();
  expect(await requests()).toHaveLength(1);
  const result = await readCockpit(hub, "/api/cockpit/pages/letters", ownerCookie);
  expect((result.body as { html: string }).html).toContain("older letters omitted");
}, 60_000);

it("uses literal sender arguments and gives other senders a turn after open failures", async () => {
  const incoming = Array.from({ length: 32 }, (_, i) => letter(i.toString(16).padStart(16, "0"), "Unreadable.", "new"));
  const qualified = { ...letter(pond, "A readable letter.", "new"), from: "rush@mere", line: null };
  const old = { ...letter(garden, "An old sender.", "read"), from: "--fern@cove", line: null };
  save({ letters: [...incoming, qualified, old] });
  postWrapper('if (process.argv[2] === "read" && !process.argv.includes("--")) process.exit(65); if (process.argv[2] === "read" && process.argv.some(a => a.startsWith("larch@fern/"))) process.exit(66);');
  await pass();
  expect(await messages()).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: qualified.text }), expect.objectContaining({ text: old.text }),
  ]));
}, 60_000);

it("recovers a lost filing from version one after its topic changes and its draft vanishes", async () => {
  save({ letters: [letter(garden, "A draft to review.")] });
  wrapper("decide", decide, `if (process.argv[2] === "new") {
    const {spawnSync} = await import("node:child_process");
    const {readFileSync} = await import("node:fs");
    spawnSync(process.execPath, [${JSON.stringify(decide)}, ...process.argv.slice(2)], {input:readFileSync(0)});
    process.exit(3);
  }`);
  await pass();
  const [request] = await requests();
  const { brief } = await show(request!.id);
  const restated = await fetch(hub.base + "/api/agent/decisions/" + request!.id, {
    method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${manager}` },
    body: JSON.stringify({ ...brief, topic: "A revised topic for the shed" }),
  });
  expect(restated.status).toBe(201);
  save({ letters: [] });
  wrapper("decide", decide);
  await good();
  expect(await requests()).toHaveLength(1);
  expect((await show(request!.id)).status).toBe("settled");
});

it("reports distinct refusals and omits the old unsigned missing count", async () => {
  const note = { time: Math.floor(clock / 1000), message: "REFUSED a letter: the sender's line was not added", reported: true, sender: "" };
  save({ letters: [], notices: [note] });
  await good();
  await good();
  expect(await messages()).toHaveLength(1);
  const missing = { ...note, missing: 2, message: "2 letter(s) from larch@fern are missing" };
  save({ letters: [], notices: [note, note, missing] });
  await good();
  await good();
  const delivered = await messages();
  expect(delivered).toEqual([
    expect.objectContaining({ text: "The letter home or mailbox refused an operation." }),
    expect.objectContaining({ text: "The letter home or mailbox refused an operation." }),
  ]);
});

async function settle(id: string) {
  const r = await hub.post("/api/agent/decisions/" + id + "/settle", {}, { authorization: `Bearer ${manager}` });
  expect(r.status).toBe(200);
}

it("requires the label the owner saw as well as an authentic A", async () => {
  save({ letters: [letter(garden, "The short ladder is ready.")] });
  await good();
  const [request] = await requests();
  await action(request!.id, "decision.choose", { option: "A" });
  wrapper("decide", decide, `const realFetch = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      const res = await realFetch(...args);
      if (!String(args[0]).endsWith(${JSON.stringify("/decisions/" + request!.id)}) || !res.ok) return res;
      const body = await res.json();
      body.request.answer.label = "Keep the letter";
      return Response.json(body);
    };`);
  await good();
  expect(load().letters[0]?.state).toBe("discarded");
  expect(load().calls).not.toContain("release");
});

it("allows visible emoji, umlauts, tabs and line breaks in an exact draft", async () => {
  const text = "Grüne Töpfe 🌿\n\tFour pots.";
  save({ letters: [letter(garden, text)] });
  await good();
  const [request] = await requests();
  expect((await show(request!.id)).brief.blocks[1]?.text).toBe("Text:\n" + text);
  await action(request!.id, "decision.choose", { option: "A" });
  await good();
  expect(load().letters[0]?.state).toBe("draft");
});

it("reports an external send after an unsigned choice leaves the draft unsealed", async () => {
  save({ letters: [letter(garden, "The side door is open.")] });
  await good();
  const [request] = await requests();
  await action(request!.id, "decision.choose", { option: "A" });
  await good();
  const current = load();
  expect(current.letters[0]?.state).toBe("draft");
  current.letters[0]!.state = "sent";
  save(current);
  postWrapper();
  await good();
  expect(await messages()).toContainEqual(expect.objectContaining({ text: "An outgoing letter was sent without a bridge release." }));
});

it("discards a draft with an invisible character in its saved receiver", async () => {
  save({ letters: [{ ...letter(garden, "The shed is ready."), to: "larch\u200b@fern" }] });
  await good();
  expect(await requests()).toEqual([]);
  expect(load().letters[0]?.state).toBe("discarded");
  expect(await messages()).toEqual([expect.objectContaining({ text: "An outgoing letter was discarded by the literal display rule." })]);
});
