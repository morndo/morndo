//! The Unix socket and the WebSocket gateway.

use std::os::fd::AsRawFd;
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

/// A connection is accepted only from the daemon's own user.
pub(crate) fn peer_allowed(peer: u32, ours: u32) -> bool {
    peer == ours
}

fn peer_uid(stream: &UnixStream) -> std::io::Result<u32> {
    #[cfg(target_os = "linux")]
    {
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: cred is a ucred we own, and len is its size. getsockopt writes the peer's credentials.
        let rc = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                &mut cred as *mut libc::ucred as *mut libc::c_void,
                &mut len,
            )
        };
        if rc != 0 {
            return Err(std::io::Error::last_os_error());
        }
        return Ok(cred.uid);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut uid: libc::uid_t = 0;
        let mut gid: libc::gid_t = 0;
        // SAFETY: uid and gid are locals. getpeereid writes the peer's credentials into them.
        let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) };
        if rc != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(uid)
    }
}

/// Accepts connections on the Unix socket. A connection from anyone but this user is dropped.
pub async fn serve_unix(daemon: Arc<Daemon>, listener: UnixListener) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let ours = rustix::process::geteuid().as_raw();
                match peer_uid(&stream) {
                    Ok(uid) if peer_allowed(uid, ours) => {
                        tokio::spawn(unix_connection(daemon.clone(), stream));
                    }
                    _ => {
                        crate::log!("sessiond: refused a connection that is not this user's");
                    }
                }
            }
            Err(error) => {
                crate::log!("sessiond: accept failed: {error}");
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
    let reader_done = tokio::select! {
        () = &mut reading => true,
        _ = &mut writer_task => false,
    };
    if reader_done {
        // the client is done sending (or half-closed): what it asked is still answered
        conn.wait_idle(REPLY_WAIT).await;
    }
    daemon.connection_closed(&conn).await;
    drain_writer(&conn, writer_task).await;
}

/// How long a connection whose client is done sending waits for its requests to be answered.
const REPLY_WAIT: std::time::Duration = std::time::Duration::from_secs(35);

/// Waits for the writer to hand over what was queued; a client that stopped reading is cut loose after a while.
async fn drain_writer(conn: &Conn, mut writer_task: tokio::task::JoinHandle<()>) {
    if writer_task.is_finished() {
        return;
    }
    if tokio::time::timeout(std::time::Duration::from_secs(30), &mut writer_task)
        .await
        .is_err()
    {
        conn.out.close();
        writer_task.abort();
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
            // let the client read the error: what it is still sending is discarded for a moment, because closing a
            // socket with unread data resets the connection and would take the error with it
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(3),
                tokio::io::copy(&mut reader, &mut tokio::io::sink()),
            )
            .await;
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
            if let Some(at) = waiting.iter().position(|(_, a, _)| *a == address)
                && let Some((_, _, oldest)) = waiting.remove(at)
            {
                let _ = oldest.send(());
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
            if let Some(at) = waiting.iter().position(|(_, a, _)| *a == crowded)
                && let Some((_, _, oldest)) = waiting.remove(at)
            {
                let _ = oldest.send(());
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

/// How many failed handshakes an address may make before it is slowed.
const FREE_FAILURES: u32 = 3;
/// How long a failure is remembered.
const FAILURE_MEMORY: std::time::Duration = std::time::Duration::from_secs(60);
/// How many addresses are tracked at once.
const MAX_TRACKED: usize = 2048;

/// Failed gateway handshakes per address. An address that keeps failing is made to wait before its next connection
/// is taken (100 ms doubling to 5 s), so a bearer token cannot be guessed online at speed; a success forgives.
pub struct AuthFailures {
    seen: std::sync::Mutex<std::collections::HashMap<std::net::IpAddr, (u32, std::time::Instant)>>,
}

impl Default for AuthFailures {
    fn default() -> Self {
        Self::new()
    }
}

impl AuthFailures {
    /// An empty record.
    pub fn new() -> Self {
        Self {
            seen: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }

    /// How long to hold a new connection from `address` before taking it.
    pub fn penalty(&self, address: std::net::IpAddr) -> std::time::Duration {
        let seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        match seen.get(&address) {
            Some((count, at)) if *count > FREE_FAILURES && at.elapsed() < FAILURE_MEMORY => {
                let steps = (*count - FREE_FAILURES - 1).min(6);
                std::time::Duration::from_millis(100u64 << steps)
                    .min(std::time::Duration::from_secs(5))
            }
            _ => std::time::Duration::ZERO,
        }
    }

    /// A handshake from `address` failed.
    pub fn failed(&self, address: std::net::IpAddr) {
        let mut seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        if seen.len() >= MAX_TRACKED && !seen.contains_key(&address) {
            seen.retain(|_, (_, at)| at.elapsed() < FAILURE_MEMORY);
            if seen.len() >= MAX_TRACKED {
                seen.clear();
            }
        }
        let entry = seen
            .entry(address)
            .or_insert((0, std::time::Instant::now()));
        if entry.1.elapsed() >= FAILURE_MEMORY {
            entry.0 = 0;
        }
        entry.0 += 1;
        entry.1 = std::time::Instant::now();
    }

    /// A handshake from `address` succeeded.
    pub fn succeeded(&self, address: std::net::IpAddr) {
        self.seen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&address);
    }

    /// How many addresses are tracked.
    pub fn tracked(&self) -> usize {
        self.seen.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

/// Accepts connections on the WebSocket gateway.
pub async fn serve_ws(daemon: Arc<Daemon>, listener: TcpListener, token: String) {
    let token: Arc<[u8]> = Arc::from(token.into_bytes());
    let failures = Arc::new(AuthFailures::new());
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
                    failures.clone(),
                ));
            }
            Err(error) => {
                crate::log!("sessiond: gateway accept failed: {error}");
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
    failures: Arc<AuthFailures>,
) {
    let delay = failures.penalty(address);
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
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
        socket = tokio_tungstenite::accept_hdr_async_with_config(stream, check, Some(config)) => {
            match socket {
                Ok(socket) => {
                    failures.succeeded(address);
                    Some(socket)
                }
                Err(_) => {
                    failures.failed(address);
                    None
                }
            }
        }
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
    let mut writer_gone = false;
    loop {
        let message = tokio::select! {
            message = source.next() => message,
            _ = &mut writer_task => {
                writer_gone = true;
                break;
            }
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
    if !writer_gone {
        conn.wait_idle(REPLY_WAIT).await;
    }
    daemon.connection_closed(&conn).await;
    drop(pongs_tx);
    drain_writer(&conn, writer_task).await;
}

#[allow(dead_code)]
fn _conn(_: &Conn) {}

#[cfg(test)]
mod tests {
    use super::peer_allowed;

    #[test]
    fn only_the_daemons_own_user_is_accepted() {
        assert!(peer_allowed(4, 4));
        assert!(!peer_allowed(4, 5));
    }
}
