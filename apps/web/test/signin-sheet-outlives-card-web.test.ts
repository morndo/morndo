// A sign-in sheet opened from a decision card stays open until the person closes it, even after the hub resolves the
// decision and the card leaves the open list: it still says "Works again", and Close closes it.
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWeb, type Web } from "./harness.ts";

const ITEM = {
  id: "signin-n1-claude-a1",
  asker: { kind: "worker", name: "sign-in", workerId: null },
  need: "time", title: "Claude a1 on n1 is signed out", shortTitle: null, summary: null, minutes: null, link: null,
  details: null, context: null, contextKind: "markdown",
  options: [{ key: "signin", label: "Sign in", detail: null }],
  answerBy: "tap", recommendation: null, ifNoAnswer: null, deadline: null, blocking: false, project: null,
  askedAt: Date.now() - 60_000, messageId: null, tracking: "hub", status: "open", source: "open",
  decision: null, resolution: null, settledAt: null, askedAgain: false, answerable: null,
  version: "v1", brief: null, briefVersion: 0, draftedBy: null, notice: null,
};

function stub(recipient: string) {
  return `<script>
  window.__succeed = false;
  const base = { id: "si-1", node: "n1", runtime: "claude", account: "a1", create: false, link: "https://claude.com/cai/oauth/authorize?state=fake",
    userCode: null, needsCode: true, recipient: ${JSON.stringify(recipient)}, startedAt: Date.now(), expiresAt: Date.now() + 600000,
    identity: null, problem: null };
  const done = { ...base, phase: "done", needsCode: false, identity: { email: "person@example.com", plan: "Pro" } };
  window.fetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input.url;
    const url = new URL(raw, "http://test").pathname;
    const headers = { "content-type": "application/json" };
    const ok = v => new Response(JSON.stringify(v), { status: 200, headers });
    if (url === "/api/signins/cards") return ok({ cards: [{ id: "signin-n1-claude-a1", node: "n1", runtime: "claude", account: "a1", create: false }] });
    if (url === "/api/signins" && init?.method === "POST") return ok({ ...base, phase: "waiting" });
    if (/\\/code$/.test(url)) return ok({ ...base, phase: "checking", needsCode: false });
    if (url === "/api/signins/si-1") return ok(window.__succeed ? done : { ...base, phase: "checking", needsCode: false });
    return new Response("{}", { status: 404, headers });
  };
</script>`;
}

// The host is the part that keeps the sheet alive; it is loaded softly so today's code (no host) fails on the sheet
// vanishing, not on a missing import.
const HOST = `
  const hostMod = await import("/src/lib/signin/SignInHost.svelte").catch(() => null);
  if (hostMod) mount(hostMod.default, { target: document.body });
  window.__resolve = () => unmount(card);`;

function desktopPage(recipient: string) {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${stub(recipient)}<script type="module">
  import { mount, unmount } from "svelte";
  import SignInHost from "/src/lib/signin/SignInHost.svelte";
  import DecisionCard from "/src/lib/desktop/DecisionCard.svelte";
  const card = mount(DecisionCard, { target: document.body, props: {
    item: ${JSON.stringify(ITEM)}, variant: "panel", now: Date.now(), verifiedFresh: true, onAnswer: async () => null, onOpenScreen: () => {},
  } });${HOST}
</script></body></html>`;
}

function phonePage(recipient: string) {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${stub(recipient)}<script type="module">
  import { mount, unmount } from "svelte";
  import SignInHost from "/src/lib/signin/SignInHost.svelte";
  import DecisionCard from "/src/lib/phone/DecisionCard.svelte";
  const card = mount(DecisionCard, { target: document.body, props: {
    item: ${JSON.stringify(ITEM)}, primed: true, index: 1, of: 1, now: Date.now(), answering: null, refusal: null, note: null,
    onPick: async () => true, onUndo() {}, onVerifyAgain() {}, onTryAgain() {}, onScreen() {}, onNext() {},
  } });${HOST}
</script></body></html>`;
}

describe("a sign-in sheet opened from a decision card", () => {
  let desktop: Web;
  let phone: Web;
  beforeAll(async () => {
    const recipient = await identityToRecipient(await generateX25519Identity());
    desktop = await startWeb(desktopPage(recipient));
    phone = await startWeb(phonePage(recipient));
  }, 60_000);
  afterAll(async () => { await desktop?.close(); await phone?.close(); });

  for (const layout of ["desktop", "phone"] as const) {
    it(`on ${layout}, stays open and says Works again after the card is decided`, async () => {
      const web = layout === "desktop" ? desktop : phone;
      const page = await web.browser.newPage();
      try {
        await page.goto(web.url);
        await page.getByRole("button", { name: "Sign in" }).click();
        const sheet = page.getByRole("dialog", { name: /Sign in/ });
        await sheet.getByRole("button", { name: "Start sign-in" }).click();
        await sheet.getByLabel("Code from the sign-in page").fill("code-123");
        await sheet.getByRole("button", { name: "Send code" }).click();
        await sheet.getByText("Checking…").waitFor();
        // The hub resolves the decision: the card leaves the open list while the sheet still waits.
        await page.evaluate(() => (window as unknown as { __resolve: () => void }).__resolve());
        await page.evaluate(() => { (window as unknown as { __succeed: boolean }).__succeed = true; });
        await sheet.getByText("Works again").waitFor({ timeout: 6000 });
        expect(await page.getByRole("dialog").count()).toBe(1);
        await sheet.getByRole("button", { name: "Close" }).click();
        await page.getByRole("dialog").waitFor({ state: "detached" });
      } finally {
        await page.close();
      }
    });
  }
});
