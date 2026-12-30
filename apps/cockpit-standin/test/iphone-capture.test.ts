import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { BriefView, DecisionBlock, DecisionSide, DecisionView } from "@morndo/cockpit-api";
import { lintExamples } from "@morndo/domain";
import { expect, it } from "vitest";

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

it("serves the iPhone comparison drawings and only one inline answer", async () => {
  const child = spawn(process.execPath, ["apps/ios/scripts/standin.mjs", "--design"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(10_000) });
  try {
    let origin: string | undefined;
    for await (const line of lines) {
      if (/^http:\/\/127\.0\.0\.1:\d+$/.test(line)) { origin = line; break; }
    }
    expect(origin).toBeDefined();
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
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
});
