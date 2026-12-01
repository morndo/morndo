import type { WorkspaceView } from "@morndo/cockpit-api";
import { owner } from "./actors.ts";

// The schema's x-contract-version. The cockpit tests compare an answer with the package. This process does not read the schema file.
export const COCKPIT_CONTRACT_VERSION = "1.7.0";

// Ink is the contract's default theme. Glass is unset, so the ink default is 25.
const INK = { id: "ink" as const, name: "Ink", strength: 0, glass: null, effectiveGlass: 25 };

export function workspaceView(input: { officeName: string; ownerName: string; timezone: string }): WorkspaceView {
  return {
    contractVersion: COCKPIT_CONTRACT_VERSION,
    chatMode: "floating",
    timezone: input.timezone,
    layout: { sidebarWidth: 280, chatWidth: 400 },
    me: owner(input.ownerName),
    module: { id: "dev", name: "Development", icon: "dev", kindWord: "dev" },
    modules: [{ id: "dev", name: "Development", summary: "Lanes on this machine.", here: true }],
    workspace: { id: "office", name: input.officeName, theme: INK },
  };
}
