// The pair page, the member's landing page and the Devices page, rendered in Chromium against a fake hub (the other web
// tests' way: the real components built by Vite, the hub faked at fetch). The scenario is the `s` query of the page.
import { createHmac } from "node:crypto";
import type {} from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWeb } from "./harness.ts";

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module">
  import { mount } from "svelte";
  document.body.style.margin = "0";
  const scenario = new URLSearchParams(location.search).get("s") ?? "";
  const b64u = u => btoa(String.fromCharCode(...u)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const fromB64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
  let pub, priv = null;
  try {
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    priv = pair.privateKey;
  } catch { pub = crypto.getRandomValues(new Uint8Array(32)); }
  const fingerprint = hex(await crypto.subtle.digest("SHA-256", pub));

  const MEMBER = { id: "p-a1b2c3d4e5f6", name: "Rin Alder", membershipState: "invited" };
  const me = person => ({ person, endpoint: { name: "Field phone" }, office: "Copper Annex", session: { verifiedAt: Date.now() }, policy: { stay: "7d", stepUp: "1h" } });
  const device = (id, name, over = {}) => ({ id, name, kind: "phone", approvedBy: null, pairedAt: 1_000, lastSeenAt: 2_000, revokedAt: null, current: false, ...over });
  if (scenario === "changed") localStorage.setItem("morndo.pin", JSON.stringify({ fingerprint: "ab".repeat(32) }));
  let devices = scenario.startsWith("member")
    ? [device("dev-phone", "Field phone", { current: true }), device("dev-mac", "Field Mac")]
    : [device("dev-own", "Desk phone", { current: true }), device("dev-own-2", "Kitchen iPad"), device("dev-rin", "iPhone", { person: { id: MEMBER.id, name: MEMBER.name } })];
  window.__calls = [];
  const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const invitation = { workspaceName: "Copper Annex", personName: "Rin Alder" };
  const checks = {
    "pair-ok": () => answer(200, { needsCode: true, expiresAt: Date.now() + 1e6, invitation }),
    "pair-expired-invitation": () => answer(400, { error: "expired" }),
    "pair-expired-own": () => answer(400, { error: "expired" }),
    "pair-wrong-code": () => answer(200, { needsCode: true, expiresAt: Date.now() + 1e6, invitation }),
    "pair-wrong-code-own": () => answer(200, { needsCode: true, expiresAt: Date.now() + 1e6 }),
  };
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init.method ?? "GET";
    window.__calls.push(method + " " + url);
    if (url === "/api/identity") return answer(200, { fingerprint, display: fingerprint, publicKey: b64u(pub) });
    if (url === "/api/identity/prove") {
      const nonce = fromB64u(JSON.parse(init.body).nonce);
      const signed = new Uint8Array([...new TextEncoder().encode("morndo-hub-identity:"), ...nonce]);
      return answer(200, { signature: priv ? b64u(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, priv, signed))) : "AA" });
    }
    if (url === "/api/pair/check") return (checks[scenario] ?? checks["pair-ok"])();
    if (url === "/api/pair/options") return answer(400, { error: "wrong_code" });
    if (url === "/api/me" && scenario === "locked") return answer(401, {});
    if (url === "/api/me") return answer(200, scenario.startsWith("member") ? me(MEMBER) : me({ id: "owner", name: "Copper Annex" }));
    if (url === "/api/devices") return answer(200, devices);
    if (url === "/api/policy") return scenario.startsWith("member") ? answer(403, { error: "forbidden" }) : answer(200, { policy: { stay: "7d", stepUp: "1h" } });
    if (url.startsWith("/api/devices/") && url.endsWith("/revoke") && method === "POST") {
      const id = url.split("/")[3];
      devices = devices.filter(d => d.id !== id);
      return answer(200, { ok: true });
    }
    if (url === "/api/logout") return answer(200, { ok: true });
    if (url === "/api/link" && method === "POST") return answer(200, { requestId: "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", secret: "the-secret", code: "424242", expiresAt: Date.now() + 600_000 });
    if (url.startsWith("/api/link/") && method === "GET") return answer(200, window.__linkAnswer ?? { state: "waiting" });
    return answer(404, {});
  };
  // The console's invitation link carries i=1; a link made for one's own device does not.
  const invited = scenario.startsWith("pair-ok") || scenario.includes("invitation") || scenario === "pair-wrong-code";
  if (scenario.startsWith("pair")) location.hash = "t=" + "a".repeat(64) + "&f=" + fingerprint + (invited ? "&i=1" : "");
  const target = scenario.startsWith("pair") ? "/src/routes/pair/+page.svelte"
    : scenario.endsWith("devices") ? "/src/routes/devices/+page.svelte" : "/src/routes/+page.svelte";
  const Page = (await import(/* @vite-ignore */ target)).default;
  mount(Page, { target: document.body });
