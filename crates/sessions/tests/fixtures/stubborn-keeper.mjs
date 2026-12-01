import { spawn } from "node:child_process";
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

const [root, socketPath] = process.argv.slice(2);
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "ignore",
});

const payload = Buffer.from(JSON.stringify({ version: "0-old", spawned: true, pid: 1 }));
const header = Buffer.alloc(5);
header[0] = 1;
header.writeUInt32LE(payload.length, 1);

createServer((stream) => {
  stream.on("error", () => stream.destroy());
  stream.write(Buffer.concat([header, payload]));
  let pending = Buffer.alloc(0);
  stream.on("data", (bytes) => {
    pending = Buffer.concat([pending, bytes]);
    while (pending.length >= 5) {
      const end = 5 + pending.readUInt32LE(1);
      if (pending.length < end) break;
      appendFileSync(join(root, "frames"), pending.subarray(0, end));
      pending = pending.subarray(end);
    }
  });
}).listen(socketPath, () => {
  writeFileSync(join(root, "pids.tmp"), `${process.pid} ${child.pid}\n`);
  renameSync(join(root, "pids.tmp"), join(root, "pids"));
});
