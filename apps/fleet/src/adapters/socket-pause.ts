// Whether a session client's socket is not being read. Production asks the socket. A test that pauses the other
// end of an in-process pair registers a second look, so the fleet sees that pause without importing the test.
import type { WebSocket } from "ws";

let peer: ((ws: WebSocket) => boolean) | null = null;

export function observePeerPause(fn: (ws: WebSocket) => boolean): void {
  peer = fn;
}

export function stuckSocket(ws: WebSocket): boolean {
  return ws.isPaused || peer?.(ws) === true;
}
