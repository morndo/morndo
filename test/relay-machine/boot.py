"""Apply cloud-init write_files and runcmd on an image without a datasource."""
import json
from pathlib import Path
import subprocess
import sys

boot = json.load(sys.stdin)
for item in boot["write_files"]:
    p = Path(item["path"])
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(item["content"])
    p.chmod(int(item.get("permissions", "0644"), 8))
subprocess.run(["ln", "-sf", "/usr/share/zoneinfo/" + boot["timezone"], "/etc/localtime"], check=True)
for command in boot["runcmd"]:
    subprocess.run(command, shell=isinstance(command, str), check=True)
