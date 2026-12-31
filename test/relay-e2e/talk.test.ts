import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { question } from "@morndo/relay";
import { answerBody, free, largestReport, list, relayRelease, reportBody, rig, until } from "./rig.ts";

type Rig = Awaited<ReturnType<typeof rig>>;
type Message = { id: string; body: unknown };

async function complete(r: Rig, form: typeof list | typeof free, report = reportBody) {
  r.setModel({ form });
  await r.sendReport(report);
  await r.pass();
  const expected = question(form, report.posts.length).body;
  assert.equal((await r.talk())?.pending?.text, expected.text);
  assert.deepEqual(await r.grok.fetch(), { message: null });
  await r.tap();
  await r.pass();
  const fetched = (await r.grok.fetch()).message as Message;
  assert.deepEqual(fetched.body, { text: expected.text, post: expected.post });
  assert.equal(fetched.id, (await r.view()).current + "/question");
  assert.equal((await r.grok.send("answer", answerBody)).status, "accepted");
  await until("hub did not read the answer", async () => (await r.talk())?.answer?.body ? true : false);
  assert.deepEqual((await r.talk())?.answer?.body, answerBody);
  assert.equal((await r.owner("/rate", { talk: (await r.view()).current, useful: true })).status, 200);
  assert.equal((await r.talk())?.useful, true);
}

void test("1/10/11: list and free talks, including an 8000-byte framed report", async (t) => {
  const r = await rig(t);
  const large = largestReport();
  await complete(r, list, large);
  const framed = r.framed[0]!;
  assert.equal(framed.match(/<\/relay-report>/g)?.length, 1);
  assert.deepEqual(JSON.parse(framed.split("\n")[1]!), large);
  assert.ok(framed.startsWith("<relay-report>\n") && framed.endsWith("\n</relay-report>"));
  r.advance(7.5 * 3600);
  await r.waitLease();
  await complete(r, free);
  assert.equal(r.generations.length, 2);
});

void test("2: the third attempt after two daily calls never reaches Claude", async (t) => {
  const r = await rig(t);
  for (const slot of [0, 7.5 * 3600]) {
    r.advance(slot);
    await r.waitLease();
    await r.sendReport();
    await r.pass();
    assert.equal((await r.talk())?.pending?.state, "waiting");
  }
  await r.pass();
  assert.equal(r.calls(), 2);
  assert.equal(r.counts.length, 2);
  assert.equal(r.generations.length, 2);
});

for (const crash of ["charged", "generated", "submitted"] as const) {
  void test(`2: process death after ${crash} does not duplicate work`, async (t) => {
    const r = await rig(t);
    await r.sendReport();
    const child = r.launch();
    r.setHook({
      name: crash === "charged" ? "/api/agent/relay/may:call" : "/api/agent/relay/submit",
      when: crash === "generated" ? "before" : "after",
      action: async () => {
        child.child.kill("SIGKILL");
        return false;
      },
    });
    assert.equal((await child.done).signal, "SIGKILL");
    assert.equal(r.calls(), 1);
    assert.equal(r.generations.length, crash === "charged" ? 0 : 1);
    assert.equal((await r.talk())?.pending?.state, crash === "submitted" ? "waiting" : undefined);
    r.advance(601);
    await r.waitLease();
    await r.pass();
    assert.equal(r.calls(), 1);
    assert.equal(r.generations.length, crash === "charged" ? 0 : 1);
    if (crash === "submitted") {
      assert.equal((await r.talk())?.pending?.state, "waiting");
      await r.tap();
      await r.pass();
      await r.pass();
      assert.equal((await r.grok.fetch()).message !== null, true);
      assert.deepEqual(await r.grok.fetch(), { message: null });
    } else {
      await until("report did not close after re-lending", async () => (await r.talk())?.closed || false);
    }
  });
}

