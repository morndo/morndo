// Run with the path to a v0.12.0 worktree with npm ci completed.
// The release writes every row. Export only the tables under test. Open
// queued bodies for export so the reader can seal them with its own store.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const checkout = resolve(process.argv[2] ?? ".");
const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
assert.equal(git("rev-parse", "HEAD"), git("rev-parse", "v0.12.0^{commit}"));
const load = path => import(pathToFileURL(join(checkout, "apps/hub/src", path)).href);
const { Store } = await load("adapters/store.ts");
const { BriefService } = await load("application/brief-service.ts");
const { EscalationService } = await load("application/escalation-service.ts");
const { ManagerQueue } = await load("application/manager-queue.ts");
const guide = readFileSync(join(checkout, "docs/agents/decision-requests.md"), "utf8");
const text = guide.split("## An example")[1].split("```markdown\n")[1].split("\n```")[0].replace(/\$[\d,]+/g, "two credits");
const at = Date.UTC(2026, 9, 8, 9);
const actor = { kind: "manager", name: "manager", token: "sample-filer" };
const worker = "pc.aaaaaaaa.0";
const auth = {
  endpoint: { id: "ep1" },
  session: { id: "s1", endpointId: "ep1", startedAt: at, lastSeenAt: at, verifiedAt: at, endedAt: null },
};
const briefs = [];
const cases = {};
const realNow = Date.now;
for (const state of ["answered", "restated", "queued", "typed", "inDoubt", "differentKey", "differentLabel", "takenBack", "settled", "sameTick"]) {
  const dir = mkdtempSync(join(tmpdir(), "sample-open-question-"));
  const store = new Store(dir);
  const history = [];
  let now = at;
  Date.now = () => now;
  let heard;
  let answer;
  const askRef = state === "settled";
  const waiting = ["queued", "typed", "inDoubt", "differentKey", "differentLabel", "sameTick"].includes(state);
  const deliveries = {
    async deliver({ id, lane }) {
      answer = { id, node: "sample", target: { lane }, state: "queued", queuedAt: now, notAfter: now + 86_400_000 };
      return state === "inDoubt" || state === "sameTick" ? { ok: false, inDoubt: true } : { ok: true, delivery: answer };
    },
    subscribe(fn) { heard = fn; return () => {}; },
    async get() { return null; },
    async stickyLanes() { return ["manager"]; },
    async laneNodeOnline() { return false; },
  };
  const id = askRef ? "ny-7" : "d-1";
  const queue = waiting ? new ManagerQueue({ store, deliveries, lane: "manager", on: true, now: () => now }) : null;
  let service;
  const svc = new EscalationService({
    store, queue, managerName: "manager", now: () => now, briefs: () => service.sightings(),
    watch: { workers: () => [{ id: worker, name: "manager" }], history: () => history, openQuestions: () => [], screen: () => undefined },
    ledger: () => ({ ok: true, at: now, items: askRef ? [{
      id, title: "Which sample cover?", need: "decision", options: [], addedAt: at, open: true,
    }] : [] }),
    send: async () => ({ problem: null, typedAt: now }),
  });
  service = new BriefService({ store, escalations: svc, managerName: "manager", hasLedger: true, now: () => now, managerWorkerId: () => worker });
  const body = { kind: "markdown", text: askRef ? text.replace("project: support", "project: support\nref: ny-7") : text };
  try {
    await queue?.start();
    assert.equal(service.file(body, actor, false).ok, "filed");
    if (state === "sameTick") assert.equal(service.restate(id, body, actor, false).version, 2);
    const key = state === "differentKey" ? "other" : "b";
    const label = state === "differentLabel" ? "Move the boxes" : "Extend the triage script";
    if (!askRef && state !== "sameTick") history.push({
      id: "sample-competing", at: ++now, kind: "text", author: { kind: "agent", name: "manager" },
      text: `Choose the sample bins.\n\n[buttons d-1] ${key}=${label} | a=Keep manual triage`,
    });
    now++;
    const given = await svc.answer(auth, id, { kind: "option", key }, "sample-answer");
    assert.equal(given.ok, state !== "inDoubt" && state !== "sameTick", JSON.stringify(given));
    if (state === "typed") heard({ ...answer, state: "typed", typedAt: ++now });
    if (state === "takenBack") assert.equal((await svc.takeBack(auth, id, "sample-back")).ok, true);
    if (state === "settled") assert.equal(service.settle(actor, id, "The sample was handled.").ok, true);
    if (state === "restated") { now++; assert.equal(service.restate(id, body, actor, false).version, 2); }

    const read = table => store.db.prepare(`SELECT * FROM ${table}`).all();
    const refs = read("decision_briefs").map(row => {
      const known = briefs.findIndex(brief => JSON.stringify(brief) === JSON.stringify(row));
      return known === -1 ? briefs.push(row) - 1 : known;
    });
    const queued = read("manager_deliveries").map(row => store.managerDelivery(row.delivery_id));
    if (waiting) assert.equal(queued[0].ask, state === "sameTick" ? `t${at}` : "sample-competing");
    cases[state] = { briefRows: refs, history, at: now, tables: {
      decisions: read("decisions"), sends: read("sends"), answer_takebacks: read("answer_takebacks"),
    }, queued };
  } finally {
    queue?.stop();
    svc.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    Date.now = realNow;
  }
}
const rows = records => records.map(record => `    ${JSON.stringify(record)}`).join(",\n");
const entries = Object.entries(cases).map(([name, value]) => `    "${name}": ${JSON.stringify(value)}`).join(",\n");
writeFileSync(new URL("open-question-v012.json", import.meta.url), `{\n  "briefs": [\n${rows(briefs)}\n  ],\n  "cases": {\n${entries}\n  }\n}\n`);
