import type { OverviewView } from "./generated.ts";

export const OVERVIEW_MAX_BYTES = 256 * 1024;

/** Give a topic-scoped reader only the stories that belong to their topics. */
export function overviewForTopics(view: OverviewView, canRead: (topicId: string) => boolean): OverviewView {
  if (!view.sheet) return view;
  const { sheet } = view;
  const projects = sheet.projects.filter(project => project.topicId !== null && canRead(project.topicId));
  const visible = new Set(projects.map(project => project.id));
  return { ...view, sheet: {
    ...sheet,
    lede: null,
    projects,
    burns: sheet.burns.filter(row => visible.has(row.project)),
    shipped: sheet.shipped.filter(row => visible.has(row.project)),
    work: { zone: "UTC", providers: [] },
  } };
}
