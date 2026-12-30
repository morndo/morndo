// Loaded only by the two Node processes in the integration test.
import { readFileSync } from "node:fs";

const clock = process.env.RELAY_TEST_CLOCK!;
Date.now = () => Number(readFileSync(clock, "utf8")) * 1000;

const interval = globalThis.setInterval;
globalThis.setInterval = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  interval(fn, delay === 10_000 && fn.toString().includes("relay.tick()") ? 25 : delay, ...args)
) as typeof setInterval;

const timeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => timeout(ms === 25_000 ? 1300 : ms);

const network = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === "https://api.anthropic.com" && process.env.RELAY_TEST_MODEL) {
    const response = await network(new URL(url.pathname, process.env.RELAY_TEST_MODEL), init);
    if (url.pathname === "/v1/messages/count_tokens" && process.env.RELAY_TEST_STOP_AFTER_COUNT) {
      // Receive the whole count from the model before pressing Stop.
      // Hold the response at this boundary even if the SDK caller skips its permission check.
      await response.clone().arrayBuffer();
      const stopped = await network(new URL("/test/stop-after-count", process.env.MORNDO_RELAY_ASKER_HUB), {
        method: "POST",
      });
      if (stopped.status !== 204) throw new Error("test Stop was not confirmed");
    }
    if (url.pathname === "/v1/messages" && process.env.RELAY_TEST_RESTART_HUB_AFTER_ANSWER) {
      await response.clone().arrayBuffer();
      const paused = await network(new URL("/test/restart-hub-after-answer", process.env.MORNDO_RELAY_ASKER_HUB), {
        method: "POST",
      });
      if (paused.status !== 204) throw new Error("test hub was not stopped");
    }
    return response;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
    throw new Error("integration network is loopback only");
  return network(input, init);
};