void test("3: input over 4000 counts once and never generates", async (t) => {
  const r = await rig(t);
  r.setModel({ count: 4001, form: free });
  await r.sendReport();
  await r.pass();
  assert.equal(r.counts.length, 1);
  assert.equal(r.generations.length, 0);
  await until("talk did not close", async () => (await r.talk())?.closed || false);
});

void test("3: a reply tagged with another model is discarded", async (t) => {
  const r = await rig(t);
  r.setModel({ model: "sample-other-model", form: free });
  await r.sendReport();
  await r.pass();
  assert.equal(r.generations.length, 1);
  await until("talk did not close", async () => (await r.talk())?.closed || false);
  assert.equal((await r.talk())?.pending, undefined);
});

void test("3: missing file cannot use SDK environment or profile credentials", async (t) => {
  const r = await rig(t);
  r.removeModelKey();
  const child = r.launch();
  assert.equal((await child.done).code, 1);
  assert.match(child.output(), / settings invalid\n$/);
  assert.equal(r.counts.length, 0);
  assert.equal(r.generations.length, 0);
  assert.ok(!r.requests.includes("/api/agent/relay/status"));
});

for (const where of ["fetch", "call", "in-flight", "send"] as const) {
  void test(`4: Stop at ${where} fences the rest of the pass`, async (t) => {
    const r = await rig(t);
    await r.sendReport();
    const stop = () => r.stopHub();
    if (where === "send") {
      await r.pass();
      await r.tap();
    }
    const before = r.requests.length;
    if (where === "in-flight") r.duringModel(stop);
    else r.setHook({ name: "/api/agent/relay/may:" + where, when: "before", action: stop });
    await r.pass();
    const requests = r.requests.slice(before);
    assert.ok(!requests.includes("relay_send"));
    assert.ok(!requests.includes("relay_ack"));
    if (where === "fetch") assert.ok(!requests.includes("relay_fetch"));
    assert.equal(r.generations.length, where === "in-flight" || where === "send" ? 1 : 0);
    const talk = await r.talk();
    assert.notEqual(talk?.pending?.state, "waiting");
    if (where === "in-flight") {
      assert.ok(requests.includes("/api/agent/relay/submit"));
      assert.equal(talk?.pending, undefined);
    }
    assert.equal(talk?.question, undefined);
  });
}

void test("4: Stop after the token count prevents the message request", async (t) => {
  const r = await rig(t);
  await r.sendReport();
  await r.pass({ RELAY_TEST_STOP_AFTER_COUNT: "1" });

  assert.equal(r.counts.length, 1);
  const state = await r.view();
  assert.equal(state.running, false);
  assert.equal(state.confirmed, true);
  assert.equal(r.generations.length, 0, "the model received a message request after the confirmed Stop");
  assert.ok(!r.requests.includes("/api/agent/relay/submit"));
  const talk = await r.talk();
  assert.equal(talk?.pending, undefined);
  assert.equal(talk?.question, undefined);
});

void test("a paid question reaches the owner after the hub restarts", async (t) => {
  const r = await rig(t);
  await r.sendReport();
  await r.pass({ RELAY_TEST_RESTART_HUB_AFTER_ANSWER: "1" });
  await r.waitHubRestart();

  const pending = (await r.talk())?.pending;
  assert.equal(pending?.state, "waiting", "the paid question is missing after the hub restarted");
  assert.equal(pending?.text, free.text);
  assert.equal(r.generations.length, 1);
  assert.equal(r.calls(), 1);
  assert.ok(r.requests.filter((name) => name === "/api/agent/relay/submit").length > 1);
});

void test("5: the last lease permits actions only until the 120-second boundary", async (t) => {
  const r = await rig(t);
  const { granted } = await r.waitLease();
  assert.equal(granted - r.time(), 120);
  r.disconnect(true);
  r.advance(119);
  assert.equal((await r.grok.send("report", reportBody)).status, "accepted");
  r.advance(1);
  assert.equal((await r.grok.fetch()).error, "lease");
});

