"""Run with python3 apps/mac/scripts/release_test.py. No signing accounts or Xcode."""
import base64
import os
import plistlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import xml.etree.ElementTree as ET

scripts = Path(__file__).resolve().parent
bundle = "com.morndo.Morndo.rehearsal"


class Release(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.env = dict(os.environ, PATH=f"{self.work}:{os.environ['PATH']}", GH_TOKEN="",
                        SPARKLE_ACCOUNT="fixture", DEVELOPER_ID="", NOTARY_PROFILE="")
        self.log = self.work / "calls"
        (self.work / ".morndo-release").write_text(bundle.removesuffix(".rehearsal"))
        self.env["REMOTE_MAIN"] = "abc"
        self.stub("xcrun", "exit 0")
        self.stub("spctl", "exit 0")
        self.stub("git", """
if [ "$1" = -C ]; then shift 2; fi
case "$1" in
  status) echo "$DIRTY" ;;
  fetch) case "$*" in *main*) echo "$REMOTE_MAIN" > fetched-main ;; esac ;;
  merge-base) [ -s fetched-main ] && [ "$3" = "$(cat fetched-main)" ] && [ "$4" = origin/main ] ;;
  rev-parse) echo abc ;;
  ls-remote) exit "${REMOTE_STATUS:-2}" ;;
  show) cat remote.xml ;;
  commit-tree) echo candidate ;;
  push) exit "${FAIL_PUSH:-0}" ;;
esac
""")
        self.stub("gh", """
case "$2" in
  view) cat released ;;
  create) cp Morndo.zip published.zip && echo published > released ;;
esac
""")
        self.stub("curl", 'cat "$DOWNLOAD"')

    def stub(self, name, body):
        path = self.work / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f'#!/bin/sh\necho "{name} $*" >> "{self.log}"\n{body}\n')
        path.chmod(0o700)

    def invoke(self, *args, ok=False):
        result = subprocess.run(args, cwd=self.work, env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return result.stdout + result.stderr

    def release(self, *args, ok=False):
        return self.invoke("/bin/bash", scripts / "release.sh", *args, ok=ok)

    def helper(self, *args, ok=False):
        return self.invoke("python3", scripts / "release.py", *args, ok=ok)

    def test_refuse_nonempty_unowned_folder(self):
        for step in ("build", "rehearse"):
            with self.subTest(step=step):
                folder = self.work / step
                (folder / "source").mkdir(parents=True)
                keep = folder / "source/example"
                keep.write_text("example")
                self.assertIn("work folder", self.release(step, folder))
                self.assertEqual(list(folder.iterdir()), [folder / "source"])
                self.assertEqual(keep.read_text(), "example")

    def build_fixture(self):
        # Exercise the archive and compile steps offline with a tiny source tree.
        snapshot = self.work / "snapshot"
        mac = snapshot / "apps/mac/scripts"
        mac.mkdir(parents=True)
        (mac / "build-core.sh").write_text("exit 0")
        (mac / "version.sh").write_text("echo MARKETING_VERSION = 1.2.3\necho CURRENT_PROJECT_VERSION = 1002003")
        self.env["SNAPSHOT"] = str(snapshot)
        self.stub("git", """
if [ "$1" = -C ]; then shift 2; fi
case "$1" in
  rev-parse) echo abc ;;
  archive) tar -cf - -C "$SNAPSHOT" . ;;
esac
""")
        self.stub("xcodegen", "mkdir -p .build && cp fixture.plist .build/Info.plist.in")
        self.stub("xcodebuild", """
case "$*" in
  *-resolvePackageDependencies*)
    tools="$OUTPUT/SourcePackages/artifacts/sparkle/Sparkle/bin"
    mkdir -p "$tools" && cp "$OUTPUT/../generate_keys" "$tools/"
    exit $? ;;
esac
dest="$OUTPUT/DerivedData/Build/Products/Release/Morndo.app/Contents"
mkdir -p "$dest"
cp .build/Info.plist.in "$dest/Info.plist"
""")
        self.stub("lipo", "exit 0")
        settings = dict(CFBundleVersion="1002003", CFBundleShortVersionString="1.2.3",
                        CFBundleDisplayName="Morndo", CFBundleIdentifier=bundle.removesuffix(".rehearsal"),
                        SUFeedURL="https://raw.githubusercontent.com/morndo/morndo/mac-feed/appcast.xml",
                        SUPublicEDKey="", SUVerifyUpdateBeforeExtraction=True, SURequireFeedBundleIdentifier=True,
                        SURequireSignedFeed=True)
        (mac.parent / "fixture.plist").write_bytes(plistlib.dumps(settings))
        folder = self.work / "output"
        self.env["OUTPUT"] = str(folder)
        self.stub("generate_keys", "echo fixture")
        self.release("build", folder, ok=True)
        return folder

    def test_compile_stamps_commit(self):
        folder = self.build_fixture()
        info = plistlib.loads((folder / "Morndo.app/Contents/Info.plist").read_bytes())
        self.assertEqual(info.get("MorndoCommit"), "abc")

    def test_failed_compile_discards_app(self):
        folder = self.build_fixture()
        self.stub("lipo", "exit 1")
        self.release("build", folder)
        self.assertFalse((folder / "Morndo.app").exists())

    def test_reuse_clears_products_but_keeps_caches(self):
        folder = self.build_fixture()
        caches = ("DerivedData", "SourcePackages", "cargo")
        for directory in caches:
            (folder / directory).mkdir(exist_ok=True)
            (folder / directory / "keep").touch()
        for step in ("build", "rehearse"):
            with self.subTest(step=step):
                for name in ("source/obsolete.swift", "Morndo.app/obsolete", "www/old", "N/old", "N+1/old",
                             "Morndo.zip", "appcast.xml", "notes.md", "archive.sha256", "packed",
                             "submission.json", "submission.zip", "public", "version", "build", "commit"):
                    path = folder / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text("old")
                self.stub("git", 'echo "M changed"')
                self.release(step, folder)
                for name in ("source", "Morndo.app", "www", "N", "N+1", "Morndo.zip", "appcast.xml",
                             "notes.md", "archive.sha256", "packed", "submission.json", "submission.zip",
                             "public", "version", "build", "commit"):
                    self.assertFalse((folder / name).exists(), name)
                for directory in caches:
                    self.assertTrue((folder / directory / "keep").exists())

    def test_commit_mismatch_blocks_every_shipping_step(self):
        self.packed()
        (self.work / "Morndo.app/Contents/Info.plist").write_bytes(plistlib.dumps({"MorndoCommit": "def"}))
        for step in ("sign", "notarize", "pack", "publish"):
            with self.subTest(step=step):
                self.assertIn("commit mismatch", self.release(step, self.work))

    def test_local_hardened_runtime_exception(self):
        spec = (scripts.parent / "project.yml").read_text()
        self.assertTrue("ENABLE_HARDENED_RUNTIME: YES" in spec, "local app lacks hardened runtime")
        setting = next(line for line in spec.splitlines() if "CODE_SIGN_ENTITLEMENTS:" in line)
        path = scripts.parent / setting.split(":")[1].strip()
        self.assertEqual(plistlib.loads(path.read_bytes()), {"com.apple.security.cs.disable-library-validation": True})

    def test_refusals(self):
        self.release()
        self.release("unknown", self.work)
        self.release("publish", self.work, "--ye")
        self.release("build", self.work, "--yes")
        self.assertFalse(self.log.exists())
        self.env["DIRTY"] = "M example"
        self.assertIn("dirty", self.release("build", self.work, "--allow-off-main"))
        self.env["DIRTY"] = ""
        self.assertIn("origin/main", self.release("build", self.work))
        del self.env["SPARKLE_ACCOUNT"]
        self.assertIn("SPARKLE_ACCOUNT", self.release("build", self.work, "--allow-off-main"))
        self.release("sign", self.work)
        self.release("notarize", self.work)
        self.release("pack", self.work)
        self.release("publish", self.work, "--yes")
        self.assertNotIn("gh ", self.log.read_text())

    def test_rehearsal_storage(self):
        shutil.copytree(scripts.parent / "Morndo", self.work / "Morndo")
        self.helper("isolate", ok=True)
        auth = Path(self.work, "Morndo/Hub/Auth.swift").read_text()
        self.assertEqual(auth.count('static let appService = "'), 2)
        for suffix in ("", ".pin"):
            self.assertIn(f'static let appService = "{bundle}{suffix}"', auth)
        app = Path(self.work, "Morndo/App/MorndoApp.swift").read_text()
        self.assertIn('Self.keychainService(options) + ".pending-sign-out"', app)
        self.assertIn("return KeychainTokenStore.appService", app)
        self.assertIn("return KeychainPinStore.appService", app)
        self.assertIn("DefaultsStore(suiteName: options.defaultsSuite)", app)
        store = Path(self.work, "Morndo/App/Store.swift").read_text()
        self.assertIn("UserDefaults = .standard", store)
        self.assertIn("case hubURL", store)
        self.assertIn("case hubURLDev", store)
        model = Path(self.work, "Morndo/Model/AppModel.swift").read_text()
        self.assertIn("store.string(for: .hubURL)", model)
        self.assertIn("store.string(for: .hubURLDev)", model)
        launch = Path(self.work, "Morndo/App/LaunchOptions.swift").read_text()
        self.assertIn("defaultsSuite: nil", launch)
        self.assertNotIn('value("--defaults-suite")', launch)

    def test_chat_download_isolation(self):
        source = scripts.parent / "Morndo"
        copy = self.work / "Morndo"
        shutil.copytree(source, copy)
        chat = Path("Model/HubChatFiles.swift")
        original = (source / chat).read_text()
        service = bundle.removesuffix(".rehearsal") + ".chat-downloads"
        for changed in (original.replace(service, "moved"), original + original):
            with self.subTest(matches=changed.count(service)):
                (copy / chat).write_text(changed)
                self.helper("isolate")
                shutil.copytree(source, copy, dirs_exist_ok=True)
        self.helper("isolate", ok=True)
        self.assertEqual((copy / chat).read_text(), original.replace(service, bundle + ".chat-downloads"))

    def fake_signing(self):
        self.env["DEVELOPER_ID"] = "Developer ID Application: Example"
        self.stub("codesign", """
if [ "$1" = -dvv ]; then
    echo "flags=0x10000(runtime)"
    echo "Timestamp=fixture"
    echo "Authority=$DEVELOPER_ID"
    echo "TeamIdentifier=EXAMPLE"
elif [ "$1" = -d ]; then
    case "$4" in
      */Installer.xpc) echo "$DEBUG_RIGHT" ;;
    esac
fi
""")

    def test_signing_checks_each_part(self):
        self.fake_signing()
        self.app_stamp()
        self.env["DEBUG_RIGHT"] = "com.apple.security.get-task-allow"
        self.assertIn("debug entitlement", self.release("sign", self.work))
        self.log.unlink()
        self.env["DEBUG_RIGHT"] = ""
        self.release("sign", self.work, ok=True)
        calls = self.log.read_text().splitlines()
        signing = [line for line in calls if " -s " in line]
        self.assertEqual(len(signing), 6)
        for line, part in zip(signing, ["Installer.xpc", "Downloader.xpc", "Autoupdate",
                                       "Updater.app", "Sparkle.framework", "Morndo.app"]):
            self.assertTrue(line.endswith("/" + part))
            self.assertIn("-o runtime --timestamp", line)
            self.assertNotIn("--deep", line)
        self.assertIn("--preserve-metadata=entitlements", signing[1])
        self.assertEqual(sum("codesign -dvv " in line for line in calls), 6)
        self.assertEqual(sum("codesign -d --entitlements" in line for line in calls), 6)

    def ad_hoc_fixture(self):
        app = self.work / "Morndo.app"
        framework = app / "Contents/Frameworks/Sparkle.framework"
        current = framework / "Versions/B"
        current.mkdir(parents=True)
        (current.parent / "Current").symlink_to("B")
        for name in ("Resources", "Sparkle", "XPCServices"):
            (framework / name).symlink_to("Versions/Current/" + name)

        def bundle(root, name, kind):
            binary = root / "MacOS" / name
            info = root / "Info.plist"
            if kind == "FMWK":
                binary = root / name
                info = root / "Resources/Info.plist"
            binary.parent.mkdir(parents=True, exist_ok=True)
            info.parent.mkdir(exist_ok=True)
            shutil.copyfile("/usr/bin/true", binary)
            binary.chmod(0o700)
            info.write_bytes(plistlib.dumps(dict(CFBundleExecutable=name, CFBundlePackageType=kind,
                                                CFBundleIdentifier="test.example." + name, CFBundleVersion="1")))

        bundle(app / "Contents", "Morndo", "APPL")
        bundle(current, "Sparkle", "FMWK")
        bundle(current / "Updater.app/Contents", "Updater", "APPL")
        for service in ("Installer", "Downloader"):
            bundle(current / f"XPCServices/{service}.xpc/Contents", service, "XPC!")
        shutil.copy("/usr/bin/true", current / "Autoupdate")
        # Run the same signing function as the ad-hoc builds without building or launching anything.
        script = scripts / "release.sh"
        functions, dispatch, _ = script.read_text().partition('\ncase $step in')
        self.assertTrue(dispatch)
        return script, functions, app

    def test_rejects_library_validation_exception_on_signed_app(self):
        script, functions, app = self.ad_hoc_fixture()
        rights = self.work / "local.plist"
        rights.write_bytes(plistlib.dumps({"com.apple.security.cs.disable-library-validation": True}))
        # Exercise the guard with a real, valid signature carrying the local exception.
        functions = functions.replace('codesign --verify', """
    /usr/bin/codesign -f -s - --timestamp=none --entitlements local.plist "$app"
    codesign --verify""")
        result = self.invoke("/bin/bash", "-c", functions + "\nstep=fixture\nsign_app",
                             script, "sign", self.work)
        self.assertIn("disable-library-validation", result)

    def test_ad_hoc_signatures_are_readable_by_other_accounts(self):
        script, functions, app = self.ad_hoc_fixture()
        self.invoke("/bin/bash", "-c", functions + "\nstep=fixture\nsign_app",
                    script, "sign", self.work, ok=True)
        resources = app / "Contents/_CodeSignature/CodeResources"
        self.assertTrue(resources.is_file())
        self.assertEqual(resources.stat().st_mode & 0o777, 0o644)
        for file in app.rglob("*"):
            if file.is_file():
                self.assertTrue(file.stat().st_mode & 0o004, str(file.relative_to(app)))

    def test_modes_survive_zip(self):
        self.fake_signing()
        app = self.work / "Morndo.app"
        binary = Path("Contents/MacOS/Morndo")
        resource = Path("Contents/Resources/example")
        for path, mode in [(binary, 0o700), (resource, 0o600)]:
            file = app / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("example")
            file.chmod(mode)
            file.parent.chmod(0o700)
        self.app_stamp()
        app.chmod(0o777)
        self.release("sign", self.work, ok=True)
        self.env["NOTARY_PROFILE"] = "fixture"
        self.stub("xcrun", """
case "$2" in
  submit) echo '{"status":"Accepted"}' ;;
  staple) echo ticket > "$3/Contents/CodeResources" ;;
esac
""")
        self.release("notarize", self.work, ok=True)
        self.assertEqual((app / "Contents/CodeResources").stat().st_mode & 0o777, 0o644)
        self.invoke("ditto", "-x", "-k", "submission.zip", "expanded", ok=True)
        for root in (app, self.work / "expanded" / app.name):
            with self.subTest(root=root.parent.name):
                for part in [root, *root.rglob("*")]:
                    want = 0o755 if part.is_dir() or part == root / binary else 0o644
                    with self.subTest(path=part.relative_to(root)):
                        self.assertEqual(part.stat().st_mode & 0o777, want)
        self.assertEqual((self.work / "submission.json").stat().st_mode & 0o077, 0)

    def update_fixture(self):
        # Sign Sparkle's wire format offline with OpenSSL and a disposable identity.
        self.invoke("openssl", "genpkey", "-algorithm", "Ed25519", "-out", "fixture", ok=True)
        public = subprocess.check_output(["openssl", "pkey", "-in", "fixture", "-pubout",
                                          "-outform", "DER"], cwd=self.work)
        tool = "SourcePackages/artifacts/sparkle/Sparkle/bin/sign_update"
        (self.work / tool).parent.mkdir(parents=True)
        self.stub(tool, r"""
set -eu
file=$4
sig=$(openssl pkeyutl -sign -inkey fixture -rawin -in "$file" | openssl base64 -A)
case "$file" in
  *.xml)
    size=$(wc -c < "$file")
    printf '<!-- sparkle-signatures:\nedSignature: %s\nlength: %d\n-->\n' "$sig" "$size" >> "$file" ;;
  *) echo "$sig" ;;
esac
""")
        self.tool = self.work / tool
        self.app = self.work / "Morndo.app"
        (self.app / "Contents").mkdir(parents=True)
        self.info = self.app / "Contents/Info.plist"
        self.settings = dict(MorndoCommit="abc", CFBundleVersion="1002003", CFBundleShortVersionString="1.2.3",
                             CFBundleDisplayName="Example", LSMinimumSystemVersion="26.0",
                             CFBundleIdentifier=bundle.removesuffix(".rehearsal"),
                             SUFeedURL="https://raw.githubusercontent.com/morndo/morndo/mac-feed/appcast.xml",
                             SUPublicEDKey=base64.b64encode(public[-32:]).decode())
        self.info.write_bytes(plistlib.dumps(self.settings))
        self.archive = self.work / "Morndo.zip"
        self.feed = self.work / "appcast.xml"
        for name, value in {"commit": "abc", "version": "1.2.3", "build": "1002003",
                            "notes.md": "### Changes", "base": ""}.items():
            (self.work / name).write_text(value)
        (self.work / "source").mkdir()
        (self.work / "source/CHANGELOG.md").write_text("## [1.2.3]\n### Changes")

    def signed_feed(self):
        self.archive.write_text("fixture")
        url = "https://example.test/Morndo.zip"
        args = [self.tool, "--account", "fixture", "-p"]
        signature = self.invoke(*args, self.archive.name, ok=True).strip()
        self.helper("feed", self.app, url, signature, ok=True)
        self.invoke(*args, self.feed.name, ok=True)
        self.helper("check", self.app, url, ok=True)
        return url

    def test_signed_markdown(self):
        self.update_fixture()
        url = self.signed_feed()
        notes = ET.parse(self.feed).find("./channel/item/description")
        self.assertEqual(notes.text, "### Changes")
        self.assertEqual(notes.get("{http://www.andymatuschak.org/xml-namespaces/sparkle}format"), "markdown")
        self.feed.write_bytes(self.feed.read_bytes().replace(b'"markdown"', b'"markDown"'))
        self.assertIn("invalid feed signature", self.helper("check", self.app, url))

    def test_retry_pack_after_public_release_and_feed_race(self):
        self.update_fixture()
        self.info.write_bytes(plistlib.dumps(dict(self.settings, CFBundleVersion="1002002")))
        self.signed_feed()
        self.feed.rename(self.work / "remote.xml")
        self.info.write_bytes(plistlib.dumps(self.settings))
        # Make every archive observably different, even within a single second.
        self.stub("ditto", """
/usr/bin/ditto "$@" || exit 1
echo "$ZIP_COMMENT" | zip -q -z Morndo.zip
""")
        self.env.update(ZIP_COMMENT="first", DOWNLOAD="published.zip", FAIL_PUSH="1")
        self.release("pack", self.work, ok=True)
        first = self.archive.read_bytes()
        self.release("publish", self.work, "--yes")
        self.assertTrue((self.work / "released").exists())
        self.assertIn("push ", self.log.read_text())
        self.env.update(REMOTE_STATUS="0", ZIP_COMMENT="retry", FAIL_PUSH="0")
        self.assertIn("pack again", self.release("publish", self.work, "--yes"))
        os.utime(self.info, (1, 1))
        self.release("pack", self.work, ok=True)
        self.assertTrue(self.archive.read_bytes() == first, "repack replaced published bytes")
        self.assertEqual(len(ET.parse(self.feed).findall("./channel/item")), 2)
        self.release("publish", self.work, "--yes", ok=True)
        self.assertEqual(self.log.read_text().count("gh release create"), 1)
        self.assertEqual(self.log.read_text().count("push "), 2)
        self.info.write_bytes(plistlib.dumps(dict(self.settings, CFBundleDisplayName="Changed")))
        os.utime(self.info, (1, 1))
        self.release("pack", self.work, ok=True)
        self.assertNotEqual(self.archive.read_bytes(), first)
        self.info.chmod(0o600)
        self.release("pack", self.work, ok=True)
        self.assertEqual(self.log.read_text().count("ditto "), 3)
        self.archive.write_bytes(b"damaged")
        self.release("pack", self.work, ok=True)
        self.assertEqual(self.log.read_text().count("ditto "), 4)

    def test_all_builds_count(self):
        Path(self.work, "old.xml").write_text("""
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
<channel><item><sparkle:version>12</sparkle:version></item>
<item><sparkle:version>4</sparkle:version></item></channel></rss>""")
        self.helper("higher", "old.xml", "11")
        self.helper("higher", "old.xml", "12")
        self.helper("higher", "old.xml", "13", ok=True)

    def app_stamp(self):
        info = self.work / "Morndo.app/Contents/Info.plist"
        info.parent.mkdir(exist_ok=True, parents=True)
        info.write_bytes(plistlib.dumps({"MorndoCommit": "abc"}))
        (self.work / "commit").write_text("abc")

    def packed(self):
        self.app_stamp()
        for name, value in {"commit": "abc", "version": "1.2.3", "build": "1002003",
                            "notes.md": "Changes", "base": "", "appcast.xml": "feed",
                            "Morndo.zip": "archive"}.items():
            (self.work / name).write_text(value)
        self.helper("seal", ok=True)

    def test_publish_refetches_main_even_for_preview(self):
        self.packed()
        for flags in ((), ("--yes",)):
            with self.subTest(flags=flags):
                self.env["REMOTE_MAIN"] = "abc"
                self.release("publish", self.work, ok=True)
                self.env["REMOTE_MAIN"] = "other"
                self.assertIn("origin/main", self.release("publish", self.work, *flags))
        calls = self.log.read_text()
        self.assertNotIn("gh ", calls)
        self.assertNotIn("push ", calls)
        self.assertEqual(calls.count("merge-base --is-ancestor abc origin/main"), 4)

    def test_publish_stops_on_remote_error_or_moved_feed(self):
        self.packed()
        for code in ("128", "0"):
            self.env["REMOTE_STATUS"] = code
            (self.work / "remote.xml").write_text("another feed")
            self.release("publish", self.work, "--yes")
        self.assertNotIn("gh ", self.log.read_text())
        self.assertNotIn("push ", self.log.read_text())

    def test_draft_resumes_at_upload(self):
        self.packed()
        self.env["DOWNLOAD"] = "Morndo.zip"
        state = self.work / "released"
        state.write_text("unrelated")
        self.release("publish", self.work, "--yes")
        self.assertNotIn("release upload", self.log.read_text())
        state.write_text("abc\tMorndo for Mac 1.2.3")
        self.release("publish", self.work, "--yes", ok=True)
        calls = self.log.read_text()
        self.assertNotIn("release create", calls)
        self.assertLess(calls.index("release upload"), calls.index("release edit"))
        self.assertIn("--draft=false --latest=false", calls)

    def test_publish_resumes_after_bad_download(self):
        self.packed()
        self.assertIn("mac-build-1002003", self.release("publish", self.work, ok=True))
        self.assertFalse(self.log.exists() and "gh " in self.log.read_text())
        self.env["DOWNLOAD"] = "notes.md"
        self.release("publish", self.work, "--yes")
        calls = self.log.read_text()
        self.assertIn("--latest=false", calls)
        self.assertIn("--title Morndo for Mac 1.2.3", calls)
        self.assertIn("--target abc", calls)
        self.assertIn("mac-build-1002003 Morndo.zip", calls)
        self.assertNotIn("push ", calls)
        self.env["DOWNLOAD"] = "Morndo.zip"
        self.release("publish", self.work, "--yes", ok=True)
        calls = self.log.read_text()
        self.assertEqual(calls.count("gh release create"), 1)
        self.assertLess(calls.index("gh release create"), calls.index("curl "))
        self.assertLess(calls.rindex("curl "), calls.index("push "))
        self.assertIn("refs/heads/mac-feed", calls)
        (self.work / "Morndo.zip").write_text("different")
        self.release("publish", self.work, "--yes")
        self.assertEqual(calls, self.log.read_text())


if __name__ == "__main__":
    unittest.main()
