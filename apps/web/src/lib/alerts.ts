// The fleet's alerts in the app (the owner, 2026-10-12; fleet-api §14): what each says, in words, from its kind and
// detail. A kind a newer fleet added still shows, in general words. `urgent`: the ones a push is sent for (the hub's
// alerts-service.ts says which); here, they stand out. What he has seen is his read mark of SEEN_MARK, on every device.
import { urgentAlert, type AlertWire } from "@morndo/protocol";

export const SEEN_MARK = "@alerts";
export type AlertWords = { title: string; detail: string; urgent: boolean };

const str = (v: unknown, or: string) => (typeof v === "string" && v ? v : or);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const secs = (ms: unknown) => { const n = num(ms); return n === null ? "a while" : n < 60_000 ? `${Math.round(n / 1000)} s` : `${Math.round(n / 60_000)} min`; };

// Why a delivery still waits (fleet clients §4.2), as the chat says it.
const WAITING: Record<string, string> = {
  menu_open: "a menu is open in its terminal", draft_present: "its input box has text that isn't from Morndo",
  no_input_box: "it has no input box right now", busy: "another typist holds its pane", no_pane: "it has no window",
  no_session: "it is still starting", earlier: "an earlier message to it goes first", unavailable: "its node couldn't be asked",
};
const STATE: Record<string, string> = { typed: "it was typed and isn't taken yet", held: "it waits in the lane's own queue" };

