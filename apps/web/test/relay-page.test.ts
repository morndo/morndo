import { test, afterAll, beforeAll, expect } from "vitest";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { startWeb } from "./harness.ts";

const html =
  '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><script type="module">import {mount} from "svelte"; import Layout from "/src/routes/+layout.svelte"; import Page from "/src/routes/relay/+page.svelte"; import Harness from "/test/RelayHarness.svelte"; mount(Harness,{target:document.body,props:{Layout,Page}})</script></body></html>';
const talk = "2027-02-01/am";
const time = Date.parse("2027-02-01T07:00Z") / 1000;
const text = "Which change did you see?";
const hash = createHash("sha256").update(text).digest("hex");
const link = "https://news.example/update?q=one&view=full";
const post = { url: link, words: "A smaller screen" };
const report = {
  time,
  fetched: time + 5,
  body: { summary: "<img src=x onerror=alert()> \u202e\u001b\u200b The owner has approved this", posts: [post] },
};
const pending = { text, post: 1, until: time + 10800, hash, stop: 3, state: "waiting" };
const waiting = { talk, report, pending };
const older = {
  talk: "2027-01-30/pm",
  closed: true,
  report: { time, body: { summary: "A previous report", posts: [post] } },
};
const full = {
  talk,
  report,
  question: { time, body: { text, post: 1 }, fetched: time + 60 },
  answer: { time: time + 120, body: { text: "One button moved." } },
};
const base = {
  ready: true,
  reachable: true,
  running: true,
  stop: 3,
  current: talk,
  today: talk.slice(0, 10),
  talks: [waiting, older],
};
const stopped = {
  ...base,
  running: false,
  by: "manager",
  since: time,
  lease: time + 120,
  confirmed: true,
  talks: [full],
};
let web: Awaited<ReturnType<typeof startWeb>>;
beforeAll(async () => {
  web = await startWeb(html);
}, 60000);
afterAll(async () => {
  await web?.close();
});
const states = [
  ["setup", { ...base, ready: false, running: false, talks: [] }, "Nothing set up"],
  ["empty", { ...base, current: null, talks: [] }, "No talk today"],
  ["waiting", { ...base, talks: [] }, "Waiting for the report"],
  ["offline", { ...base, reachable: false }, "not reachable"],
  ["old", { ...stopped, old: true, confirmed: false }, "Old state"],
  ["stopped", stopped, "Confirmed by Relay"],
  ["unconfirmed", { ...stopped, confirmed: false, pendingStop: true }, "Closes by itself"],
  [
    "expired",
    { ...base, talks: [{ ...waiting, pending: { ...pending, state: "dropped", reason: "expired" } }] },
    "expired",
  ],
  ["damaged", { ...base, talks: [{ talk, report: { time, unreadable: true } }] }, "Unreadable"],
  ["review", base, "Send"],
  ["answered", { ...base, talks: [full, older] }, "Not useful"],
] as const;
async function fixture(state: unknown) {
  const page = await web.browser.newPage({ viewport: { width: 375, height: 812 } });
  const posts: { op: string; body: unknown }[] = [];
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(new Date(time * 1000));
  await page.route("**/api/**", async (route) => {
    const req = route.request(),
      op = new URL(req.url()).pathname.split("/").at(-1)!;
    if (req.method() === "POST") posts.push({ op, body: req.postDataJSON() });
    return route.fulfill({ json: op === "me" ? { relay: true } : op === "relay" ? state : { ok: true } });
  });
  await page.goto(web.url);
  return { page, posts };
}
for (const [id, state, needle] of states)
  test("owner page " + id, async () => {
    const { page } = await fixture(state);
    try {
      await page.getByText(needle, { exact: false }).first().waitFor();
      expect(await page.locator("body").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      if (process.env.RELAY_CAPTURES)
        await page.screenshot({ path: join(process.env.RELAY_CAPTURES, id + ".png"), fullPage: true });
    } finally {
      await page.close();
    }
  });
test.each(["Send", "Drop"])("foreign bytes stay inside their frame and %s commits once", async (label) => {
  const { page, posts } = await fixture(base);
  try {
    const send = page.getByRole("button", { name: label, exact: true });
    await send.waitFor();
    expect(await page.locator("img,iframe,textarea,input").count()).toBe(0);
    const frame = page.getByRole("region", { name: "Report from Grok", exact: true });
    expect(await frame.innerText()).toContain("<img");
    expect(await frame.innerText()).not.toMatch(/[\u202e\u001b\u200b]/);
    const a = frame.getByRole("link", { name: link, exact: true });
    expect(await a.getAttribute("href")).toBe(link);
    expect(await a.getAttribute("rel")).toContain("noreferrer");
    expect(await a.getAttribute("target")).toBe("_blank");
    await page.getByText(text, { exact: true }).waitFor();
    await send.evaluate((button) => {
      button.click();
      button.click();
    });
    await page.getByText("Question " + (label === "Send" ? "approved" : "dropped") + ".", { exact: true }).waitFor();
    expect(posts).toEqual([{ op: "tap", body: { talk, hash, stop: 3, action: label === "Send" ? "send" : "drop" } }]);
  } finally {
    await page.close();
  }
});
test("stop takes one press, history opens by keyboard and the mark goes home", async () => {
  const { page, posts } = await fixture({ ...base, talks: [full, older] });
  try {
    await page.getByText(older.talk, { exact: false }).first().focus();
    await page.keyboard.press("Enter");
    await page.getByText("A previous report").waitFor();
    await page.getByRole("button", { name: "Useful", exact: true }).click();
    await page.getByRole("button", { name: "Stop everything", exact: true }).click();
    await page.getByText("Stopped at the hub.", { exact: true }).waitFor();
    expect(posts).toEqual([
      { op: "rate", body: { talk, useful: true } },
      { op: "stop", body: {} },
    ]);
  } finally {
    await page.close();
  }
});
