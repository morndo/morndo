// A client and the fleet share one process in the tests, and a Unix socket delivers a frame on a later turn.
// A burst that never returns to the event loop would then be invisible to the peer it is trying to fill.
// Pair each upgraded socket with the client that opened it and hand the payload across at the send, once.
import { WebSocket, WebSocketServer } from "ws";
import { observePeerPause } from "./socket-pause.ts";

const peers = new WeakMap<WebSocket, WebSocket>();
const skip = new WeakMap<WebSocket, number>();
const waitingClients: WebSocket[] = [];
const waitingServers: WebSocket[] = [];
let installed = false;
let syncing = false;

function isServer(ws: WebSocket): boolean {
  return (ws as WebSocket & { _isServer?: boolean })._isServer === true;
}

function pair(): void {
  while (waitingClients.length > 0 && waitingServers.length > 0) {
    const client = waitingClients.shift();
    const server = waitingServers.shift();
    if (!client || !server) return;
    peers.set(client, server);
    peers.set(server, client);
  }
}

// The test pauses its own socket. The fleet holds the other end, so the pause is visible only on the peer.
export function peerIsPaused(ws: WebSocket): boolean {
  return peers.get(ws)?.isPaused === true;
}

function payloadOf(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === "string") return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data));
}

// Installed once, on the shared WebSocket prototype, before any fleet socket accepts.
export function installSameProcessFrames(): void {
  if (installed) return;
  installed = true;
  observePeerPause(peerIsPaused);
  // oxlint-disable-next-line typescript/unbound-method -- called with the socket as the receiver
  const origEmit = WebSocket.prototype.emit;
  WebSocket.prototype.emit = function (this: WebSocket, type: string | symbol, ...args: unknown[]) {
    if (type === "open" && !isServer(this)) {
      waitingClients.push(this);
      pair();
    }
    if (type === "message" && !syncing) {
      const left = skip.get(this) ?? 0;
      if (left > 0) {
        skip.set(this, left - 1);
        return true;
      }
    }
    return (origEmit as (this: WebSocket, type: string | symbol, ...args: unknown[]) => boolean).call(this, type, ...args);
  } as typeof WebSocket.prototype.emit;

  // oxlint-disable-next-line typescript/unbound-method -- called with the socket as the receiver
  const origSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function (this: WebSocket, ...args: unknown[]) {
    const peer = peers.get(this);
    const live = peer && peer.readyState === WebSocket.OPEN ? peer : undefined;
    let seen = 0;
    const notice = () => { seen += 1; };
    if (live) live.on("message", notice);
    const result = (origSend as (this: WebSocket, ...a: unknown[]) => unknown).apply(this, args);
    if (live) live.off("message", notice);
    const payload = payloadOf(args[0]);
    // A client's frame is handled on this turn, so a subscribe and the burst that follows it stay in order.
    // Frames the fleet fans out to a session client stay on the socket, so a reader that is keeping up is what
    // makes the grant's timer and the credit check line up. A paused peer will not read that socket. Every other
    // frame the fleet sends (the handshake, session.sub) is handed across now, or a burst never sees it.
    const head = payload.subarray(0, 15).toString("utf8");
    const fan = head.startsWith('{"t":"ev"') || head.startsWith('{"t":"snapshot"') || head.startsWith('{"t":"end"');
    const now = live !== undefined && (!isServer(this) || live.isPaused || !fan);
    if (live && live.readyState === WebSocket.OPEN && seen === 0 && now) {
      if (!live.isPaused) skip.set(live, (skip.get(live) ?? 0) + 1);
      syncing = true;
      try { live.emit("message", payload, false); }
      finally { syncing = false; }
    }
    return result;
  } as typeof WebSocket.prototype.send;

  // oxlint-disable-next-line typescript/unbound-method -- called with the server as the receiver
  const origUpgrade = WebSocketServer.prototype.handleUpgrade;
  WebSocketServer.prototype.handleUpgrade = function (this: WebSocketServer, ...args: unknown[]) {
    const cb = args[3];
    if (typeof cb === "function") {
      args[3] = (ws: WebSocket, req: unknown) => {
        waitingServers.push(ws);
        pair();
        (cb as (ws: WebSocket, req: unknown) => void)(ws, req);
      };
    }
    return (origUpgrade as (this: WebSocketServer, ...a: unknown[]) => unknown).apply(this, args);
  } as typeof WebSocketServer.prototype.handleUpgrade;
}
