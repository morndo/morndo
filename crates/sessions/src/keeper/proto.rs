//! The frames between the daemon and a keeper, over the keeper's Unix socket.
//!
//! A frame is `[type u8][length u32 LE][payload]`. Hot paths (records, input) are binary; the rest is JSON.
//!
//! # Frozen core
//!
//! Three things are read and written the same by every keeper and every daemon, of every protocol version:
//! the frame header above, the Hello frame (type byte 1; JSON `version`, `spawned`, `pid`) and the Stop frame
//! (type byte 7; one byte `force`, then `term_after_ms` and `kill_after_ms` as little-endian `u64`s). A daemon
//! that cannot adopt a keeper still sends it this Stop and nothing else. A change to any of the three needs a
//! new socket path. It is never made by raising the major version.

use std::collections::BTreeMap;
use std::fmt;
use std::io;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::log::Record;

const MAX_FRAME: usize = 256 * 1024 * 1024;

/// What the keeper runs the child on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpawnKind {
    /// Pipes for stdin, stdout and stderr.
    Pipe,
    /// A pseudo-terminal.
    Pty,
}

/// Removes keys from JSON lines before they are logged: in the object found by following `path` from the
/// root, the listed `keys` are dropped. Lines that are not JSON, or lack the path, are kept as they are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScrubRule {
    /// Object keys leading to the object to clean.
    pub path: Vec<String>,
    /// The keys to remove from it.
    pub keys: Vec<String>,
}

/// How to start the child.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnSpec {
    /// Pipes or a terminal.
    pub kind: SpawnKind,
    /// The program and its arguments.
    pub argv: Vec<String>,
    /// The working directory.
    pub cwd: String,
    /// Variables added to the keeper's own environment. Values are secret: they are only ever held in
    /// memory, and `Debug` does not print them.
    pub env: BTreeMap<String, String>,
    /// Terminal width.
    pub cols: u16,
    /// Terminal height.
    pub rows: u16,
    /// Whether output records hold whole lines only (pipes).
    pub line_framing: bool,
    /// Keys to drop from JSON output lines before they are logged.
    pub scrub: Vec<ScrubRule>,
}

impl fmt::Debug for SpawnSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SpawnSpec")
            .field("kind", &self.kind)
            .field("argv", &self.argv.len())
            .field("cwd", &self.cwd)
            .field("env", &self.env.keys().collect::<Vec<_>>())
            .field("cols", &self.cols)
            .field("rows", &self.rows)
            .field("line_framing", &self.line_framing)
            .finish()
    }
}

/// A frame from the daemon to the keeper.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToKeeper {
    /// Start the child; only the first one counts.
    Spawn(SpawnSpec),
    /// Stream records from this offset on, then new ones as they are logged.
    Subscribe {
        /// The offset of the first record wanted.
        from: u64,
    },
    /// Write to the child's stdin (pipes) or the terminal (terminals).
    Write {
        /// A note logged with the write.
        tag: Vec<u8>,
        /// The bytes.
        data: Vec<u8>,
    },
    /// Close the child's stdin.
    CloseStdin {
        /// A note logged with it.
        tag: Vec<u8>,
    },
    /// Resize the terminal.
    Resize {
        /// Width in columns.
        cols: u16,
        /// Height in rows.
        rows: u16,
    },
    /// Send a signal to the child's process group.
    Signal {
        /// The signal number.
        signal: i32,
    },
    /// Ask where the log ends. The keeper answers [`FromKeeper::End`] once every other connection has been read to
    /// its end (a daemon that died has sent all it is going to send), so the offset covers everything such a
    /// daemon wrote. A daemon that reconnects reads up to it before it takes any answer.
    End,
    /// Stop the child: with `force` kill it at once; otherwise ask it to finish (close stdin, or hang up
    /// the terminal), then send SIGTERM after `term_after_ms` and SIGKILL `kill_after_ms` after that.
    Stop {
        /// Kill at once.
        force: bool,
        /// Milliseconds until SIGTERM.
        term_after_ms: u64,
        /// Milliseconds from SIGTERM until SIGKILL.
        kill_after_ms: u64,
    },
}

