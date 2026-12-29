import { contractVersion } from "@morndo/cockpit-api";
import type { ModuleId, WorkspaceView } from "@morndo/cockpit-api";
import type { Preferences } from "../cockpit-prefs.ts";

// The schema's x-contract-version. The cockpit tests compare an answer with the package. This process does not read the schema file.
export const COCKPIT_CONTRACT_VERSION = contractVersion;

export const modules: Record<ModuleId, WorkspaceView["module"]> = {
  gtm: { id: "gtm", name: "Go to market", icon: "gtm", kindWord: "Topic" },
  dev: { id: "dev", name: "Development", icon: "dev", kindWord: "Project" },
};

/** Both modules, as the workspace and the settings page list them, with the one the reader is in marked. */
export function moduleCards(here: ModuleId) {
  return Object.values(modules).map(({ id, name }) => ({
    id, name, summary: id === "dev" ? "Projects and their lanes." : "Topics and their lanes.", here: id === here,
  }));
}

// The reader's theme, chat mode and layout come from their stored preferences (or the defaults, H40).
export function workspaceView(input: { officeName: string; me: WorkspaceView["me"]; timezone: string; module: ModuleId; prefs: Preferences }): WorkspaceView {
  return {
    contractVersion: COCKPIT_CONTRACT_VERSION,
    chatMode: input.prefs.chatMode,
    timezone: input.timezone,
    layout: input.prefs.layout,
    me: input.me,
    module: modules[input.module],
    modules: moduleCards(input.module),
    workspace: { id: "office", name: input.officeName, theme: input.prefs.theme },
  };
}
