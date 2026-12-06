// A second process for the replay test. It accepts one transfer already stored by the parent, so the refusal has to
// come from the ids kept on disk (ADR-0052 decision 6), not from memory in the process that accepted it first.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const home = process.argv[2];
const transferPath = process.argv[3];
const now = Number(process.argv[4]);
if (!home || !transferPath || !Number.isFinite(now)) {
  process.stderr.write("usage: api-keys-replay.ts <home> <transfer.json> <now>\n");
  process.exit(2);
}

const modulePath = join(dirname(fileURLToPath(import.meta.url)), "../src/keys/api-keys.ts");
const specifier: string = pathToFileURL(modulePath).href;
const keys = await import(specifier) as {
  acceptApiKey(io: { home: string; now: number }, transfer: unknown): Promise<{ ok: boolean; words?: string; lastFour?: string }>;
};
const transfer: unknown = JSON.parse(readFileSync(transferPath, "utf8"));
const result = await keys.acceptApiKey({ home, now }, transfer);
process.stdout.write(`${JSON.stringify(result)}\n`);
