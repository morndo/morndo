import type { TaskEvent } from "@morndo/domain";
import type { BoardService } from "./board-service.ts";
import { cockpitLaneId } from "./cockpit-views/common.ts";
import type { LaneIdentity } from "./lane-records.ts";
import type { WorkModel } from "./work-model.ts";

const doingWork = (status: string) => status === "doing" || status === "review";

function actorOf(actor: TaskEvent["actor"], ownerName: string) {
  switch (actor.kind) {
    case "principal":
    case "console": return { kind: "person", id: "owner", name: ownerName } as const;
    case "manager": return { kind: "agent", id: "manager", name: "Manager" } as const;
    case "worker": {
      const id = /^[a-z0-9][a-z0-9-]{0,199}$/.test(actor.name) ? actor.name : cockpitLaneId(`agent:${actor.name}`);
      return { kind: "agent", id, name: actor.name } as const;
    }
    case "board": return { kind: "agent", id: "board", name: "Board" } as const;
  }
}

export function watchLaneTasks(input: {
  board: BoardService;
  work: WorkModel;
  namedLane: (name: string) => LaneIdentity | null;
  ownerName: string;
  publish: (topicId: string) => void;
  /** A line that could not be written. The move itself has been made. */
  missed: (error: unknown, task: string) => void;
}): () => void {
  return input.board.observeMove(({ change, actor, at }, task) => {
    if (change.kind !== "moved" || change.from === change.to || task.assignee === null) return;
    if (!doingWork(change.from) && !doingWork(change.to)) return;
    const lane = input.namedLane(task.assignee);
    if (!lane) return;
    try {
      const topic = input.work.taskMoved(lane, {
        at, actor: actorOf(actor, input.ownerName), text: `Moved ${task.key} ${task.title} to ${change.to}.`,
      });
      if (topic !== null) return () => input.publish(topic);
    } catch (error) {
      // The savepoint has taken back the line only. A task move never fails because its line could not be written.
      return () => input.missed(error, task.key);
    }
  });
}
