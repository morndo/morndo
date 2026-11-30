// A [buttons] card the Manager writes becomes one Decision whether the Manager is a window or a session
// lane. An ask open at the switch stays that Decision: the same button id, the earlier message, no second card.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@morndo/domain";
import { Store } from "../src/adapters/store.ts";
import { ledgerReader } from "../src/adapters/ledger.ts";
import { EscalationService, type Watch } from "../src/application/escalation-service.ts";

const T0 = Date.UTC(2026, 10, 30, 9);
const LANE = "pc.session.c0ffee00-0000-4000-8000-000000000001";
const CARD = "The harbour light is on.\n\n[buttons harbour] a=Approve | b=Decline";
const agent = (id: string, at: number): Message => ({
  id, at, author: { kind: "agent", name: "manager" }, kind: "text", text: CARD,
});

describe("a Manager ask is one Decision either way", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("reads the session lane's card, and keeps the ask that was open at the switch", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-esc-session-"));
    const store = new Store(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    let pane: Message[] = [agent("pane-msg", T0)];
    let session: Message[] = [];
    const watch: Watch = {
      workers: () => [{ id: LANE, name: "manager" }],
      history: () => pane,
      openQuestions: () => [],
      screen: () => undefined,
    };
    const s = new EscalationService({
      watch, ledger: ledgerReader(ledgerPath, () => T0), store, managerName: "manager", now: () => T0,
      send: async () => ({ problem: null, typedAt: 0 }),
    });
    s.bindSessions({
      asks: () => [],
      answerAsk: async () => ({ ok: false, executed: "no", rpcCode: null }),
      conversation: () => session,
    } as never);
    s.poll();
    expect(s.board().items.map(i => i.id)).toEqual(["harbour"]);
    expect(s.board().items[0]).toMatchObject({ status: "open", messageId: "pane-msg" });

    pane = [];
    const tap: Message = {
      id: "tap-1", at: T0 + 120_000, author: { kind: "principal", name: "You" }, kind: "text",
      text: "[tap harbour] a (Approve)",
    };
    session = [agent("msg_10:0", T0 + 60_000), tap];
    s.poll();
    expect(s.board().items.filter(i => i.id === "harbour")).toHaveLength(1);
    expect(s.board().items[0]).toMatchObject({
      status: "answered", messageId: "pane-msg", decision: { choice: { kind: "option", key: "a" } },
    });
    store.close();
  });

  it("opens the Decision from the session lane alone, after the window is gone", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-esc-session-"));
    const store = new Store(dir);
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    const watch: Watch = {
      workers: () => [{ id: LANE, name: "manager" }],
      history: () => [],
      openQuestions: () => [],
      screen: () => undefined,
    };
    const s = new EscalationService({
      watch, ledger: ledgerReader(ledgerPath, () => T0), store, managerName: "manager", now: () => T0,
      send: async () => ({ problem: null, typedAt: 0 }),
    });
    s.bindSessions({
      asks: () => [],
      answerAsk: async () => ({ ok: false, executed: "no", rpcCode: null }),
      conversation: () => [agent("msg_10:0", T0)],
    } as never);
    s.poll();
    expect(s.board().items.map(i => ({ id: i.id, status: i.status }))).toEqual([{ id: "harbour", status: "open" }]);
    store.close();
  });
});
