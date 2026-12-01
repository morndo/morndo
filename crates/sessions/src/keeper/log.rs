//! The keeper's append-only log.
//!
//! A record is `[channel u8][tag length u32 LE][data length u32 LE][tag][data]`. A record's offset is the
//! file position where it starts; the offset after it is where the next one starts. A torn record at the
//! end of the file (a crash mid-write) is never read and is cut off when the log is opened for writing.

use std::fs::{File, OpenOptions};
use std::io;
use std::os::unix::fs::FileExt;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// What a record is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Channel {
    /// Output of the child: its stdout, or everything a terminal showed.
    Stdout = 1,
    /// The child's stderr.
    Stderr = 2,
    /// Bytes written to the child's stdin, with the writer's tag. Not kept for terminals.
    Stdin = 3,
    /// The child started; the data is a [`StartRecord`].
    Start = 4,
    /// The child ended; the data is an [`ExitRecord`].
    Exit = 5,
    /// A terminal was resized; the data is a [`ResizeRecord`].
    Resize = 6,
    /// The keeper failed to do something; the data is text.
    Error = 7,
    /// The child's stdin was closed.
    CloseStdin = 8,
}

impl Channel {
    fn from_u8(byte: u8) -> Option<Self> {
        Some(match byte {
            1 => Self::Stdout,
            2 => Self::Stderr,
            3 => Self::Stdin,
            4 => Self::Start,
            5 => Self::Exit,
            6 => Self::Resize,
            7 => Self::Error,
            8 => Self::CloseStdin,
            _ => return None,
        })
    }
}

/// The data of a [`Channel::Start`] record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartRecord {
    /// The child's process id.
    pub pid: u32,
    /// Terminal width, for terminals.
    pub cols: u16,
    /// Terminal height, for terminals.
    pub rows: u16,
}

/// The data of a [`Channel::Exit`] record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExitRecord {
    /// The exit code, when the child exited by itself.
    pub code: Option<i32>,
    /// The signal name, such as `SIGKILL`, when a signal ended it.
    pub signal: Option<String>,
}

/// The data of a [`Channel::Resize`] record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResizeRecord {
    /// Width in columns.
    pub cols: u16,
    /// Height in rows.
    pub rows: u16,
}

/// One entry of the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    /// What the record is about.
    pub channel: Channel,
    /// An opaque note from whoever caused the record; empty for output.
    pub tag: Vec<u8>,
    /// The payload.
    pub data: Vec<u8>,
}

const HEADER: usize = 9;

impl Record {
    /// A record.
    pub fn new(channel: Channel, tag: impl Into<Vec<u8>>, data: impl Into<Vec<u8>>) -> Self {
        Self {
            channel,
            tag: tag.into(),
            data: data.into(),
        }
    }

    /// The bytes as they are stored.
    pub fn encode(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(HEADER + self.tag.len() + self.data.len());
        bytes.push(self.channel as u8);
        bytes.extend_from_slice(&(self.tag.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&(self.data.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&self.tag);
        bytes.extend_from_slice(&self.data);
        bytes
    }

    /// Reads one record from the start of `bytes`; `None` when it is incomplete or not a record. Also
    /// returns how many bytes it used.
    pub fn decode(bytes: &[u8]) -> Option<(Record, usize)> {
        let header = bytes.get(..HEADER)?;
        let channel = Channel::from_u8(header[0])?;
        let tag_len = u32::from_le_bytes([header[1], header[2], header[3], header[4]]) as usize;
        let data_len = u32::from_le_bytes([header[5], header[6], header[7], header[8]]) as usize;
        let end = HEADER.checked_add(tag_len)?.checked_add(data_len)?;
        let body = bytes.get(HEADER..end)?;
        let (tag, data) = body.split_at(tag_len);
        Some((
            Record {
                channel,
                tag: tag.to_vec(),
                data: data.to_vec(),
            },
            end,
        ))
    }
}

/// Appends records to the log file.
#[derive(Debug)]
pub struct LogWriter {
    file: File,
    path: std::path::PathBuf,
    end: u64,
    /// A failed write could not be cut back off the file: the next append cuts it first.
    torn: bool,
}

impl LogWriter {
    /// Opens (creating) the log, cutting off a torn record at its end.
    pub fn open(path: &Path) -> io::Result<Self> {
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(path)?;
        let length = file.metadata()?.len();
        let mut reader = LogReader {
            file: file.try_clone()?,
        };
        let mut at = 0;
        while let Some((_, next)) = reader.next(at)? {
            at = next;
        }
        if at < length {
            file.set_len(at)?;
        }
        Ok(Self {
            file,
            path: path.to_owned(),
            end: at,
            torn: false,
        })
    }

    /// Appends a record with one write and returns its offset. A write that fails is cut back off the file, so it
    /// never leaves a torn record for the next one to land behind; when even that fails, the next append cuts it
    /// first and writes nothing until it has.
    pub fn append(&mut self, record: &Record) -> io::Result<u64> {
        if self.torn {
            self.file.set_len(self.end)?;
            self.torn = false;
        }
        let offset = self.end;
        let bytes = record.encode();
        if let Err(error) = crate::disk::append(&self.file, &self.path, &bytes, false) {
            self.torn = self.file.set_len(self.end).is_err();
            return Err(error);
        }
        self.end += bytes.len() as u64;
        Ok(offset)
    }

    /// The offset after the last record.
    pub fn end(&self) -> u64 {
        self.end
    }
}

/// Reads records from the log file, by offset.
#[derive(Debug)]
pub struct LogReader {
    file: File,
}

impl LogReader {
    /// Opens the log for reading.
    pub fn open(path: &Path) -> io::Result<Self> {
        Ok(Self {
            file: File::open(path)?,
        })
    }

    /// The record at `offset` and the offset after it; `None` when no whole record is there (yet).
    pub fn next(&mut self, offset: u64) -> io::Result<Option<(Record, u64)>> {
        let mut header = [0u8; HEADER];
        if read_full(&self.file, &mut header, offset)? < HEADER {
            return Ok(None);
        }
        let Some(channel) = Channel::from_u8(header[0]) else {
            return Ok(None);
        };
        let tag_len = u32::from_le_bytes([header[1], header[2], header[3], header[4]]) as usize;
        let data_len = u32::from_le_bytes([header[5], header[6], header[7], header[8]]) as usize;
        let mut body = vec![0u8; tag_len + data_len];
        if read_full(&self.file, &mut body, offset + HEADER as u64)? < body.len() {
            return Ok(None);
        }
        let data = body.split_off(tag_len);
        Ok(Some((
            Record {
                channel,
                tag: body,
                data,
            },
            offset + (HEADER + tag_len + data_len) as u64,
        )))
    }
}

fn read_full(file: &File, buf: &mut [u8], offset: u64) -> io::Result<usize> {
    let mut done = 0;
    while done < buf.len() {
        match file.read_at(&mut buf[done..], offset + done as u64) {
            Ok(0) => break,
            Ok(n) => done += n,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(done)
}
