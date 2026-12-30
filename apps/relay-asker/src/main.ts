#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { connections } from "./http.ts";
import { makeModel } from "./model.ts";
import { currentTalk, runPass } from "./pass.ts";
import { settings } from "./settings.ts";

async function main() {
  const now = Date.now;
  const checking = process.argv[2] === "check-settings";
  const talk = checking ? "-" : currentTalk(now());
  const log = ({ talk, step, code }: { talk: string; step: string; code: string }) =>
    process.stdout.write(talk + " " + step + " " + code + "\n");
  if (process.argv.length !== 3 || (!checking && process.argv[2] !== "run")) {
    log({ talk, step: "settings", code: "invalid" });
    return 1;
  }
  if (!checking && talk === "-") return 0;
  let ports;
  try {
    const config = settings(process.env);
    if (checking) {
      log({ talk, step: "settings", code: "checked" });
      return 0;
    }
    ports = {
      ...connections(config),
      model: makeModel(config.modelKey),
      now,
      sleep: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
    };
  } catch {
    log({ talk, step: "settings", code: "invalid" });
    return 1;
  }
  const result = await runPass(ports);
  if (result.talk !== "-") log(result);
  return 0;
}

process.exitCode = await main();