/// The keeper protocol's version, said in every keeper's hello. A daemon adopts keepers of its own major version; one of
/// another (an older Version's, after an update that changed the protocol) is incompatible: the daemon sends the frozen
/// Stop and does not drive that keeper. Raise the major when a frame other than the frozen core changes in a way an
/// older side cannot read. The frozen core itself never changes with the major; it would need a new socket path.
pub const KEEPER_PROTOCOL: &str = "1";

/// Whether a keeper that said `version` in its hello can be adopted: the same major version.
pub fn compatible(version: &str) -> bool {
    version.split('.').next() == KEEPER_PROTOCOL.split('.').next()
}

/// A frame from the keeper to the daemon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FromKeeper {
    /// The first frame of every connection.
    Hello {
        /// The keeper's protocol version.
        version: String,
        /// Whether the child was started.
        spawned: bool,
        /// The child's process id, once started.
        pid: Option<u32>,
    },
    /// A record, with its offset in the log.
    Record {
        /// Where the record starts.
        offset: u64,
        /// The record.
        record: Record,
    },
    /// The answer to [`ToKeeper::End`]: the offset after the last record logged.
    End {
        /// The offset.
        offset: u64,
    },
    /// The child could not be started.
    SpawnFailed {
        /// Why.
        message: String,
    },
}

#[derive(Serialize, Deserialize)]
struct Hello {
    version: String,
    spawned: bool,
    pid: Option<u32>,
}

fn bad(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_owned())
}

async fn write_raw<W: AsyncWrite + Unpin>(
    writer: &mut W,
    kind: u8,
    payload: &[u8],
) -> io::Result<()> {
    let mut frame = Vec::with_capacity(5 + payload.len());
    frame.push(kind);
    frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    frame.extend_from_slice(payload);
    writer.write_all(&frame).await?;
    writer.flush().await
}

async fn read_raw<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut kind = [0u8; 1];
    if reader.read(&mut kind).await? == 0 {
        return Ok(None);
    }
    let mut len = [0u8; 4];
    reader.read_exact(&mut len).await?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(bad("frame too large"));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    Ok(Some((kind[0], payload)))
}

fn tagged(tag: &[u8], data: &[u8]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(4 + tag.len() + data.len());
    payload.extend_from_slice(&(tag.len() as u32).to_le_bytes());
    payload.extend_from_slice(tag);
    payload.extend_from_slice(data);
    payload
}

fn untag(payload: &[u8]) -> io::Result<(Vec<u8>, Vec<u8>)> {
    let len = u32::from_le_bytes(
        word(payload, 0, 4)?
            .try_into()
            .map_err(|_| bad("short frame"))?,
    ) as usize;
    let tag = payload.get(4..4 + len).ok_or_else(|| bad("short frame"))?;
    Ok((tag.to_vec(), payload[4 + len..].to_vec()))
}

fn word(payload: &[u8], at: usize, width: usize) -> io::Result<&[u8]> {
    payload
        .get(at..at + width)
        .ok_or_else(|| bad("short frame"))
}

impl ToKeeper {
    /// Writes the frame.
    pub async fn write_to<W: AsyncWrite + Unpin>(&self, writer: &mut W) -> io::Result<()> {
        match self {
            ToKeeper::Spawn(spec) => {
                write_raw(
                    writer,
                    1,
                    &serde_json::to_vec(spec).map_err(io::Error::other)?,
                )
                .await
            }
            ToKeeper::Subscribe { from } => write_raw(writer, 2, &from.to_le_bytes()).await,
            ToKeeper::Write { tag, data } => write_raw(writer, 3, &tagged(tag, data)).await,
            ToKeeper::CloseStdin { tag } => write_raw(writer, 4, &tagged(tag, &[])).await,
            ToKeeper::Resize { cols, rows } => {
                let mut payload = cols.to_le_bytes().to_vec();
                payload.extend_from_slice(&rows.to_le_bytes());
                write_raw(writer, 5, &payload).await
            }
            ToKeeper::Signal { signal } => write_raw(writer, 6, &signal.to_le_bytes()).await,
            ToKeeper::End => write_raw(writer, 8, &[]).await,
            ToKeeper::Stop {
                force,
                term_after_ms,
                kill_after_ms,
            } => {
                let mut payload = vec![u8::from(*force)];
                payload.extend_from_slice(&term_after_ms.to_le_bytes());
                payload.extend_from_slice(&kill_after_ms.to_le_bytes());
                write_raw(writer, 7, &payload).await
            }
        }
    }

