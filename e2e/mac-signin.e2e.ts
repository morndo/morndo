// The Mac sign-in sheet and the step-up sheet, in the browser.
// Headless Chromium, a virtual passkey with user verification, from the page to the morndo:// callback it opens. The Mac
// registers its sheet first (S8 amendment, H53), as the core does: no token, no Origin; the page's address carries only
// the flow, and a page's own script cannot register one.
// Run: npm run build && node e2e/mac-signin.e2e.ts
// Screenshots go to $E2E_OUT (default: a temp dir). Exit code 0 only if every check passed.
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { assert, checks, launch, outDir, pairedPage, startOffice } from "./harness.ts";

const ROOT = join(import.meta.dirname, "..");
const out = process.env.E2E_OUT ?? outDir("mac-signin");
const shell = join(ROOT, "apps/web/build/200.html");

// location.assign is an own property of the location object, so a page cannot be told to record it. Chromium still
// starts the navigation, and a custom scheme fails as a request. That request is the callback the page opened.
async function callbackOf(page: Page, prefix: string, action: () => Promise<void>): Promise<URL> {
  const pending = page.waitForRequest(req => req.url().startsWith(prefix));
  try {
    await action();
    return new URL((await pending).url());
  } catch (error) {
    pending.catch(() => {});
    const text = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`page: ${text} | ${(error as Error).message.split("\n")[0]}`);
  }
}

const office = await startOffice("mac-signin");
const browser = await launch({ headless: true });
const run = checks(out);
try {
  assert(existsSync(shell), "web app not built: run npm run build");
  const paired = await pairedPage(browser, office, { serviceWorkers: "block", width: 1280, height: 800 });
  run.watch(paired.page);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = "state-north-annex";
  const device = "North Annex Mac";
  const registration = JSON.stringify({ codeChallenge: challenge, codeChallengeMethod: "S256", state, deviceName: device });
  // What the core sends (crates/morndo-core start_sheet): the page the hub answers, on this office's address.
  const register = async () => {
    const registered = await fetch(`${office.base}/api/cockpit/auth/sheet`, {
      method: "POST", headers: { "content-type": "application/json" }, body: registration,
    });
    assert(registered.status === 200, `the registration was ${registered.status}`);
    const page = new URL(((await registered.json()) as { url: string }).url);
    assert([...page.searchParams.keys()].join() === "flow", "the sheet's address carries more than its flow");
    return `${office.base}${page.pathname}${page.search}`;
  };

  await run.check("a page's own script cannot register a sign-in: its POST carries an Origin and is refused", async () => {
    const status = await paired.page.evaluate(async body => (await fetch("/api/cockpit/auth/sheet", {
      method: "POST", headers: { "content-type": "application/json" }, body,
    })).status, registration);
    assert(status === 403, `a page's registration was ${status}`);
  });

  await run.check("the sign-in page opens morndo://auth after the passkey", async () => {
    await paired.page.goto(await register());
    await paired.page.getByRole("heading", { name: `Sign in Morndo for Mac on ${device}?` }).waitFor();
    const callback = await callbackOf(paired.page, "morndo://auth?", () => paired.page.getByRole("button", { name: "Sign in" }).click());
    assert(callback.searchParams.get("state") === state, "the callback did not echo the state");
    assert((callback.searchParams.get("code") ?? "").length > 0, "the callback had no code");
    const traded = await fetch(`${office.base}/api/cockpit/auth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: callback.searchParams.get("code"), codeVerifier: verifier, deviceName: device }),
    });
    assert(traded.status === 200, `the exchange was ${traded.status}`);
    const body = await traded.json() as { token?: string };
    assert(typeof body.token === "string" && body.token.length > 0, "the exchange did not answer a token");
    const step = await fetch(`${office.base}/api/cockpit/auth/step-up`, {
      method: "POST",
      headers: { authorization: `Bearer ${body.token}`, "content-type": "application/json" },
      body: JSON.stringify({ state }),
    });
    assert(step.status === 200, `step-up start was ${step.status}`);
    const started = await step.json() as { url?: string };
    assert(typeof started.url === "string", "step-up start did not answer a page");
    const target = new URL(started.url);
    await paired.page.goto(`${office.base}${target.pathname}${target.search}`);
    await paired.page.getByRole("heading", { name: "Confirm it's you for Morndo for Mac?" }).waitFor();
    const done = await callbackOf(paired.page, "morndo://step-up?", () => paired.page.getByRole("button", { name: "Confirm" }).click());
    assert(done.searchParams.get("state") === state, "the step-up callback did not echo the state");
    assert(done.searchParams.get("error") === null, "the step-up callback was a cancellation");
  });

  await run.check("Cancel on the sign-in page opens morndo://auth?error=cancelled", async () => {
    // The first sign-in's code spent its registration: this is a new one, whose state comes back with its name.
    await paired.page.goto(await register());
    await paired.page.getByRole("heading", { name: `Sign in Morndo for Mac on ${device}?` }).waitFor();
    const callback = await callbackOf(paired.page, "morndo://auth?", () => paired.page.getByRole("button", { name: "Cancel" }).click());
    assert(callback.searchParams.get("error") === "cancelled", "Cancel did not say cancelled");
    assert(callback.searchParams.get("state") === state, "Cancel did not echo the state");
  });

  await run.check("Cancel on the step-up page opens morndo://step-up?error=cancelled", async () => {
    await paired.page.goto(`${office.base}/step-up/app?${new URLSearchParams({ flow: "flow-north-annex", state }).toString()}`);
    const callback = await callbackOf(paired.page, "morndo://step-up?", () => paired.page.getByRole("button", { name: "Cancel" }).click());
    assert(callback.searchParams.get("error") === "cancelled", "Cancel did not say cancelled");
    assert(callback.searchParams.get("state") === state, "Cancel did not echo the state");
  });

  await paired.context.close();
} finally {
  await browser.close();
  office.stop();
}

process.exit(run.finish());
