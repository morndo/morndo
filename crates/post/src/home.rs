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

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendFailure {
    SignatureExpired,
    ApprovalRefused,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_approval: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub receipt_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_failure: Option<SendFailure>,
}

impl Letter {
    pub fn legacy_incoming(&self) -> bool {
        self.direction == Direction::Incoming && !self.owner_approved
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PinChange {
    pub id: u64,
    pub time: u64,
    pub name: String,
    pub old_code: Option<String>,
    pub new_code: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Notice {
    pub time: u64,
    pub message: String,
    pub reported: bool,
    #[serde(default)]
    pub sender: String,
    #[serde(default, skip_serializing)]
    missing: u64,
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
    #[serde(default)]
    root_threads_by_id: bool,
    pub notices: Vec<Notice>,
    #[serde(default)]
    pub pin_log: Vec<PinChange>,
    #[serde(default)]
    pub pins_seen: u64,
    #[serde(default)]
    pub pinned_at: BTreeMap<String, u64>,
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
            root_threads_by_id: true,
            notices: Vec::new(),
            pin_log: Vec::new(),
            pins_seen: 0,
            pinned_at: BTreeMap::new(),
            now: clock::now(),
            fetch_after: 0,
        }
    }

    pub fn prune(&mut self) {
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
        self.rates.retain(|_, times| {
            times.retain(|time| time.saturating_add(DAY) > self.now);
            !times.is_empty()
        });
    }

    fn migrate(&mut self) -> bool {
        let notices = self.notices.len();
        self.notices.retain(|notice| notice.missing == 0);
        let mut changed = self.notices.len() != notices;
        if !self.signed_letters {
            self.signed_letters = true;
            changed = true;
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
                    letter.state = Shown::Draft;
                    letter.digest = letter
                        .line
                        .as_deref()
                        .map(|line| letter.content.digest(line));
                }
            }
        }
        if !self.root_threads_by_id {
            // Only a draft without a sealed approval can adopt the new root spelling.
            for letter in &mut self.letters {
                if letter.direction == Direction::Outgoing
                    && letter.state == Shown::Draft
                    && letter.content.reply_to.is_none()
                    && letter.thread.as_deref() == Some(&format!("{}/{}", letter.from, letter.id))
                {
                    letter.thread = Some(letter.id.clone());
                }
            }
            self.root_threads_by_id = true;
            changed = true;
        }
        changed
    }

    pub fn note(&mut self, sender: &str, message: impl Into<String>) -> bool {
        let sender = if self.allowed.contains_key(sender) {
            sender
        } else {
            ""
        };
        if self.notices.len() >= (MAX_ADDRESSES + 1) * NOTICES_PER_SENDER
            || self.notices.iter().filter(|n| n.sender == sender).count() >= NOTICES_PER_SENDER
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

    pub fn promote(&mut self) -> bool {
        let mut changed = false;
        for letter in &mut self.letters {
            if letter.direction == Direction::Incoming
                && letter.owner_approved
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

    pub fn pair_code(&self, own_line: &str, name: &str) -> Option<String> {
        let line = self.line(name)?;
        let own = self.owner_key.as_deref()?;
        let other = self.owner_keys.get(name)?;
        Some(crate::approval::compare_code(
            (own_line, own),
            (&line, other),
        ))
    }

    pub fn record_pin(&mut self, name: &str, old_code: Option<String>, new_code: Option<String>) {
        self.pin_log.push(PinChange {
            id: self.pin_log.last().map_or(1, |entry| entry.id + 1),
            time: self.now,
            name: name.into(),
            old_code,
            new_code,
        });
    }

    pub fn unseen_pins(&self) -> impl Iterator<Item = &PinChange> {
        self.pin_log
            .iter()
            .filter(|entry| entry.id > self.pins_seen)
    }

    pub fn thread_matches(
        &self,
        id: &str,
        thread: &str,
        reply: Option<&str>,
        peer_line: &str,
    ) -> bool {
        let Some(reference) = reply else {
            return thread == id;
        };
        match self.find_letter(reference, |l| {
            l.owner_approved || l.direction == Direction::Outgoing
        }) {
            Ok(at) => {
                let parent = &self.letters[at];
                let known_thread = self.known_thread(parent);
                parent.line.as_deref() == Some(peer_line)
                    && known_thread.is_none_or(|known| known == thread)
            }
            Err(error) => error.code == 66,
        }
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
        if l.direction == Direction::Incoming {
            let owner = self
                .owner_keys
                .get(&l.from)
                .map(|key| crate::approval::owner_fingerprint(key));
            if l.sender_owner.is_none() || l.sender_owner != owner {
                return Err(Fail::missing(
                    "no verified reply target for the current owner",
                ));
            }
        }
        self.known_thread(l)
            .cloned()
            .ok_or_else(|| Fail::missing("no saved thread for that letter"))
    }

    fn known_thread<'a>(&'a self, letter: &'a Letter) -> Option<&'a String> {
        letter.thread.as_ref().or_else(|| {
            (self
                .letters
                .iter()
                .filter(|other| other.id == letter.id)
                .count()
                == 1)
                .then(|| self.threads.get(&letter.id))
                .flatten()
        })
    }

    pub fn joined(&self) -> Result<()> {
        if self.registered {
            Ok(())
        } else {
            Err(Fail::missing("join a mailbox first"))
        }
    }
}

const HOME_FLOOR: u64 = 2;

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
        let Some(mut file): Option<serde_json::Value> =
            fsutil::load(&self.dir.join("state.json")).map_err(io)?
        else {
            return Ok(None);
        };
        // Old programs require name to be a string. A new required field
        // alone would be ignored and lost on their next save.
        let legacy = file["name"].is_string();
        let older_signed_home = legacy && ["owner_key", "owner_keys", "spent_approvals"]
            .iter()
            .any(|field| file.get(field).is_some());
        if older_signed_home || file["name"]["floor"].as_u64() == Some(1) {
            return Err(Fail::disk(
                "Discard this test home from an earlier letters build and set up a new home.",
            ));
        }
        if !legacy {
            match file["name"]["floor"].as_u64() {
                Some(floor) if floor > HOME_FLOOR => {
                    return Err(Fail::disk("this home needs a newer version of morndo-post"));
                }
                Some(HOME_FLOOR) => {}
                _ => return Err(Fail::disk("the home's format is damaged")),
            }
            file["name"] = file["name"]["line"].take();
        }
        let mut state: State =
            serde_json::from_value(file).map_err(|_| Fail::disk("cannot read the home's state"))?;
        let now = clock::now().max(state.now);
        let migrated = state.migrate();
        let advanced = now != state.now;
        if advanced {
            state.now = now;
            state.prune();
        }
        if legacy || migrated || advanced {
            self.save(&state)?;
        }
        Ok(Some(state))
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
        let mut file = serde_json::to_value(state)
            .map_err(|_| Fail::disk("cannot write the home's state"))?;
        file["name"] = serde_json::json!({"floor": HOME_FLOOR, "line": state.name});
        fsutil::save(&self.dir.join("state.json"), &file).map_err(io)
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