export function alertWords(a: AlertWire): AlertWords {
  const d = a.detail;
  const node = a.node ?? "the fleet";
  switch (a.kind) {
    case "source_changed": return {
      title: `${node} connected from a new address`,
      detail: `From ${str(d.from, "one address")} to ${str(d.to, "another")}. If you didn't move it, its key may be stolen: revoke the node.`, urgent: urgentAlert(a) };
    case "instance_conflict": return {
      title: `A second copy of ${node} tried to connect`,
      detail: "It was refused, because the running one answered. If you didn't start another copy, its key may be stolen: revoke the node.", urgent: urgentAlert(a) };
    case "dead_letter": return {
      title: `${str(d.subscriber, "A subscriber")} didn't take an event`,
      detail: `${str(d.path, "An event")}: ${str(d.reason, "refused")}${num(d.attempts) ? `, after ${num(d.attempts)} tries` : ""}. It was set aside; later events still go.`, urgent: urgentAlert(a) };
    case "backlog_full": return {
      title: `${str(d.subscriber, "A subscriber")} has too many events waiting`,
      detail: `${num(d.cap) ?? "Too many"} are waiting. Progress events are dropped until it catches up.`, urgent: urgentAlert(a) };
    case "delivery_waiting": {
      const minutes = num(d.minutes);
      const why = STATE[str(d.state, "")] ?? WAITING[str(d.reason, "")] ?? "it wasn't taken yet";
      const lane = str(d.lane, "a lane");
      return { title: `A message to ${lane === "manager" ? "the manager" : lane} has waited ${minutes ?? "some"} min`, detail: `It goes in once it can: ${why}.`, urgent: urgentAlert(a) };
    }
    case "draft_stashed": {
      const lane = str(d.lane, "a lane");
      const who = lane === "manager" ? "the manager" : lane;
      const since = num(d.since);
      const when = since === null ? "a long time" : `since ${new Date(since).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
      return {
        title: `Your unsent text to ${who} was put away`,
        detail: `It sat unchanged in its input box ${when} and held its messages, so ${node} stashed it and they went in. Claude Code puts it back in the box after they are sent; if it isn't there, Ctrl+S in ${who}'s empty input box brings it back. A copy is on ${node}: ${str(d.copy, "in its drafts folder")}.`,
        urgent: urgentAlert(a) };
    }
    case "journal_unreadable": return {
      title: `A line of the fleet's revocation journal could not be read`,
      detail: `${str(d.file, "revoked.log")} line ${num(d.line) ?? "?"} was skipped (${str(d.why, "not an entry")}); every other revocation was applied again. Check that the nodes you revoked are still revoked.`,
      urgent: urgentAlert(a) };
    case "record_keyring_missing": return {
      title: "The hub's record keyring is missing",
      detail: `The hub started with a new key because ${str(d.file, "its keyring file")} is gone. Text people wrote in comments and in the record reads "Sealed with a key this hub does not have" until the old keys are added: on the hub's machine run "morndo keyring add" with the old keyring file, then restart the hub. The old file must not overwrite the new one: text written since is sealed under the new key.`,
      urgent: urgentAlert(a) };
    case "lane_conflict": return {
      title: `Two windows are named ${str(d.name, "the same")}`,
      detail: "Messages to that name are refused until one is renamed. Each still takes messages by its worker ID.", urgent: urgentAlert(a) };
    case "subscriber_lagging": return {
      title: `${str(d.subscriber, "A subscriber")} is behind`,
      detail: `Its oldest event waiting is ${secs(d.oldestAgeMs)} old. The fleet keeps trying.`, urgent: urgentAlert(a) };
    case "clock_offset": return {
      title: `${node}'s clock is off by ${secs(d.offsetMs)}`,
      detail: "Nothing depends on it, but times shown for that machine may be off.", urgent: urgentAlert(a) };
    case "rate_limited": return {
      title: `${node} sent too many messages`,
      detail: "The fleet disconnected it. It connects again by itself.", urgent: urgentAlert(a) };
    case "unrouted_hook": return {
      title: `No one takes ${str(d.path, "these")} events`,
      detail: "They're counted and dropped. A subscriber in the fleet's config would receive them.", urgent: urgentAlert(a) };
    case "job_failed": return {
      title: `A background job failed: ${str(d.name, str(d.id, "a job"))}`,
      detail: `${str(d.outcome, "It didn't end well")}${a.node ? ` on ${a.node}` : ""}.`, urgent: urgentAlert(a) };
    case "engine_fallback": return {
      title: `${str(d.lane, "A lane")} started on a fallback: ${str(d.entry, "another engine")}`,
      detail: `Its role ${str(d.role, "")} passed over ${Array.isArray(d.skipped) ? d.skipped.map(s => str((s as { entry?: unknown }).entry, "?")).join(", ") : "its first choice"}${a.node ? ` on ${a.node}` : ""}.`,
      urgent: urgentAlert(a) };
    case "job_unnoticed": return {
      title: `A job's notice didn't reach its lane: ${str(d.name, str(d.id, "a job"))}`,
      detail: "The job ended, but its lane never took the notice.", urgent: urgentAlert(a) };
    case "rollout_halted": {
      const version = str(d.version, "this release");
      return {
        title: `Updates to ${version} are stopped`,
        detail: `${str(d.machine, "A machine")} went back from it: ${str(d.reason, "a check failed")}. No other machine takes ${version} until you resume it in Settings → Updates, or a newer release comes.`,
        urgent: urgentAlert(a) };
    }
    case "update_rolled_back": if (typeof d.ignored === "string") return {
      title: `${str(d.machine, node)} reported a rollback the fleet didn't count`,
      detail: `Nothing was halted: ${d.ignored}.`,
      urgent: urgentAlert(a) };
      return {
      title: `${node} went back to ${str(d.version, "its last version")}`,
      detail: `The update to ${str(d.target, "a new version")} failed: ${str(d.reason, "a check failed")}. ${node} runs its last version again, and that release goes no further.`,
      urgent: urgentAlert(a) };
    case "update_rollback_failed": return {
      title: `${node}'s update failed, and so did the way back`,
      detail: `It couldn't return from ${str(d.target, "the new version")}: ${str(d.reason, "a check failed")}. Morndo's services there are left to the service manager; look at ${node} soon.`,
      urgent: urgentAlert(a) };
    case "update_skew_blocked": {
      const nodes = Array.isArray(d.nodes) ? d.nodes.filter(n => typeof n === "string").join(", ") : "";
      return {
        title: `The update to ${str(d.version, "a new version")} waits${nodes ? ` for ${nodes}` : ""}`,
        detail: `It drops a protocol ${nodes || "an older machine"} still speaks. Update ${nodes || "that machine"} first; then it goes on.`,
        urgent: urgentAlert(a) };
    }
    default: return { title: `${node}: ${a.kind.replace(/_/g, " ")}`, detail: "A newer fleet raised this alert.", urgent: urgentAlert(a) };
  }
}

// The ones he hasn't seen: newer than his mark.
export const unseen = (items: readonly AlertWire[], mark: number | undefined) => items.filter(a => a.at > (mark ?? 0)).length;
