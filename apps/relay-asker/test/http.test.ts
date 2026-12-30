import { randomBytes } from "node:crypto";
import { expect, test, vi } from "vitest";
import { connections } from "../src/http.ts";

test("losing a submission body after HTTP headers leaves the receipt unanswered", async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(new TypeError("sample connection ended")); },
  });
  vi.stubGlobal("fetch", async () => new Response(stream, { status: 200 }));
  try {
    const { hub } = connections({
      hub: "https://hub.example", relay: "https://relay.example",
      hubToken: randomBytes(24).toString("base64url"), relayKey: randomBytes(24).toString("base64url"),
    });
    expect(await hub("submit", { talk: "2032-02-02/am" })).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});
