"""Exercise the public probe with a single broken observation per run."""
import os
import pathlib
import subprocess
import tempfile

deploy = pathlib.Path(__file__).resolve().parents[2] / "deploy/relay"
with tempfile.TemporaryDirectory() as tmp:
    for name, body in {
        "nmap": """
echo '22/tcp open ssh'
[ "$FAULT" = tls-port ] || echo '443/tcp open https'
[ "$FAULT" != ssh ] || exit 0
[ "$FAULT" != extra ] || echo '8765/tcp open relay'
""".replace("echo '22", "[ \"$FAULT\" = ssh ] || echo '22"),
        "curl": """
case "$*" in
    *http://*) [ "$FAULT" = http ] || exit 7;;
    *https://relay.example.invalid/healthz*)
        [ "$FAULT" != dns ] || exit 6
        [ "$FAULT" != certificate ] || exit 60
        status=200;;
    */mcp*) status=401
        if [ "$FAULT" = auth ]; then status=200; fi
        if [[ "$*" == *--data-binary* ]]; then
            status=413
            if [ "$FAULT" = size ]; then status=401; fi
        fi;;
    *) status=404
        if [ "$FAULT" = unknown ]; then status=200; fi;;
esac
while [ $# -gt 0 ]; do
    case "$1" in
        -D) echo "HTTP/1.1 $status" > "$2"
            if [ "$FAULT" = version ]; then echo "Server: sample/1.2" >> "$2"; fi;;
        -o) : > "$2"
            if [ "$FAULT" = body ] && [ "$status" = 404 ]; then echo oops > "$2"; fi;;
    esac
    shift
done
echo "$status"
""",
    }.items():
        tool = pathlib.Path(tmp) / name
        tool.write_text("#!/bin/bash\n" + body)
        tool.chmod(0o700)
    for fault in "good dns certificate tls-port ssh extra http auth size unknown body version".split():
        result = subprocess.run(["bash", deploy / "check.sh", "relay.example.invalid"],
                                env=dict(os.environ, PATH=tmp + ":" + os.environ["PATH"], FAULT=fault))
        assert (result.returncode == 0) == (fault == "good"), fault
