import type { DecisionQueueView, DraftsView, ModelsView, SkillsView } from "@morndo/cockpit-api";

export function decisionsView(): DecisionQueueView {
  return { items: [], open: 0, total: 0 };
}

export function modelsView(): ModelsView {
  return { items: [] };
}

export function skillsView(): SkillsView {
  return { intro: "", builtIn: 0, skills: [], connections: [], connected: 0, guardrails: [], rulesNote: null };
}

export function draftsView(): DraftsView {
  return { intro: "", count: 0, items: [] };
}
