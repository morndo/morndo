// Importing the fleet's sockets must not patch WebSocket. The test captures the prototype first, then loads the modules.
import { WebSocketServer } from "ws";
import { describe, expect, it } from "vitest";

describe("the same-process frame shim", () => {
  it("is not installed by importing the fleet's sockets", async () => {
    const before = Object.getOwnPropertyDescriptor(WebSocketServer.prototype, "handleUpgrade")?.value as unknown;
    await import("../src/adapters/agent-endpoint.ts");
    await import("../src/adapters/client-api.ts");
    expect(Object.getOwnPropertyDescriptor(WebSocketServer.prototype, "handleUpgrade")?.value).toBe(before);
  });
});
