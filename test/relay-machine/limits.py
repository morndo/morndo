"""Hold real TLS requests at the signed-body reader on an isolated network."""
import socket
import ssl
import time

site = "relay.example.invalid"
ctx = ssl.create_default_context(cafile="/fixture/root.crt")


def connect():
    sock = socket.create_connection((site, 443), timeout=1)
    return ctx.wrap_socket(sock, server_hostname=site)


held = []
for _ in range(12):
    client = connect()
    client.sendall(f"POST /v1/stop HTTP/1.1\r\nHost: {site}\r\nContent-Type: application/json\r\nContent-Length: 30000\r\n\r\n{{".encode())
    held.append(client)
try:
    extra = connect()
except (OSError, TimeoutError):
    print("Share filled", flush=True)
else:
    extra.close()
    raise AssertionError("a thirteenth slow connection was accepted")
time.sleep(4)
for client in held:
    client.close()
