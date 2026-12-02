// /settings (S7, H39, H43): the reader's preferences, both modules and the decision rules, as a SettingsView. Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import type { SettingsView } from "@morndo/cockpit-api";
import { expectApiError, expectContract, readCockpit } from "./helpers/cockpit.ts";
import { get, send, startOwner, type Owner } from "./helpers/prefs.ts";

let who: Owner | null = null;
afterEach(async () => { await who?.hub.close(); who = null; });

describe("settings", () => {
  it("/settings serves the caller's prefs, both modules, and the decision rules with who you and no limit", async () => {
    const s = who = await startOwner();
    const got = await get(s, "/settings");
    const view = expectContract<SettingsView>("SettingsView", got.status, got.body);
    expect(view).toMatchObject({
      briefsPerDay: 3, interruptOnlyUrgent: true, chatMode: "floating", layout: { sidebarWidth: 280, chatWidth: 400 },
      theme: { id: "ink", name: "Ink", strength: 0, glass: null, effectiveGlass: 25 },
    });
    expect(view.modules.map(({ id, name, here }) => ({ id, name, here }))).toEqual([
      { id: "gtm", name: "Go to market", here: false }, { id: "dev", name: "Development", here: true },
    ]);
    expect(view.decisionRights.map(right => right.rule)).toEqual(["inYourName", "hardToUndo", "onlyYouKnow", "insideGuardrails"]);
    for (const right of view.decisionRights) {
      expect(right, right.rule).toMatchObject({ who: "you", dailyLimit: null, personId: null, usedToday: null, resetsAt: null });
    }
    // What was set is what is shown.
    await send(s, { type: "prefs.set", briefsPerDay: 1, interruptOnlyUrgent: false });
    const set = await get(s, "/settings");
    expect(expectContract<SettingsView>("SettingsView", set.status, set.body)).toMatchObject({ briefsPerDay: 1, interruptOnlyUrgent: false });
  });

  it("is read with GET, for a signed-in caller, as themselves", async () => {
    const s = who = await startOwner();
    const post = await readCockpit(s.hub, "/api/cockpit/settings", s.cookie, { method: "POST", headers: { origin: "https://hub.example.test" } });
    expect(post.status).toBe(405);
    expectApiError(405, post.body);
    const anonymous = await readCockpit(s.hub, "/api/cockpit/settings", null);
    expect(anonymous.status).toBe(401);
    const other = await get(s, "/settings?as=p-ben");
    expect(other.status).toBe(400);
    expectApiError(400, other.body);
  });
});
