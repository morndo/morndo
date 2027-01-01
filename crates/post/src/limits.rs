//! Limits shared by the wire, keeper and home.

use std::time::Duration;

// Count retention and rolling delivery quotas in whole seconds.
pub const DAY: u64 = 86_400;
pub const RETENTION: u64 = 30 * DAY;
pub const LETTERS_PER_DAY: usize = 20;
// Text limits leave room for headers and padding inside the sealed size.
pub const MAX_TEXT: usize = 8 * 1024;
pub const MAX_ABOUT: usize = 200;
pub const MAX_ADDRESS: usize = 64;
pub const HEX_ID: usize = 16;
pub const PAD_STEP: usize = 1024;
// Allow six JSON bytes per text byte, plus padding, Olm and base64 overhead.
pub const MAX_SEALED: usize = 72 * 1024;
// A POST carries one envelope or a small batch of signed keys or acknowledgments.
pub const MAX_REQUEST: usize = 80 * 1024;
// Eight rows and 384 KiB keep one page under four seconds at 1 Mbit/s.
pub const PAGE_ROWS: usize = 8;
pub const PAGE_BYTES: usize = 384 * 1024;
// The client's response ceiling includes the page wrapper.
pub const MAX_REPLY: usize = PAGE_BYTES + 1024;
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(8);
pub const CALL_TIMEOUT: Duration = Duration::from_secs(3);
// Bound work under the home lock even when a mailbox ignores pagination.
pub const PAGES_PER_PASS: usize = 4;
pub const QUEUED_PER_PAIR: usize = LETTERS_PER_DAY;
pub const MAX_QUEUED: usize = MAX_ADDRESSES * QUEUED_PER_PAIR;
// Keep the keeper's authority index and total admitted workload finite.
pub const MAX_ADDRESSES: usize = 64;
// Refill one small bundle and keep replay hashes for the lifetime of an address.
pub const ONE_TIME_KEYS: usize = 20;
pub const USED_KEYS: usize = 4096;
// Allow retries while keeping keys available for other admitted partners.
pub const CLAIMS_PER_ADDRESS: usize = 8;
pub const CLAIMS_PER_PAIR: usize = 2;
// Bound daily writes, with a separate allowance for ordinary polls and lookups.
pub const WRITES_PER_DAY: usize = 512;
pub const READS_PER_DAY: usize = 500_000;
// Reserve most request slots for authenticated traffic and ordinary calls.
pub const REQUESTS: usize = 64;
pub const CONNECTIONS: usize = REQUESTS + 16;
pub const HEADER_TIMEOUT: Duration = Duration::from_secs(2);
pub const UNADMITTED: usize = 8;
pub const WAITERS: usize = 16;
pub const PER_ADDRESS: usize = 4;
pub const WAITERS_PER_ADDRESS: usize = 1;
// Unfinished bodies release their slots quickly.
pub const BODY_TIMEOUT: Duration = Duration::from_secs(2);
pub const LONGEST_POLL_MS: u64 = 30_000;
// Allow both request deadlines, the full poll, and six seconds to flush the reply.
// A full page takes under four seconds at 1 Mbit/s.
pub const CONNECTION_LIFETIME: Duration = Duration::from_millis(
    HEADER_TIMEOUT.as_millis() as u64 + BODY_TIMEOUT.as_millis() as u64 + LONGEST_POLL_MS + 6_000,
);
pub const HOME_POLL_MS: u64 = 500;
pub const STORE_CHECK: Duration = Duration::from_millis(100);
// Bound accepted overflow and warning metadata, including unknown senders as one group.
pub const HELD_PER_SENDER: usize = 20;
pub const NOTICES_PER_SENDER: usize = 16;
pub const NOTICES_PER_PASS: usize = 16;
// Keep earlier same-key sessions for in-flight mail.
pub const SESSIONS_KEPT: usize = 4;
