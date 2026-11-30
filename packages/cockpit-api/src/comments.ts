import type {
  Actor, BriefView, Command, CommentItem, CommentPage, CommentTarget, CommentView,
  DecisionQueueView, DecisionView, DraftsView, LaneView, ManagerView, PullsView, TopicView,
} from "./generated.ts";
import { validate } from "./validate.ts";

export type CommentCommand = Extract<Command, { type: `comment.${string}` }>;

export function isCommentCommand(type: string): type is CommentCommand["type"] {
  return type === "comment.create" || type === "comment.reply" || type === "comment.resolve" || type === "comment.reopen";
}

export function commentPageFromQuery(query: URLSearchParams): CommentPage | null {
  const kind = query.get("kind");
  const id = query.get("id");
  const page = validate<CommentPage>("CommentPage", id === null ? { kind } : { kind, id });
  return page.ok ? page.value : null;
}

export function commentPageKey(page: CommentPage): string {
  return "id" in page ? `${page.kind}:${page.id}` : page.kind;
}

export function compareComments(a: CommentView, b: CommentView): number {
  if (a.state !== b.state) return a.state === "open" ? -1 : 1;
  return Date.parse(b.at) - Date.parse(a.at);
}

export function commentTargetLabel(target: CommentTarget): string {
  return target.kind === "section" ? target.label : target.item.label;
}

export function validCommentSelection(target: CommentTarget): boolean {
  if (target.kind !== "words") return true;
  const { start, end, quote } = target.words;
  return start < end && end - start === quote.length && quote.trim().length > 0 && quote.isWellFormed();
}

export type CommentPageView =
  | BriefView | TopicView | LaneView | DraftsView | PullsView | DecisionView | DecisionQueueView | ManagerView;

type CommentItemSource = { record: object; laneId?: string | null; owner?: Actor | null };

function numbered<T>(items: readonly T[], id: string, prefix: string): T | undefined {
  const number = Number(id.slice(prefix.length));
  return id === prefix + number && Number.isSafeInteger(number) && number > 0 ? items[number - 1] : undefined;
}

/** Map items back to the fields shown by their page. The section and the page are already part of the anchor. */
export function commentItemSource(view: CommentPageView | undefined, item: CommentItem): CommentItemSource | undefined {
  if (!view) return;
  const { kind, id } = item;
  switch (kind) {
    case "deal": {
      if (!("tasks" in view)) return;
      const deals = view.goal?.deals ?? [];
      const forLane = deals.filter(deal => deal.target.id === id || deal.laneId === id);
      const row = deals.find(deal => deal.name === id) ?? (forLane.length === 1 ? forLane[0] : forLane.find(deal => deal.name === item.label));
      if (row) return { record: row, laneId: row.laneId };
      return;
    }
    case "task": {
      if (!("tasks" in view)) return;
      const row = view.tasks.find(task => task.laneId === id);
      if (row) return { record: row, laneId: row.laneId };
      return;
    }
    case "step": {
      if (!("steps" in view)) return;
      const row = numbered(view.steps, id, "step-");
      if (row) return { record: row, laneId: view.id, owner: view.crew.find(actor => actor.name === row.who) ?? view.lead };
      return;
    }
    case "lane":
      if ("steps" in view && view.id === id) return { record: view, laneId: id, owner: view.lead };
      if ("lanes" in view && Array.isArray(view.lanes)) {
        const row = view.lanes.find(lane => lane.id === id);
        if (row) return { record: row, laneId: id };
      }
      return;
    case "chart":
      if ("tasks" in view && view.goal?.trajectory && (id === "forecast" || id === view.goal.trajectory.key)) {
        return { record: { ...view.goal.trajectory, forecastNote: view.goal.forecastNote, insight: view.goal.insight } };
      }
      return;
    case "blocker":
      if ("stuck" in view && id === "stuck" && view.stuck) {
        return { record: view.stuck, laneId: view.stuck.actions.find(action => action.laneId)?.laneId ?? view.focusLaneId };
      }
      return;
    case "check":
      if ("stuck" in view && view.stuck) {
        const row = numbered(view.stuck.checks, id, "check-");
        if (row) return { record: row, laneId: view.stuck.actions.find(action => action.laneId)?.laneId ?? view.focusLaneId };
      }
      return;
    case "briefLine":
      if ("overnight" in view) {
        if (id === "lede") return { record: view };
        const row = view.overnight.find(line => line.id === id);
        if (row) return { record: row, laneId: row.laneId };
      }
      return;
    case "decision": {
      if ("proposer" in view && view.id === id) return { record: view, laneId: view.laneId, owner: view.proposer };
      const rows = "decisions" in view ? view.decisions : "items" in view ? view.items : [];
      const row = rows.find(row => row.id === id && "canDecide" in row);
      if (row && "canDecide" in row) return { record: row, laneId: "laneId" in row ? row.laneId : null, owner: row.proposer };
      return;
    }
    case "draft":
    case "pull": {
      if (!("items" in view)) return;
      const row = view.items.find(row => row.id === id && (kind === "draft" ? "subject" in row : "projectId" in row));
      if (row && "laneId" in row) return { record: row, laneId: row.laneId };
    }
  }
}

export function commentWordsText(view: CommentPageView | undefined, target: CommentTarget): string | undefined {
  if (target.kind !== "words") return;
  const row = commentItemSource(view, target.item)?.record;
  if (!row || !Object.hasOwn(row, target.words.field)) return;
  const value = (row as Record<string, unknown>)[target.words.field];
  return typeof value === "string" ? value : undefined;
}
