import { once } from "node:events";
import type { FeedEvent, SidebarView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { start } from "../src/main.ts";

it("the stand-in closes a lane and sends lane.removed", async () => {
  const standin = await start("gtm", 0);
  const base = `http://127.0.0.1:${standin.port}/api/cockpit`;
  const act = (body: object) => fetch(`${base}/actions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const sidebarLanes = async () => {
    const response = await fetch(`${base}/sidebar`);
    expect(response.status).toBe(200);
    const sidebar = await response.json() as SidebarView;
    return sidebar.groups.find(group => group.id === "content")?.lanes.map(lane => lane.id);
  };

  let socket: WebSocket | undefined;
  try {
    const filed = await act({ type: "lane.file", text: "Summarize the sample notes", topicId: "content" });
    expect(filed.status).toBe(200);
    const { laneId } = await filed.json() as { laneId: string };
    expect(await sidebarLanes()).toContain(laneId);

    const events: FeedEvent[] = [];
    socket = new WebSocket(base.replace("http:", "ws:") + "/feed");
    socket.on("message", data => {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      events.push(JSON.parse(bytes.toString("utf8")) as FeedEvent);
    });
    await once(socket, "open");

    const closed = await act({ type: "lane.act", laneId, act: "close" });
    const body = await closed.json();
    expect(closed.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({
      ok: true, laneId, events: expect.arrayContaining([expect.objectContaining({ type: "lane.removed", laneId })]),
    });
    await expect.poll(() => events).toContainEqual(expect.objectContaining({ type: "lane.removed", laneId }));
    expect(await sidebarLanes()).not.toContain(laneId);
  } finally {
    socket?.terminate();
    await standin.close();
  }
});
