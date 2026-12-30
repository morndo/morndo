#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { connections } from "./http.ts";
import { makeModel } from "./model.ts";
import { currentTalk, runPass } from "./pass.ts";
import { settings } from "./settings.ts";

async function main() {
  const now = Date.now;
  const talk = currentTalk(now());
  const log = ({ talk, step, code }: { talk: string; step: string; code: string }) =>
    process.stdout.write(talk + " " + step + " " + code + "\n");
  if (process.argv.length !== 3 || process.argv[2] !== "run") {
    log({ talk, step: "settings", code: "invalid" });
    return 1;
  }
  if (talk === "-") {
    log({ talk, step: "window", code: "outside" });
    return 0;
  }
  let ports;
  try {
    const config = settings(process.env);
    ports = { ...connections(config), model: makeModel(config.modelKey), now, sleep };
  } catch {
    log({ talk, step: "settings", code: "invalid" });
    return 1;
  }
  log(await runPass(ports));
  return 0;
}

process.exitCode = await main();
