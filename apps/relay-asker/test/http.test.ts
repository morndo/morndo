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

test.each([
  [502, "unanswered"], [503, "unanswered"], [403, "refused"], [409, "refused"],
])("a hub restart behind a proxy counts as no answer: %i is %s", async (code, outcome) => {
  vi.stubGlobal("fetch", async () => new Response("", { status: code }));
  try {
    const { hub } = connections({
      hub: "https://hub.example", relay: "https://relay.example",
      hubToken: randomBytes(24).toString("base64url"), relayKey: randomBytes(24).toString("base64url"),
    });
    const reply = hub("submit", { talk: "2032-02-02/am" });
    if (outcome === "refused") await expect(reply).rejects.toMatchObject({ status: code });
    else expect(await reply).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});
