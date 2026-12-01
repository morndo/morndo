// The keyring (H36): where it lives, who may read it, what it never reaches. Synthetic data; every path is under a
// temporary HOME, never the real one.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, chmodSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openKeyring, keyringPath } from "../src/adapters/record-keys.ts";
import { Sealer, SEALED_NOTICE } from "../src/adapters/record-seal.ts";
import { Store } from "../src/adapters/store.ts";
import { RecordStore } from "../src/application/record-store.ts";

let home = "";
let dir = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "morndo-keys-home-"));
  dir = mkdtempSync(join(tmpdir(), "morndo-keys-data-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;
const fileOf = () => keyringPath({}, home);
const NOW = Date.parse("2026-11-30T12:00:00Z");
const line = (text: string) => ({
  at: NOW, topic: "t-web", lane: null, actor: { kind: "person" as const, id: "owner", name: "Sample Owner" },
  kind: "task.moved" as const, text,
});

describe("the keyring", () => {
  it("makes the keyring at first start outside the data directory", () => {
    const ring = openKeyring({ env: {}, home });
    const path = join(home, ".config", "morndo", "record-keys.json");
    expect(fileOf()).toBe(path);
    expect(ring.path).toBe(path);
    expect(ring.created).toBe(true);
    const saved = JSON.parse(readFileSync(path, "utf8")) as { current: string; keys: Record<string, string> };
    expect(Object.keys(saved.keys)).toEqual([saved.current]);
    expect(Buffer.from(saved.keys[saved.current] ?? "", "base64")).toHaveLength(32);
    expect(mode(path)).toBe(0o600);
    expect(mode(join(home, ".config", "morndo"))).toBe(0o700);
    const store = new Store(dir, { keys: ring });
    store.close();
    expect(readdirSync(dir).filter(name => /key/i.test(name))).toEqual([]);   // nothing of it in the data directory
    expect(openKeyring({ env: {}, home }).created).toBe(false);               // the second start reads it
  });

  it("reads MORNDO_RECORD_KEYS when it is set", () => {
    const named = join(home, "elsewhere", "ring.json");
    const ring = openKeyring({ env: { MORNDO_RECORD_KEYS: named }, home });
    expect(ring.path).toBe(named);
    expect(existsSync(named)).toBe(true);
    expect(existsSync(join(home, ".config"))).toBe(false);
    expect(mode(named)).toBe(0o600);
  });

  it("narrows a keyring others can read and warns with its path only", () => {
    const first = openKeyring({ env: {}, home });
    const path = first.path ?? "";
    chmodSync(path, 0o644);
    const lines: string[] = [];
    openKeyring({ env: {}, home, warn: l => lines.push(l) });
    expect(mode(path)).toBe(0o600);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(path);
    const saved = JSON.parse(readFileSync(path, "utf8")) as { keys: Record<string, string> };
    for (const b64 of Object.values(saved.keys)) {
      for (const form of [b64, Buffer.from(b64, "base64").toString("hex"), Buffer.from(b64, "base64").toString("base64url")]) {
        expect(lines.join("\n")).not.toContain(form);
      }
    }
  });

  it("rotates by adding a key", () => {
    const ring = openKeyring({ env: {}, home });
    const sealer = new Sealer(ring);
    const ctx = { table: "record_entries", row: "h1", column: "text" };
    const before = ring.current;
    const old = sealer.seal("an old value", ctx);
    const next = ring.rotate();
    expect(next).not.toBe(before);
    expect(ring.current).toBe(next);
    const fresh = sealer.seal("a new value", ctx);
    expect(old.split(".")[1]).toBe(before);
    expect(fresh.split(".")[1]).toBe(next);
    expect(sealer.open(old, ctx)).toBe("an old value");
    expect(sealer.open(fresh, ctx)).toBe("a new value");
    const again = openKeyring({ env: {}, home });                              // the file carries both
    expect(again.current).toBe(next);
    expect(new Sealer(again).open(old, ctx)).toBe("an old value");
  });

  it("starts with a new key when the keyring is gone and sealed values exist", () => {
    let ring = openKeyring({ env: {}, home });
    let store = new Store(dir, { keys: ring });
    let records = new RecordStore({ store, now: () => NOW, timeZone: () => "UTC" });
    records.append(line("Moved Fix login to Web app."));
    store.close();
    const old = readFileSync(fileOf(), "utf8");
    rmSync(fileOf());
    const warnings: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { warnings.push(String(chunk)); return true; });
    ring = openKeyring({ env: {}, home });
    expect(ring.created).toBe(true);
    store = new Store(dir, { keys: ring });                                   // the hub starts
    spy.mockRestore();
    expect(store.keyringLost).toBe(true);
    expect(warnings.filter(w => /keyring/i.test(w))).toHaveLength(1);         // one alert, said once
    records = new RecordStore({ store, now: () => NOW, timeZone: () => "UTC" });
    const read = () => {
      const result = records.history({ topic: "t-web", viewer: { id: "owner", access: "owner" } });
      if (!result.ok) throw new Error(result.detail);
      const entry = result.page.days[0]?.entries[0];
      return entry?.kind === "event" ? entry.text : null;
    };
    expect(read()).toBe(SEALED_NOTICE);
    expect(SEALED_NOTICE).toBe("Sealed with a key this hub does not have");
    store.close();
    writeFileSync(fileOf(), old, { mode: 0o600 });                            // the old key is put back
    store = new Store(dir, { keys: openKeyring({ env: {}, home }) });
    expect(store.keyringLost).toBe(false);
    records = new RecordStore({ store, now: () => NOW, timeZone: () => "UTC" });
    expect(read()).toBe("Moved Fix login to Web app.");
    store.close();
  });

  it("never writes a key into the database, a log or an error", () => {
    const logged: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { logged.push(String(chunk)); return true; });
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { logged.push(String(chunk)); return true; });
    const ring = openKeyring({ env: {}, home, warn: l => logged.push(l) });
    const store = new Store(dir, { keys: ring });
    const records = new RecordStore({ store, now: () => NOW, timeZone: () => "UTC" });
    records.append({ ...line("A line to keep."), samples: ["a sample"] });
    let message = "";
    try { new Sealer(openKeyring({ env: { MORNDO_RECORD_KEYS: join(home, "other.json") }, home })).open(store.db.prepare("SELECT text FROM record_entries").pluck().get() as string, { table: "record_entries", row: "h1", column: "text" }); }
    catch (error) { message = `${String(error)}\n${(error as Error).stack ?? ""}`; }
    out.mockRestore(); err.mockRestore();
    expect(message).not.toBe("");                                              // a key that does not fit fails
    const saved = JSON.parse(readFileSync(fileOf(), "utf8")) as { keys: Record<string, string> };
    const key = Buffer.from(Object.values(saved.keys)[0] ?? "", "base64");
    const forms = [key.toString("base64"), key.toString("base64url"), key.toString("hex"), key.toString("latin1")];
    store.db.pragma("wal_checkpoint(PASSIVE)");
    const files = [join(dir, "morndo.db"), join(dir, "morndo.db-wal")].filter(existsSync).map(p => readFileSync(p));
    expect(files.length).toBeGreaterThan(0);
    for (const form of forms.slice(0, 3)) {
      for (const bytes of files) expect(bytes.includes(Buffer.from(form))).toBe(false);
      expect(logged.join("\n")).not.toContain(form);
      expect(message).not.toContain(form);
    }
    for (const bytes of files) expect(bytes.includes(key)).toBe(false);
    store.close();
  });
});
