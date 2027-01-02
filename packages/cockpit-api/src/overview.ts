import type { OverviewView } from "./generated.ts";

export const OVERVIEW_MAX_BYTES = 256 * 1024;

/** Give a topic-scoped reader only the stories that belong to their topics. */
export function overviewForTopics(view: OverviewView, canRead: (topicId: string) => boolean): OverviewView {
  if (!view.sheet) return { sheet: null };
  const { sheet } = view;
  const projects = sheet.projects.filter(project => project.topicId !== null && canRead(project.topicId));
  if (projects.length === 0) return { sheet: null };
  const visible = new Set(projects.map(project => project.id));
  return { sheet: {
    ...sheet,
    lede: null,
    projects,
    burns: sheet.burns.filter(row => visible.has(row.project)),
    shipped: sheet.shipped.filter(row => visible.has(row.project)),
    work: { zone: "UTC", providers: [] },
  } };
}
