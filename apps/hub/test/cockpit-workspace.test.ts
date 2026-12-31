// Workspace (H4.2): module dev, theme ink, the contract's chat mode, the office's name as the owner when set, the time zone.
import { hostname } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contractVersion, type WorkspaceView } from "@morndo/cockpit-api";
import { expectContract, expectOwner, readCockpit, signedCookie } from "./helpers/cockpit.ts";
import { startInProcessHub } from "./inprocess-hub.ts";
import { machineZone } from "./helpers/time-zone.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; vi.restoreAllMocks(); });

async function workspace(officeName?: string | null): Promise<WorkspaceView> {
  const started = await startInProcessHub(officeName === undefined ? {} : { officeName });
  close = () => started.close();
  const cookie = await signedCookie(started);
  const got = await readCockpit(started, "/api/cockpit/workspace", cookie);
  return expectContract<WorkspaceView>("WorkspaceView", got.status, got.body);
}

describe("cockpit workspace", () => {
  it("serves module dev, the ink theme and the contract defaults", async () => {
    const view = await workspace("North Annex");
    expect(view.module.id).toBe("dev");
    expect(view.modules.map(({ id, here }) => ({ id, here }))).toEqual([{ id: "gtm", here: false }, { id: "dev", here: true }]);
    // Ink with no glass is the contract's effective glass of 25. Strength and the layout widths only have to sit in
    // the schema's range: the fixture's numbers are a demo.
    expect(view.workspace.theme).toMatchObject({ id: "ink", name: "Ink", glass: null, effectiveGlass: 25 });
    expect(view.chatMode).toBe("floating");
    expect(view.contractVersion).toBe(contractVersion);
  });

  it("reads the reader's defaults from the stored preferences: ink at strength 0, floating, 280 and 400", async () => {
    const view = await workspace("North Annex");
    expect(view.workspace.theme).toEqual({ id: "ink", name: "Ink", strength: 0, glass: null, effectiveGlass: 25 });
    expect(view.layout).toEqual({ sidebarWidth: 280, chatWidth: 400 });
    expect(view.chatMode).toBe("floating");
  });

  it("names the workspace and the owner by the office", async () => {
    const view = await workspace("North Annex");
    expect(view.workspace.name).toBe("North Annex");
    expectOwner(view.me, "North Annex");
  });

  it("uses the host name for the workspace, and You for the principal, when the office is unset", async () => {
    const view = await workspace(null);
    expect(view.workspace.name).toBe(hostname());
    expect(view.me.name).toBe("You");
    expect(view.me.id).toBe("owner");
  });

  it("serves the hub's time zone", async () => {
    const started = await startInProcessHub({ officeName: "North Annex" });
    close = () => started.close();
    started.store.saveSetting("time_zone", " Europe/Berlin ");
    const cookie = await signedCookie(started);
    const got = await readCockpit(started, "/api/cockpit/workspace", cookie);
    const view = expectContract<WorkspaceView>("WorkspaceView", got.status, got.body);
    expect(view.timezone).toBe("Europe/Berlin");
  });

  it("serves the machine zone when the time zone is unset", async () => {
    machineZone("Asia/Tokyo");
    const view = await workspace("North Annex");
    expect(view.timezone).toBe("Asia/Tokyo");
  });
});