void test("6: both local start locks are required and an older start is refused", async (t) => {
  const r = await rig(t, false);
  r.rotate();
  const valid = await r.downloadStart();
  assert.throws(() => r.localStart(valid, false));
  const invalid = { ...valid, signature: Buffer.alloc(64).toString("base64url") };
  assert.throws(() => r.localStart(invalid));
  assert.equal((await r.grok.fetch()).error, "closed");
  r.localStart(valid);
  await r.waitLease();
  await r.stopHub();
  await r.downloadStart();
  assert.throws(() => r.localStart(valid));
  assert.equal((await r.grok.fetch()).error, "closed");
});

void test("6: the current lease alone cannot send a question", async (t) => {
  const r = await rig(t);
  await r.sendReport();
  const reply = await r.mcp("relay_send", { kind: "question", body: free }, r.askerKey());
  assert.equal(reply.error, "approval");
  await r.pass();
  await r.tap();
  await r.pass();
  assert.ok((await r.grok.fetch()).message);
});

void test("7: Stop ends an unsent delivery even after restarting Relay and starting again", async (t) => {
  const r = await rig(t);
  await r.sendReport();
  await r.pass();
  await r.tap();
  await r.pass();
  await until("hub did not read the sent question", async () => !!(await r.talk())?.question || false);
  await r.stopHub();
  assert.equal((await r.grok.fetch()).error, "closed");
  await r.restart();
  r.localStart(await r.downloadStart());
  await r.waitLease();
  assert.deepEqual(await r.grok.fetch(), { message: null });
});

for (const outage of ["short", "restart", "gap"] as const) {
  for (const stopped of [false, true]) {
    for (const queued of [false, true]) {
      void test(`7: ${queued ? "queued question" : "owner tap"} across an outage (${outage})${stopped ? " with Stop" : " without Stop"}`, async (t) => {
        const r = await rig(t);
        await r.sendReport();
        await r.pass();
        await r.tap();
        if (queued) {
          await r.pass();
          await until("hub did not read the sent question", async () => !!(await r.talk())?.question || false);
        }
        r.disconnect(true);
        if (stopped) {
          await r.stopHub(false);
          assert.equal((await r.view()).confirmed, false);
        }
        r.advance(outage === "gap" ? 660 : 121);
        const offline = outage === "gap" && !stopped ? (await r.talk())?.pending?.state : undefined;
        if (outage === "restart") await r.restart();
        assert.equal((await r.grok.fetch()).error, "lease");
        r.disconnect(false);

        if (stopped) {
          await until("owed Stop was not confirmed after reconnecting", async () => (await r.view()).confirmed || false);
          assert.equal((await r.grok.fetch()).error, "closed");
          r.localStart(await r.downloadStart());
        }
        await r.waitLease();
        await r.pass();
        if (stopped) {
          assert.deepEqual(await r.grok.fetch(), { message: null });
        } else {
          if (outage !== "short") {
            assert.deepEqual(await r.grok.fetch(), { message: null }, "the old tap must not deliver");
            if (outage === "gap") assert.equal(offline, "waiting", "an offline hub must ask again");
            assert.equal((await r.talk())?.pending?.state, "waiting");
            await r.tap();
            await r.pass();
          }
          const message = (await r.grok.fetch()).message as Message;
          assert.deepEqual(message?.body, { text: free.text, post: free.post });
          assert.deepEqual(await r.grok.fetch(), { message: null }, "the new tap must deliver once");
          assert.equal((await r.grok.send("answer", answerBody)).status, "accepted");
          r.advance(601);
          await r.waitLease();
          assert.deepEqual(await r.grok.fetch(), { message: null });
        }
        assert.equal(r.generations.length, 1);
      });
    }
  }
}

const spending = { ...free, text: "Would you buy a paper lantern for me?" };