</script></body></html>`;

describe("the pair page, the member's page and the Devices page", () => {
  let web: Awaited<ReturnType<typeof startWeb>>;
  beforeAll(async () => { web = await startWeb(PAGE); }, 60_000);
  afterAll(async () => { await web?.close(); });

  async function open(scenario: string) {
    const page = await web.browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`${web.url}?s=${scenario}`);
    return { page, errors };
  }
  const calls = (page: Awaited<ReturnType<typeof open>>["page"]) => page.evaluate(() => (window as unknown as { __calls: string[] }).__calls);

  it("keeps the identity warning plain", async () => {
    const { page } = await open("changed");
    try {
      await page.getByText("The hub's identity changed").waitFor();
      expect(await page.locator("[data-dawn], img[src*=seaport]").count()).toBe(0);
    } finally { await page.close(); }
  });

  it("fits the passkey and reveals linking on request with motion reduced", async () => {
    const { page } = await open("locked");
    try {
      const unlock = page.getByRole("button", { name: "Unlock with passkey" });
      await unlock.waitFor();
      expect(await page.locator("h1").innerText()).toBe("By morning, it's done.");
      await page.emulateMedia({ reducedMotion: "reduce" });
      for (const [width, height] of [[320, 600], [390, 664], [1240, 600]] as const) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        const box = await unlock.boundingBox();
        expect(box && box.y + box.height).toBeLessThanOrEqual(height);
      }
      await page.setViewportSize({ width: 320, height: 600 });
      await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
      await unlock.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.getAnimations().map(a => a.id))).toEqual([]);
      const link = page.getByRole("button", { name: "Link with a signed-in device" });
      expect(await link.isVisible()).toBe(false);
      await page.getByRole("button", { name: "Link a new device" }).click();
      expect(await link.isVisible()).toBe(true);
      expect(await page.locator("main").innerText()).toContain("New device?");
    } finally { await page.close(); }
  });

  it("closing Link a new device keeps the pending request, which can still be approved", { timeout: 30_000 }, async () => {
    const { page } = await open("locked");
    try {
      const toggle = page.getByRole("button", { name: "Link a new device" });
      const address = page.getByRole("textbox", { name: "Address to approve this device" });
      await toggle.click();
      await page.getByRole("button", { name: "Link with a signed-in device" }).click();
      await page.getByText("424 242").waitFor();
      const key = /&k=([\w-]+)$/.exec(await address.inputValue())?.[1] ?? "";
      await toggle.click();
      expect(await address.isVisible()).toBe(false);
      expect(await page.getByRole("button", { name: "Cancel" }).count()).toBe(0);
      await toggle.click();
      expect(await page.getByText("424 242").isVisible()).toBe(true);
      await toggle.click();
      expect((await calls(page)).filter(c => c === "POST /api/link")).toHaveLength(1);
      const proof = createHmac("sha256", Buffer.from(key, "base64url")).update("cd".repeat(32)).digest("base64url");
      await page.evaluate(p => { (globalThis as unknown as { __linkAnswer: unknown }).__linkAnswer = { state: "approved", token: "tok-1", fingerprint: "cd".repeat(32), proof: p }; }, proof);
      await page.waitForURL(/\/pair#t=tok-1&f=/, { timeout: 10_000 });
    } finally { await page.close(); }
  });

  it("the member's confirming Revoke looks like the dangerous one beside Keep, and both keep their edge", async () => {
    const { page } = await open("member");
    try {
      await page.getByRole("button", { name: "Revoke…" }).nth(1).click();
      const look = (name: string) => page.getByRole("button", { name, exact: true }).evaluate(button => {
        const light = (rgb: number[]) => rgb.slice(0, 3).map(v => v / 255).map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          .reduce((sum, v, i) => sum + v * ([0.2126, 0.7152, 0.0722][i] ?? 0), 0);
        const parts = (colour: string) => (colour.match(/[\d.]+/g) ?? []).map(Number);
        const ratio = (a: string, b: string) => {
          const [hi = 0, lo = 0] = [light(parts(a)), light(parts(b))].sort((x, y) => y - x);
          return (hi + 0.05) / (lo + 0.05);
        };
        let ground: Element | null = button;
        while (ground && parts(getComputedStyle(ground).backgroundColor)[3] === 0) ground = ground.parentElement;
        const behind = getComputedStyle(ground ?? document.body).backgroundColor;
        const css = getComputedStyle(button);
        return { fill: css.backgroundColor, text: css.color, edge: css.borderTopWidth + " " + css.borderTopStyle,
          textRatio: ratio(css.color, behind), edgeRatio: ratio(css.borderTopColor, behind) };
      });
      const revoke = await look("Revoke");
      const keep = await look("Keep");
      for (const button of [revoke, keep]) {
        expect(button.fill).toBe("rgba(0, 0, 0, 0)");
        expect(button.edge).toBe("1px solid");
        expect(button.textRatio).toBeGreaterThanOrEqual(4.5);
        expect(button.edgeRatio).toBeGreaterThanOrEqual(3);
      }
      expect(revoke.text).not.toBe(keep.text);
    } finally { await page.close(); }
  });

  it("the pair page names the workspace and the person and asks for the code the owner gave; a member signed in on the web sees the page that sends them to the Mac app", async () => {
    const pair = await open("pair-ok");
    try {
      await pair.page.getByText("Join").waitFor();
      expect(await pair.page.locator("main").innerText()).toMatch(/Join Copper Annex as Rin Alder\./);
      expect(await pair.page.getByLabel("Code the owner gave you").count()).toBe(1);
      expect(pair.errors).toEqual([]);
    } finally { await pair.page.close(); }
    const home = await open("member");
    try {
      await home.page.getByText("Use Morndo for Mac to open this workspace.").waitFor();
      const text = await home.page.locator("main").innerText();
      expect(text).toContain("Signed in as Rin Alder.");
      expect(await home.page.getByRole("link", { name: "Open Morndo for Mac" }).getAttribute("href")).toMatch(/^morndo:\/\//);
    } finally { await home.page.close(); }
  });

  it("an invitee whose invitation fails is told to ask who invited them, not to use the owner's tools", async () => {
    const expired = await open("pair-expired-invitation");
    try {
      const alert = await expired.page.getByRole("alert").innerText();
      expect(alert).toMatch(/invitation/i);
      expect(alert).toMatch(/expired or was replaced/i);
      expect(alert).toMatch(/ask the person who invited you for a new one/i);
      for (const owners of [/10 minutes/, /Add a device/, /morndo pair/, /signed-in device/]) expect(alert).not.toMatch(owners);
    } finally { await expired.page.close(); }

    const typed = await open("pair-wrong-code");
    try {
      await typed.page.getByLabel("Code the owner gave you").fill("123456");
      await typed.page.getByRole("button", { name: "Create passkey and pair" }).click();
      const alert = await typed.page.getByRole("alert").innerText();
      expect(alert).toMatch(/does not match/i);
      expect(alert).toMatch(/check the code you were given/i);
      for (const owners of [/device that shows the code/, /Start again/, /morndo pair/]) expect(alert).not.toMatch(owners);
    } finally { await typed.page.close(); }
  });

  it("linking your own devices keeps its words", async () => {
    const expired = await open("pair-expired-own");
    try {
      const alert = await expired.page.getByRole("alert").innerText();
      expect(alert).toContain("they last 10 minutes");
      expect(alert).toContain("Add a device on a signed-in device, or `morndo pair`");
    } finally { await expired.page.close(); }
    const typed = await open("pair-wrong-code-own");
    try {
      await typed.page.getByLabel("Code shown on your signed-in device").fill("123456");
      await typed.page.getByRole("button", { name: "Create passkey and pair" }).click();
      expect(await typed.page.getByRole("alert").innerText()).toContain("Start again from the device that shows the code.");
    } finally { await typed.page.close(); }
  });

  it("a member signed in on the web sees their own devices with Revoke on the one page they have, and the policy is never asked for", async () => {
    const home = await open("member");
    try {
      await home.page.getByRole("heading", { name: "Devices" }).waitFor();
      const main = home.page.locator("main");
      await main.getByText("Field Mac").waitFor();
      expect(await main.getByText("Field phone").count()).toBeGreaterThan(0);
      expect(await main.getByText("this device").count()).toBe(1);
      expect(await main.getByRole("button", { name: "Revoke…" }).count()).toBe(2);
      expect(await main.innerText()).not.toMatch(/forbidden/i);
      await main.getByRole("button", { name: "Revoke…" }).nth(1).click();
      await main.getByRole("button", { name: "Revoke", exact: true }).click();
      await expect.poll(async () => (await calls(home.page)).filter(c => c.startsWith("POST /api/devices/dev-mac/revoke")).length).toBe(1);
      await expect.poll(async () => main.getByText("Field Mac").count()).toBe(0);
      expect(await calls(home.page)).not.toContain("GET /api/policy");
      expect(home.errors).toEqual([]);
    } finally { await home.page.close(); }
  });

  it("a member who opens /devices lands on their page instead of a failed Devices page", async () => {
    const devices = await open("member-devices");
    try {
      await expect.poll(async () => devices.page.evaluate(() => (globalThis as unknown as { __goto?: string[] }).__goto ?? [])).toContain("/");
      expect(await devices.page.locator("body").innerText()).not.toMatch(/forbidden/i);
    } finally { await devices.page.close(); }
  });

  it("the owner's Devices page names whose each other device is, and says six counts per person", async () => {
    const devices = await open("owner-devices");
    try {
      await devices.page.getByText("Kitchen iPad").waitFor();
      const main = devices.page.locator("main");
      expect(await main.getByText("Up to six at once for each person.").count()).toBe(1);
      const rows = await main.locator("li").allInnerTexts();
      expect(rows).toHaveLength(3);
      expect(rows[0]).toContain("Desk phone");
      expect(rows[1]).toContain("Kitchen iPad");
      expect(rows[2]).toContain("iPhone");
      expect(rows[0]).not.toContain("Rin Alder");
      expect(rows[1]).not.toContain("Rin Alder");
      expect(rows[2]).toContain("Rin Alder");
      expect(await main.getByRole("button", { name: "Revoke…" }).count()).toBe(3);
    } finally { await devices.page.close(); }
  });
});
