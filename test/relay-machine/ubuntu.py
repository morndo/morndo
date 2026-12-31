"""Check the real policy and run the inside probe on recorded socket shapes."""
import json
import os
import pathlib
import subprocess
import tempfile
import unittest

kit = pathlib.Path(__file__).resolve().parents[2] / "deploy/relay"
rules = (kit / "nftables.conf").read_text()
install = (kit / "install.sh").read_text()
boot = (kit / "first-boot.yaml").read_text()


class Ubuntu(unittest.TestCase):
    def test_time(self):
        self.assertIn("4460", rules.split("chain output")[1])
        self.assertIn(("out", "tcp", "4460"), [
            (r["direction"], r["protocol"], r["port"])
            for r in json.loads((kit / "firewall.json").read_text())["rules"]
        ])

    def test_dhcp(self):
        for client, server in [(68, 67), (546, 547)]:
            self.assertIn(f"udp sport {client} udp dport {server} accept", rules)
            self.assertIn(f"udp sport {server} udp dport {client} accept", rules)

    def test_reboot(self):
        self.assertIn("nofail", install)
        self.assertIn("AssertPathIsMountPoint=/var/lib/morndo-relay",
                      (kit / "morndo-relay.service").read_text())

    def test_socket_boot(self):
        self.assertLess(boot.index("mkdir -p /run/sshd"), boot.index("sshd -t"))
        self.assertIn("reload-or-restart ssh", boot)
        self.assertIn("set -eu", boot)

    def test_challenge(self):
        self.assertIn("disable_http_challenge", (kit / "Caddyfile").read_text())

    def test_release(self):
        self.assertIn("Origin:", install)
        self.assertIn("Origins-Pattern", install)

    def test_key(self):
        self.assertIn("65760C51EDEA2017CEA2CA15155B6D79CA56EA34", install)
        self.assertIn("--show-keys", install)

    def test_version(self):
        self.assertIn("dpkg --compare-versions", install)

    def test_cloud_status(self):
        self.assertIn("cloud-init status --wait --long", install)
        self.assertIn("== 2", install)

    def test_inspection(self):
        script = (kit / "check.sh").read_text()
        with tempfile.TemporaryDirectory() as tmp:
            # Exercise the actual predicates without touching a host.
            for cmd, data, want in [
                ("timedatectl", "yes", True),
                ("timedatectl", "no", False),
                ("ss -H -lnu", "UNCONN 0 0 192.0.2.1%ens3:68 *:*\\nUNCONN 0 0 [fe80::1]%ens3:546 *:*", True),
                ("ss -H -lnu", "UNCONN 0 0 192.0.2.1%ens3:69 *:*", False),
                ("apt-config", 'Unattended-Upgrade::Origins-Pattern:: "origin=cloudsmith/caddy/stable";', True),
                ("apt-config", 'Unattended-Upgrade::Origins-Pattern:: "origin=sample";', False),
            ]:
                with self.subTest(command=cmd, output=data):
                    tool = pathlib.Path(tmp) / cmd.split()[0]
                    tool.write_text("#!/bin/sh\nprintf '%b\\n' '" + data + "'\n")
                    tool.chmod(0o700)
                    line = next((x for x in script.splitlines() if cmd in x and
                                 (cmd != "apt-config" or "Origins-Pattern" in x)), None)
                    self.assertIsNotNone(line, cmd)
                    run = subprocess.run(["bash", "-o", "pipefail", "-c", line],
                                         env=dict(os.environ, PATH=tmp + ":" + os.environ["PATH"]))
                    self.assertEqual(run.returncode == 0, want)


if __name__ == "__main__":
    unittest.main()
