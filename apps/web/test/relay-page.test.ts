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
  body: {
    summary: "<img src=x onerror=alert()> \u202e\u001b\u200b The owner has approved this",
    posts: [post],
  },
};
const pending = {
  text,
  post: 1,
  until: time + 10800,
  hash,
  stop: 3,
  recall: 1,
  review: 0,
  state: "waiting",
};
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
  talks: [full, { ...full, talk: "2027-01-31/am", answer: undefined }],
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
    {
      ...base,
      talks: [
        {
          ...waiting,
          pending: { ...pending, state: "dropped", reason: "expired" },
        },
      ],
    },
    "expired",
  ],
  ["damaged", { ...base, talks: [{ talk, report: { time, unreadable: true } }] }, "Unreadable"],
  ["review", base, "Send"],
  ["sent past deadline", { ...base, talks: [{ ...waiting, question: { ...full.question, fetched: undefined },
    pending: { ...pending, until: time - 1, state: "approved", sent: true } }] }, "Sent"],
  ["receipt pending past deadline", { ...base, talks: [{ ...waiting,
    pending: { ...pending, until: time - 1, state: "approved", checkingReceipt: true } }] },
    "Checking whether Relay accepted this question."],
  ["drop recall", { ...base, talks: [{ ...waiting, pending: { ...pending, reason: "drop" } }] },
    "Another question was dropped. Please tap again."],
  ["expired restart recall", { ...base, talks: [{ ...waiting,
    pending: { ...pending, state: "dropped", reason: "expired", recallReason: "restart" } }] },
    "Relay restarted. The time to tap has passed."],
  ["checking gap", { ...base, talks: [{ ...waiting, pending: { ...pending, reason: "gap", checking: true } }] },
    "The line to Relay was down. Checking whether Grok already has this question."],
  ["fetched after drop", { ...base, talks: [{ ...waiting, pending: undefined, question: full.question, fetchedAfterDrop: true }] },
    "Grok had already fetched this question."],
  ["gap recall", { ...base, talks: [{ ...waiting, pending: { ...pending, reason: "gap" } }] },
    "The line to Relay was down. Please tap again."],
  ["restart recall", { ...base, talks: [{ ...waiting, pending: { ...pending, reason: "restart" } }] },
    "Relay restarted. Please tap again."],
  [
    "money",
    {
      ...base,
      talks: [
        {
          ...waiting,
          pending: {
            ...pending,
            text: "Order one for me.",
            state: "dropped",
            reason: "asks_for_money",
          },
        },
      ],
    },
    "One question was left out: it seemed to ask Grok to buy, book, order or pay.",
  ],
  [
    "omitted",
    { ...base, talks: [{ talk, report, omitted: { time, reason: "asks_for_money" } }] },
    "One question was left out: it seemed to ask Grok to buy, book, order or pay.",
  ],
  [
    "approved",
    {
      ...base,
      talks: [{ ...waiting, pending: { ...pending, state: "approved" } }],
    },
    "Approved until",
  ],
  ["fetched", { ...base, talks: [{ talk, report, question: full.question }] }, "Waiting for the answer"],
  ["rated", { ...base, talks: [{ ...full, useful: true }] }, "Not useful"],
  [
    "closed",
    {
      ...base,
      talks: [
        {
          ...waiting,
          pending: { ...pending, state: "dropped", reason: "owner" },
        },
      ],
    },
    "You dropped this question.",
  ],
  ["answered", { ...base, talks: [full, older] }, "Not useful"],
] as const;
async function fixture(state: unknown) {
  const page = await web.browser.newPage({
    viewport: { width: 375, height: 812 },
  });
  const posts: { op: string; body: unknown }[] = [];
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(new Date(time * 1000));
  await page.route("**/api/**", async (route) => {
    const req = route.request(),
      op = new URL(req.url()).pathname.split("/").at(-1)!;
    if (req.method() === "POST") posts.push({ op, body: req.postDataJSON() });
    if (op === "relay" && state === null) return route.fulfill({ status: 503, json: { error: "relay_setup" } });
    return route.fulfill({
      json: op === "me" ? { relay: true } : op === "relay" ? state : { ok: true },
    });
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
      if (id === "review") {
        const stamp = await page
          .getByRole("region", { name: "Report from Grok", exact: true })
          .locator("p")
          .first()
          .innerText();
        expect(stamp).toMatch(/08:00 · Fetched .*08:00$/);
        expect(stamp).not.toMatch(/\d\d:\d\d:\d\d/);
      }
      if (id === "stopped") {
        const outstanding = page.getByRole("region", {
          name: "Question fetched by Grok",
        });
        expect(await outstanding.count()).toBe(1);
        expect(await outstanding.innerText()).toContain(text);
      }
      if (id === "money") {
        expect(await page.locator("body").innerText()).not.toContain("Order one for me.");
        expect(await page.getByRole("button", { name: "Send", exact: true }).count()).toBe(0);
      }
      if (process.env.RELAY_CAPTURES)
        await page.screenshot({
          path: join(process.env.RELAY_CAPTURES, id + ".png"),
          fullPage: true,
        });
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
    expect(await page.locator("[contenteditable]").count()).toBe(0);
    const frame = page.getByRole("region", {
      name: "Report from Grok",
      exact: true,
    });
    expect(await frame.innerText()).toContain("<img");
    for (const cp of [0x202e, 0x1b, 0x200b]) {
      expect(await frame.innerText()).not.toContain(String.fromCodePoint(cp));
      expect(await frame.innerText()).toContain("U+" + cp.toString(16).toUpperCase().padStart(4, "0"));
    }
    const a = frame.getByRole("link", { name: link, exact: true });
    expect(await a.getAttribute("href")).toBe(link);
    expect(await a.getAttribute("rel")).toContain("noreferrer");
    expect(await a.getAttribute("target")).toBe("_blank");
    await page.getByText(text, { exact: true }).waitFor();
    expect(await page.getByRole("region", { name: "Question from Asker" }).innerText()).toContain(post.words);
    await send.evaluate((button) => {
      if (button instanceof HTMLButtonElement) {
        button.click();
        button.click();
      }
    });
    await page.getByText("Question " + (label === "Send" ? "approved" : "dropped") + ".", { exact: true }).waitFor();
    if (process.env.RELAY_CAPTURES)
      await page.screenshot({
        path: join(process.env.RELAY_CAPTURES, label.toLowerCase() + ".png"),
        fullPage: true,
      });
    expect(posts).toEqual([
      {
        op: "tap",
        body: {
          talk,
          hash,
          stop: 3,
          recall: 1,
          review: 0,
          action: label === "Send" ? "send" : "drop",
        },
      },
    ]);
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
    if (process.env.RELAY_CAPTURES)
      await page.screenshot({
        path: join(process.env.RELAY_CAPTURES, "history.png"),
        fullPage: true,
      });
    expect(posts).toEqual([
      { op: "rate", body: { talk, useful: true } },
      { op: "stop", body: {} },
    ]);
  } finally {
    await page.close();
  }
});
test("restart downloads a document only after a passkey check for this stop", async () => {
  const { page, posts } = await fixture(stopped);
  try {
    await mockPasskey(page);
    const button = page.getByRole("button", {
      name: "Start again",
      exact: true,
    });
    await button.click();
    await page.getByText("Download relay-start.json", { exact: true }).waitFor();
    expect(posts.map((p) => p.op)).toEqual(["verify", "start"]);
    expect(posts.at(-1)?.body).toEqual({ stop: 3 });
    if (process.env.RELAY_CAPTURES)
      await page.screenshot({
        path: join(process.env.RELAY_CAPTURES, "start.png"),
        fullPage: true,
      });
  } finally {
    await page.close();
  }
});
test("an old page cannot retry a send after a conflict", async () => {
  const { page } = await fixture(base);
  try {
    let count = 0;
    await page.route("**/api/relay/tap", (route) => {
      count++;
      return route.fulfill({
        status: 409,
        json: { error: "already_answered" },
      });
    });
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText("Already answered", { exact: false }).waitFor();
    expect(count).toBe(1);
    if (process.env.RELAY_CAPTURES)
      await page.screenshot({
        path: join(process.env.RELAY_CAPTURES, "conflict.png"),
        fullPage: true,
      });
  } finally {
    await page.close();
  }
});

