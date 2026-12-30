import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { BriefView, DecisionView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";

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
    const comparison = price?.blocks?.[0];
    expect(comparison?.kind).toBe("comparison");
    if (comparison?.kind !== "comparison") return;
    const drawings = [comparison.today, comparison.after];
    expect(drawings.map(drawing => drawing.kind)).toEqual(["picture", "picture"]);
    for (const drawing of drawings) {
      if (drawing.kind !== "picture") continue;
      expect(drawing.caption).toContain("\n");
      const image = await get(`/decisions/${price!.id}/pictures/${drawing.id}`);
      expect(image.headers.get("content-type")).toBe("image/png");
      const png = Buffer.from(await image.arrayBuffer());
      expect(png.readUInt32BE(16)).toBe(drawing.width);
      expect(png.readUInt32BE(20)).toBe(drawing.height);
    }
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
