import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const team = "AB12CD34EF";
const device = "Sample Phone";
const address = "https://hub.example.test";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "morndo-device-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ios = join(root, "apps/ios");
  const macScripts = join(root, "apps/mac/scripts");
  const bin = join(root, "bin");
  const trace = join(root, "trace");
  const derived = join(root, "phone build");
  const app = join(derived, "Build/Products/Release-iphoneos/Morndo.app");
  for (const dir of [join(ios, "scripts"), macScripts, bin]) mkdirSync(dir, { recursive: true });
  const script = join(ios, "scripts/device.sh");
  symlinkSync(join(import.meta.dirname, "device.sh"), script);
  symlinkSync(join(import.meta.dirname, "../../mac/scripts/version.sh"), join(macScripts, "version.sh"));
  writeFileSync(join(root, "package.json"), '{"version":"2.8.4"}');
  for (const tool of ["xcodegen", "xcodebuild", "codesign", "xcrun"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh
set -eu
printf '%s\\n' '${tool}' "$@" >> "$TRACE"
case '${tool}' in
    xcodebuild) printf '%s\\n' "$MORNDO_TEAM" ;;
    xcrun) printf '%s\\n' "$MORNDO_DEVICE" ;;
    codesign) exit "$VERIFY_STATUS" ;;
esac
`, { mode: 0o755 });
  }
  const buildArgs = ["xcodegen", "generate", "xcodebuild", "-quiet", "-project", "Morndo.xcodeproj", "-scheme", "Morndo",
    "-configuration", "Release", "-destination", "generic/platform=iOS", "-derivedDataPath", derived,
    "-xcconfig", ".build/Version.xcconfig"];
  return {
    app, buildArgs,
    config: () => readFileSync(join(ios, ".build/Version.xcconfig"), "utf8"),
    run(args: string[], env: Record<string, string> = {}) {
      writeFileSync(trace, "");
      const { status, stdout, stderr } = spawnSync("sh", [script, ...args], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, TRACE: trace,
          MORNDO_TEAM: "", MORNDO_UNSIGNED: "", MORNDO_DEVICE: "", VERIFY_STATUS: "0", ...env,
        },
      });
      return { status, stdout, stderr, calls: readFileSync(trace, "utf8").trimEnd().split("\n").filter(Boolean) };
    },
  };
}

void test("a signed device build uses automatic provisioning and the Mac version", (t) => {
  const f = fixture(t);
  const result = f.run(["build", "phone build"], { MORNDO_TEAM: team });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [...f.buildArgs, "CODE_SIGNING_ALLOWED=YES", "CODE_SIGN_STYLE=Automatic",
    `DEVELOPMENT_TEAM=${team}`, "-allowProvisioningUpdates", "build"]);
  assert.equal(f.config(), "MARKETING_VERSION = 2.8.4\nCURRENT_PROJECT_VERSION = 2008004\n");
  assert.ok(!(result.stdout + result.stderr).includes(team));
});

void test("an unsigned device build needs no team or provisioning", (t) => {
  const f = fixture(t);
  const result = f.run(["build", "phone build"], { MORNDO_UNSIGNED: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [...f.buildArgs, "CODE_SIGNING_ALLOWED=NO", "build"]);
});

void test("a missing team or device and an unknown command fail before calling tools", (t) => {
  const f = fixture(t);
  for (const [args, message] of [
    [["build", "phone build"], /MORNDO_TEAM/],
    [["install", "phone build"], /MORNDO_DEVICE/],
    [["open"], /MORNDO_DEVICE/],
    [["unknown"], /usage/i],
  ] as const) {
    const result = f.run([...args]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.stderr.trimEnd().split("\n").length, 1);
    assert.deepEqual(result.calls, []);
  }
});

void test("installation verifies the signature before calling devicectl", (t) => {
  const f = fixture(t);
  const verify = ["codesign", "--verify", f.app];
  const unsigned = f.run(["install", "phone build"], { MORNDO_DEVICE: device, VERIFY_STATUS: "1" });
  assert.notEqual(unsigned.status, 0);
  assert.match(unsigned.stderr, /signature/);
  assert.deepEqual(unsigned.calls, verify);

  const signed = f.run(["install", "phone build"], { MORNDO_DEVICE: device });
  assert.equal(signed.status, 0, signed.stderr);
  assert.deepEqual(signed.calls, [...verify, "xcrun", "devicectl", "device", "install", "app", "--device", device, f.app]);
  assert.ok(!(signed.stdout + signed.stderr).includes(device));
});

void test("opening passes the HTTPS address as an app argument", (t) => {
  const f = fixture(t);
  const launch = ["xcrun", "devicectl", "device", "process", "launch", "--device", device];
  const bundle = "com.morndo.Morndo.ios";
  const result = f.run(["open", address], { MORNDO_DEVICE: device });
  assert.equal(result.status, 0, result.stderr);
  // A running app would keep its old address.
  assert.deepEqual(result.calls, [...launch, "--terminate-existing", "--", bundle, "-morndo.hubURL", address]);
  assert.ok(!(result.stdout + result.stderr).includes(device));

  const plain = f.run(["open"], { MORNDO_DEVICE: device });
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(plain.calls, [...launch, bundle]);
});

void test("opening rejects addresses without HTTPS or with whitespace", (t) => {
  const f = fixture(t);
  for (const url of ["http://hub.example.test", "https://", "https://hub.example.test/a b", "https://hub.example.test/a\tb"]) {
    const result = f.run(["open", url], { MORNDO_DEVICE: device });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /https:\/\//);
    assert.deepEqual(result.calls, []);
  }
});
