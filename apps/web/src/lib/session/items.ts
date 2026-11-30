import type { EventEnvelope, Item } from "@morndo/session-api";

export type SessionRow = { item: Item; at: string | null; until?: string };
export type SessionGroup = { row: SessionRow; results: SessionRow[]; children: SessionGroup[] };

export function sessionRows(items: Item[]): SessionRow[] {
  return items.map(item => ({ item, at: null }));
}

export function putSessionItem(rows: SessionRow[], item: Item, at: string | null): SessionRow[] {
  const index = rows.findIndex(row => row.item.itemId === item.itemId);
  if (index === -1) return [...rows, { item, at }];
  const prev = rows[index];
  return rows.with(index, { item, at: prev?.at ?? at, ...(prev?.until ? { until: prev.until } : {}) });
}

export function reduceSessionItems(rows: SessionRow[], { event, at }: EventEnvelope): SessionRow[] {
  if (event.type === "item.started") {
    if (rows.some(row => row.item.itemId === event.itemId)) return rows;
    return putSessionItem(rows, { itemId: event.itemId, kind: event.kind, text: "", complete: false }, at);
  }
  if (event.type === "item.delta") {
    const item = rows.find(row => row.item.itemId === event.itemId)?.item;
    if (!item || (item.kind !== "assistant" && item.kind !== "thinking") || item.complete) return rows;
    return putSessionItem(rows, { ...item, text: item.text + event.text }, at);
  }
  if (event.type === "item.completed") {
    const prev = rows.find(row => row.item.itemId === event.item.itemId);
    const next = putSessionItem(rows, event.item, at);
    if (event.item.kind !== "thinking" || !prev?.at) return next;
    return next.map(row => row.item.itemId === event.item.itemId ? { ...row, until: at } : row);
  }
  return rows;
}

// A call always precedes its children in the daemon's conversation. Keep an orphan visible if the page
// containing its call has yet to be loaded. Linking only to earlier calls also rules out recursive cycles.
export function groupSessionRows(rows: SessionRow[]): SessionGroup[] {
  const roots: SessionGroup[] = [];
  const calls = new Map<string, SessionGroup>();
  for (const row of rows) {
    const item = row.item;
    const call = item.kind === "toolResult" ? calls.get(item.toolUseId) : undefined;
    if (call) {
      call.results.push(row);
      continue;
    }
    const group: SessionGroup = { row, results: [], children: [] };
    const parent = item.parentToolUseId ? calls.get(item.parentToolUseId) : undefined;
    (parent?.children ?? roots).push(group);
    if (item.kind === "toolUse") calls.set(item.toolUseId, group);
  }
  return roots;
}
