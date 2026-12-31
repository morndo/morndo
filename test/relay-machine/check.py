"""Run the actual TLS checks on loopback. Simulate only the external port scan."""
import http.server
import os
import pathlib
import shutil
import ssl
import subprocess
import tempfile
import threading

deploy = pathlib.Path(__file__).resolve().parents[2] / "deploy/relay"


class Front(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.headers["Host"] != "relay.example.invalid":
            status = 200 if fault == "host" else 404
        elif self.path == "/healthz":
            status = 200
        elif self.path == "/mcp" and self.command == "POST":
            length = int(self.headers["Content-Length"])
            self.rfile.read(length)
            status = 413 if length > 32768 and fault != "size" else 401
            if fault == "legacy" and "Mcp-Protocol-Version" not in self.headers:
                status = 400
            if fault == "auth":
                status = 200
        elif self.path in ["/MCP", "/%2Fmcp", "/mcp", "/mcp/", "/%6dcp"]:
            status = 200 if fault == self.path or fault == "/" + self.path and self.path == "/mcp" else 404
        else:
            status = 200 if fault == "unknown" else 404
        self.send_response_only(status)
        if fault == "version":
            self.send_header("Server", "sample/1.2")
        content = b"oops" if fault == "body" and status == 404 else b""
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    do_POST = do_GET


with tempfile.TemporaryDirectory() as tmp:
    folder = pathlib.Path(tmp)
    cert = folder / "cert"
    key = folder / "key"
    subprocess.run(["openssl", "req", "-x509", "-nodes", "-newkey", "ec",
                    "-pkeyopt", "ec_paramgen_curve:prime256v1", "-days", "1",
                    "-subj", "/CN=Sample", "-addext", "subjectAltName=DNS:relay.example.invalid",
                    "-keyout", key, "-out", cert], check=True)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    with http.server.HTTPServer(("127.0.0.1", 0), Front) as server:
        assert server.server_port > 20000
        server.socket = context.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for name, body in {
            "nmap": """
[ "$FAULT" = ssh ] || echo '22/tcp open ssh'
[ "$FAULT" = tls-port ] || echo '443/tcp open https'
if [ "$FAULT" = extra ]; then echo '8765/tcp open relay'; fi
""",
            "curl": f"""
case "$*" in
    *http://*) [ "$FAULT" = http ] || exit 7; exit 0;;
esac
[ "$FAULT" != dns ] || exit 6
if [ "$FAULT" != certificate ]; then set -- "$@" --cacert "{cert}"; fi
exec "{shutil.which("curl")}" "$@" --connect-to relay.example.invalid:443:127.0.0.1:{server.server_port}
""",
        }.items():
            tool = folder / name
            tool.write_text("#!/bin/bash\n" + body)
            tool.chmod(0o700)
        for fault in "good dns certificate tls-port ssh extra http auth size unknown body version legacy host /MCP /%2Fmcp //mcp /mcp/ /%6dcp".split():
            result = subprocess.run(["bash", deploy / "check.sh", "relay.example.invalid"],
                                    env=dict(os.environ, PATH=tmp + ":" + os.environ["PATH"], FAULT=fault))
            assert (result.returncode == 0) == (fault == "good"), fault
        server.shutdown()
