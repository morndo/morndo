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
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === "https://api.anthropic.com" && process.env.RELAY_TEST_MODEL)
    return network(new URL(url.pathname, process.env.RELAY_TEST_MODEL), init);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
    throw new Error("integration network is loopback only");
  return network(input, init);
};
