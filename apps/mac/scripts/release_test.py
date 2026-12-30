"""Run with python3 apps/mac/scripts/release_test.py. No signing accounts or Xcode."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

scripts = Path(__file__).resolve().parent
bundle = "com.morndo.Morndo.rehearsal"


class Release(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.env = dict(os.environ, PATH=f"{self.work}:{os.environ['PATH']}", GH_TOKEN="",
                        SPARKLE_ACCOUNT="fixture")
        self.log = self.work / "calls"
        self.stub("git", """
case "$1" in
  status) echo "$DIRTY" ;;
  merge-base) exit 1 ;;
  rev-parse) echo abc ;;
  ls-remote) exit 2 ;;
  commit-tree) echo candidate ;;
esac
""")
        self.stub("gh", """
case "$2" in
  view) test -f released ;;
  create) touch released ;;
esac
""")
        self.stub("curl", 'cat "$DOWNLOAD"')

    def stub(self, name, body):
        path = self.work / name
        path.write_text(f'#!/bin/sh\necho "{name} $*" >> "{self.log}"\n{body}\n')
        path.chmod(0o700)

    def invoke(self, *args, ok=False):
        result = subprocess.run(args, cwd=self.work, env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return result.stdout + result.stderr

    def release(self, *args, ok=False):
        return self.invoke("bash", scripts / "release.sh", *args, ok=ok)

    def helper(self, *args, ok=False):
        return self.invoke("python3", scripts / "release.py", *args, ok=ok)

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

    def test_all_builds_count(self):
        Path(self.work, "old.xml").write_text("""
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
<channel><item><sparkle:version>12</sparkle:version></item>
<item><sparkle:version>4</sparkle:version></item></channel></rss>""")
        self.helper("higher", "old.xml", "11")
        self.helper("higher", "old.xml", "12")
        self.helper("higher", "old.xml", "13", ok=True)

    def test_publish_resumes_after_bad_download(self):
        for name, value in {"commit": "abc", "version": "1.2.3", "build": "1002003",
                            "notes.md": "Changes", "base": "", "appcast.xml": "feed",
                            "Morndo.zip": "archive"}.items():
            (self.work / name).write_text(value)
        self.helper("seal", ok=True)
        self.assertIn("mac-build-1002003", self.release("publish", self.work, ok=True))
        self.assertFalse(self.log.exists())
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
