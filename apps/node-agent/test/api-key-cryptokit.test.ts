// N-interop: a transfer the Mac sealed with CryptoKit opens on the node (ADR-0052 decision 11).
// The Mac unit test writes apps/node-agent/test/fixtures/cryptokit-transfer.json when it runs.
// This round does not run that test, so the fixture is absent and this test skips.
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writePrivate } from "../../connections/src/adapters/file-mode.ts";
import { acceptApiKey, runKeys, transportKey, type MacIntroduction, type SealedTransfer } from "../src/keys/api-keys.ts";
import { groupedFingerprint, xwingPublic } from "../src/keys/xwing.ts";
import { agentPaths } from "../src/paths.ts";
import { tempHome } from "./helpers.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "cryptokit-transfer.json");
const SEED = "morndo-sample-xwing-seed-0000001";
const NODE = "sample-node";
const OVERRIDES = ["MORNDO_CONNECTIONS_HOME", "MORNDO_VAULT", "MORNDO_CATALOG", "MORNDO_NODE_LOG_LEVEL", "MORNDO_NODE_TEST_HOOKS"];

type Fixture = {
  seed: string;
  nodeId: string;
  expiry: number;
  nodeFingerprint: string;
  macFingerprint: string;
  mldsaPublic: string;
  p256Public: string;
  introduction?: MacIntroduction;
  transfer: SealedTransfer;
};

function readFixture(): Fixture {
  const parsed = JSON.parse(readFileSync(FIXTURE, "utf8")) as Partial<Fixture>;
  const transfer = parsed.transfer;
  if (!transfer || typeof parsed.seed !== "string" || typeof parsed.nodeId !== "string" || typeof parsed.expiry !== "number") {
    throw new Error("cryptokit-transfer.json is missing the seed, the node, the expiry, or the transfer");
  }
  if (typeof parsed.nodeFingerprint !== "string" || typeof parsed.macFingerprint !== "string") {
    throw new Error("cryptokit-transfer.json is missing a fingerprint");
  }
  if (typeof parsed.mldsaPublic !== "string" || typeof parsed.p256Public !== "string") {
    throw new Error("cryptokit-transfer.json is missing the Mac's public keys");
  }
  return parsed as Fixture;
}

function fromHex(hex: string): Buffer {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) throw new Error("the fixture seed is not hex");
  return Buffer.from(hex, "hex");
}

it("N-interop: a transfer sealed and signed on the Mac opens on the node", async (ctx) => {
  if (!existsSync(FIXTURE)) {
    ctx.skip("CryptoKit has not written apps/node-agent/test/fixtures/cryptokit-transfer.json yet. The Mac unit test \"a transfer sealed and signed on the Mac opens on the node\" writes it when MORNDO_WRITE_CRYPTOKIT_FIXTURE=1.");
  }
  const fixture = readFixture();
  if (!fixture.introduction) {
    ctx.skip("CryptoKit has not written this Mac's introduction into cryptokit-transfer.json yet. The same test writes it when MORNDO_WRITE_CRYPTOKIT_FIXTURE=1.");
  }
  const seed = fromHex(fixture.seed);
  expectSeed(seed, fixture);
  const made = tempHome("morndo-cryptokit-");
  const saved = new Map(OVERRIDES.map(name => [name, process.env[name]]));
  for (const name of OVERRIDES) delete process.env[name];
  try {
    const paths = agentPaths(made.home);
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(paths.configFile, JSON.stringify({
      node: fixture.nodeId,
      fleetUrl: "ws://127.0.0.1:8791/agent",
      fleetKey: "c2FtcGxlLWZsZWV0LWtleQ",
      keyPath: paths.keyPath,
      dbPath: paths.dbPath,
      relayPort: 8787,
    }));
    const seedPath = join(paths.stateDir, "xwing.key");
    writePrivate(seedPath, seed, process.getuid?.() ?? -1);
    expect((lstatSync(seedPath).mode & 0o777)).toBe(0o600);
    const now = fixture.expiry - 60_000;
    const io = { home: made.home, now };
    const introduced = await transportKey(io, fixture.introduction as MacIntroduction);
    expect(introduced.ok, JSON.stringify(introduced)).toBe(true);
    if (introduced.ok) expect(introduced.fingerprint).toBe(fixture.nodeFingerprint);
    const first = await acceptApiKey(io, fixture.transfer);
    expect(first).toEqual({
      ok: false,
      words: `This Mac is not trusted on this machine. Compare its fingerprint, then run morndo-node keys trust-mac ${fixture.macFingerprint}`,
    });
    const trusted = await runKeys(["trust-mac", fixture.macFingerprint], io);
    expect(trusted.code).toBe(0);
    const opened = await acceptApiKey(io, fixture.transfer);
    expect(opened).toEqual({ ok: true, lastFour: "1111" });
  } finally {
    for (const name of OVERRIDES) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    made.cleanup();
  }
});

function expectSeed(seed: Buffer, fixture: Fixture): void {
  expect(seed.toString("utf8")).toBe(SEED);
  expect(fixture.nodeId).toBe(NODE);
  const nodeFingerprint = groupedFingerprint(xwingPublic(seed));
  expect(nodeFingerprint).toBe(fixture.nodeFingerprint);
  const mldsa = Buffer.from(fixture.mldsaPublic, "base64");
  const p256 = Buffer.from(fixture.p256Public, "base64");
  expect(groupedFingerprint(Buffer.concat([mldsa, p256]))).toBe(fixture.macFingerprint);
  expect(fixture.transfer.mldsaPublic).toBe(fixture.mldsaPublic);
  expect(fixture.transfer.p256Public).toBe(fixture.p256Public);
}
