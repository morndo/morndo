import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { settings } from "../src/settings.ts";

const simulateRoot = vi.hoisted(() => ({ value: true }));
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  return {
    ...actual,
    fstatSync: (fd: number) => {
      const stat = actual.fstatSync(fd);
      stat.uid = simulateRoot.value ? 0 : 1234;
      return stat;
    },
  };
});

test("allows only root-owned group-readable copies in the credential directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-credentials-"));
  const outside = mkdtempSync(join(tmpdir(), "relay-credentials-"));
  const env = {
    CREDENTIALS_DIRECTORY: dir,
    MORNDO_RELAY_ASKER_HUB: "https://hub.example",
    MORNDO_RELAY_ASKER_RELAY: "https://relay.example",
  };
  const value = randomBytes(24).toString("base64url");
  try {
    for (const name of ["hub-token", "relay-key", "model-key"])
      writeFileSync(join(dir, name), value, { mode: 0o440 });
    expect(settings(env).modelKey).toBe(value);
    simulateRoot.value = false;
    expect(() => settings(env)).toThrow();
    simulateRoot.value = true;
    const external = join(outside, "model-key");
    writeFileSync(external, value, { mode: 0o440 });
    expect(() => settings({ ...env, MORNDO_RELAY_ASKER_MODEL_KEY_FILE: external })).toThrow();
    chmodSync(external, 0o400);
    expect(settings({ ...env, MORNDO_RELAY_ASKER_MODEL_KEY_FILE: external }).modelKey).toBe(value);
    for (const mode of [0o460, 0o444, 0o442]) {
      chmodSync(join(dir, "model-key"), mode);
      expect(() => settings(env)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
