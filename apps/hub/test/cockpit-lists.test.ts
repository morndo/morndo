// Models, skills and threads (H4.7). The lists are empty. A thread is 404 until the Manager's slice.
import { afterEach, describe, expect, it } from "vitest";
import type { ModelsView, SkillsView } from "@morndo/cockpit-api";
import { expectApiError, expectContract, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function started(): Promise<{ hub: InProcessHub; cookie: string }> {
  const hub = await startInProcessHub();
  close = () => hub.close();
  return { hub, cookie: await signedCookie(hub) };
}

describe("cockpit lists", () => {
  it("serves empty models", async () => {
    const { hub, cookie } = await started();
    const got = await readCockpit(hub, "/api/cockpit/models", cookie);
    const view = expectContract<ModelsView>("ModelsView", got.status, got.body);
    expect(view.items).toEqual([]);
  });

  it("serves empty skills", async () => {
    const { hub, cookie } = await started();
    const got = await readCockpit(hub, "/api/cockpit/skills", cookie);
    const view = expectContract<SkillsView>("SkillsView", got.status, got.body);
    expect(view.skills).toEqual([]);
    expect(view.connections).toEqual([]);
    expect(view.guardrails).toEqual([]);
    expect(view.builtIn).toBe(0);
    expect(view.connected).toBe(0);
    expect(view.intro).toBe("");
    expect(view.rulesNote).toBeNull();
  });

  it("answers 404 for an unsupported thread", async () => {
    const { hub, cookie } = await started();
    const got = await readCockpit(hub, "/api/cockpit/threads/topic:orchard", cookie);
    expect(got.status).toBe(404);
    expectApiError(404, got.body);
  });
});
