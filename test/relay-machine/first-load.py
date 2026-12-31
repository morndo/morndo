"""Apply the first firewall in the middle of a quiet SSH connection."""
import errno
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile

rules = Path(__file__).resolve().parents[2] / "deploy/relay/nftables.conf"


def ip(*args):
    subprocess.run(["ip", *args], check=True)


def enter(name):
    with open("/run/netns/" + name, "rb") as ns:
        os.setns(ns.fileno(), os.CLONE_NEWNET)


def tracked(sock):
    # SO_ORIGINAL_DST looks up this exact TCP tuple in conntrack.
    try:
        sock.getsockopt(socket.SOL_IP, 80, 16)
    except OSError as error:
        if error.errno in (errno.ENOENT, errno.ENOPROTOOPT):
            return False
        raise
    return True


def exercise(machine, owner):
    enter(machine)
    with socket.create_server(("192.0.2.1", 22)) as ssh:
        enter(owner)
        with socket.create_connection(("192.0.2.1", 22), timeout=3) as client:
            enter(machine)
            server, _ = ssh.accept()
            with server:
                # The handshake is complete. The owner sends nothing else.
                assert not tracked(server), "SSH already tracked before first load"
                subprocess.run(["nft", "-f", rules], check=True)
                server.sendall(b"ready")
                try:
                    assert client.recv(5) == b"ready"
                except TimeoutError:
                    sys.exit("First reply lost after enabling tracking on a quiet SSH session")
                assert tracked(server), "first reply never entered conntrack"

    # Also try a destination the generic output policy permits.
    for port in (30001, 443):
        refuse_dial(machine, owner, port)
    print("Quiet SSH survived first load. Outbound SYN from port 22 blocked.")


def refuse_dial(machine, owner, port):
    enter(owner)
    with socket.create_server(("192.0.2.2", port)) as listener:
        listener.settimeout(2)
        enter(machine)
        with socket.socket() as outgoing:
            outgoing.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            outgoing.bind(("192.0.2.1", 22))
            outgoing.setblocking(False)
            assert outgoing.connect_ex(("192.0.2.2", port)) == errno.EINPROGRESS
            try:
                accepted, _ = listener.accept()
            except TimeoutError:
                return
            else:
                accepted.close()
                sys.exit(f"Machine initiated a connection from port 22 to {port}")


with tempfile.TemporaryDirectory() as tmp:
    tag = Path(tmp).name[-7:]
    machine, owner = "site" + tag, "peer" + tag
    made = []
    try:
        for name in (machine, owner):
            ip("netns", "add", name)
            made.append(name)
        ip("-n", machine, "link", "add", "site0", "type", "veth", "peer", "name", "peer0", "netns", owner)
        for ns, dev, address in [(machine, "site0", "192.0.2.1"), (owner, "peer0", "192.0.2.2")]:
            ip("-n", ns, "addr", "add", address + "/30", "dev", dev)
            ip("-n", ns, "link", "set", dev, "up")
        exercise(machine, owner)
    finally:
        for name in made:
            ip("netns", "del", name)
