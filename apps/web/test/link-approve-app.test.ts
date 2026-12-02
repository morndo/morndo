// The approve page for a Mac that asked to be signed in by link request (S8b, H23 as amended by H51): it names the Mac and
// the person it signs in, takes the code the Mac shows, and sends the hub its own pinned fingerprint with an HMAC of it
// under the key the Mac put in the QR's fragment. Headless Chromium, the hub faked at the network. Synthetic data only.
import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import { startWeb } from "./harness.ts";

const ID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const FP = "ab".repeat(32);
const KEY = Buffer.from("0123456789abcdef").toString("base64url");

it("the approve page identifies the person and labels the self-reported Mac name by the code", { timeout: 60_000 }, async () => {
  const web = await startWeb(`<!doctype html><meta charset="utf-8"><script type="module">
    import { mount } from "svelte";
    import Page from "/src/routes/link/+page.svelte";
    mount(Page, { target: document.body });
  </script>`);
  try {
    const context = await web.browser.newContext();
    await context.addInitScript(fp => {
      localStorage.setItem("morndo.pin", JSON.stringify({ fingerprint: fp, device: "North Annex Phone", pairedAt: 1 }));
    }, FP);
    const page = await context.newPage();
    const posts: { path: string; body: unknown }[] = [];
    await page.route("**/api/**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === "POST") {
        posts.push({ path: url.pathname, body: request.postDataJSON() as unknown });
        return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({
        json: {
          createdAt: Date.now(), expiresAt: Date.now() + 600_000, requester: { login: null }, state: "open",
          app: { deviceName: "North Annex Mac", personName: "Mara Quill" },
        },
      });
    });
    await page.goto(`${web.url}#r=${ID}&k=${KEY}`);
    const heading = page.getByRole("heading");
    await heading.waitFor();
    expect(await heading.textContent()).toBe("Sign in a Mac as Mara Quill?");
    const name = page.getByText("Name this Mac gave");
    expect(await name.textContent()).toContain("North Annex Mac");
    expect(await name.locator("bdi").textContent()).toBe("North Annex Mac");

    await page.getByRole("textbox", { name: /code/i }).fill("424242");
    await page.getByRole("button", { name: /^Sign it in$/ }).click();
    await expect.poll(() => posts.length).toBe(1);
    const proof = createHmac("sha256", Buffer.from(KEY, "base64url")).update(FP).digest("base64url");
    expect(posts[0]).toEqual({ path: `/api/link/${ID}/approve`, body: { fingerprint: FP, proof, code: "424242" } });
  } finally {
    await web.close();
  }
});
