import { expect, it, vi } from "vitest";
import { workerSocketOf } from "../src/config.ts";
import { startTestFleet } from "./helpers/fleet.ts";
import { client } from "./helpers/socket-client.ts";

const at = "2026-04-04T11:00:00Z";
const row = {
  repo: "sample-repo", slug: "pack-sample", title: null, number: 7, url: null,
  openedAt: at, updatedAt: at, workerId: null, tests: null, review: null,
  qa: false, finished: null, waiting: 0,
};
const frame = (...changes: unknown[]) => ({ v: 1, t: "ev.changes", changes });

it("keeps and replays snapshots per node through disconnects, for the owner alone", async () => {
  const fleet = await startTestFleet();
  const first = await fleet.online("sample-one");
  const second = await fleet.online("sample-two");
  const api = client(fleet.config.socketPath);
  const worker = client(workerSocketOf(fleet.config).path);
  const firstEvent = { t: "changes", node: "sample-one", body: [row] };
  const secondEvent = { t: "changes", node: "sample-two", body: [{ ...row, number: 8 }] };
  const ownerFeed = await api.events();
  const workerFeed = await worker.events();
  try {
    first.send(frame(row, { ...row, number: -1 }));
    second.send(frame({ ...row, number: 8 }));
    await vi.waitFor(() => {
      expect(ownerFeed.received).toContainEqual(firstEvent);
      expect(ownerFeed.received).toContainEqual(secondEvent);
    });
    first.send(frame(row));
    first.send(frame());
    await vi.waitFor(() => expect(ownerFeed.received).toContainEqual({ ...firstEvent, body: [] }));
    expect(ownerFeed.received.filter(e => e.t === "changes" && e.node === firstEvent.node)).toEqual([firstEvent, { ...firstEvent, body: [] }]);

    await second.close();
    const replay = await api.events();
    try {
      await vi.waitFor(() => expect(replay.received).toContainEqual(secondEvent));
    } finally { replay.close(); }
    expect(workerFeed.received.filter(e => e.t === "changes")).toEqual([]);
  } finally { ownerFeed.close(); workerFeed.close(); }
});