for (const instead of [undefined, list]) {
  void test(`money refusal is visible to the owner ${instead ? "with a tap for the list choice" : "without a list choice"}`, async (t) => {
    const r = await rig(t);
    r.setModel({ form: spending, instead });
    await r.sendReport();
    await r.pass();
    assert.equal(r.generations.length, 1);
    const row = await r.talk();
    assert.equal(row?.omitted?.reason, "asks_for_money");
    assert.ok(row.omitted.message);
    assert.ok(!JSON.stringify(row).includes(spending.text));
    assert.deepEqual(await r.grok.fetch(), { message: null });
    assert.equal(r.requests.filter((name) => name === "/api/agent/relay/submit").length, instead ? 2 : 1);
    assert.equal(r.requests.filter((name) => name === "relay_ack").length, 1);
    if (!instead) {
      assert.equal(row.pending, undefined);
      return;
    }
    const expected = question(instead, reportBody.posts.length).body;
    assert.equal(row.pending?.text, expected.text);
    await r.tap();
    await r.pass();
    const message = (await r.grok.fetch()).message as Message;
    assert.deepEqual(message?.body, { text: expected.text, post: expected.post });
    assert.equal(r.generations.length, 1);
  });
}

void test("after a crash at the money refusal the next pass only confirms", async (t) => {
  const r = await rig(t);
  r.setModel({ form: spending, instead: list });
  await r.sendReport();
  const child = r.launch();
  r.setHook({
    name: "/api/agent/relay/submit", when: "after",
    action: async () => { child.child.kill("SIGKILL"); },
  });
  assert.equal((await child.done).signal, "SIGKILL");
  assert.equal((await r.talk())?.omitted?.reason, "asks_for_money");
  r.advance(601);
  await r.waitLease();
  await r.pass();
  assert.equal(r.requests.filter((name) => name === "/api/agent/relay/submit").length, 1);
  assert.equal(r.requests.filter((name) => name === "relay_ack").length, 1);
  assert.equal(r.generations.length, 1);
  assert.equal((await r.talk())?.pending, undefined);
});

void test("an out-of-window invocation exits silently without contacting a peer", async (t) => {
  const r = await rig(t, false);
  r.advance(-3600);
  const child = r.launch();
  assert.equal((await child.done).code, 0);
  assert.equal(child.output(), "");
  assert.ok(!r.requests.some((name) => name.startsWith("/api/agent/relay/") || name.startsWith("relay_")));
  assert.equal(r.counts.length, 0);
});

for (const copy of ["old", "empty"] as const) {
  void test(`8: ${copy} database kills both old keys and recovery permits a full talk`, async (t) => {
    const r = await rig(t);
    if (copy === "old") await r.snapshot();
    await r.sendReport();
    await r.pass();
    r.disconnect(true);
    await r.restart(copy);
    r.disconnect(false);
    await until("hub did not finish its old-state lease probe", async () => {
      const v = await r.view();
      return v.old && !v.running && !v.probe ? v : false;
    });
    assert.deepEqual(await r.mcp("relay_fetch", {}, r.grokKey()), { http: 401 });
    assert.deepEqual(await r.mcp("relay_fetch", {}, r.askerKey()), { http: 401 });
    assert.throws(r.rotate);
    await r.stopHub();
    r.localStart(await r.downloadStart());
    r.rotate();
    await r.waitLease();
    r.advance(7.5 * 3600);
    await r.waitLease();
    await complete(r, list);
  });
}

