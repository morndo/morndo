import { expect, it } from "vitest";
import type { EventEnvelope, Item } from "../../../packages/session-api/src/index.ts";
const reducerModule = "../src/lib/session/items.ts";
const reducer = () => import(reducerModule) as Promise<typeof import("../src/lib/session/items.ts")>;

const at = "2026-01-01T08:30:00.000Z";
const push = (event: EventEnvelope["event"], seq: number): EventEnvelope => ({ sessionId: "notes-1", event, seq, at });

it("streams into one entry and replaces it with the completed item without moving it", async () => {
  const { sessionRows, reduceSessionItems } = await reducer();
  const first: Item = { itemId: "u1", kind: "user", text: "Check the notes." };
  let rows = sessionRows([first]);
  rows = reduceSessionItems(rows, push({ type: "item.started", itemId: "a1", kind: "assistant" }, 2));
  rows = reduceSessionItems(rows, push({ type: "item.delta", itemId: "a1", text: "The note" }, 3));
  rows = reduceSessionItems(rows, push({ type: "item.delta", itemId: "a1", text: " is ready." }, 4));
  expect(rows).toEqual([
    { item: first, at: null },
    { item: { itemId: "a1", kind: "assistant", complete: false, text: "The note is ready." }, at },
  ]);
  const final: Item = { itemId: "a1", kind: "assistant", complete: true, text: "The note is ready." };
  rows = reduceSessionItems(rows, push({ type: "item.completed", item: final }, 5));
  expect(rows).toEqual([{ item: first, at: null }, { item: final, at }]);
});

it("joins a tool result to the call it answers and keeps orphaned results visible", async () => {
  const { sessionRows, groupSessionRows } = await reducer();
  const call: Item = { itemId: "t1", kind: "toolUse", toolUseId: "edit-1", toolName: "Edit", input: {} };
  const result: Item = { itemId: "r1", kind: "toolResult", toolUseId: "edit-1", isError: false, text: "The file changed." };
  const other: Item = { itemId: "r2", kind: "toolResult", toolUseId: "older-call", isError: true, text: "The file was missing." };
  const child: Item = { itemId: "a1", kind: "assistant", parentToolUseId: "edit-1", complete: true, text: "Checked the file." };
  const rows = groupSessionRows(sessionRows([call, result, other, child]));
  expect(rows.map(x => x.row.item.itemId)).toEqual(["t1", "r2"]);
  expect(rows[0]?.results.map(r => r.item)).toEqual([result]);
  expect(rows[0]?.children.map(r => r.row.item)).toEqual([child]);
});
