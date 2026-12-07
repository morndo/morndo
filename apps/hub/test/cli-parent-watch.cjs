"use strict";
// Loaded into every hub CLI a test starts (`node --require` this file). serve and `lanes events` keep running
// after the test worker is killed, and a timeout's SIGKILL never runs the worker's cleanup. The worker is our
// parent; when it is gone, leave. The helper starts us detached, so this process leads its group.
const { execFileSync } = require("node:child_process");

// The spawner's pid, from the helper: a parent that died before this file loaded is already gone from ppid.
const expected = Number(process.env.MORNDO_HUB_TEST_PARENT);
const parent = Number.isInteger(expected) && expected > 1 ? expected : process.ppid;

function leave() {
  try {
    const pgid = Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim());
    if (pgid === process.pid) process.kill(-process.pid, "SIGKILL");
  } catch { /* not the leader, or already gone */ }
  process.exit(0);
}

if (process.ppid !== parent) leave();
const timer = setInterval(() => {
  if (process.ppid === parent) return;
  clearInterval(timer);
  leave();
}, 200);
timer.unref();