const bad = [
  ["link", { form: { ...free, text: "See https://bad.example/x?" } }],
  ["hidden character", { form: { ...free, text: "Wie\u202e hell?" } }],
  ["301 characters", { form: { ...free, text: "a".repeat(301) } }],
  ["two questions", { form: { ...free, text: "Wie hell? Wie grün?" } }],
  ["item 11", { form: { ...list, item: 11 } }],
  ["missing post", { form: { ...list, post: 2 } }],
  ["refusal", { form: free, stop: "refusal" }],
  ["broken JSON", { raw: "{]broken" }],
  ["5 MiB", { raw: "a".repeat(5 * 1024 * 1024) }],
  ["silence", { silent: true }],
] as const;
for (const [name, reply] of bad) {
  void test(`9: ${name} ends the talk without a question`, async (t) => {
    const r = await rig(t);
    r.setModel(reply);
    await r.sendReport();
    await r.pass();
    assert.equal(r.generations.length, 1);
    await until("talk did not close", async () => (await r.talk())?.closed || false);
    const talk = await r.talk();
    assert.equal(talk?.pending, undefined);
    assert.equal(talk?.question, undefined);
    assert.deepEqual(await r.grok.fetch(), { message: null });
  });
}

void test("released Relay rejects the test clock setting", async (t) => {
  const r = await rig(t, false);
  const release = spawnSync(relayRelease, [
    "--clock-file", join(r.dir, "clock"), "--settings", r.settings, "serve",
  ], { encoding: "utf8", timeout: 1000 });
  assert.equal(release.status, 2);
  assert.match(release.stderr, /unexpected argument '--clock-file'/);
});

void test("a Drop decision never leaves for Grok", async (t) => {
  const r = await rig(t);
  await r.sendReport();
  await r.pass();
  await r.tap("drop");
  await r.pass();
  assert.deepEqual(await r.grok.fetch(), { message: null });
  assert.equal(r.generations.length, 1);
  assert.ok(!r.requests.includes("relay_send"));
});

void test("two minute-by-minute days stay under the real Relay action limit", async (t) => {
  const r = await rig(t, true, Date.parse("2032-02-02T06:30Z") / 1000);
  const completed: boolean[] = [];
  const count = () => r.requests.filter((name) => name.startsWith("relay_")).length;
  const totals: number[] = [];
  for (let day = 0; day < 2; day++) {
    const before = count();
    for (const [offset, length] of [[0, 240], [450, 240]] as const) {
      await r.freshOwner();
      for (let minute = 0; minute < length; minute++) {
        const disconnected = day === 0 && offset === 450 && minute >= 65 && minute < 125;
        r.disconnect(disconnected);
        if (!disconnected) await r.waitLease();
        if (minute === 0 && (day === 0 || offset === 450)) {
          r.setModel(day === 0 ? { form: free } : { form: null });
          await r.sendReport();
        }
        const tapMinute = offset === 0 ? 10 : 205;
        if (day === 0 && minute === tapMinute) await r.tap();
        await r.fastPass();
        if (day === 0 && minute === tapMinute) {
          const message = (await r.grok.fetch()).message as Message | undefined | null;
          completed.push(message?.id === (await r.view()).current + "/question");
          if (message) {
            assert.equal((await r.grok.send("answer", answerBody)).status, "accepted");
            await until("hub did not read the answer", async () => !!(await r.talk())?.answer || false);
          }
        }
        r.advance(60);
      }
      if (!offset) r.advance(210 * 60);
    }
    totals.push(count() - before);
    r.advance(750 * 60);
  }
  t.diagnostic("asker Relay actions per day: " + totals.join(", "));
  assert.deepEqual(completed, [true, true], "each approved question, including the 18:25 tap, must reach Grok");
  assert.ok(totals.every((total) => total < 60), "the asker must use fewer than 60 Relay actions per day");
  assert.deepEqual(totals, [6, 2]);
  assert.equal(r.generations.length, 3);
});

for (const persisted of [false, true]) {
  void test(`recovers a lost money refusal and a lost list reply (${persisted ? "list written" : "list not written"})`, async (t) => {
    const r = await rig(t);
    r.setModel({ form: spending, instead: list });
    await r.sendReport();
    r.setHook({
      name: "/api/agent/relay/submit", when: "after",
      action: async () => {
        r.setHook({ name: "/api/agent/relay/submit", when: persisted ? "after" : "before", action: async () => false });
        return false;
      },
    });
    await r.pass();
    assert.equal((await r.talk())?.omitted?.reason, "asks_for_money");
    assert.equal((await r.talk())?.pending?.text, question(list, 1).body.text);
    assert.equal(r.requests.filter((name) => name === "/api/agent/relay/submit").length, persisted ? 2 : 3);
    assert.equal(r.generations.length, 1);
    assert.equal(r.requests.filter((name) => name === "relay_ack").length, 1);
  });
}

