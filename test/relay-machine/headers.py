"""Observe the full upstream request before Relay can discard fields."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import os


import socket
import subprocess
import threading



dir = Path(os.environ["RELAY_FRONT"])
observed = []


class Backend(BaseHTTPRequestHandler):
    def do_GET(self):
        observed.append(self.headers)
        self.send_response_only(200)
        self.end_headers()


with socket.socket() as reservation:
    reservation.bind(("127.0.0.1", 0))
    port = reservation.getsockname()[1]
assert port > 20000
with HTTPServer(("127.0.0.1", 0), Backend) as server:
    assert server.server_port > 20000
    threading.Thread(target=server.serve_forever, daemon=True).start()
    config = Path("deploy/relay/Caddyfile").read_text()
    config = config.replace("admin off", "admin off"+chr(10)+" skip_install_trust")
    config = config.replace("relay.example.invalid", "127.0.0.1")
    config = config.replace("https://127.0.0.1", f"https://127.0.0.1:{port}")
    config = config.replace("127.0.0.1:8765", f"127.0.0.1:{server.server_port}")
    config = config.replace("/var/log/caddy/relay.log", str(dir / "probe.log"))
    config = config.replace("# test certificate",
                            f"bind 127.0.0.1\n tls {dir}/site.crt {dir}/site.key")
    path = dir / "Caddyfile"
    path.write_text(config)
    proxy = subprocess.Popen(["caddy", "run", "--config", path])
    try:
        subprocess.run(["curl", "--noproxy", "*", "--retry", "5", "--retry-connrefused",
                        "--max-time", "3", "--cacert", dir / "ca.crt", "-fsS",
                        "-H", "X-Sample-Field: sample", "-H", "Accept: application/json",
                        f"https://127.0.0.1:{port}/healthz"], check=True)
        assert len(observed) == 1
        assert observed[0]["Accept"] == "application/json"
        assert "X-Sample-Field" not in observed[0], "extra header reached backend"
    finally:
        proxy.terminate()
        proxy.wait(timeout=5)
        server.shutdown()
