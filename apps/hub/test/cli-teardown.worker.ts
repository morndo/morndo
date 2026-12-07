// A test worker that spawned the hub's CLI and then stopped before its own cleanup. The guard kills this process
// the way a timeout kills a worker (SIGKILL): no hook here runs, so a child that does not leave on its own stays.
import { spawn } from "node:child_process";
import { join } from "node:path";

const [marker, home, keys] = process.argv.slice(2);
if (marker === undefined || home === undefined || keys === undefined) process.exit(2);

const main = join(import.meta.dirname, "../src/main.ts");
// As the suite's CLI tests start it: `node --no-warnings apps/hub/src/main.ts serve`. stdio is ignored so a log line
// cannot die with SIGPIPE when this worker is killed; the orphans this guard watches were idle and not writing.
// The marker is in the environment, which `ps -E` shows, and not in argv: `serve` refuses an extra word.
spawn(process.execPath, ["--no-warnings", main, "serve"], {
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
setInterval(() => {}, 1_000);