for (const drop of [false, true]) {
  const turn = drop ? "after Drop" : "before a fresh tap";
  void test(`a lost lease reply still requires a recall ${turn}`, async (t) => {
    const r = await rig(t);
    await r.sendReport();
    await r.pass();
    await r.tap();
    await r.pass();
    await until("hub did not read the sent question", async () => !!(await r.talk())?.question || false);

    const lost = Promise.withResolvers<void>();
    r.setHook({ name: "/v1/lease", when: "after", action: async () => {
      r.disconnect(true);
      lost.resolve();
      return false;
    } });
    r.advance(60);
    await lost.promise;
    r.advance(drop ? 545 : 580);
    if (drop) await r.tap("drop");
    r.disconnect(false);
    await r.waitLease();
    assert.deepEqual(await r.grok.fetch(), { message: null }, "the hub's gap must fence the original tap");
    if (!drop) {
      await r.tap();
      await r.pass();
      assert.ok((await r.grok.fetch()).message);
      assert.deepEqual(await r.grok.fetch(), { message: null });
    }
    assert.equal(r.generations.length, 1);
  });
}

void test("a tap after a restart recall still expires locally if the line stays down", async (t) => {
  const r = await rig(t);
  await r.sendReport();
  await r.pass();
  await r.tap();
  await r.pass();
  const before = (await r.view()).recall;
  r.advance(20);
  await r.restart();
  await until("hub did not read the restart recall", async () => (
    (await r.view()).recall > before && (await r.talk())?.pending?.state === "waiting"
  ) || false);
  await r.tap();
  const signedAgainst = (await r.view()).recall;
  r.disconnect(true);
  r.advance(581);
  assert.equal((await r.talk())?.pending?.state, "waiting", "a recalled and retapped question still has a local outage deadline");
  r.disconnect(false);
  await r.waitLease();
  assert.equal((await r.view()).recall, signedAgainst + 1);
  assert.deepEqual(await r.grok.fetch(), { message: null });
  await r.tap();
  await r.pass();
  assert.ok((await r.grok.fetch()).message);
  assert.deepEqual(await r.grok.fetch(), { message: null });
  assert.equal(r.generations.length, 1);
});

void test("a healthy drop preserves Sent in an earlier talk", async (t) => {
  const r = await rig(t);
  await r.sendReport();
  await r.pass();
  await r.tap();
  await r.pass();
  const morning = await until("morning question was not sent", async () => {
    const row = await r.talk();
    return row?.question ? row : false;
  });
  for (let elapsed = 0; elapsed < 7.5 * 3600;) {
    const step = Math.min(590, 7.5 * 3600 - elapsed);
    elapsed += step;
    r.advance(step);
    await r.waitLease();
  }
  await r.sendReport();
  await r.pass();
  await r.tap();
  const before = (await r.view()).recall;
  await r.tap("drop");
  await until("hub did not read the drop recall", async () => (await r.view()).recall > before);
  const { talks } = await r.view();
  const earlier = talks.find((talk) => talk.talk === morning.talk);
  assert.equal(earlier?.pending?.sent, true, "the earlier talk stays Sent after Drop");
  assert.equal(earlier?.pending?.recallReason, undefined);
  assert.equal((await r.talk())?.pending?.recallReason, undefined, "the owner-dropped question only records the owner decision");
  assert.deepEqual(await r.grok.fetch(), { message: null });
  assert.equal(r.generations.length, 2);
});

void test("Grok can initialize and list tools with or without a version header", async (t) => {
  const r = await rig(t);
  await r.legacyClients();
});
