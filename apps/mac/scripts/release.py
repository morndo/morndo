"""Sparkle 2.11 signed feeds and the loopback rehearsal fixtures."""
import base64
import hashlib
import http.server
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile

bundle = "com.morndo.Morndo.rehearsal"
sparkle = "{http://www.andymatuschak.org/xml-namespaces/sparkle}"
ET.register_namespace("sparkle", sparkle[1:-1])
feed = Path("appcast.xml")
archive = Path("Morndo.zip")
sealed = ["commit", "version", "build", "notes.md", "base", feed.name, archive.name]


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def isolate():
    # The Release app ignores the debug service override. Change both store defaults.
    auth = Path("Morndo/Hub/Auth.swift")
    source = auth.read_text()
    for suffix in ("", ".pin"):
        line = f'static let appService = "com.morndo.Morndo{suffix}"'
        require(source.count(line) == 1, "review rehearsal Keychain isolation")
        source = source.replace(line, f'static let appService = "{bundle}{suffix}"')
    auth.write_text(source)
    # Startup and quit both clear this shared temporary directory.
    chat = Path("Morndo/Model/HubChatFiles.swift")
    files = chat.read_text()
    folder = '.appendingPathComponent("com.morndo.Morndo.chat-downloads", isDirectory: true)'
    require(files.count(folder) == 1, "review rehearsal chat download isolation")
    isolated = f'.appendingPathComponent("{bundle}.chat-downloads", isDirectory: true)'
    chat.write_text(files.replace(folder, isolated))
    # A caller can pass --defaults-suite even to a Release build.
    launch = Path("Morndo/App/LaunchOptions.swift")
    options = launch.read_text()
    suite = 'defaultsSuite: value("--defaults-suite")'
    require(options.count(suite) == 1, "review rehearsal defaults isolation")
    launch.write_text(options.replace(suite, "defaultsSuite: nil"))
    template = Path(".build/Info.plist.in")
    if template.exists():
        info = plistlib.loads(template.read_bytes())
        info["CFBundleDisplayName"] = "Morndo Rehearsal"
        info["NSAppTransportSecurity"] = {"NSAllowsLocalNetworking": True}
        info.pop("CFBundleURLTypes", None)
        template.write_bytes(plistlib.dumps(info))


def key(name):
    # Sparkle accepts a base64-encoded 32-byte Ed25519 seed.
    der = subprocess.check_output(["openssl", "genpkey", "-algorithm", "Ed25519", "-outform", "DER"])
    Path(name).write_bytes(base64.b64encode(der[-32:]))
    public = subprocess.check_output(["openssl", "pkey", "-inform", "DER", "-pubout",
                                      "-outform", "DER"], input=der)
    Path(name + ".public").write_bytes(base64.b64encode(public[-32:]))


def verify(public, data, signature):
    with tempfile.TemporaryDirectory(dir=".") as scratch:
        path = Path(scratch)
        # RFC 8410 SubjectPublicKeyInfo header for Ed25519.
        (path / "public").write_bytes(bytes.fromhex("302a300506032b6570032100") + public)
        (path / "signature").write_bytes(base64.b64decode(signature, validate=True))
        (path / "message").write_bytes(data)
        result = subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin",
                                 "-keyform", "DER", "-inkey", "public", "-in", "message",
                                 "-sigfile", "signature"], cwd=path, capture_output=True)
        return result.returncode == 0


def higher(path, build):
    for item in ET.parse(path).findall("./channel/item"):
        value = item.findtext(sparkle + "version", "")
        require(value.isdecimal() and int(value) < int(build), "build must exceed every feed version")


def signed_channel(path, public, identifier):
    data, marker, block = Path(path).read_bytes().rpartition(b"<!-- sparkle-signatures:\n")
    match = re.fullmatch(rb"edSignature: (\S+)\nlength: (\d+)\n-->\n?", block)
    require(marker and match and int(match[2]) == len(data) and verify(public, data, match[1]),
            "invalid feed signature")
    channel = ET.fromstring(data).find("channel")
    require(channel is not None and channel.findtext(sparkle + "bundleIdentifier") == identifier,
            "wrong feed bundle identifier")
    return channel


