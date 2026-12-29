import { zonedClock } from "@morndo/domain";
import { briefView, type BriefFacts } from "./cockpit-views/brief.ts";
import { decisionIdOf, type LaterFor } from "./cockpit-views/decisions.ts";
import type { EscalationView } from "./escalation-service.ts";
import type { BriefFact } from "./scheduled-briefs.ts";

export function scheduledFacts(
  office: BriefFacts, asks: readonly EscalationView[], later: LaterFor, since: number, now: number,
  zone: string, moduleOf: (topic: string) => string | undefined,
): BriefFact[] {
  const view = briefView(asks, now, office, later);
  const rows: BriefFact[] = [];
  const time = (at: number) => {
    const { hour, minute } = zonedClock(at, zone);
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  };
  const link = (kind: string, id: string, topic?: string) => {
    const module = topic ? moduleOf(topic) : undefined;
    return `morndo://${module ? module + "/" : ""}${kind}/${id}`;
  };
  for (const ask of asks) {
    if (ask.id.startsWith("signin-")) continue;
    const target = link("decision", decisionIdOf(ask));
    const title = ask.shortTitle ?? ask.title;
    const until = later(ask);
    if (ask.status === "open" && (ask.answerable === null || ask.answerable === "on_screen")) {
      const due = ask.deadline === null ? "" : `, due ${time(ask.deadline)}`;
      rows.push({ rank: 0, text: until === null ? `Open: ${title}${due}` : `Put off until ${time(until)}: ${title}${due}`, link: target });
    }
    const answered = ask.decision?.at;
    if (answered != null && answered > since && answered <= now) {
      rows.push({ rank: 3, text: `Answered: ${title}`, link: target });
    }
  }
  for (const burn of view.burns) {
    if (Date.parse(burn.stuckAt) > since || burn.dueAt !== null) {
      rows.push({ rank: 1, text: `Stuck: ${burn.title} · ${burn.detail}`, link: link("lane", burn.laneId, burn.topicId) });
    }
  }
  for (const topic of office.topics) {
    for (const lane of topic.lanes) {
      const mark = lane.stateMark;
      if (lane.session === "exited" && mark?.at != null && mark.at > since && mark.at <= now && !mark.requestedExit && mark.code === 0 && !mark.signal) {
        rows.push({ rank: 2, text: `Finished: ${lane.title}`, link: link("lane", lane.id, topic.id) });
      }
    }
    for (const line of topic.lines) {
      if (line.at <= since || line.at > now) continue;
      const target = line.laneId && topic.lanes.some(lane => lane.id === line.laneId)
        ? link("lane", line.laneId, topic.id) : link("topic", topic.id, topic.id);
      rows.push({ rank: 3, text: line.text, link: target });
    }
  }
  return rows;
}
