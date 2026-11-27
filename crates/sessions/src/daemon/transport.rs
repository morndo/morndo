//! The Unix socket and the WebSocket gateway.

use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, UnixListener, UnixStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{self, StatusCode};

use super::Daemon;
use super::rpc::{Conn, submit};

/// The longest request line or frame accepted.
const MAX_LINE: usize = 16 * 1024 * 1024;

/// Accepts connections on the Unix socket.
pub async fn serve_unix(daemon: Arc<Daemon>, listener: UnixListener) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                tokio::spawn(unix_connection(daemon.clone(), stream));
            }
            Err(error) => {
                eprintln!("sessiond: accept failed: {error}");
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
    }
}

async fn unix_connection(daemon: Arc<Daemon>, stream: UnixStream) {
    let conn = daemon.new_connection();
    let (reader, mut writer) = stream.into_split();
    let out = conn.out.clone();
    let mut writer_task = tokio::spawn(async move {
        while let Some(lines) = out.pop_all().await {
            let mut buffer = String::with_capacity(lines.iter().map(|l| l.len() + 1).sum());
            for line in lines {
                buffer.push_str(&line);
                buffer.push('\n');
            }
            // a client that stopped reading blocks the write; its queue overflowing closes the
            // connection even then
            tokio::select! {
                written = writer.write_all(buffer.as_bytes()) => {
                    if written.is_err() {
                        break;
                    }
                }
                () = out.closed() => break,
            }
        }
        let _ = writer.shutdown().await;
    });
    let reading = read_lines(&daemon, &conn, reader);
    tokio::pin!(reading);
    tokio::select! {
        () = &mut reading => {}
        _ = &mut writer_task => {}
    }
    daemon.connection_closed(&conn).await;
    if !writer_task.is_finished() {
        let _ = writer_task.await;
    }
}

async fn read_lines(
    daemon: &Arc<Daemon>,
    conn: &Arc<Conn>,
    reader: tokio::net::unix::OwnedReadHalf,
) {
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = match (&mut reader)
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut line)
            .await
        {
            Ok(0) | Err(_) => return,
            Ok(n) => n,
        };
        if read > MAX_LINE {
            let response = session_api::Response::err(
                None,
                session_api::ErrorCode::InvalidRequest.with("the line is too long"),
            );
            conn.out.push(Arc::from(
                serde_json::to_string(&response).unwrap_or_default(),
            ));
            return;
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        submit(daemon, conn, text).await;
        if conn.out.is_closed() {
            return;
        }
    }
}

/// How long a gateway connection may take to complete its upgrade.
const UPGRADE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// How many gateway connections may wait for their upgrade at once; a newer one evicts the oldest.
const MAX_WAITING_UPGRADES: usize = 64;

/// How many gateway connections one address may have waiting for their upgrade.
const MAX_WAITING_PER_ADDRESS: usize = 8;

/// The gateway connections that have not completed their upgrade. Idle sockets cannot keep anyone out: an address
/// that has too many waiting loses its own oldest first, and when the whole list is full the address with the
/// most waiting loses its oldest, so a client that connects now is taken and a flood hurts only itself.
pub struct Handshakes {
    cap: usize,
    per_address: usize,
    next: std::sync::atomic::AtomicU64,
    waiting: std::sync::Mutex<
        std::collections::VecDeque<(u64, std::net::IpAddr, tokio::sync::oneshot::Sender<()>)>,
    >,
}

impl Handshakes {
    /// A list that holds at most `cap` waiting connections, and `per_address` from one address.
    pub fn new(cap: usize, per_address: usize) -> Self {
        Self {
            cap,
            per_address,
            next: std::sync::atomic::AtomicU64::new(1),
            waiting: std::sync::Mutex::new(std::collections::VecDeque::new()),
        }
    }

    /// Registers a connection from `address` that starts its upgrade; the receiver resolves if it is evicted.
    pub fn admit(&self, address: std::net::IpAddr) -> (u64, tokio::sync::oneshot::Receiver<()>) {
        let id = self.next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut waiting = self.waiting.lock().unwrap_or_else(|e| e.into_inner());
        waiting.push_back((id, address, tx));
        let from_here = |w: &std::collections::VecDeque<(
            u64,
            std::net::IpAddr,
            tokio::sync::oneshot::Sender<()>,
        )>| { w.iter().filter(|(_, a, _)| *a == address).count() };
        while from_here(&waiting) > self.per_address {
            if let Some(at) = waiting.iter().position(|(_, a, _)| *a == address) {
                if let Some((_, _, oldest)) = waiting.remove(at) {
                    let _ = oldest.send(());
                }
            }
        }
        while waiting.len() > self.cap {
            // the address with the most waiting loses its oldest
            let mut counts: std::collections::HashMap<std::net::IpAddr, usize> =
                std::collections::HashMap::new();
            for (_, a, _) in waiting.iter() {
                *counts.entry(*a).or_default() += 1;
            }
            let Some((&crowded, _)) = counts.iter().max_by_key(|(_, n)| **n) else {
                break;
            };
            if let Some(at) = waiting.iter().position(|(_, a, _)| *a == crowded) {
                if let Some((_, _, oldest)) = waiting.remove(at) {
                    let _ = oldest.send(());
                }
            }
        }
        (id, rx)
    }

