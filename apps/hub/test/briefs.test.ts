// Decision briefs on the hub (ADR-0023 §5, §7): file markdown and JSON, refuse a vague brief, a worker's draft, a ref
// on the list, an answer typed to the manager, E8, E11, E12, withdraw, settle, the open cap, an audit row with no text,
// and the decisions frame carrying the brief. A temp data dir and a temp port; never a live hub.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lintBrief } from "@morndo/domain";
import { contractVersion, type DecisionView } from "@morndo/cockpit-api";
import { DecisionItemSchema } from "@morndo/protocol";
import { parseBriefMarkdown } from "../src/adapters/brief-template.ts";
import { ledgerReader } from "../src/adapters/ledger.ts";
import { EscalationService, type Watch } from "../src/application/escalation-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { addPerson, PEOPLE } from "./helpers/rights.ts";
import { expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { frameText } from "./http-crash-fixture.ts";
import type { RawData, WebSocket } from "ws";

const NOW = new Date(2026, 9, 1, 12).getTime();
const doc = readFileSync(new URL("../../../docs/agents/decision-requests.md", import.meta.url), "utf8");
const example = () => {
  const at = doc.indexOf("## An example");
  const open = doc.indexOf("```markdown\n", at);
  const close = doc.indexOf("\n```", open + 12);
  return doc.slice(open + "```markdown\n".length, close + 1);
};

let now = NOW;
let hub: InProcessHub;
let sent: { pane: string; text: string }[];
const extras: string[] = [];
const watch: Watch = { workers: () => [{ id: "%1", name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined };

async function boot(o: { ledger?: string } = {}) {
  now = NOW;
  sent = [];
  hub = await startInProcessHub({
    now: () => now, watch,
    ...(o.ledger ? { ledger: ledgerReader(o.ledger, () => now) } : {}),
    send: async (pane, text) => { sent.push({ pane, text }); return { problem: null, typedAt: now }; },
  });
}
afterEach(async () => {
  await hub?.close();
  for (const d of extras.splice(0)) rmSync(d, { recursive: true, force: true });
});

const manager = () => hub.agents.issue("manager", "manager").secret;
const worker = () => hub.agents.issue("lanes", "worker").secret;
const agent = (token: string, lane?: string) => ({
  call: (method: string, path: string, body?: { markdown?: string; json?: unknown }) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(lane ? { "x-morndo-lane": lane } : {}) };
    let payload: string | undefined;
    if (body?.markdown !== undefined) { headers["content-type"] = "text/markdown"; payload = body.markdown; }
    else if (body?.json !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body.json); }
    return fetch(hub.base + path, { method, headers, ...(payload === undefined ? {} : { body: payload }) });
  },
});

function frames(ws: WebSocket) {
  const seen: Record<string, unknown>[] = [];
  const waiters: { t: string; resolve: (m: Record<string, unknown>) => void }[] = [];
  ws.on("message", (d: RawData) => {
    const m = JSON.parse(frameText(d)) as Record<string, unknown>;
    seen.push(m);
    const i = waiters.findIndex(w => w.t === m.t);
    if (i !== -1) { waiters[i]?.resolve(m); waiters.splice(i, 1); }
  });
  const next = (t: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const had = seen.find(m => m.t === t);
    if (had) return resolve(had);
    waiters.push({ t, resolve });
    setTimeout(() => reject(new Error(`no ${t} frame`)), 3000);
  });
  return { next };
}

const json = (r: Response) => r.json() as Promise<Record<string, unknown>>;
const briefJson = () => {
  const parsed = parseBriefMarkdown(example());
  const lint = lintBrief(parsed.draft, NOW);
  if (!lint.brief) throw new Error(lint.problems.map(p => p.code).join(","));
  return lint.brief;
};


