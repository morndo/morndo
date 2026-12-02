import type { CommandResult, HistoryPage, SidebarView } from "@morndo/cockpit-api";
import { expect } from "vitest";
import { expectContract } from "./cockpit.ts";
import { get, send, type Owner } from "./prefs.ts";

export async function rosterLane(who: Owner, name: string) {
  const sidebar = await get(who, "/sidebar");
  const view = expectContract<SidebarView>("SidebarView", sidebar.status, sidebar.body);
  const lane = [...view.managerLanes, ...view.groups.flatMap(group => group.lanes)].find(row => row.title === name);
  if (!lane) throw new Error(`Fixture lane ${name} is missing.`);
  return lane;
}

export async function fileLane(who: Owner, fields: Record<string, unknown> = {}) {
  const filed = await send(who, { type: "lane.file", text: "Check the sample queue.", ...fields });
  const result = expectContract<CommandResult>("CommandResult", filed.status, filed.body);
  expect(result.receipt).not.toBeNull();
  return { ...result, receipt: result.receipt! };
}

export async function history(who: Owner, topic: string, query = "") {
  const read = await get(who, `/topics/${topic}/history${query}`);
  const page = expectContract<HistoryPage>("HistoryPage", read.status, read.body);
  return { ...page, events: page.days.flatMap(day => day.entries).filter(line => line.kind === "event") };
}
