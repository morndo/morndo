import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { BriefView, DecisionBlock, DecisionSide, DecisionView, ManagerView, SidebarView, ThreadView, UsageView } from "@morndo/cockpit-api";
import { lintExamples } from "@morndo/domain";
import { expect, it } from "vitest";
import { briefView } from "../../hub/src/application/cockpit-views/brief.ts";

function filingSide(side: DecisionSide) {
  if (side.kind === "text") return side;
  const { id, width: _width, height: _height, ...fields } = side;
  return { ...fields, file: id + ".png" };
}

function filingBlock(block: DecisionBlock) {
  if (block.kind === "picture") return filingSide(block);
  if (block.kind === "comparison") return { ...block, today: filingSide(block.today), after: filingSide(block.after) };
  return block;
}

async function withPhoneStandin(mode: string, run: (origin: string) => Promise<void>) {
  const child = spawn(process.execPath, ["apps/ios/scripts/standin.mjs", mode], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(10_000) });
  try {
    let origin: string | undefined;
    for await (const line of lines) {
      if (/^http:\/\/127\.0\.0\.1:\d+$/.test(line)) { origin = line; break; }
    }
    if (!origin) throw new Error("The phone stand-in did not start.");
    await run(origin);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
}

it("serves the iPhone comparison drawings and only one inline answer", async () => {
  await withPhoneStandin("--design", async origin => {
    const get = (path: string) => fetch(origin + "/api/cockpit" + path);
    const brief = await (await get("/brief")).json() as BriefView;
    expect(brief.decisions).toHaveLength(3);
    const details = await Promise.all(brief.decisions.map(async ({ id }) =>
      await (await get("/decisions/" + id)).json() as DecisionView,
    ));
    const [price] = details;
    expect(details.map(detail => detail.approveLabel)).toEqual(["", "", "Send the draft"]);
    for (const detail of details) {
      for (const block of detail.blocks ?? []) {
        if (block.kind !== "comparison") continue;
        expect(block.today.figure?.value).toBeTruthy();
        expect(block.after.figure?.value).toBeTruthy();
      }
      // The wire can return an empty array, but filing omits an empty Examples section.
      if (!detail.blocks?.length) continue;
      const blocks = detail.blocks.map(filingBlock);
      expect(lintExamples({ blocks }).problems).toEqual([]);
    }
    const comparison = price?.blocks?.[0];
    expect(comparison?.kind).toBe("comparison");
    if (comparison?.kind !== "comparison") return;
    const drawings = [comparison.today, comparison.after];
    expect(drawings.map(drawing => drawing.figure)).toEqual([
      { value: "52 of 100 leave", note: "Last 14 days" },
      { value: "About 38 leave", note: "Estimate, small test" },
    ]);
    expect(drawings.map(drawing => drawing.kind)).toEqual(["picture", "picture"]);
    expect(drawings.map(drawing => drawing.kind === "picture" && drawing.caption))
      .toEqual(["The form asks first", "The price comes first"]);
    const images: Buffer[] = [];
    for (const drawing of drawings) {
      if (drawing.kind !== "picture") continue;
      const image = await get(`/decisions/${price!.id}/pictures/${drawing.id}`);
      expect(image.headers.get("content-type")).toBe("image/png");
      const png = Buffer.from(await image.arrayBuffer());
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(png.length).toBeLessThanOrEqual(60_000);
      expect(png.readUInt32BE(16)).toBe(drawing.width);
      expect(png.readUInt32BE(20)).toBe(drawing.height);
      images.push(png);
    }
    expect(images[0]).not.toEqual(images[1]);
    expect((await get(`/decisions/${price!.id}/pictures/unknown`)).status).toBe(404);
    const draft = details[2]!;
    const answer = await fetch(origin + "/api/cockpit/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "decision.choose", decisionId: draft.id, option: "draft" }),
    });
    expect(answer.status).toBe(200);
    expect(await (await get("/decisions/" + draft.id)).json()).toMatchObject({
      state: "answered", doneNote: "Sent: Send the draft", canUndo: true,
    });
    const updated = await (await get("/brief")).json() as BriefView;
    expect(updated.decisions.map(row => row.id)).not.toContain(draft.id);
    expect(updated.openCount).toBe(2);
  });
});

