//! A small mock hub for the core's tests: plain HTTP routes and a WebSocket feed, on a loopback port.
#![allow(dead_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use morndo_core::{ConnectionState, FeedListener};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

/// One request the mock saw.
#[derive(Clone, Debug)]
pub struct Seen {
    pub method: String,
    pub target: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

/// What a feed connection should do, set by the test.
#[derive(Clone, Debug)]
pub enum FeedStep {
    /// Send this text frame.
    Send(String),
    /// Close the connection (a dropped network).
    Drop,
    /// End the device session.
    EndSession,
    /// Wait this long.
    Wait(u64),
}

#[derive(Default)]
pub struct State {
    pub routes: HashMap<String, (u16, String)>,
    pub requests: Vec<Seen>,
    /// Feed targets (path and query) in the order they connected.
    pub feeds: Vec<String>,
    pub upgrades: Vec<Seen>,
    /// The script each new feed connection plays; the last one repeats.
    pub scripts: Vec<Vec<FeedStep>>,
    pub live: Vec<mpsc::UnboundedSender<String>>,
    /// The Date header every plain answer carries; none when unset.
    pub date: Option<String>,
}

pub struct Mock {
    pub url: String,
    pub state: Arc<Mutex<State>>,
}

impl Mock {
    pub async fn start() -> Mock {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(State::default()));
        let shared = state.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let state = shared.clone();
                tokio::spawn(async move { serve(stream, state).await });
            }
        });
        Mock { url, state }
    }

    pub fn set_date(&self, value: &str) {
        self.state.lock().unwrap().date = Some(value.to_string());
    }

    pub fn route(&self, target: &str, status: u16, body: &str) {
        self.state
            .lock()
            .unwrap()
            .routes
            .insert(target.to_string(), (status, body.to_string()));
    }

    pub fn script(&self, steps: Vec<FeedStep>) {
        self.state.lock().unwrap().scripts.push(steps);
    }

    pub fn requests(&self) -> Vec<Seen> {
        self.state.lock().unwrap().requests.clone()
    }

    pub fn feeds(&self) -> Vec<String> {
        self.state.lock().unwrap().feeds.clone()
    }

    /// Sends a frame to every open feed connection.
    pub fn push(&self, frame: &str) {
        for tx in &self.state.lock().unwrap().live {
            let _ = tx.send(frame.to_string());
        }
    }
}

pub async fn serve_for_tests(stream: TcpStream, state: Arc<Mutex<State>>) {
    serve(stream, state).await
}

async fn serve(mut stream: TcpStream, state: Arc<Mutex<State>>) {
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    let end = loop {
        let n = stream.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            return;
        }
        head.extend_from_slice(&buf[..n]);
        if let Some(at) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break at + 4;
        }
    };
    let text = String::from_utf8_lossy(&head[..end]).to_string();
    let mut lines = text.lines();
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("").to_string();
    let target = first.next().unwrap_or("").to_string();
    let headers: HashMap<String, String> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_string()))
        .collect();
    let path = target.split('?').next().unwrap_or("").to_string();
    if headers
        .get("upgrade")
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
        && !state.lock().unwrap().routes.contains_key(&path)
    {
        state.lock().unwrap().upgrades.push(Seen {
            method,
            target: target.clone(),
            headers,
            body: Vec::new(),
        });
        feed(stream, head, target, state).await;
        return;
    }
    let length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = head[end..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        body.extend_from_slice(&buf[..n]);
    }
    let reply = {
        let mut s = state.lock().unwrap();
        s.requests.push(Seen {
            method,
            target: target.clone(),
            headers,
            body,
        });
        s.routes
            .get(&target)
            .or_else(|| s.routes.get(&path))
            .cloned()
    };
    let (status, body) = reply.unwrap_or((404, r#"{"status":404}"#.to_string()));
    let ctype = if status >= 400 {
        "application/problem+json"
    } else {
        "application/json"
    };
    let date = state
        .lock()
        .unwrap()
        .date
        .clone()
        .map(|d| format!("date: {d}\r\n"))
        .unwrap_or_default();
    let out = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: {ctype}\r\n{date}content-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(out.as_bytes()).await;
}

/// Completes the upgrade by hand over the bytes already read, then plays the script.
async fn feed(stream: TcpStream, head: Vec<u8>, target: String, state: Arc<Mutex<State>>) {
    let (script, rx) = {
        let mut s = state.lock().unwrap();
        s.feeds.push(target);
        let n = s.feeds.len();
        let script = s
            .scripts
            .get(n - 1)
            .or_else(|| s.scripts.last())
            .cloned()
            .unwrap_or_default();
        let (tx, rx) = mpsc::unbounded_channel();
        s.live.push(tx);
        (script, rx)
    };
    let replay = Replay { head, stream };
    let Ok(mut ws) = tokio_tungstenite::accept_async(replay).await else {
        return;
    };
    let mut rx = rx;
    for step in script {
        match step {
            FeedStep::Send(text) => {
                let _ = ws.send(Message::text(text)).await;
            }
            FeedStep::Drop => return,
            FeedStep::EndSession => {
                use tokio_tungstenite::tungstenite::protocol::{
                    CloseFrame, frame::coding::CloseCode,
                };
                let _ = ws
                    .close(Some(CloseFrame {
                        code: CloseCode::Library(4401),
                        reason: "session ended".into(),
                    }))
                    .await;
                return;
            }
            FeedStep::Wait(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
        }
    }
    loop {
        tokio::select! {
            pushed = rx.recv() => match pushed {
                Some(text) => { let _ = ws.send(Message::text(text)).await; }
                None => return,
            },
            incoming = ws.next() => match incoming {
                Some(Ok(_)) => {}
                _ => return,
            },
        }
    }
}

/// A stream that first yields the bytes already read, then the socket.
struct Replay {
    head: Vec<u8>,
    stream: TcpStream,
}

impl tokio::io::AsyncRead for Replay {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if !self.head.is_empty() {
            let n = self.head.len().min(buf.remaining());
            let chunk: Vec<u8> = self.head.drain(..n).collect();
            buf.put_slice(&chunk);
            return std::task::Poll::Ready(Ok(()));
        }
        std::pin::Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for Replay {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.stream).poll_write(cx, buf)
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stream).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

/// Records what the core tells its listener.
#[derive(Default)]
pub struct Recorder {
    pub frames: Mutex<Vec<String>>,
    pub states: Mutex<Vec<ConnectionState>>,
}

impl FeedListener for Recorder {
    fn on_frame(&self, frame: Vec<u8>) {
        self.frames
            .lock()
            .unwrap()
            .push(String::from_utf8(frame).unwrap());
    }
    fn on_state(&self, state: ConnectionState) {
        self.states.lock().unwrap().push(state);
    }
}

impl Recorder {
    pub fn frames(&self) -> Vec<String> {
        self.frames.lock().unwrap().clone()
    }
    pub fn states(&self) -> Vec<ConnectionState> {
        self.states.lock().unwrap().clone()
    }
}

/// Polls until the condition holds or five seconds pass.
pub async fn until(what: &str, mut condition: impl FnMut() -> bool) {
    for _ in 0..100 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}
