#!/usr/bin/env node
// A controllable proxy in front of one cockpit stand-in, for the Mac app's UI tests about the hub being slow, down or
// half-there. Prints one stdout line, {"url":"http://127.0.0.1:PORT"}.  usage: standin-proxy.mjs <target url>
//   POST /__ctl/pause    hold every request and feed upgrade until /__ctl/resume
//   POST /__ctl/resume   release what is held and let traffic through
//   POST /__ctl/down     drop every connection and every new one (the hub is unreachable)
//   POST /__ctl/up       accept again
//   POST /__ctl/feedoff  refuse the feed's WebSocket only (reads and commands still work)
//   POST /__ctl/feedon   allow it again
import http from "node:http";
import net from "node:net";

const target = new URL(process.argv[2] ?? "");
const state = { paused: false, down: false, feedOff: false };
const held = [];
const sockets = new Set();

function release() { while (held.length) held.shift()(); }
function whenOpen(go) { if (state.paused) held.push(go); else go(); }

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://proxy");
  // The controls answer whatever state the proxy is in (so "up" can be heard while it is down).
  if (url.pathname.startsWith("/__ctl/")) {
    const name = url.pathname.slice("/__ctl/".length);
    if (name === "pause") state.paused = true;
    else if (name === "resume") { state.paused = false; release(); }
    else if (name === "down") { state.down = true; res.on("finish", () => { for (const s of sockets) s.destroy(); }); }
    else if (name === "up") state.down = false;
    else if (name === "feedoff") state.feedOff = true;
    else if (name === "feedon") state.feedOff = false;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  if (state.down) { req.socket.destroy(); return; }
  whenOpen(() => {
    if (state.down) { req.socket.destroy(); return; }
    const upstream = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
});

server.on("upgrade", (req, socket, head) => {
  if (state.down || state.feedOff) { socket.destroy(); return; }
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  whenOpen(() => {
    if (state.down || state.feedOff) { socket.destroy(); return; }
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries({ ...req.headers, host: target.host }).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`), "", ""];
      upstream.write(lines.join("\r\n"));
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    sockets.add(upstream);
    upstream.on("close", () => { sockets.delete(upstream); socket.destroy(); });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
});

server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
server.listen(0, "127.0.0.1", () => { process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` }) + "\n"); });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(0));