it("keeps the design readings after every original usage window has expired", async () => {
  // The design clock is six weeks past the stand-in's opening, beyond even its monthly reset.
  await withPhoneStandin("--design", async origin => {
    const usage = await (await fetch(origin + "/api/cockpit/usage")).json() as UsageView;
    expect(usage.subscriptions).toMatchObject([
      { state: "near", meters: [{ used: 0.86 }, { used: 0.41 }] },
      { state: "ok", meters: [{ used: 0.18 }, { used: 0.33 }] },
      { state: "ok", meters: [{ used: 0.62, count: { used: 312, of: 500 } }] },
    ]);
    expect(usage.keys).toMatchObject([{
      state: "standingBy", meters: [{
        used: 0.64, spend: { amountMinor: 9600, currency: "EUR" }, cap: { amountMinor: 15000, currency: "EUR" },
      }],
    }]);
  });
});

it("serves the plain brief and a written-answer decision with hub defaults", async () => {
  await withPhoneStandin("--plain", async origin => {
    const get = (path: string) => fetch(origin + "/api/cockpit" + path);
    const brief = await (await get("/brief")).json() as BriefView;
    const hub = briefView([], Date.parse(brief.at));
    expect(brief).toMatchObject({
      title: hub.title, at: hub.at, nextBriefAt: hub.nextBriefAt,
      cadence: hub.cadence, artwork: hub.artwork, spend: hub.spend, minutes: 3,
    });
    expect(brief.openCount).toBe(2);
    expect(brief.decisions[0]).toMatchObject({ dueAt: new Date(0).toISOString(), minutes: 0 });
    const detail = await (await get("/decisions/" + brief.decisions[0]!.id)).json() as DecisionView;
    expect(detail).toMatchObject({
      dueAt: brief.decisions[0]!.dueAt, minutes: 0,
      need: "decision", canDecide: true, options: [], approveLabel: "",
    });
    const filed = await (await get("/decisions/" + brief.decisions[1]!.id)).json() as DecisionView;
    const fixture = JSON.parse(readFileSync(new URL("../../ios/MorndoTests/Fixtures/filed-markdown.json", import.meta.url), "utf8"));
    expect(filed).toMatchObject({ ...fixture, contextKind: "markdown" });
    expect(filed.options).toHaveLength(3);
  });
});

for (const mode of ["--design", "--plain"]) {
  it(`projects the phone Manager conversation in ${mode}`, async () => {
    await withPhoneStandin(mode, async origin => {
      const get = async <T>(path: string) => await (await fetch(origin + "/api/cockpit" + path)).json() as T;
      const sidebar = await get<SidebarView>("/sidebar");
      const manager = await get<ManagerView>("/manager");
      const thread = await get<ThreadView>("/threads/manager");
      expect.soft(sidebar.manager?.kind).toBe("window");
      expect.soft(manager.since.length).toBe(mode === "--design" ? 3 : 0);
      expect.soft(manager.intro).toBe("");
      if (mode === "--plain") {
        expect.soft(thread.messages.some(row => row.notes?.length)).toBe(true);
        expect.soft(thread.messages.some(row => row.delivery?.state === "uncertain")).toBe(true);
      } else {
        expect.soft(thread.messages.map(row => row.author.kind)).toEqual(["person", "agent"]);
      }
      const response = await fetch(origin + "/api/cockpit/actions", {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": "fold-sample" },
        body: JSON.stringify({ type: "message.send", threadId: "manager", text: "Check the fold", page: { kind: "manager", id: null } }),
      });
      expect(response.status).toBe(200);
      const refreshed = await get<ThreadView>("/threads/manager");
      expect(refreshed.messages.some(row => row.text === "Check the fold")).toBe(true);
      const refused = await fetch(origin + "/api/cockpit/actions", {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": "fold-command" },
        body: JSON.stringify({ type: "message.send", threadId: "manager", text: "/sample" }),
      });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ detail: "Commands that start with / work only in the Manager's own window." });
    });
  });
}
