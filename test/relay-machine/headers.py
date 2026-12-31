"""Observe the full upstream request before Relay can discard fields."""
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import socket
import ssl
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
    config = config.replace("admin off", "admin off\n skip_install_trust")
    config = config.replace("relay.example.invalid", "127.0.0.1")
    config = config.replace("https:// {", f"https://:{port} {{")
    config = config.replace("https://127.0.0.1", f"https://127.0.0.1:{port}")
    config = config.replace("127.0.0.1:8765", f"127.0.0.1:{server.server_port}")
    config = config.replace("/var/log/caddy/relay.log", str(dir / "probe.log"))
    config = config.replace("# test bind", "bind 127.0.0.1")
    config = config.replace("# test certificate",
                            f"tls {dir}/site.crt {dir}/site.key")
    path = dir / "Caddyfile"
    path.write_text(config)
    proxy = subprocess.Popen(["caddy", "run", "--config", path])
    try:
        subprocess.run(["curl", "--noproxy", "*", "--retry", "5", "--retry-connrefused",
                        "--max-time", "3", "--cacert", dir / "ca.crt", "-fsS",
                        "-H", "X-Sample-Field: sample", "-H", "Accept: application/json",
                        f"https://127.0.0.1:{port}/healthz"], check=True)
        tls = ssl.create_default_context(cafile=str(dir / "ca.crt"))
        tls.verify_flags &= ~ssl.VERIFY_X509_STRICT
        for host in ["other.example.invalid", "relay.example.invalid"]:
            client = http.client.HTTPSConnection("127.0.0.1", port, context=tls)
            client.request("GET", "/healthz", headers={"Host": host})
            resp = client.getresponse()
            assert (resp.status, resp.read(), resp.getheader("Server")) == (404, b"", None), host
            assert client.sock is None, "front kept connection alive"
        entries = [json.loads(row) for row in (dir / "probe.log").read_text().splitlines()]
        assert [row["status"] for row in entries] == [200, 404, 404], "missing host refusal log"
        url = f"https://127.0.0.1:{port}"
        for path in ["/MCP", "/%2Fmcp", "//mcp", "/mcp/", "/%6dcp", "/other/../mcp", "/v1//stop"]:
            status = subprocess.check_output(["curl", "--noproxy", "*", "--path-as-is", "-sS",
                "--cacert", dir / "ca.crt", "-w", "%{http_code}", url+path])
            assert status == b"404", path
            assert len(observed) == 1, f"{path} reached Relay"
        assert len(observed) == 1
        assert observed[0]["Accept"] == "application/json"
        assert "X-Sample-Field" not in observed[0], "extra header reached backend"
        for key in ["Authorization", "Content-Type", "Mcp-Protocol-Version", "Mcp-Method", "Mcp-Name"]:
            assert key not in observed[0], f"invented {key}"
    finally:
        proxy.terminate()
        proxy.wait(timeout=5)
        server.shutdown()