it("restricts PNG GET and HEAD to the owner of the exact decision version", async () => {
  await boot();
  const token = manager();
  const owner = await signedCookie(hub);
  const member = await addPerson(hub, { ...PEOPLE.ben, grants: {} });
  async function file(path: string) {
    const encoded = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const part = { kind: "picture", file: "dot", caption: "First pass", alt: "A dot" };
    const today = { ...part, figure: { value: "12 steps", note: "Trial" } };
    const after = { kind: "text", text: "Finish", figure: { value: "3 steps" } };
    const response = await fetch(hub.base + "/api/agent/decisions" + path, {
      method: path ? "PUT" : "POST", headers: { authorization: "Bearer " + token, "content-type": "application/vnd.morndo.brief+json" },
      body: JSON.stringify({ brief: { json: { ...briefJson(), blocks: [part, { kind: "comparison", today, after }] } }, pictures: { dot: encoded } }),
    });
    expect(response.status).toBe(201);
    hub.escalations.poll();
    const queue = await readCockpit(hub, "/api/cockpit/decisions", owner);
    const id = (queue.body as { items: { id: string }[] }).items.find(i => i.id.startsWith((path.slice(1) || "d-1") + "--"))!.id;
    const detail = await readCockpit(hub, "/api/cockpit/decisions/" + id, owner);
    expect(detail.body).toMatchObject({ blocks: [{ kind: "picture" }, { today: { kind: "picture", figure: today.figure }, after }] });
    const first = (detail.body as { blocks: { id: string }[] }).blocks[0]!;
    return { base: hub.base + "/api/cockpit/decisions/" + id + "/pictures/", picture: first.id };
  }
  const one = await file("");
  const path = one.base + one.picture;
  const stored = hub.store.brief("d-1")!.brief;
  const known = stored.blocks![0]!;
  const future = { kind: "diagram" };
  hub.store.db.prepare("UPDATE decision_briefs SET brief=? WHERE id='d-1'").run(JSON.stringify({
    ...stored, blocks: [future, { kind: "comparison", today: future, after: future }, known],
  }));
  hub.escalations.poll();
  const queue = await readCockpit(hub, "/api/cockpit/decisions", owner);
  const current = (queue.body as { items: { id: string }[] }).items[0]!.id;
  const compatible = await readCockpit(hub, "/api/cockpit/decisions/" + current, owner);
  expect(compatible.body).toMatchObject({ blocks: [known] });
  hub.store.db.prepare("UPDATE decision_briefs SET brief=? WHERE id='d-1'").run(JSON.stringify(stored));
  hub.escalations.poll();
  const get = (url: string, method = "GET", cookie = owner) => fetch(url, { method, headers: { cookie: "__Host-morndo=" + cookie } });
  expect((await fetch(path)).status).toBe(401);
  expect((await get(path, "GET", member)).status).toBe(404);
  const head = await get(path, "HEAD");
  expect(head.status).toBe(200);
  expect(head.headers.get("content-type")).toBe("image/png");
  expect(head.headers.get("cockpit-contract")).toBe(contractVersion);
  expect(head.headers.get("cache-control")).toBe("private, no-store");
  expect(head.headers.get("x-content-type-options")).toBe("nosniff");
  expect(head.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  expect((await head.arrayBuffer()).byteLength).toBe(0);
  expect((await (await get(path)).arrayBuffer()).byteLength).toBeGreaterThan(0);
  const two = await file("/d-1");
  expect((await get(path)).status).toBe(404);
  expect((await get(two.base + one.picture)).status).toBe(404);
  expect((await get(two.base + two.picture)).status).toBe(200);
  expect((await agent(token).call("POST", "/api/agent/decisions", { markdown: example() })).status).toBe(201);
  expect((await get(path.replace("d-1--", "d-2--"))).status).toBe(404);
  // Simulate a key that is no longer in the keyring.
  const row = hub.store.db.prepare("SELECT bytes FROM brief_pictures WHERE id = ?").get(two.picture) as { bytes: Buffer };
  const lost = row.bytes.toString("ascii").replace(/^s1\.[^.]+/, "s1.absent");
  hub.store.db.prepare("UPDATE brief_pictures SET bytes = ? WHERE id = ?").run(Buffer.from(lost), two.picture);
  const missing = await get(two.base + two.picture);
  expect(missing.status).toBe(404);
  expect(await missing.text()).not.toContain(two.picture);
});

describe("filing a brief", () => {
  it("opens the whole case, redacts the new words and leaves the headline on the card", async () => {
    await boot();
    const brief = briefJson();
    const sample = "sk-ant-" + "z".repeat(30);
    brief.whyNow = "Review " + sample;
    const blocks = [{ kind: "example", text: "  **check** " + sample }, { kind: "copy", text: "  Ready.  " }];
    const api = agent(manager());
    const refused = await api.call("POST", "/api/agent/decisions", { json: { ...brief, blocks: [{ kind: "copy", text: sample }] } });
    expect(refused.status).toBe(422);
    expect(await json(refused)).toMatchObject({ problems: [expect.objectContaining({ where: "blocks[0].text" })] });
    expect((await api.call("POST", "/api/agent/decisions", { json: { ...brief, blocks } })).status).toBe(201);
    hub.escalations.poll();
    const cookie = await signedCookie(hub);
    const queue = await readCockpit(hub, "/api/cockpit/decisions", cookie);
    const id = (queue.body as { items: { id: string }[] }).items[0]!.id;
    const result = await readCockpit(hub, "/api/cockpit/decisions/" + id, cookie);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      // This case commits contractor spend. Keep its choices on the decision page.
      approveLabel: "",
      options: expect.arrayContaining([expect.objectContaining({ recommended: true })]),
      contextKind: "markdown",
      context: [brief.ask.text, "**Alternative:** " + brief.ask.alternative, "**Main uncertainty:** " + brief.ask.uncertainty].join("\n\n"),
      blocks: [{ kind: "example", text: "  **check** [redacted]" }, blocks[1]],
      cardContext: brief.headline, ifNoAnswer: brief.ifNoAnswer,
      sections: ["Why now", "Options compared", "Why the recommendation", "Risk and control",
        "What your approval allows", "Evidence"].map(title => expect.objectContaining({ title })),
    });
    expect(JSON.stringify(result.body)).toContain("Review [redacted]");
    expect(JSON.stringify(queue.body)).not.toContain(brief.ask.text);
    expect(JSON.stringify(queue.body)).not.toContain("**check**");
  });

  it("accepts the guide's markdown and older JSON, and a dry run stores nothing", async () => {
    await boot();
    const token = manager();
    const api = agent(token);
    const filed = await api.call("POST", "/api/agent/decisions", { markdown: example() });
    expect(filed.status).toBe(201);
    const body = await json(filed);
    expect(body.id).toBe("d-1");
    expect(body.version).toBe(1);
    expect(body.warnings).toEqual([]);
    const again = await api.call("POST", "/api/agent/decisions?dry=1", { markdown: example() });
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ dry: true, warnings: [] });
    expect(hub.store.currentBriefs()).toHaveLength(1);
    const older = briefJson();
    delete older.numbers;
    const asJson = await api.call("POST", "/api/agent/decisions", { json: older });
    expect(asJson.status).toBe(201);
    expect((await json(asJson)).id).toBe("d-2");
    expect(hub.store.brief("d-2")?.brief).toEqual(older);
    hub.escalations.poll();
    const cookie = await signedCookie(hub);
    const queue = await readCockpit(hub, "/api/cockpit/decisions", cookie);
    const id = (queue.body as { items: { id: string }[] }).items.find(i => i.id.startsWith("d-2--"))!.id;
    const result = await readCockpit(hub, "/api/cockpit/decisions/" + id, cookie);
    expect(expectContract<DecisionView>("DecisionView", result.status, result.body).numbers).toEqual([]);
  });

  it("projects numbers as plain text in order and redacts all four strings", async () => {
    await boot();
    const brief = briefJson();
    const sample = "sk-ant-" + "z".repeat(30);
    const numbers = [
      { label: sample, value: sample, checkedBy: sample, where: sample },
      { label: "Rows \\| day", value: "**412**", checkedBy: "*Aster Vale*", where: "`count.sql` on the read copy" },
      { label: "Export size", value: "16 KiB", checkedBy: "_Aster Vale_", where: "[export](https://example.com/export)" },
      { label: "Queue size", value: "11", checkedBy: null, where: null },
    ];
    const api = agent(manager());
    const filed = await api.call("POST", "/api/agent/decisions", { json: { ...brief, numbers } });
    expect(filed.status, await filed.clone().text()).toBe(201);
    expect(hub.store.brief("d-1")?.brief).toMatchObject({ numbers });
    hub.escalations.poll();
    const cookie = await signedCookie(hub);
    const queue = await readCockpit(hub, "/api/cockpit/decisions", cookie);
    const id = (queue.body as { items: { id: string }[] }).items[0]!.id;
    const result = await readCockpit(hub, "/api/cockpit/decisions/" + id, cookie);
    const view = expectContract<DecisionView>("DecisionView", result.status, result.body);
    expect(view.numbers).toEqual([
      { label: "[redacted]", value: "[redacted]", sub: "Checked by [redacted], [redacted]", money: null },
      { label: "Rows | day", value: "412", sub: "Checked by Aster Vale, count.sql on the read copy", money: null },
      { label: "Export size", value: "16 KiB", sub: "Checked by Aster Vale, export", money: null },
      { label: "Queue size", value: "11", sub: "Not checked", money: null },
    ]);
    expect(view.provenance).toBeNull();
    const legacy = await readCockpit(hub, "/api/escalations", cookie);
    const legacyItem = DecisionItemSchema.parse((legacy.body as { items: unknown[] }).items[0]);
    expect(legacyItem.brief).toMatchObject({ numbers: [
      { label: "[redacted]", value: "[redacted]", checkedBy: "[redacted]", where: "[redacted]" }, ...numbers.slice(1),
    ] });
    expect(legacyItem.details).toContain("| [redacted] | [redacted] | [redacted] | [redacted] |");
    expect(legacyItem.details).toContain("| Rows \\| day | **412** | *Aster Vale* | `count.sql` on the read copy |");
    expect(JSON.stringify(legacy.body)).not.toContain(sample);
  });

  it.each([
    { raw: "27", where: "numbers" },
    { raw: [null], where: "numbers[0]" },
    { raw: [{ label: "Trial size", value: 27, checkedBy: null, where: null }], where: "numbers[0].value" },
    { raw: [{ label: "Trial size", value: "27", checkedBy: [], where: null }], where: "numbers[0].checkedBy" },
    { raw: [{ label: "Trial size", value: "27", checkedBy: "Aster Vale", where: {} }], where: "numbers[0].where" },
  ])("refuses a wrong JSON type at $where", async ({ raw, where }) => {
    await boot();
    const api = agent(manager());
    const refused = await api.call("POST", "/api/agent/decisions", { json: { ...briefJson(), numbers: raw } });
    expect(refused.status).toBe(422);
    expect(await json(refused)).toMatchObject({ error: "brief_refused", warnings: [], problems: [{ level: "error", where }] });
    expect(hub.store.currentBriefs()).toEqual([]);
  });

  it.each([null, ""])("refuses a JSON number checked without a source (%j)", async where => {
    await boot();
    const numbers = [{ label: "Trial size", value: "27", checkedBy: "Aster Vale", where }];
    const api = agent(manager());
    const refused = await api.call("POST", "/api/agent/decisions", { json: { ...briefJson(), numbers } });
    expect(refused.status).toBe(422);
    expect(await json(refused)).toMatchObject({
      error: "brief_refused", problems: [{ level: "error", where: "numbers[0].where" }],
    });
    expect(hub.store.currentBriefs()).toEqual([]);
  });

  it("stores no source for an unchecked JSON number", async () => {
    await boot();
    const number = { label: "Trial size", value: "27", checkedBy: null, where: "Trial log" };
    const api = agent(manager());
    const filed = await api.call("POST", "/api/agent/decisions", { json: { ...briefJson(), numbers: [number] } });
    expect(filed.status).toBe(201);
    const id = (await json(filed)).id as string;
    expect(hub.store.brief(id)?.brief).toMatchObject({ numbers: [{ ...number, where: null }] });
  });

  it("a vague brief is 422 with the problem codes and nothing is stored", async () => {
    await boot();
    const vague = example().replace("recommend: b\n", "").replace(" | C · Buy a hosted add-on", "");
    const res = await agent(manager()).call("POST", "/api/agent/decisions", { markdown: vague });
    expect(res.status).toBe(422);
    const body = await json(res);
    expect(body.error).toBe("brief_refused");
    const codes = (body.problems as { code: string }[]).map(p => p.code);
    expect(codes).toContain("no_recommendation");
    expect(codes).toContain("table_columns");
    expect(hub.store.currentBriefs()).toEqual([]);
    expect(hub.store.audit().some(a => a.type.startsWith("Brief"))).toBe(false);
  });

  it("a worker's brief is a draft the principal does not see until the manager forwards it", async () => {
    await boot();
    const lane = worker();
    const filed = await agent(lane, "builder").call("POST", "/api/agent/decisions", { markdown: example() });
    expect(filed.status).toBe(201);
    const id = (await json(filed)).id as string;
    const cookie = await hub.cookie();
    const board = await json(await fetch(`${hub.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } }));
    expect(board.items).toEqual([]);
    const hidden = await agent(manager()).call("GET", "/api/agent/decisions");
    expect((await json(hidden)).requests).toEqual([]);
    const drafts = await agent(manager()).call("GET", "/api/agent/decisions?drafts=1");
    expect((await json(drafts)).requests).toMatchObject([{ id, status: "draft" }]);
    const forwarded = await agent(manager()).call("POST", `/api/agent/decisions/${id}/forward`);
    expect(forwarded.status).toBe(200);
    const shown = await json(await fetch(`${hub.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } }));
    expect(shown.items).toMatchObject([{ id, draftedBy: "builder", asker: { kind: "manager" }, brief: { topic: "Support inbox triage" } }]);
    expect((await agent(lane, "builder").call("POST", `/api/agent/decisions/${id}/forward`)).status).toBe(403);
  });

  it("a ref is the list item, and the list decides whether it is open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-brief-ledger-"));
    extras.push(dir);
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ needsYou: [{ id: "ny-400", kind: "tap", question: "How should triage work?" }], needsYouClosed: [] }));
    await boot({ ledger: path });
    const markdown = example().replace("project: support\n", "project: support\nref: ny-400\n");
    const filed = await agent(manager()).call("POST", "/api/agent/decisions", { markdown });
    expect(filed.status).toBe(201);
    expect((await json(filed)).id).toBe("ny-400");
    const cookie = await hub.cookie();
    const open = await json(await fetch(`${hub.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } }));
    expect(open.items).toMatchObject([{ id: "ny-400", tracking: "ledger", status: "open", brief: { recommend: "b" } }]);
    writeFileSync(path, JSON.stringify({ needsYou: [], needsYouClosed: [{ id: "ny-400", question: "How should triage work?", answer: "kept manual triage", closedAt: new Date(now).toISOString() }] }));
    hub.escalations.poll();
    const closed = await json(await fetch(`${hub.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } }));
    expect(closed.items).toMatchObject([{ id: "ny-400", status: "settled" }]);
    const taken = await agent(manager()).call("POST", "/api/agent/decisions", { markdown });
    expect(taken.status).toBe(422);
    expect(await json(taken)).toMatchObject({ error: "brief_refused", problems: [
      { code: "already_answered", where: "headline", text: expect.stringContaining("kept manual triage") },
    ] });
  });

  it.each(["dry run", "new brief", "forward"])("reads a new list closure before checking a %s", async mode => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-brief-ledger-"));
    extras.push(dir);
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ needsYou: [{ id: "ny-410", kind: "tap", question: "How should triage work?" }], needsYouClosed: [] }));
    await boot({ ledger: path });
    const api = agent(manager());
    const markdown = example();
    const withRef = markdown.replace("project: support\n", "project: support\nref: ny-410\n");
    expect((await api.call("POST", "/api/agent/decisions", { markdown: withRef })).status).toBe(201);
    let response: () => Promise<Response>;
    if (mode === "forward") {
      const draft = await agent(worker(), "sprout").call("POST", "/api/agent/decisions", { markdown });
      expect(draft.status).toBe(201);
      expect((await json(draft)).id).toBe("d-1");
      response = () => api.call("POST", "/api/agent/decisions/d-1/forward");
    } else {
      const query = mode === "dry run" ? "?dry=1" : "";
      response = () => api.call("POST", "/api/agent/decisions" + query, { markdown });
    }
    writeFileSync(path, JSON.stringify({ needsYou: [], needsYouClosed: [
      { id: "ny-410", question: "How should triage work?", answer: "Kept manual triage.", closedAt: new Date(now).toISOString() },
    ] }));
    expect(hub.store.brief("ny-410")?.state).toBe("open");
    const next = hub.store.peekBriefNumber();
    const repeat = await response();
    expect(repeat.status).toBe(422);
    expect(await json(repeat)).toMatchObject({ problems: [
      { code: "already_answered", text: expect.stringMatching(/^ny-410 .*Kept manual triage\./) },
    ] });
    expect(hub.store.peekBriefNumber()).toBe(next);
    expect(hub.store.brief("ny-410")?.state).toBe("settled");
    if (mode === "forward") expect(hub.store.brief("d-1")?.state).toBe("draft");
  });

  it("explains how to reopen without the earlier answer's ref", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-brief-ledger-"));
    extras.push(dir);
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ needsYou: [{ id: "ny-420", kind: "tap", question: "How should triage work?" }], needsYouClosed: [] }));
    await boot({ ledger: path });
    const api = agent(manager());
    const markdown = example();
    const withRef = markdown.replace("project: support\n", "project: support\nref: ny-420\n");
    expect((await api.call("POST", "/api/agent/decisions", { markdown: withRef })).status).toBe(201);
    writeFileSync(path, JSON.stringify({ needsYou: [], needsYouClosed: [
      { id: "ny-420", question: "How should triage work?", answer: "Kept manual triage.", closedAt: new Date(now).toISOString() },
    ] }));
    expect((await api.call("GET", "/api/agent/decisions")).status).toBe(200);
    const repeat = await api.call("POST", "/api/agent/decisions", { markdown: withRef });
    expect(repeat.status).toBe(422);
    expect(await json(repeat)).toMatchObject({ problems: [{
      code: "already_answered",
      text: expect.stringContaining("If it is really open again, file it without the ref and with --again ny-420"),
    }] });
    const again = await api.call("POST", "/api/agent/decisions?again=ny-420", { markdown });
    expect(again.status).toBe(201);
    expect((await json(again)).id).toBe("d-1");
    expect(hub.store.brief("d-1")?.ref).toBeNull();
  });
});

