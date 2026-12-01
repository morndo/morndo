import type { ModuleId, WorkspaceView } from "@morndo/cockpit-api";
import { owner } from "./actors.ts";

// The schema's x-contract-version. The cockpit tests compare an answer with the package. This process does not read the schema file.
export const COCKPIT_CONTRACT_VERSION = "1.8.0";

// Ink is the contract's default theme. Glass is unset, so the ink default is 25.
const INK = { id: "ink" as const, name: "Ink", strength: 0, glass: null, effectiveGlass: 25 };

export const modules: Record<ModuleId, WorkspaceView["module"]> = {
  gtm: { id: "gtm", name: "Go to market", icon: "gtm", kindWord: "Topic" },
  dev: { id: "dev", name: "Development", icon: "dev", kindWord: "Project" },
};

export function workspaceView(input: { officeName: string; ownerName: string; timezone: string; module: ModuleId }): WorkspaceView {
  return {
    contractVersion: COCKPIT_CONTRACT_VERSION,
    chatMode: "floating",
    timezone: input.timezone,
    layout: { sidebarWidth: 280, chatWidth: 400 },
    me: owner(input.ownerName),
    module: modules[input.module],
    modules: Object.values(modules).map(({ id, name }) => ({
      id, name, summary: id === "dev" ? "Projects and their lanes." : "Topics and their lanes.", here: id === input.module,
    })),
    workspace: { id: "office", name: input.officeName, theme: INK },
  };
}