def make_feed(app, url, signature):
    info = plistlib.loads(Path(app, "Contents/Info.plist").read_bytes())
    identifier = info["CFBundleIdentifier"]
    public = base64.b64decode(info["SUPublicEDKey"], validate=True)
    build = info["CFBundleVersion"]
    rss = ET.Element("rss", version="2.0")
    channel = ET.SubElement(rss, "channel")
    ET.SubElement(channel, "title").text = info["CFBundleDisplayName"]
    ET.SubElement(channel, sparkle + "bundleIdentifier").text = identifier
    item = ET.SubElement(channel, "item")
    ET.SubElement(item, "title").text = info["CFBundleShortVersionString"]
    description = ET.SubElement(item, "description", {sparkle + "format": "markdown"})
    description.text = Path("notes.md").read_text()
    for field, prop in [("version", "CFBundleVersion"), ("shortVersionString", "CFBundleShortVersionString"),
                        ("minimumSystemVersion", "LSMinimumSystemVersion")]:
        ET.SubElement(item, sparkle + field).text = info[prop]
    ET.SubElement(item, "enclosure", url=url, type="application/octet-stream",
                  length=str(Path(url.split("/")[-1]).stat().st_size),
                  attrib={sparkle + "edSignature": signature})
    if Path("base").read_text().strip():
        old = signed_channel("previous.xml", public, identifier)
        higher("previous.xml", build)
        channel.extend(old.findall("item"))
    ET.indent(rss)
    ET.ElementTree(rss).write(feed, encoding="utf-8", xml_declaration=True)


def check(app, url, expected=None, wrong=False):
    info = plistlib.loads(Path(app, "Contents/Info.plist").read_bytes())
    public = base64.b64decode(info["SUPublicEDKey"], validate=True)
    channel = signed_channel(feed, public, info["CFBundleIdentifier"])
    item = channel.find("item")
    require(item.findtext(sparkle + "version") == (expected or info["CFBundleVersion"]), "wrong build")
    entry = item.find("enclosure")
    require(entry.get("url") == url, "wrong archive URL")
    data = Path(url.split("/")[-1]).read_bytes()
    require(entry.get("length") == str(len(data)), "wrong length")
    require(verify(public, data, entry.get(sparkle + "edSignature")) != wrong,
            "unexpected archive signature")


def notes(changelog, version):
    sections = re.split(r"^## ", Path(changelog).read_text(), flags=re.M)
    for section in sections[1:]:
        title, _, body = section.partition("\n")
        if title.startswith(f"[{version}]") and body.strip():
            Path("notes.md").write_text(body.strip() + "\n")
            return
    raise SystemExit("missing release notes")


def bundle_hash(app):
    # Include the directories and Sparkle symlinks without following them.
    root = Path(app)
    digest = hashlib.sha256()
    for path in [root, *sorted(root.rglob("*"))]:
        digest.update(os.fsencode(path.relative_to(root)) + b"\0")
        digest.update(path.lstat().st_mode.to_bytes(4, "big"))
        if path.is_symlink():
            digest.update(os.fsencode(os.readlink(path)) + b"\0")
        elif path.is_file():
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    print(digest.hexdigest())


def seal():
    digest = hashlib.sha256()
    for name in sealed:
        digest.update(hashlib.sha256(Path(name).read_bytes()).digest())
    return digest.hexdigest()


def serve(port="0"):
    # Keep keys, build products and sources outside the HTTP root.
    server = http.server.ThreadingHTTPServer(("127.0.0.1", int(port)), http.server.SimpleHTTPRequestHandler)
    Path("../port").write_text(str(server.server_port))
    server.serve_forever()


if __name__ == "__main__":
    command, *args = sys.argv[1:]
    if command == "seal":
        Path("packed").write_text(seal())
    elif command == "sealed":
        require(Path("packed").read_text() == seal(), "pack changed")
    elif command == "wrong":
        with zipfile.ZipFile("wrong.zip", "a") as copy:
            copy.comment = b"rehearsal"
    elif command == "check-wrong":
        check(*args, wrong=True)
    else:
        {"bundle": bundle_hash, "isolate": isolate, "key": key, "higher": higher, "feed": make_feed,
         "check": check, "notes": notes, "serve": serve}[command](*args)
