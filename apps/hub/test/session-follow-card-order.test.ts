// A Manager that runs as a session lane restates an ask (same button id, new wording). After the hub's follow takes a
// snapshot (a hub start, a refresh), the board shows the newest wording and options, not the superseded ask.
// The real SessionFollow, EscalationService and Store. Made-up names.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/adapters/store.ts";
import { ledgerReader } from "../src/adapters/ledger.ts";
import { EscalationService } from "../src/application/escalation-service.ts";
import { SessionFollow, type FollowHandlers } from "../src/application/session-follow.ts";

const T0 = Date.UTC(2026, 10, 30, 9);
const SID = "c0ffee00-0000-4000-8000-000000000001";
const LANE = `pc.session.${SID}`;
let dir: string;
let store: Store;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "morndo-card-order-")); store = new Store(dir); });
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

describe("the Manager's latest card after a snapshot", () => {
  it("is the newest wording and options, whatever the assistant message ids", () => {
    let handlers: FollowHandlers | null = null;
    const follow = new SessionFollow({ node: "pc", sessionId: SID, now: () => T0, open: h => { handlers = h; return { close() {} }; }, onRemoved: () => {} });
    handlers!.onSnapshot({ session: { lastSeq: 4, state: "idle" }, pendingActions: [], items: [
      { itemId: "msg_01Zz:0", kind: "assistant", complete: true, text: "Ship the old plan?\n\n[buttons harbour] a=Old plan | b=Stop" },
      { itemId: "msg_01Aa:0", kind: "assistant", complete: true, text: "Ship the new plan?\n\n[buttons harbour] c=New plan | d=Wait" },
    ] });
    const ledgerPath = join(dir, "ledger.json");
    writeFileSync(ledgerPath, JSON.stringify({ needsYou: [], needsYouClosed: [] }));
    const s = new EscalationService({
      watch: { workers: () => [{ id: LANE, name: "manager" }], history: () => [], openQuestions: () => [], screen: () => undefined },
      ledger: ledgerReader(ledgerPath, () => T0), store, managerName: "manager", now: () => T0,
      send: async () => ({ problem: null, typedAt: 0 }),
    } as never);
    s.bindSessions({
      asks: () => [], answerAsk: async () => ({ ok: false, executed: "no", rpcCode: null }),
      conversation: () => follow.lines().map(l => ({ id: l.id, at: l.at, kind: "text", text: l.text,
        author: l.role === "agent" ? { kind: "agent", name: "manager" } : { kind: "principal", name: "You" } })),
    } as never);
    s.poll();
    const item = s.board().items.find(i => i.id === "harbour");
    expect(item?.context).toContain("new plan");
    expect(item?.options.map(o => o.label)).toEqual(["New plan", "Wait"]);
    follow.close();
  });
});