describe("an answer", () => {
  it("goes to the manager as a tap line, a second answer is refused, and a restate refuses the old version", async () => {
    await boot();
    const token = manager();
    const api = agent(token);
    expect((await api.call("POST", "/api/agent/decisions", { markdown: example() })).status).toBe(201);
    const cookie = await hub.cookie();
    const headers = { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN, "content-type": "application/json" };
    const before = await json(await fetch(`${hub.base}/api/escalations`, { headers }));
    const version = (before.items as { version: string }[])[0]?.version ?? "";
    const answer = (key: string, seen: string, requestId: string) =>
      hub.post("/api/escalations/d-1/answer", { key, requestId, seen }, { cookie: `__Host-morndo=${cookie}` });
    const first = await answer("b", version, randomUUID());
    expect(first.status).toBe(200);
    expect(sent).toEqual([{ pane: "%1", text: "[tap d-1] b (Extend the triage script)" }]);
    expect((await answer("a", version, randomUUID())).status).toBe(409);
    now += 60_000;
    const restated = await api.call("PUT", "/api/agent/decisions/d-1", { markdown: example() });
    expect(restated.status).toBe(201);
    expect((await json(restated)).version).toBe(2);
    const stale = await answer("b", version, randomUUID());
    expect(stale.status).toBe(409);
    expect((await json(stale)).error).toBe("changed");
  });

  it("a decision on v1 does not answer v2 after a restart, and the decisions frame carries the brief", async () => {
    await boot();
    const api = agent(manager());
    expect((await api.call("POST", "/api/agent/decisions", { markdown: example() })).status).toBe(201);
    const cookie = await hub.cookie();
    const headers = { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN };
    const before = await json(await fetch(`${hub.base}/api/escalations`, { headers }));
    const version = (before.items as { version: string }[])[0]?.version ?? "";
    expect((await hub.post("/api/escalations/d-1/answer", { key: "b", requestId: randomUUID(), seen: version }, { cookie: `__Host-morndo=${cookie}` })).status).toBe(200);
    expect(sent).toEqual([{ pane: "%1", text: "[tap d-1] b (Extend the triage script)" }]);
    now += 60_000;
    expect((await api.call("PUT", "/api/agent/decisions/d-1", { markdown: example() })).status).toBe(201);
    const restarted = new EscalationService({
      watch, ledger: null, store: hub.store, managerName: "manager", now: () => now,
      send: async () => ({ problem: null, typedAt: now }),
      briefs: () => hub.briefs.sightings(),
    });
    restarted.poll();
    expect(restarted.board().items.find(i => i.id === "d-1")).toMatchObject({ status: "open", decision: null, briefVersion: 2 });
    const ws = await hub.socket("/api/feed", cookie);
    const feed = frames(ws);
    ws.send(JSON.stringify({ t: "hello" }));
    const frame = await feed.next("decisions");
    const item = (frame.items as { id: string; brief: { topic: string } | null }[]).find(i => i.id === "d-1");
    expect(item?.brief?.topic).toBe("Support inbox triage");
    ws.close();
  });
});

