import type { EventEnvelope, InitializeResult, Item, PendingAction, Resolution, SessionSnapshot, SessionState } from "@morndo/session-api";

export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const sequence = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const positive = (value: unknown): value is number => sequence(value) && value > 0;
const text = (value: unknown): value is string => typeof value === "string";
const optionalText = (value: unknown) => value == null || text(value);
const optionalFlag = (value: unknown) => value === undefined || typeof value === "boolean";
const timestamp = (value: unknown): value is string => text(value) && Number.isFinite(Date.parse(value));
const list = <T>(value: unknown, check: (entry: unknown) => entry is T): value is T[] =>
  Array.isArray(value) && value.every(check);

const lifecycle: ReadonlySet<string> = new Set(["starting", "idle", "running", "waiting", "exited", "failed"]);
export const sessionState = (value: unknown): value is SessionState => text(value) && lifecycle.has(value);
const engine = (value: unknown): value is "claude" | "pty" => value === "claude" || value === "pty";

export function initialized(value: unknown): value is InitializeResult {
  return record(value) && text(value.protocolVersion) && /^1(?:\.\d+){1,2}$/.test(value.protocolVersion)
    && record(value.server) && text(value.server.name) && text(value.server.version) && list(value.engines, text);
}

export function item(value: unknown): value is Item {
  if (!record(value) || !text(value.itemId) || !optionalText(value.parentToolUseId) || !optionalFlag(value.truncated)) return false;
  switch (value.kind) {
    case "assistant":
    case "thinking": return text(value.text) && typeof value.complete === "boolean";
    case "toolUse": return text(value.toolName) && text(value.toolUseId) && Object.hasOwn(value, "input");
    case "toolResult": return text(value.toolUseId) && text(value.text) && typeof value.isError === "boolean";
    case "compaction": return text(value.text) && text(value.trigger);
    case "notice":
    case "user": return text(value.text) && optionalText(value.by);
    default: return false;
  }
}

const option = (value: unknown): value is { label: string } =>
  record(value) && text(value.label) && optionalText(value.description);

const question = (value: unknown): value is { question: string } =>
  record(value) && text(value.question) && optionalText(value.header) && optionalFlag(value.multiSelect)
  && (value.options === undefined || list(value.options, option));

export function action(value: unknown): value is PendingAction {
  return record(value) && (value.kind === "permission" || value.kind === "question" || value.kind === "plan")
    && text(value.actionId) && text(value.title) && text(value.toolName) && text(value.toolUseId) && timestamp(value.requestedAt)
    && optionalText(value.description) && optionalText(value.reason) && optionalText(value.plan)
    && optionalFlag(value.truncated) && Object.hasOwn(value, "input")
    && (value.questions == null || list(value.questions, question));
}

const base64 = (value: unknown): value is string =>
  text(value) && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);

function screen(value: unknown): boolean {
  return record(value) && positive(value.cols) && positive(value.rows) && base64(value.vt) && text(value.text)
    && record(value.cursor) && sequence(value.cursor.col) && sequence(value.cursor.row)
    && typeof value.alternate === "boolean" && optionalText(value.title);
}

export function snapshot(value: unknown): value is SessionSnapshot {
  if (!record(value) || !record(value.session)) return false;
  const info = value.session;
  return text(info.sessionId) && text(info.title) && text(info.cwd) && engine(info.engine) && sessionState(info.state)
    && timestamp(info.createdAt) && sequence(info.lastSeq) && sequence(info.pendingActions) && list(value.items, item)
    && list(value.pendingActions, action) && optionalFlag(value.olderItems) && (value.screen == null || screen(value.screen));
}

const resolutions = new Set<Resolution>(["allowed", "denied", "answered", "approved", "rejected", "withdrawn", "cancelled"]);
const isResolution = (value: unknown): value is Resolution => (resolutions as ReadonlySet<unknown>).has(value);

type WireEnvelope = Omit<EventEnvelope, "event"> & { event: Record<string, unknown> & { type: string } };

export function envelope(value: unknown): value is WireEnvelope {
  return record(value) && text(value.sessionId) && positive(value.seq) && timestamp(value.at)
    && record(value.event) && text(value.event.type);
}

/** Only events used in the lane view are exposed. Other event types still occupy a sequence number. */
export function readEvent(value: WireEnvelope): "invalid" | "ignore" | EventEnvelope {
  const event = value.event;
  let valid: boolean;
  switch (event.type) {
    case "state": valid = sessionState(event.state); break;
    case "exited": valid = (event.code == null || Number.isInteger(event.code)) && optionalText(event.signal); break;
    case "item.started": valid = text(event.itemId) && (event.kind === "assistant" || event.kind === "thinking"); break;
    case "item.delta": valid = text(event.itemId) && text(event.text); break;
    case "item.completed": valid = item(event.item); break;
    case "action.requested": valid = action(event.action); break;
    case "action.resolved": valid = text(event.actionId) && optionalText(event.by) && isResolution(event.resolution); break;
    case "output": valid = base64(event.data); break;
    case "resized": valid = positive(event.cols) && positive(event.rows); break;
    default: return "ignore";
  }
  return valid ? value as EventEnvelope : "invalid";
}
