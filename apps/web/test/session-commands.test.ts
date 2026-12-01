import { describe, expect, it, vi } from "vitest";

const path = "../src/lib/session/session-commands.ts";
const commands = () => import(path) as Promise<typeof import("../src/lib/session/session-commands.ts")>;

describe("structured conversation commands", () => {
  it("sends messages and interrupts the turn through the session relay", async () => {
    const { sendToSession, interruptSession } = await commands();
    const call = vi.fn().mockResolvedValue({ ok: true });
    await sendToSession({ call }, "sample-session", "Draft this note");
    await interruptSession({ call }, "sample-session");
    expect(call.mock.calls).toEqual([
      ["session.send", { sessionId: "sample-session", text: "Draft this note" }],
      ["session.interrupt", { sessionId: "sample-session" }],
    ]);
  });

  it.each(["stop", "restart"] as const)("posts %s to cockpit actions with a key", async act => {
    const { changeSessionLife } = await commands();
    const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await changeSessionLife("sample-lane", act, "same-retry-key", request);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe("/api/cockpit/actions");
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("same-retry-key");
    expect(JSON.parse(init.body)).toEqual({ type: "lane.act", laneId: "sample-lane", act });
  });

  it.each([
    { code: -32052, data: { code: "step_up_required" } },
    { code: "step_up_required" },
  ])("prompts for a fresh passkey and retries once after confirmation", async refusal => {
    const { withSessionStepUp } = await commands();
    const run = vi.fn().mockRejectedValue(refusal);
    const verify = vi.fn().mockResolvedValue(1);
    await expect(withSessionStepUp(run, verify)).rejects.toBe(refusal);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps a cockpit step-up problem actionable", async () => {
    const { changeSessionLife, withSessionStepUp } = await commands();
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "step_up_required" }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const verify = vi.fn().mockResolvedValue(1);
    await withSessionStepUp(() => changeSessionLife("sample-lane", "stop", "same-retry-key", request), verify);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.map(([, init]) => new Headers(init.headers).get("Idempotency-Key"))).toEqual(["same-retry-key", "same-retry-key"]);
  });

  it("does not repeat an uncertain command or a cancelled passkey attempt", async () => {
    const { withSessionStepUp } = await commands();
    const uncertain = { uncertain: true };
    const run = vi.fn().mockRejectedValueOnce(uncertain).mockRejectedValueOnce({ code: "step_up_required" });
    const verify = vi.fn().mockRejectedValue(new Error("Passkey cancelled"));
    await expect(withSessionStepUp(run, verify)).rejects.toBe(uncertain);
    expect(verify).not.toHaveBeenCalled();
    await expect(withSessionStepUp(run, verify)).rejects.toThrow("Passkey cancelled");
    expect(run).toHaveBeenCalledTimes(2);
  });
});