    /// Reads a frame; `None` at a clean end of the stream.
    pub async fn read_from<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<ToKeeper>> {
        let Some((kind, payload)) = read_raw(reader).await? else {
            return Ok(None);
        };
        Ok(Some(match kind {
            1 => ToKeeper::Spawn(
                serde_json::from_slice(&payload).map_err(|_| bad("bad spawn spec"))?,
            ),
            2 => ToKeeper::Subscribe {
                from: u64::from_le_bytes(
                    word(&payload, 0, 8)?.try_into().map_err(|_| bad("short"))?,
                ),
            },
            3 => {
                let (tag, data) = untag(&payload)?;
                ToKeeper::Write { tag, data }
            }
            4 => ToKeeper::CloseStdin {
                tag: untag(&payload)?.0,
            },
            5 => ToKeeper::Resize {
                cols: u16::from_le_bytes(
                    word(&payload, 0, 2)?.try_into().map_err(|_| bad("short"))?,
                ),
                rows: u16::from_le_bytes(
                    word(&payload, 2, 2)?.try_into().map_err(|_| bad("short"))?,
                ),
            },
            6 => ToKeeper::Signal {
                signal: i32::from_le_bytes(
                    word(&payload, 0, 4)?.try_into().map_err(|_| bad("short"))?,
                ),
            },
            7 => ToKeeper::Stop {
                force: *payload.first().ok_or_else(|| bad("short"))? != 0,
                term_after_ms: u64::from_le_bytes(
                    word(&payload, 1, 8)?.try_into().map_err(|_| bad("short"))?,
                ),
                kill_after_ms: u64::from_le_bytes(
                    word(&payload, 9, 8)?.try_into().map_err(|_| bad("short"))?,
                ),
            },
            8 => ToKeeper::End,
            _ => return Err(bad("unknown frame type")),
        }))
    }
}

impl FromKeeper {
    /// Writes the frame.
    pub async fn write_to<W: AsyncWrite + Unpin>(&self, writer: &mut W) -> io::Result<()> {
        match self {
            FromKeeper::Hello {
                version,
                spawned,
                pid,
            } => {
                let hello = Hello {
                    version: version.clone(),
                    spawned: *spawned,
                    pid: *pid,
                };
                write_raw(
                    writer,
                    1,
                    &serde_json::to_vec(&hello).map_err(io::Error::other)?,
                )
                .await
            }
            FromKeeper::Record { offset, record } => {
                let mut payload = offset.to_le_bytes().to_vec();
                payload.extend_from_slice(&record.encode());
                write_raw(writer, 2, &payload).await
            }
            FromKeeper::End { offset } => write_raw(writer, 4, &offset.to_le_bytes()).await,
            FromKeeper::SpawnFailed { message } => write_raw(writer, 3, message.as_bytes()).await,
        }
    }

    /// Reads a frame; `None` at a clean end of the stream.
    pub async fn read_from<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<FromKeeper>> {
        let Some((kind, payload)) = read_raw(reader).await? else {
            return Ok(None);
        };
        Ok(Some(match kind {
            1 => {
                let hello: Hello =
                    serde_json::from_slice(&payload).map_err(|_| bad("bad hello"))?;
                FromKeeper::Hello {
                    version: hello.version,
                    spawned: hello.spawned,
                    pid: hello.pid,
                }
            }
            2 => {
                let offset =
                    u64::from_le_bytes(word(&payload, 0, 8)?.try_into().map_err(|_| bad("short"))?);
                let (record, _) = Record::decode(&payload[8..]).ok_or_else(|| bad("bad record"))?;
                FromKeeper::Record { offset, record }
            }
            4 => FromKeeper::End {
                offset: u64::from_le_bytes(
                    word(&payload, 0, 8)?.try_into().map_err(|_| bad("short"))?,
                ),
            },
            3 => FromKeeper::SpawnFailed {
                message: String::from_utf8_lossy(&payload).into_owned(),
            },
            _ => return Err(bad("unknown frame type")),
        }))
    }
}