describe("closing a brief", () => {
  it("withdraw and settle leave the list, and the twenty-first open brief is refused", async () => {
    await boot();
    const api = agent(manager());
    const filed = await api.call("POST", "/api/agent/decisions", { markdown: example() });
    expect((await api.call("POST", "/api/agent/decisions/d-1/withdraw", { json: { why: "the slot was cancelled" } })).status).toBe(200);
    const cookie = await hub.cookie();
    const gone = await json(await fetch(`${hub.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } }));
    expect(gone.items).toMatchObject([{ id: "d-1", status: "settled", resolution: "the slot was cancelled" }]);
    expect(filed.status).toBe(201);
    const body = briefJson();
    for (let n = 0; n < 20; n++) expect((await api.call("POST", "/api/agent/decisions", { json: body })).status).toBe(201);
    const cap = await api.call("POST", "/api/agent/decisions", { json: body });
    expect(cap.status).toBe(409);
    expect((await json(cap)).error).toBe("too_many_open");
  });

  it("the audit row names the id, version, asker and token, and not the brief's text", async () => {
    await boot();
    expect((await agent(manager()).call("POST", "/api/agent/decisions", { markdown: example() })).status).toBe(201);
    const row = hub.store.audit().find(a => a.type === "BriefFiled");
    expect(row?.body).toMatchObject({ type: "BriefFiled", id: "d-1", version: 1, asker: { kind: "manager", name: "manager" } });
    const text = JSON.stringify(row?.body);
    expect(text).not.toContain("Support inbox triage");
    expect(text).not.toContain("$2,400");
    expect(text).not.toContain("contractor");
  });
});
