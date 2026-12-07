// A test worker that spawned the hub's CLI and then stopped before its own cleanup. The guard kills this process
// the way a timeout kills a worker (SIGKILL): the helper's afterEach does not run. The child leaves because its
// parent is gone (cli-parent-watch.cjs), which is what a long-lived serve or `lanes events` has to do.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnHub } from "./cli-teardown.ts";

const [marker, home, keys] = process.argv.slice(2);
if (marker === undefined || home === undefined || keys === undefined) process.exit(2);

// As the suite's CLI tests start it, through the shared helper: `node --no-warnings apps/hub/src/main.ts serve`.
// stdio is ignored so a log line cannot die with SIGPIPE when this worker is killed; the orphans were idle.
// The marker is in the environment, which `ps -E` shows, and not in argv: `serve` refuses an extra word.
const child = spawnHub(["serve"], {
  env: {
    PATH: process.env.PATH,
    HOME: home,
    MORNDO_HOME: home,
    MORNDO_PORT: "0",
    MORNDO_RECORD_KEYS: keys,
    MORNDO_TMUX_SOCKET: "morndo-test-none",
    MORNDO_CLI_MARKER: marker,
  },
  stdio: "ignore",
});
// The guard reads the child's pid from here, the same way on macOS and Linux.
if (child.pid !== undefined) writeFileSync(join(home, "hub-child.pid"), String(child.pid));
setInterval(() => {}, 1_000);
