#![allow(dead_code)]

use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicU64, Ordering::SeqCst},
    },
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ed25519_dalek::{Signer, SigningKey};
use morndo_relay::{Agent, Envelope, Hooks, Relay, Settings};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const AM: i64 = 1_798_785_600; // 2027-01-01 07:40 in Berlin

pub fn signer(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

pub fn signed(document: impl Into<String>, seed: u8) -> Envelope {
    let document = document.into();
    Envelope {
        signature: B64.encode(signer(seed).sign(document.as_bytes()).to_bytes()),
        document,
    }
}

pub fn nonce(n: u8) -> String {
    B64.encode([n; 16])
}

pub fn start(n: i64, now: i64) -> Envelope {
    signed(
        format!(
            "relay-start/1\nstop={n}\nissued={now}\nuntil={}\nnonce={}\n",
            now + 60,
            nonce(1)
        ),
        2,
    )
}

pub fn lease(n: i64, seen: i64, now: i64, duration: i64) -> Envelope {
    lease_with_mark(
        n,
        seen,
        &nonce(if seen == 0 { 0 } else { 253 }),
        now,
        duration,
    )
}

pub fn lease_with_mark(n: i64, seen: i64, mark: &str, now: i64, duration: i64) -> Envelope {
    signed(
        format!(
            "relay-lease/1\nstop={n}\nseen={seen}\nmark={mark}\nrecall=0\ngap=none\nissued={now}\nuntil={}\n",
            now + duration
        ),
        1,
    )
}

pub fn lease_from_row(n: i64, row: &Value, now: i64, duration: i64) -> Envelope {
    lease_with_mark(
        n,
        row["row"].as_i64().unwrap(),
        row["mark"].as_str().unwrap(),
        now,
        duration,
    )
}

pub fn latest(page: &Value) -> &Value {
    page["rows"].as_array().unwrap().last().unwrap()
}

pub fn stop(n: i64, now: i64) -> Envelope {
    signed(format!("relay-stop/1\nstop={n}\nissued={now}\n"), 2)
}

pub fn read(after: i64, now: i64) -> Envelope {
    signed(
        format!(
            "relay-read/1\nafter={after}\nissued={now}\nnonce={}\n",
            nonce(2)
        ),
        1,
    )
}

pub fn report() -> Value {
    json!({"summary":"A pebble rolls.", "posts":[{"url":"https://example.test/a","words":"Blue."}]})
}

pub fn question() -> Value {
    json!({"class":"free","post":1,"text":"Is it blue?"})
}

pub fn hash(bytes: impl AsRef<[u8]>) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn approval(now: i64, stop: i64, n: u8) -> Envelope {
    approval_with_recall(now, stop, 1, n)
}

pub fn approval_with_recall(now: i64, stop: i64, recall: i64, n: u8) -> Envelope {
    let report = hash(br#"{"summary":"A pebble rolls.","posts":[{"url":"https://example.test/a","words":"Blue."}]}"#);
    let text = "Is it blue?";
    signed(
        format!(
            "relay-approve/1\naction=send-question\nto=grok\ntalk=2027-01-01/am\nreport={report}\npost=1\nclass=free\ntable=0\nitem=0\ntext={}\ntext_sha256={}\nstop={stop}\nrecall={recall}\nissued={now}\nuntil={}\nnonce={}\n",
            B64.encode(text),
            hash(text),
            now + 60,
            nonce(n),
        ),
        1,
    )
}

pub fn settings() -> Settings {
    Settings::default()
}

pub fn relay(
    path: &Path,
    settings: Settings,
    time: &Arc<AtomicI64>,
    hook: impl Fn(&str) + Send + Sync + 'static,
) -> Relay {
    relay_with_seed(path, settings, time, 0, hook)
}

pub fn relay_with_seed(
    path: &Path,
    settings: Settings,
    time: &Arc<AtomicI64>,
    seed: u64,
    hook: impl Fn(&str) + Send + Sync + 'static,
) -> Relay {
    Relay::open(
        path,
        settings,
        signer(1).verifying_key(),
        signer(2).verifying_key(),
        fixture_hooks(time, seed, hook),
    )
    .expect("open fixture storage")
}

// Attach to a live fixture's storage for a transaction test, like a local command.
pub fn relay_local(
    path: &Path,
    settings: Settings,
    time: &Arc<AtomicI64>,
    seed: u64,
    hook: impl Fn(&str) + Send + Sync + 'static,
) -> Relay {
    Relay::open_local(
        path,
        settings,
        signer(1).verifying_key(),
        signer(2).verifying_key(),
        fixture_hooks(time, seed, hook),
    )
    .expect("attach to fixture storage")
}

fn fixture_hooks(
    time: &Arc<AtomicI64>,
    seed: u64,
    hook: impl Fn(&str) + Send + Sync + 'static,
) -> Hooks {
    let time = time.clone();
    let sequence = AtomicU64::new(seed);
    Hooks::new(
        move || time.load(SeqCst),
        move |bytes| {
            let value = sequence.fetch_add(1, SeqCst).to_le_bytes();
            for (i, byte) in bytes.iter_mut().enumerate() {
                *byte = value[i % value.len()];
            }
            Ok(())
        },
        hook,
    )
}

pub struct Talk {
    pub dir: tempfile::TempDir,
    pub time: Arc<AtomicI64>,
    pub relay: Relay,
    pub grok: String,
    pub asker: String,
}

impl Talk {
    pub fn new() -> Self {
        Self::with(settings(), true)
    }

    pub fn with(settings: Settings, open: bool) -> Self {
        Self::with_hook(settings, open, |_| {})
    }

    pub fn with_hook(
        settings: Settings,
        open: bool,
        hook: impl Fn(&str) + Send + Sync + 'static,
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let time = Arc::new(AtomicI64::new(AM));
        let relay = relay(&dir.path().join("relay"), settings, &time, hook);
        let grok = relay.rotate(Agent::Grok).expect("issue Grok key");
        let asker = relay.rotate(Agent::Asker).expect("issue asker key");
        if open {
            relay.start(&start(1, AM), true).expect("start locally");
            let copy = relay.read(&read(0, AM)).unwrap();
            relay
                .lease(&lease_from_row(1, latest(&copy), AM, 120))
                .expect("grant lease");
        }
        Self {
            dir,
            time,
            relay,
            grok,
            asker,
        }
    }

    pub fn send_report(&self) -> Value {
        self.relay
            .send(&self.grok, "report", report(), None)
            .expect("report accepted")
    }

    pub fn send_question(&self) -> Value {
        self.relay
            .send(
                &self.asker,
                "question",
                question(),
                Some(&approval_with_recall(
                    self.now(),
                    1,
                    self.rows()["recall"].as_i64().unwrap(),
                    3,
                )),
            )
            .expect("question accepted")
    }

    pub fn now(&self) -> i64 {
        self.time.load(SeqCst)
    }

    pub fn advance(&self, seconds: i64) {
        let now = self.time.fetch_add(seconds, SeqCst) + seconds;
        self.relay
            .lease(&lease_from_row(1, latest(&self.rows()), now, 120))
            .expect("renew lease");
    }

    pub fn rows(&self) -> Value {
        self.relay.read(&read(0, self.now())).unwrap()
    }
}

pub fn fill_audit(path: &Path) -> i64 {
    let db = rusqlite::Connection::open(path.join("relay.sqlite3")).unwrap();
    db.execute_batch("PRAGMA max_page_count=32;").unwrap();
    for size in [3500, 100, 1] {
        while db
            .execute(
                "INSERT INTO audit(time,data,mark) VALUES(?1,printf('%0*d',?2,0),?3)",
                rusqlite::params![AM, size, nonce(50)],
            )
            .is_ok()
        {}
    }
    let pages: i64 = db
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .unwrap();
    assert_eq!(pages, 32);
    assert_eq!(
        db.pragma_query_value(None, "freelist_count", |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
    db.query_row("SELECT max(row) FROM audit", [], |row| row.get(0))
        .unwrap()
}

pub fn remove_audit_fill(path: &Path, after: i64, last: i64) {
    let db = rusqlite::Connection::open(path.join("relay.sqlite3")).unwrap();
    db.execute(
        "DELETE FROM audit WHERE row>?1 AND row<=?2",
        rusqlite::params![after, last],
    )
    .unwrap();
}
