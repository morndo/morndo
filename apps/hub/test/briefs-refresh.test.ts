// #refresh must not store a temporary board status. A ref the list does not have yet is "missing"; past the grace
// window the board calls that settled, but that is not a decision. Only a real terminal state (the list closed it,
// or the ask expired for a reason other than "missing") is written on the row. The ny-401 sequence from review #45.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEDGER_GRACE_MS } from "@morndo/domain";
import { ledgerReader } from "../src/adapters/ledger.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import type { Watch } from "../src/application/escalation-service.ts";

const NOW = new Date(2026, 9, 1, 12).getTime();
const doc = readFileSync(new URL("../../../docs/agents/decision-requests.md", import.meta.url), "utf8");
const example = () => {
  const at = doc.indexOf("## An example");
  const open = doc.indexOf("```markdown\n", at);
  const close = doc.indexOf("\n```", open + 12);
  return doc.slice(open + "```markdown\n".length, close + 1);
};
const withRef = (ref: string) => example().replace("project: support\n", `project: support\nref: ${ref}\n`);

let now = NOW;
let hub: InProcessHub;
const extras: string[] = [];
const watch: Watch = { workers: () => [{ id: "%1", name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined };

async function boot(ledger: string) {
  now = NOW;
  hub = await startInProcessHub({ now: () => now, watch, ledger: ledgerReader(ledger, () => now) });
}
afterEach(async () => {
  await hub?.close();
  for (const d of extras.splice(0)) rmSync(d, { recursive: true, force: true });
});

const manager = () => hub.agents.issue("manager", "manager").secret;
const call = (method: string, path: string, body?: { markdown?: string }) => {
  const headers: Record<string, string> = { authorization: `Bearer ${manager()}`, ...(body ? { "content-type": "text/markdown" } : {}) };
  return fetch(hub.base + path, { method, headers, ...(body ? { body: body.markdown } : {}) });
};
const json = (r: Response) => r.json() as Promise<Record<string, unknown>>;

describe("when a missing list item's ten minutes start", () => {
  const owner = { kind: "manager", name: "manager", token: "sample-m" } as const;
  const lane = { kind: "worker", name: "sprout", token: "sample-w" } as const;
  const ref = "ny-518";
  const request = (text = withRef(ref)) => ({ kind: "markdown" as const, text });

  let dir: string;
  let path: string;
  const start = () => startInProcessHub({
    dataDir: join(dir, "data"), now: () => now, watch, ledger: ledgerReader(path, () => now),
  });
  beforeEach(async () => {
    now = NOW;
    dir = mkdtempSync(join(tmpdir(), "brief-list-"));
    extras.push(dir);
    path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    hub = await start();
  });

  function file(actor: typeof owner | typeof lane = owner, body = request()) {
    const result = hub.briefs.file(body, actor, false);
    if (result.ok !== "filed") throw new Error(JSON.stringify(result));
    return result;
  }

  function status(id: string) {
    hub.escalations.poll();
    return hub.escalations.board().items.find(item => item.id === id)?.status;
  }

  function addItem() {
    writeFileSync(path, JSON.stringify({ needsYou: [{ id: ref, kind: "tap", question: "How should triage work?" }], needsYouClosed: [] }));
  }

  it.each([
    { route: "fresh ref", reuse: false, restart: false },
    { route: "restart after forwarding", reuse: false, restart: true },
    { route: "withdrawn ref", reuse: true, restart: false },
    { route: "withdrawn ref and restart", reuse: true, restart: true },
  ])("gives an hour-old draft ten minutes from forwarding ($route)", async ({ reuse, restart }) => {
    if (reuse) {
      const earlier = file();
      expect(hub.briefs.withdraw(owner, earlier.id, "Plans changed")).toMatchObject({ ok: true });
    }
    const draft = file(lane);
    now += 60 * 60_000;
    const forwarded = hub.briefs.forward(owner, draft.id);
    expect(forwarded).toMatchObject({ ok: true, id: ref, version: reuse ? 2 : 1 });
    expect(hub.store.brief(ref)?.filedAt).toBe(NOW);
    expect.soft(status(ref)).toBe("open");
    if (restart) {
      now += 60_000;
      await hub.close();
      hub = await start();
    }
    now = NOW + 60 * 60_000 + LEDGER_GRACE_MS - 1;
    expect.soft(status(ref)).toBe("open");
    now += 1;
    expect(status(ref)).toBe("settled");
  });

  it("a missing item can be added during the ten minutes after forwarding", () => {
    const draft = file(lane);
    now += 60 * 60_000;
    expect(hub.store.brief(draft.id)?.state).toBe("draft");
    expect(hub.briefs.forward(owner, draft.id)).toMatchObject({ ok: true, warnings: [
      { text: expect.stringMatching(/ten minutes.*unless.*add/i) },
    ] });
    now += LEDGER_GRACE_MS - 1;
    expect.soft(status(ref)).toBe("open");
    addItem();
    now += 1;
    expect(status(ref)).toBe("open");
  });

  it("a restated draft still waits for forwarding and can be withdrawn and refiled without ref", () => {
    const draft = file(lane);
    now += LEDGER_GRACE_MS;
    expect(hub.briefs.restate(draft.id, request(example()), lane, false)).toMatchObject({ problem: "bad_ref" });
    const updated = hub.briefs.restate(draft.id, request(), lane, false);
    expect.soft(updated).toMatchObject({ ok: "filed", warnings: [
      { text: expect.stringMatching(/draft.*ten minutes after forwarding.*unless.*withdraw.*file.*without.*ref/i) },
    ] });
    now += LEDGER_GRACE_MS;
    expect(status(draft.id)).toBeUndefined();
    expect(hub.briefs.withdraw(lane, draft.id, "Replace the draft")).toMatchObject({ ok: true });
    const replacement = file(lane, request(example()));
    expect(hub.briefs.forward(owner, replacement.id)).toMatchObject({ ok: true, warnings: [] });
    now += LEDGER_GRACE_MS;
    expect(status(replacement.id)).toBe("open");
  });

  it("restating a forwarded request gives the new version exactly ten minutes", () => {
    const draft = file(lane);
    now += 60_000;
    expect(hub.briefs.forward(owner, draft.id)).toMatchObject({ ok: true });
    now += LEDGER_GRACE_MS;
    expect(status(ref)).toBe("settled");
    const updated = hub.briefs.restate(ref, request(), owner, false);
    expect.soft(updated).toMatchObject({ ok: "filed", warnings: [
      { text: expect.stringMatching(/ten minutes after restating.*unless.*add/i) },
    ] });
    now += LEDGER_GRACE_MS - 1;
    expect(status(ref)).toBe("open");
    now += 1;
    expect(status(ref)).toBe("settled");
  });

  it("restating an open request starts a new ten minutes to add the item", () => {
    file();
    now += LEDGER_GRACE_MS + 1;
    expect(status(ref)).toBe("settled");
    const updated = hub.briefs.restate(ref, request(), owner, false);
    expect.soft(updated).toMatchObject({ ok: "filed", warnings: [
      { text: expect.stringMatching(/ten minutes after restating.*unless.*add.*withdraw.*file.*without.*ref/i) },
    ] });
    now += LEDGER_GRACE_MS - 1;
    expect(status(ref)).toBe("open");
    addItem();
    now += 1;
    expect(status(ref)).toBe("open");
  });

  it("the manager can withdraw and refile a restated request without the ref", () => {
    file();
    expect(hub.briefs.restate(ref, request(example()), owner, false)).toMatchObject({ problem: "bad_ref" });
    const updated = hub.briefs.restate(ref, request(), owner, false);
    expect.soft(updated).toMatchObject({ ok: "filed", warnings: [
      { text: expect.stringMatching(/withdraw.*file.*without.*ref/i) },
    ] });
    expect(hub.briefs.withdraw(owner, ref, "File independently")).toMatchObject({ ok: true });
    const replacement = file(owner, request(example()));
    now += LEDGER_GRACE_MS;
    expect(status(replacement.id)).toBe("open");
  });
});

describe("refreshing a ref the list does not have yet", () => {
  it("warns for a missing ref and settles only that ask after ten minutes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-brief-ledger-"));
    extras.push(dir);
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    await boot(path);
    const filed = await call("POST", "/api/agent/decisions", { markdown: withRef("ny-405") });
    expect(filed.status).toBe(201);
    expect.soft((await json(filed)).warnings).toMatchObject([
      { level: "warning", where: "ref", text: expect.stringMatching(/ny-405.*ten minutes.*unless.*withdraw the (draft|request).*without the ref/i) },
    ]);
    const plain = await json(await call("POST", "/api/agent/decisions", { markdown: example() }));
    expect(plain.warnings).toEqual([]);
    const status = (id: string) => hub.escalations.board().items.find(item => item.id === id)?.status;
    now += 10 * 60_000 - 1;
    hub.escalations.poll();
    expect(status("ny-405")).toBe("open");
    now += 1;
    hub.escalations.poll();
    expect(status("ny-405")).toBe("settled");
    expect(status(plain.id as string)).toBe("open");
  });

  it("skips the warning for a listed ref and an unreadable list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-brief-ledger-"));
    extras.push(dir);
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ needsYou: [{ id: "ny-406", kind: "tap", question: "How should triage work?" }], needsYouClosed: [] }));
    await boot(path);
    const file = (ref: string) => call("POST", "/api/agent/decisions", { markdown: withRef(ref) });
    expect(await json(await file("ny-406"))).toMatchObject({ id: "ny-406", warnings: [] });
    writeFileSync(path, "{");
    expect(await json(await file("ny-407"))).toMatchObject({ id: "ny-407", warnings: [] });
  });

  it("does not store the grace window's temporary settled status, so the ask reopens when the list has it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "morndo-brief-ledger-"));
    extras.push(dir);
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    await boot(path);
    const token = manager();
    const headers = { authorization: `Bearer ${token}` };
    const filed = await call("POST", "/api/agent/decisions", { markdown: withRef("ny-401") });
    expect(filed.status).toBe(201);

    now += 60_000;
    expect((await call("GET", "/api/agent/decisions/ny-401")).status).toBe(200);
    expect(hub.store.brief("ny-401")?.state).toBe("open");

    now += LEDGER_GRACE_MS;
    expect((await fetch(`${hub.base}/api/agent/decisions/ny-401`, { headers })).status).toBe(200);
    expect(hub.store.brief("ny-401")?.state).toBe("open");

    writeFileSync(path, JSON.stringify({ needsYou: [{ id: "ny-401", kind: "tap", question: "How should triage work?" }], needsYouClosed: [] }));
    hub.escalations.poll();
    const cookie = await hub.cookie();
    const board = await json(await fetch(`${hub.base}/api/escalations`, { headers: { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN } }));
    expect((board.items as { id: string; status: string }[]).find(i => i.id === "ny-401")).toMatchObject({ status: "open" });
    const restated = await call("PUT", "/api/agent/decisions/ny-401", { markdown: withRef("ny-401") });
    expect(restated.status).toBe(201);
    expect((await json(restated)).version).toBe(2);
  });
});
