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
    expect(await page.getByRole("heading").textContent()).toBe("Sign in Morndo on North Annex Mac?");
    expect(calls).toEqual(["GET /api/pair/app/options?flow=f1"]);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => callbacks).toEqual(["morndo://auth?error=cancelled&state=registered-state"]);
    expect(calls).toEqual(["GET /api/pair/app/options?flow=f1"]);
  } finally {
    await web.close();
  }
});

// A failed first look never strands the person: Sign in stays and asks the hub again, a 429 says when and enables the
// button then, and Cancel ends the sheet as a cancel, with the registered state once the hub has answered it.
it("a failed first look leaves Sign in, which asks the hub again", { timeout: 60_000 }, async () => {
  const web = await startWeb(`<!doctype html><meta charset="utf-8"><script type="module">
    import { mount } from "svelte";
    import Page from "/src/routes/pair/app/+page.svelte";
    mount(Page, { target: document.body });
  </script>`);
  try {
    const page = await web.browser.newPage();
    let looks = 0;
    await page.route("**/api/**", async route => {
      if (new URL(route.request().url()).pathname !== "/api/pair/app/options") return route.fulfill({ status: 500, json: { error: "unexpected" } });
      looks += 1;
      if (looks === 1) return route.fulfill({ status: 429, headers: { "retry-after": "2" }, json: { error: "rate_limited" } });
      if (looks === 2) return route.abort("connectionfailed");
      if (looks === 3) return route.fulfill({ status: 400, json: { error: "bad_flow" } });
      return route.fulfill({ json: { deviceName: "North Annex Mac", state: "registered-state", flowId: "ceremony-f1", options: { challenge: "Zml4dHVyZQ" } } });
    });
    const chromium = await page.context().newCDPSession(page);
    await chromium.send("Page.enable");
    const callbacks: string[] = [];
    chromium.on("Page.frameRequestedNavigation", ({ url }) => { if (url.startsWith("morndo:")) callbacks.push(url); });
    await page.goto(web.url + "?flow=f1");
    const signIn = page.getByRole("button", { name: "Sign in" });
    await page.getByRole("alert").waitFor();
    expect(await page.getByRole("alert").textContent()).toMatch(/Try again in \d+ seconds?/);
    expect(await signIn.count()).toBe(1);
    expect(await signIn.isDisabled()).toBe(true);
    await expect.poll(() => signIn.isEnabled(), { timeout: 10_000 }).toBe(true);
    expect(looks).toBe(1);
    // The hub has not answered, so Cancel has no state to give: it still ends the sheet as a cancel.
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => callbacks).toEqual(["morndo://auth?error=cancelled"]);

    await signIn.click();
    await expect.poll(() => looks).toBe(2);
    await expect.poll(() => page.getByRole("alert").count()).toBe(1);
    expect(await signIn.isEnabled()).toBe(true);

    await signIn.click();
    await expect.poll(() => looks).toBe(3);
    await page.getByRole("alert").waitFor();
    expect(await page.getByRole("alert").textContent()).toBe("This sign-in has ended: it lasts five minutes and signs in once. Start it again in Morndo.");

    await signIn.click();
    await page.getByRole("heading").waitFor();
    expect(await page.getByRole("heading").textContent()).toContain("North Annex Mac");
    expect(looks).toBe(4);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => callbacks.at(-1)).toBe("morndo://auth?error=cancelled&state=registered-state");
  } finally {
    await web.close();
  }
});

it("the step-up page asks for a fresh passkey check in Morndo", { timeout: 60_000 }, async () => {
  const web = await startWeb(`<!doctype html><meta charset="utf-8"><script type="module">
    import { mount } from "svelte";
    import Page from "/src/routes/step-up/app/+page.svelte";
    mount(Page, { target: document.body });
  </script>`);
  try {
    const page = await web.browser.newPage();
    await page.goto(web.url + "?flow=f1&state=registered-state");
    await page.getByRole("heading").waitFor();
    expect(await page.getByRole("button").allTextContents()).toEqual(["Confirm", "Cancel"]);
    const heading = page.getByRole("heading");
    await heading.waitFor();
    expect({
      heading: await heading.textContent(),
      prompt: await page.getByRole("paragraph").textContent(),
    }).toEqual({
      heading: "Confirm it's you for Morndo?",
      prompt: "Your last press in Morndo needs a fresh passkey check. Face ID, Touch ID or a device PIN.",
    });
  } finally {
    await web.close();
  }
});

for (const [route, heading, action] of [
  ["pair", "Sign in Morndo on Sample Phone?", "Sign in"],
  ["step-up", "Confirm it's you for Morndo?", "Confirm"],
] as const) {
  it(`${route} waits with the passkey and navigates during the greeting`, { timeout: 60_000 }, async () => {
    const web = await startWeb(`<!doctype html><meta charset="utf-8"><script type="module">
      import { mount } from "svelte";
      import Page from "/src/routes/${route}/app/+page.svelte";
      navigator.credentials.get = () => new Promise(resolve => {
        window.finish = () => resolve({
          id: "sample", rawId: new ArrayBuffer(1), type: "public-key", getClientExtensionResults: () => ({}),
          response: { authenticatorData: new ArrayBuffer(1), clientDataJSON: new ArrayBuffer(1), signature: new ArrayBuffer(1) },
        });
      });
      mount(Page, { target: document.body });
    </script>`);
    try {
      const page = await web.browser.newPage();
      await page.clock.install({ time: new Date(2026, 3, 5, 12) });
      const callback = "morndo://auth?state=sample";
      await page.route("**/api/**", r => r.fulfill({ json: r.request().url().endsWith("/verify")
        ? { callback } : { flowId: "sample", deviceName: "Sample Phone", state: "sample", options: { challenge: "YWJj" } } }));
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Page.enable");
      const requests: string[] = [];
      cdp.on("Page.frameRequestedNavigation", event => requests.push(event.url));
      await page.goto(web.url + "?flow=sample");
      await page.getByText(heading).waitFor();
      const scene = page.locator("[data-dawn]");
      expect(await scene.getAttribute("data-dawn", { timeout: 1500 })).toBe("idle");
      expect(await page.getByRole("button", { name: "Cancel" }).isVisible()).toBe(true);
      await page.getByRole("button", { name: action }).click();
      await page.waitForFunction(() => "finish" in window);
      expect(await scene.getAttribute("data-dawn")).toBe("waiting");
      await page.clock.pauseAt(new Date(2026, 3, 5, 12, 1));
      await page.evaluate(() => (window as unknown as { finish(): void }).finish());
      await expect.poll(() => requests).toContain(callback);
      expect(await scene.getAttribute("data-dawn")).toBe("in");
      expect(await scene.innerText()).toContain("Good afternoon.");
    } finally {
      await web.close();
    }
  });
}
