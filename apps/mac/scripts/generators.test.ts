// Tests for the Mac app's two generators: the Swift contract types and the design tokens.
// Run: node --test apps/mac/scripts/generators.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const swiftGenerator = join(root, "packages/cockpit-api/scripts/generate-swift.ts");
const tokenGenerator = join(here, "tokens.ts");
const schemaPath = join(root, "packages/cockpit-api/schema/cockpit.schema.json");
const generatedSwift = join(root, "apps/mac/Morndo/Generated/CockpitAPI.swift");
const generatedTokens = join(root, "apps/mac/Morndo/Generated/Tokens.swift");
const shellHtml = join(root, "docs/design/cockpit/src/shell.html");

function run(script: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

function generate(script: string, ...args: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "gen-"));
  try {
    const out = join(dir, "out.swift");
    const result = run(script, "--out", out, ...args);
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(out, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as { $defs: Record<string, unknown> };

void test("the Swift types: every definition of the schema is declared, in one namespace", () => {
  const swift = generate(swiftGenerator);
  assert.match(swift, /^\/\/ Generated from packages\/cockpit-api\/schema\/cockpit\.schema\.json by packages\/cockpit-api\/scripts\/generate-swift\.ts\. Do not edit\./);
  assert.match(swift, /enum Cockpit \{\}/);
  const missing = Object.keys(schema.$defs).filter(name => !new RegExp(`\\b(struct|enum) ${name}\\b`).test(swift));
  assert.deepEqual(missing, []);
});

void test("the Swift types: reader enums keep an unknown case, ids are typed, nulls stay present", () => {
  const swift = generate(swiftGenerator);
  const block = (name: string) => swift.slice(swift.search(new RegExp(`(struct|enum) ${name}\\b`)), swift.search(new RegExp(`(struct|enum) ${name}\\b`)) + 6000);
  assert.match(block("DecisionState"), /case open[\s\S]*case approved[\s\S]*case declined[\s\S]*case expired[\s\S]*case unknown\(String\)/);
  assert.match(block("ModelState"), /case signedIn[\s\S]*case unknown\(String\)/);
  assert.match(block("DecisionId"), /rawValue: String/);
  assert.match(swift, /@Present var /);
  assert.match(swift, /struct Present<Value\b/);
  // tagged unions keep an unknown case and decode by their tag
  assert.match(block("HistoryEntry"), /case unknown\(String\)/);
  assert.match(block("FeedEvent"), /var seq\b/);
  assert.match(swift, /enum FeedEventBody[\s\S]*case unknown\(String\)/);
  // the writer's commands are an encodable union with a case per command
  assert.match(block("Command"), /case decisionApprove\(/);
  assert.match(block("Command"), /case messageSend\(/);
  assert.doesNotMatch(swift, /\bAny\b/);
});

void test("the Swift types: a patch's nullable field can be cleared (null), left alone (nil) or set", () => {
  const swift = generate(swiftGenerator);
  const patch = swift.slice(swift.search(/struct ThemePatch\b/), swift.search(/struct ThemePatch\b/) + 900);
  assert.match(patch, /var glass: Int\?\? = nil/);
  assert.match(patch, /var strength: Int64\?\? = nil/);
  // outside a patch a field that is not required stays a plain Optional, left out when nil
  const settings = swift.slice(swift.search(/struct CommandPrefsSet\b/), swift.search(/struct CommandPrefsSet\b/) + 900);
  assert.match(settings, /var theme: ThemePatch\? = nil/);
});

void test("the Swift types: generation is deterministic", () => {
  assert.equal(generate(swiftGenerator), generate(swiftGenerator));
});

void test("the Swift types: the committed file is current, and --check fails on a stale one", () => {
  const fresh = run(swiftGenerator, "--check");
  assert.equal(fresh.status, 0, fresh.stderr);
  const dir = mkdtempSync(join(tmpdir(), "gen-"));
  try {
    const stale = join(dir, "stale.swift");
    writeFileSync(stale, readFileSync(generatedSwift, "utf8") + "// edited by hand\n");
    const result = run(swiftGenerator, "--check", "--out", stale);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /out of date/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const FIXTURE = `<html><style>
:root{
  /* Primitives */
  --grey-100:#111111;--white:#fff;--teal:#3dc8b5;
  --bg:var(--grey-100);--fill:rgba(255,255,255,.075);--ok:var(--teal);
  --serif:"Newsreader","Iowan Old Style",Georgia,serif;--sans:"Schibsted Grotesk",ui-sans-serif,system-ui,sans-serif;
  --fs-md:14px;--fs-2xl:28px;--lh-read:1.75;--sp-4:16px;--r-lg:12px;--r-pill:999px;--h-bar:48px;--w-read:680px;
  --sh-pop:0 20px 56px rgba(0,0,0,.5);--sh-float:0 28px 80px rgba(0,0,0,.62),0 2px 12px rgba(0,0,0,.4);
  --ease:cubic-bezier(.2,.8,.2,1);--t-fast:.15s;--t-move:.28s;
}
:root{--k:.55}
</style></html>`;

void test("the tokens: colours, scales, shadows and motion come out as typed Swift", () => {
  const dir = mkdtempSync(join(tmpdir(), "tok-"));
  try {
    const source = join(dir, "shell.html");
    writeFileSync(source, FIXTURE);
    const swift = generate(tokenGenerator, "--source", source);
    assert.match(swift, /^\/\/ Generated from docs\/design\/cockpit\/src\/shell\.html by apps\/mac\/scripts\/tokens\.ts\. Do not edit\./);
    assert.match(swift, /static let grey100 = RGBA\(hex: 0x111111\)/);
    assert.match(swift, /static let white = RGBA\(hex: 0xFFFFFF\)/);
    assert.match(swift, /static let bg = grey100/);
    assert.match(swift, /static let ok = teal/);
    assert.match(swift, /static let fill = RGBA\(red: 255, green: 255, blue: 255, alpha: 0\.075\)/);
    assert.match(swift, /static let fsMd: Double = 14\b/);
    assert.match(swift, /static let fs2xl: Double = 28\b/);
    assert.match(swift, /static let lhRead: Double = 1\.75/);
    assert.match(swift, /static let sp4: Double = 16\b/);
    assert.match(swift, /static let rLg: Double = 12\b/);
    assert.match(swift, /static let rPill: Double = 999\b/);
    assert.match(swift, /static let hBar: Double = 48\b/);
    assert.match(swift, /static let wRead: Double = 680\b/);
    assert.match(swift, /static let shPop = \[ShadowLayer\(x: 0, y: 20, blur: 56, color: RGBA\(red: 0, green: 0, blue: 0, alpha: 0\.5\)\)\]/);
    assert.match(swift, /static let shFloat = \[ShadowLayer\([^\]]*\), ShadowLayer\(/);
    assert.match(swift, /static let ease = CubicBezier\(0\.2, 0\.8, 0\.2, 1\)/);
    assert.match(swift, /static let tFast: Double = 0\.15/);
    assert.match(swift, /static let sans = "Schibsted Grotesk"/);
    assert.match(swift, /static let serif = "Newsreader"/);
    assert.doesNotMatch(swift, /\bk\b.*0\.55/, "only the first :root block is read");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("the tokens: a variable that points nowhere is an error, not a silent gap", () => {
  const dir = mkdtempSync(join(tmpdir(), "tok-"));
  try {
    const source = join(dir, "shell.html");
    writeFileSync(source, "<style>:root{--bg:var(--missing);}</style>");
    const result = run(tokenGenerator, "--source", source, "--out", join(dir, "o.swift"));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("the tokens: the real design's tokens are all present, and the committed file is current", () => {
  const swift = readFileSync(generatedTokens, "utf8");
  const html = readFileSync(shellHtml, "utf8");
  const names = [...html.slice(html.indexOf(":root{"), html.indexOf(":root{--k")).matchAll(/--([a-z0-9-]+):/g)].map(m => m[1]!);
  assert.ok(names.length > 100, `read ${names.length} tokens`);
  const camel = (name: string) => name.replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
  const missing = names.filter(name => !new RegExp(`static let ${camel(name)}\\b`).test(swift));
  assert.deepEqual(missing, []);
  const check = run(tokenGenerator, "--check");
  assert.equal(check.status, 0, check.stderr);
});
