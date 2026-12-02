import { expect, it } from "vitest";
import { start } from "../src/main.ts";

// The real hub's project page (apps/hub/src/application/cockpit-views/topic.ts) carries its lanes and an empty crew; the
// stand-in sends the same for the development module, so a client that read the crew for the lanes fails here too.
it("sends a development project with its lanes and no crew, as the real hub does", async () => {
  const server = await start("dev", 0);
  try {
    const view = await (await fetch(`http://127.0.0.1:${server.port}/api/cockpit/topics/web`)).json() as { kind: string; crew: unknown[]; lanes: { id: string }[] };
    expect(view.kind).toBe("project");
    expect(view.lanes.length).toBeGreaterThan(0);
    expect(view.crew).toEqual([]);
  } finally {
    await server.close();
  }
});

it("keeps the crew of a go-to-market topic", async () => {
  const server = await start("gtm", 0);
  try {
    const view = await (await fetch(`http://127.0.0.1:${server.port}/api/cockpit/topics/partnerships`)).json() as { crew: unknown[] };
    expect(view.crew.length).toBeGreaterThan(0);
  } finally {
    await server.close();
  }
});