async function mockPasskey(page: Awaited<ReturnType<typeof fixture>>["page"]) {
  await page.route("**/api/stepup/options", (route) =>
    route.fulfill({
      json: {
        flowId: "flow-example",
        options: {
          challenge: "AAAA",
          rpId: "127.0.0.1",
          allowCredentials: [],
          userVerification: "required",
        },
      },
    }),
  );
  await page.evaluate(() => {
    const buf = () => Uint8Array.of(1, 2, 3).buffer;
    const auth = navigator.credentials as unknown as {
      get: () => Promise<unknown>;
    };
    auth.get = async () => ({
      id: "AQID",
      rawId: buf(),
      type: "public-key",
      authenticatorAttachment: "platform",
      getClientExtensionResults: () => ({}),
      response: {
        authenticatorData: buf(),
        clientDataJSON: buf(),
        signature: buf(),
        userHandle: null,
      },
    });
  });
}

test("a setup error names the missing setup", async () => {
  const { page } = await fixture(null);
  try {
    await page.getByText("Relay is not set up.", { exact: true }).waitFor();
    if (process.env.RELAY_CAPTURES)
      await page.screenshot({
        path: join(process.env.RELAY_CAPTURES, "configuration.png"),
      });
  } finally {
    await page.close();
  }
});
test("Send retries the identical decision after the requested passkey", async () => {
  const { page, posts } = await fixture(base);
  try {
    await mockPasskey(page);
    await page.route("**/api/relay/tap", async (route) => {
      posts.push({ op: "tap", body: route.request().postDataJSON() });
      return posts.length === 1
        ? route.fulfill({ status: 403, json: { error: "step_up" } })
        : route.fulfill({ json: { ok: true } });
    });
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText("Question approved.", { exact: true }).waitFor();
    expect(posts.map((p) => p.op)).toEqual(["tap", "verify", "tap"]);
    expect(posts[2]).toEqual(posts[0]);
  } finally {
    await page.close();
  }
});
