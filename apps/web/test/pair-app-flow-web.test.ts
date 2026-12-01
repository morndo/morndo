// The Mac's sign-in sheet page sends the hub only the flow in its address (S8 amendment, H53): the challenge, the state
// and the Mac's name were registered with the hub, which answers the name and the state, whatever else the address
// carries. Headless Chromium, the hub faked at fetch; the morndo:// callback is seen as the navigation it requests.
import { expect, it } from "vitest";
import { startWeb } from "./harness.ts";

it("the sheet page sends the hub only its flow and shows the name the hub answers", { timeout: 60_000 }, async () => {
  const web = await startWeb(`<!doctype html><meta charset="utf-8"><script type="module">
    import { mount } from "svelte";
    import Page from "/src/routes/pair/app/+page.svelte";
    mount(Page, { target: document.body });
  </script>`);
  try {
    const page = await web.browser.newPage();
    const calls: string[] = [];
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      calls.push(`${route.request().method()} ${url.pathname}${url.search}`);
      await route.fulfill({ json: { deviceName: "North Annex Mac", state: "registered-state", flowId: "ceremony-f1", options: { challenge: "Zml4dHVyZQ" } } });
    });
    const chromium = await page.context().newCDPSession(page);
    await chromium.send("Page.enable");
    const callbacks: string[] = [];
    chromium.on("Page.frameRequestedNavigation", ({ url }) => { if (url.startsWith("morndo:")) callbacks.push(url); });
    await page.goto(web.url + "?flow=f1&code_challenge=x&device=Other");
    await page.getByRole("heading").waitFor();
    expect(await page.getByRole("heading").textContent()).toContain("North Annex Mac");
    expect(calls).toEqual(["GET /api/pair/app/options?flow=f1"]);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => callbacks).toEqual(["morndo://auth?error=cancelled&state=registered-state"]);
    expect(calls).toEqual(["GET /api/pair/app/options?flow=f1"]);
  } finally {
    await web.close();
  }
});
