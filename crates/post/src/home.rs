//! A home's keys and letters, held by one process at a time.
//!
//! The pickle key lies beside the state. Filesystem permissions protect both.

use std::collections::{BTreeMap, VecDeque};
use std::fs::File;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use vodozemac::olm::{Account, AccountPickle, Session, SessionPickle};

use crate::clock;
use crate::fail::{Fail, Result};
use crate::fsutil;
use crate::limits::{DAY, MAX_ADDRESSES, NOTICES_PER_SENDER, RETENTION};
use crate::wire::Envelope;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Peer {
    pub curve: String,
    pub ed: String,
    /// The current sending session first, followed by saved sessions.
    pub sessions: Vec<String>,
    #[serde(default)]
    pub receive_only: bool,
    #[serde(default)]
    pub unanswered: Option<u64>,
    pub sent: u64,
    pub received: u64,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Shown {
    New,
    /// Being printed. A later process cannot know if stdout was delivered.
    Opening,
    Read,
    Held,
    Draft,
    Sent,
    Discarded,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Incoming,
    Outgoing,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Content {
    pub to: String,
    pub about: String,
    pub reply_to: Option<String>,
    pub text: String,
}

impl Content {
    pub fn digest(&self, line: &str) -> String {
        // A JSON array binds field boundaries, with null for an absent reply.
        let bytes = serde_json::to_vec(&(line, &self.about, &self.reply_to, &self.text))
            .expect("strings serialize to JSON");
        crate::seal::hex(&Sha256::digest(bytes))
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Letter {
    pub id: String,
    pub from: String,
    pub time: u64,
    pub direction: Direction,
    #[serde(flatten)]
    pub content: Content,
    pub state: Shown,
    pub interrupted: bool,
    pub digest: Option<String>,
    #[serde(default)]
    pub line: Option<String>,
    #[serde(default)]
    pub thread: Option<String>,
    #[serde(default)]
    pub owner_approved: bool,
}

#[derive(Serialize, Deserialize)]
pub struct Notice {
    pub time: u64,
    pub message: String,
    pub reported: bool,
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub missing: u64,
}

#[derive(Serialize, Deserialize)]
pub struct State {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub joining: Option<String>,
    pub token: String,
    #[serde(default)]
    pub mailbox: String,
    pub registered: bool,
    pub account: String,
    #[serde(default)]
    pub owner_key: Option<String>,
    #[serde(default)]
    pub owner_keys: BTreeMap<String, String>,
    /// An independent replay ledger, retained through the last valid second.
    #[serde(default)]
    pub spent_approvals: BTreeMap<String, u64>,
    #[serde(default)]
    pub refused: BTreeMap<String, u64>,
    #[serde(default)]
    signed_letters: bool,
    pub allowed: BTreeMap<String, String>,
    pub peers: BTreeMap<String, Peer>,
    // Sealed and saved, waiting for the mailbox's receipt.
    pub outbox: Vec<Envelope>,
    pub letters: Vec<Letter>,
    pub rates: BTreeMap<String, VecDeque<u64>>,
    /// The oldest deferred envelope per sender, including receipts awaiting acknowledgment.
    #[serde(default)]
    pub pending: BTreeMap<String, Envelope>,
    /// First successful approval check for the envelope awaiting its receipt.
    #[serde(default)]
    pub pending_verified: BTreeMap<String, u64>,
    pub threads: BTreeMap<String, String>,
    pub notices: Vec<Notice>,
    pub now: u64,
    #[serde(default)]
    pub fetch_after: u64,
}

impl State {
    pub fn new(name: &str, account: String) -> State {
        State {
            name: name.into(),
            url: String::new(),
            joining: None,
            token: String::new(),
            mailbox: String::new(),
            registered: false,
            account,
            owner_key: None,
            owner_keys: BTreeMap::new(),
            spent_approvals: BTreeMap::new(),
            refused: BTreeMap::new(),
            signed_letters: true,
            allowed: BTreeMap::new(),
            peers: BTreeMap::new(),
            outbox: Vec::new(),
            letters: Vec::new(),
            rates: BTreeMap::new(),
            pending: BTreeMap::new(),
            pending_verified: BTreeMap::new(),
            threads: BTreeMap::new(),
            notices: Vec::new(),
            now: clock::now(),
            fetch_after: 0,
        }
    }

    pub fn prune(&mut self) -> bool {
        let before = (
            self.letters.len(),
            self.pending.len(),
            self.notices.len(),
            self.threads.len(),
            self.outbox.len(),
            self.spent_approvals.len(),
        );
        let keep = |time: u64| time.saturating_add(RETENTION) > self.now;
        self.letters.retain(|letter| keep(letter.time));
        self.spent_approvals.retain(|_, until| *until >= self.now);
        self.pending.retain(|_, envelope| {
            let retained = keep(envelope.time);
            if !retained {
                self.fetch_after = self.fetch_after.min(envelope.n.saturating_sub(1));
            }
            retained
        });
        self.pending_verified
            .retain(|sender, _| self.pending.contains_key(sender));
        self.notices.retain(|notice| keep(notice.time));
        self.threads
            .retain(|id, _| self.letters.iter().any(|letter| &letter.id == id));
        self.outbox.retain(|e| {
            self.letters
                .iter()
                .any(|l| l.from == e.from && l.id == e.id)
        });
        let mut rates_changed = false;
        self.rates.retain(|_, times| {
            let before = times.len();
            times.retain(|time| time.saturating_add(DAY) > self.now);
            rates_changed |= times.len() != before || times.is_empty();
            !times.is_empty()
        });
        rates_changed
            || before
                != (
                    self.letters.len(),
                    self.pending.len(),
                    self.notices.len(),
                    self.threads.len(),
                    self.outbox.len(),
                    self.spent_approvals.len(),
                )
    }

    pub fn drop_legacy_mail(&mut self) -> bool {
        if self.signed_letters {
            return false;
        }
        self.signed_letters = true;
        self.letters
            .retain(|letter| letter.direction == Direction::Outgoing || letter.owner_approved);
        self.outbox.retain(|envelope| {
            self.letters.iter().any(|letter| {
                letter.direction == Direction::Outgoing
                    && letter.owner_approved
                    && letter.from == envelope.from
                    && letter.id == envelope.id
            })
        });
        for letter in &mut self.letters {
            if letter.direction == Direction::Outgoing
                && letter.state == Shown::Held
                && !letter.owner_approved
            {
                letter.state = Shown::Discarded;
            }
        }
        true
    }

    pub fn note(&mut self, sender: &str, message: impl Into<String>) -> bool {
        let sender = if self.allowed.contains_key(sender) {
            sender
        } else {
            ""
        };
        let ordinary = || self.notices.iter().filter(|n| n.missing == 0);
        if ordinary().count() >= (MAX_ADDRESSES + 1) * NOTICES_PER_SENDER
            || ordinary().filter(|n| n.sender == sender).count() >= NOTICES_PER_SENDER
        {
            return false;
        }
        self.notices.push(Notice {
            time: self.now,
            message: message.into(),
            reported: false,
            sender: sender.into(),
            missing: 0,
        });
        true
    }

    pub fn note_missing(&mut self, sender: &str, count: u64) {
        let existing = self
            .notices
            .iter_mut()
            .find(|notice| notice.sender == sender && notice.missing > 0);
        let missing = count.saturating_add(
            existing
                .as_ref()
                .filter(|notice| !notice.reported)
                .map_or(0, |notice| notice.missing),
        );
        let notice = Notice {
            time: self.now,
            message: format!("{missing} letter(s) from {sender} are missing"),
            reported: false,
            sender: sender.into(),
            missing,
        };
        if let Some(existing) = existing {
            *existing = notice;
        } else {
            self.notices.push(notice);
        }
    }

    pub fn promote(&mut self) -> bool {
        let mut changed = false;
        for letter in &mut self.letters {
            if letter.direction == Direction::Incoming
                && letter.state == Shown::Held
                && self.allowed.contains_key(&letter.from)
                && clock::admit(self.rates.entry(letter.from.clone()).or_default(), self.now)
                    .is_ok()
            {
                letter.state = Shown::New;
                changed = true;
            }
        }
        changed
    }

    pub fn line(&self, name: &str) -> Option<String> {
        self.allowed.get(name).map(|code| format!("{name}#{code}"))
    }

    pub fn find_letter(&self, reference: &str, accept: impl Fn(&Letter) -> bool) -> Result<usize> {
        if !crate::wire::valid_ref(reference) {
            return Err(Fail::input("use ID or SENDER/ID"));
        }
        let (sender, id) = reference
            .split_once('/')
            .map_or((None, reference), |(sender, id)| (Some(sender), id));
        let mut matches = self.letters.iter().enumerate().filter(|(_, l)| {
            accept(l) && l.id == id && sender.is_none_or(|sender| l.from == sender)
        });
        let (at, _) = matches
            .next()
            .ok_or_else(|| Fail::missing("no letter with that reference"))?;
        if matches.next().is_some() {
            return Err(Fail::input(
                "that id has more than one sender; use SENDER/ID",
            ));
        }
        Ok(at)
    }

    pub fn reply_thread(&self, id: &str, line: &str) -> Result<String> {
        let l = &self.letters[self.find_letter(id, |_| true)?];
        if l.line.as_deref() != Some(line) {
            return Err(Fail::missing("no letter with that reply id for this line"));
        }
        l.thread
            .clone()
            .or_else(|| {
                (self.letters.iter().filter(|other| other.id == l.id).count() == 1)
                    .then(|| self.threads.get(&l.id).cloned())
                    .flatten()
            })
            .ok_or_else(|| Fail::missing("no saved thread for that letter"))
    }

    pub fn joined(&self) -> Result<()> {
        if self.registered {
            Ok(())
        } else {
            Err(Fail::missing("join a mailbox first"))
        }
    }
}

pub struct Home {
    dir: PathBuf,
    key: [u8; 32],
    _lock: File,
}

fn io(_: std::io::Error) -> Fail {
    Fail::disk("cannot use the home's files")
}

fn dir() -> Result<PathBuf> {
    match std::env::var_os("MORNDO_POST_HOME") {
        Some(d) if !d.is_empty() => Ok(d.into()),
        _ => std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join(".local/share/morndo-post"))
            .ok_or_else(|| Fail::missing("set MORNDO_POST_HOME")),
    }
}

impl Home {
    pub fn lock() -> Result<Home> {
        let dir = dir()?;
        fsutil::private_dir(&dir).map_err(io)?;
        let lock = fsutil::private_file(&dir.join("lock")).map_err(io)?;
        lock.lock().map_err(io)?;
        let path = dir.join("key");
        let key = match std::fs::read(&path) {
            Ok(k) => k
                .try_into()
                .map_err(|_| Fail::disk("the state key is damaged"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if dir.join("state.json").exists() {
                    return Err(Fail::disk("the state key is missing"));
                }
                let mut k = [0u8; 32];
                getrandom::fill(&mut k).map_err(|_| Fail::disk("cannot make a state key"))?;
                fsutil::replace(&path, &k).map_err(io)?;
                k
            }
            Err(e) => return Err(io(e)),
        };
        Ok(Home {
            dir,
            key,
            _lock: lock,
        })
    }

    pub fn active() -> Result<Home> {
        Self::running()?;
        let home = Self::lock()?;
        Self::running()?;
        Ok(home)
    }

    pub fn load(&self) -> Result<Option<State>> {
        let mut state: Option<State> = fsutil::load(&self.dir.join("state.json")).map_err(io)?;
        if let Some(state) = &mut state {
            let now = clock::now().max(state.now);
            let legacy = state.drop_legacy_mail();
            let pruned = now != state.now && {
                state.now = now;
                state.prune()
            };
            if legacy || pruned {
                self.save(state)?;
            }
        }
        Ok(state)
    }

    pub fn full_line(&self, state: &State) -> Result<String> {
        let account = self.account(&state.account)?;
        let code = crate::seal::line_code(
            &account.curve25519_key().to_base64(),
            &account.ed25519_key().to_base64(),
        )?;
        Ok(format!("{}#{code}", state.name))
    }

    pub fn state(&self) -> Result<State> {
        self.load()?
            .ok_or_else(|| Fail::missing("make a key for this home first"))
    }

    /// The account, sessions, outbox and letters change together.
    pub fn save(&self, state: &State) -> Result<()> {
        fsutil::save(&self.dir.join("state.json"), state).map_err(io)
    }

    pub fn stopped() -> Result<bool> {
        Ok(fsutil::load(&dir()?.join("stop.json"))
            .map_err(io)?
            .unwrap_or(false))
    }

    pub fn control() -> Result<File> {
        let lock = fsutil::private_file(&dir()?.join("control.lock")).map_err(io)?;
        lock.lock().map_err(io)?;
        Ok(lock)
    }

    pub fn set_stop(stopped: bool) -> Result<()> {
        let dir = dir()?;
        fsutil::private_dir(&dir).map_err(io)?;
        let _control = Self::control()?;
        fsutil::save(&dir.join("stop.json"), &stopped).map_err(io)
    }

    pub fn running() -> Result<()> {
        if Self::stopped()? {
            Err(Fail::stopped())
        } else {
            Ok(())
        }
    }

    pub fn account(&self, sealed: &str) -> Result<Account> {
        let pickle = AccountPickle::from_encrypted(sealed, &self.key)
            .map_err(|_| Fail::disk("the account is damaged"))?;
        Ok(Account::from_pickle(pickle))
    }

    pub fn keep_account(&self, account: &Account) -> String {
        account.pickle().encrypt(&self.key)
    }

    pub fn session(&self, sealed: &str) -> Result<Session> {
        let pickle = SessionPickle::from_encrypted(sealed, &self.key)
            .map_err(|_| Fail::disk("a session is damaged"))?;
        Ok(Session::from_pickle(pickle))
    }

    pub fn keep_session(&self, session: &Session) -> String {
        session.pickle().encrypt(&self.key)
    }
}