    /// The connection finished (or gave up) its upgrade.
    pub fn done(&self, id: u64) {
        self.waiting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(i, _, _)| *i != id);
    }

    /// How many connections are waiting.
    pub fn len(&self) -> usize {
        self.waiting.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    /// Whether none is waiting.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Accepts connections on the WebSocket gateway.
pub async fn serve_ws(daemon: Arc<Daemon>, listener: TcpListener, token: String) {
    let token: Arc<[u8]> = Arc::from(token.into_bytes());
    let waiting = Arc::new(Handshakes::new(
        MAX_WAITING_UPGRADES,
        MAX_WAITING_PER_ADDRESS,
    ));
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                tokio::spawn(ws_connection(
                    daemon.clone(),
                    stream,
                    peer.ip(),
                    token.clone(),
                    waiting.clone(),
                ));
            }
            Err(error) => {
                eprintln!("sessiond: gateway accept failed: {error}");
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
    }
}

fn refuse(status: StatusCode, why: &str) -> ErrorResponse {
    let mut response = http::Response::new(Some(why.to_owned()));
    *response.status_mut() = status;
    response
}

fn bearer_matches(request: &Request, token: &[u8]) -> bool {
    let Some(value) = request
        .headers()
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Some((scheme, given)) = value.split_once(' ') else {
        return false;
    };
    scheme.eq_ignore_ascii_case("bearer") && bool::from(given.trim().as_bytes().ct_eq(token))
}

// the handshake callback's error type is tungstenite's, and large
#[allow(clippy::result_large_err)]
async fn ws_connection(
    daemon: Arc<Daemon>,
    stream: tokio::net::TcpStream,
    address: std::net::IpAddr,
    token: Arc<[u8]>,
    waiting: Arc<Handshakes>,
) {
    let check = |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
        if request.uri().path() != "/v1" {
            return Err(refuse(StatusCode::NOT_FOUND, "not found"));
        }
        if !bearer_matches(request, &token) {
            return Err(refuse(StatusCode::UNAUTHORIZED, "unauthorized"));
        }
        Ok(response)
    };
    let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(MAX_LINE))
        .max_frame_size(Some(MAX_LINE));
    let (waiting_id, evicted) = waiting.admit(address);
    let upgraded = tokio::select! {
        socket = tokio_tungstenite::accept_hdr_async_with_config(stream, check, Some(config)) => socket.ok(),
        _ = evicted => None,
        () = tokio::time::sleep(UPGRADE_TIMEOUT) => None,
    };
    waiting.done(waiting_id);
    let Some(socket) = upgraded else {
        return;
    };
    let conn = daemon.new_connection();
    let (mut sink, mut source) = socket.split();
    let (pongs_tx, mut pongs_rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
    let out = conn.out.clone();
    let mut writer_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                () = out.closed() => break,
                lines = out.pop_all() => {
                    let Some(lines) = lines else { break };
                    let sent = async {
                        for line in lines {
                            sink.feed(Message::text(line.to_string())).await?;
                        }
                        sink.flush().await
                    };
                    tokio::select! {
                        result = sent => {
                            if result.is_err() {
                                return;
                            }
                        }
                        () = out.closed() => break,
                    }
                }
                pong = pongs_rx.recv() => {
                    let Some(pong) = pong else { break };
                    if sink.send(pong).await.is_err() {
                        return;
                    }
                }
            }
        }
        let _ = sink.close().await;
    });
    loop {
        let message = tokio::select! {
            message = source.next() => message,
            _ = &mut writer_task => break,
        };
        let Some(Ok(message)) = message else { break };
        match message {
            Message::Text(text) => {
                let text = text.as_str().trim();
                if !text.is_empty() {
                    submit(&daemon, &conn, text).await;
                }
            }
            Message::Ping(data) => {
                let _ = pongs_tx.send(Message::Pong(data));
            }
            Message::Close(_) => break,
            Message::Binary(_) => {
                let response = session_api::Response::err(
                    None,
                    session_api::ErrorCode::InvalidRequest.with("messages are JSON text frames"),
                );
                conn.out.push(Arc::from(
                    serde_json::to_string(&response).unwrap_or_default(),
                ));
            }
            _ => {}
        }
        if conn.out.is_closed() {
            break;
        }
    }
    daemon.connection_closed(&conn).await;
    drop(pongs_tx);
    if !writer_task.is_finished() {
        let _ = writer_task.await;
    }
}

#[allow(dead_code)]
fn _conn(_: &Conn) {}
