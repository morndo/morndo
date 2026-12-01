//! The state of a session at a sequence number, folded from its events: what `session.get` and
//! `session.subscribe` snapshots report. Folding every event of a log rebuilds it after a restart.

use std::collections::{HashMap, VecDeque};

use base64::Engine as _;
use session_api::{
    ClaudeInfo, Engine, Event, EventEnvelope, ExitInfo, Item, ItemKind, PendingAction, SessionInfo,
    SessionSnapshot, SessionState,
};

use crate::screen::Screen;
use crate::store::eventlog::EventPos;

/// How much of the conversation's items stay whole in memory once they are in the event log.
pub const CACHE_BYTES: usize = 4 * 1024 * 1024;
/// The most text of one item a snapshot or a history page carries.
pub const ITEM_TEXT_LIMIT: usize = 64 * 1024;
/// The most serialized bytes of items a snapshot carries.
pub const SNAPSHOT_BYTES: usize = 2 * 1024 * 1024;

/// Reads one item back from where the event log holds its latest version.
pub type Loader<'a> = &'a dyn Fn(EventPos) -> Option<Item>;

struct Entry {
    id: String,
    /// Where the item's latest version sits in the event log; none while it streams (or in a detached projection).
    pos: Option<EventPos>,
}

/// A session's state, built by applying its events in order.
///
/// The conversation is an index (item id and where its latest version sits in the event log) plus a small cache
/// of whole items, so a lane's memory does not grow with what its tools printed. Items that stream, and items a
/// projection was given without a position, stay whole in memory.
pub struct Projection {
    info: SessionInfo,
    entries: Vec<Entry>,
    positions: HashMap<String, usize>,
    held: HashMap<String, Item>,
    held_bytes: usize,
    cache: VecDeque<(String, usize, u64)>,
    stamps: HashMap<String, u64>,
    cache_bytes: usize,
    next_stamp: u64,
    pending: Vec<PendingAction>,
    screen: Option<Screen>,
}

fn size_of(item: &Item) -> usize {
    let text = match item {
        Item::User { text, .. }
        | Item::Assistant { text, .. }
        | Item::Thinking { text, .. }
        | Item::ToolResult { text, .. }
        | Item::Notice { text, .. }
        | Item::Compaction { text, .. } => text.len(),
        Item::ToolUse { input, .. } => input.to_string().len(),
    };
    text + item.id().len() + 128
}

impl Projection {
    /// A projection of a session that has no events yet; `info` says what it is.
    pub fn new(info: SessionInfo) -> Self {
        let screen = (info.engine == Engine::Pty).then(|| Screen::new(24, 80));
        Self {
            info,
            entries: Vec::new(),
            positions: HashMap::new(),
            held: HashMap::new(),
            held_bytes: 0,
            cache: VecDeque::new(),
            stamps: HashMap::new(),
            cache_bytes: 0,
            next_stamp: 0,
            pending: Vec::new(),
            screen,
        }
    }

    /// Applies the next event of a log that is not kept (every item stays whole in memory).
    pub fn apply(&mut self, envelope: &EventEnvelope) {
        self.apply_at(envelope, None);
    }

    /// Applies the next event, which sits at `pos` in the event log: its item can then be read back from there.
    pub fn apply_at(&mut self, envelope: &EventEnvelope, pos: Option<EventPos>) {
        self.info.last_seq = envelope.seq;
        match &envelope.event {
            Event::State { state } => {
                if *state == SessionState::Waiting {
                    if self.info.state != SessionState::Waiting {
                        self.info.waiting_since = Some(envelope.at.clone());
                    }
                } else {
                    self.info.waiting_since = None;
                }
                self.info.state = *state;
            }
            Event::Started { pid } => {
                self.info.pid = Some(*pid);
                self.info.exit = None;
            }
            Event::Exited { code, signal } => {
                self.info.pid = None;
                self.info.exit = Some(ExitInfo {
                    code: *code,
                    signal: signal.clone(),
                    at: envelope.at.clone(),
                });
            }
            Event::ItemStarted { item_id, kind } => {
                let item = match kind {
                    ItemKind::Assistant => Item::Assistant {
                        parent_tool_use_id: None,
                        truncated: false,
                        item_id: item_id.clone(),
                        text: String::new(),
                        complete: false,
                    },
                    ItemKind::Thinking => Item::Thinking {
                        parent_tool_use_id: None,
                        truncated: false,
                        item_id: item_id.clone(),
                        text: String::new(),
                        complete: false,
                    },
                };
                self.put(item, None);
            }
            Event::ItemDelta { item_id, text } => {
                if let Some(
                    Item::Assistant { text: so_far, .. } | Item::Thinking { text: so_far, .. },
                ) = self.held.get_mut(item_id)
                {
                    so_far.push_str(text);
                    self.held_bytes += text.len();
                }
            }
            Event::ItemCompleted { item } => self.put(item.clone(), pos),
            Event::ClaudeInit {
                model,
                permission_mode,
                ..
            } => {
                self.info.claude = Some(ClaudeInfo {
                    model: Some(model.clone()),
                    permission_mode: Some(permission_mode.clone()),
                });
            }
            Event::ClaudeReady {
                permission_mode: Some(mode),
                ..
            } => {
                // the handshake of a (re)started CLI states the mode in force: it replaces the previous run's
                self.info
                    .claude
                    .get_or_insert_with(ClaudeInfo::default)
                    .permission_mode = Some(mode.clone());
            }
            Event::ClaudeSettings {
                model,
                permission_mode,
            } => {
                let claude = self.info.claude.get_or_insert_with(ClaudeInfo::default);
                if let Some(model) = model {
                    claude.model = Some(model.clone());
                }
                if let Some(mode) = permission_mode {
                    claude.permission_mode = Some(mode.clone());
                }
            }
            Event::ActionRequested { action } => {
                self.pending.retain(|a| a.action_id != action.action_id);
                let mut action = action.clone();
                if action.input_sha256.is_empty() {
                    // an event written before actions carried a fingerprint
                    action.input_sha256 = crate::engine::claude::fingerprint(&action.input);
                }
                self.pending.push(action);
            }
            Event::ActionResolved { action_id, .. } => {
                self.pending.retain(|a| &a.action_id != action_id)
            }
            Event::Output { data } => {
                if let (Some(screen), Ok(bytes)) = (
                    &mut self.screen,
                    base64::engine::general_purpose::STANDARD.decode(data),
                ) {
                    screen.feed(&bytes);
                }
            }
            Event::Resized { cols, rows } => {
                if let Some(screen) = &mut self.screen {
                    screen.resize(*cols, *rows);
                }
            }
            _ => {}
        }
        self.info.pending_actions = self.pending.len() as u32;
    }

    fn put(&mut self, item: Item, pos: Option<EventPos>) {
        let id = item.id().to_owned();
        match self.positions.get(&id) {
            Some(&at) => self.entries[at].pos = pos,
            None => {
                self.positions.insert(id.clone(), self.entries.len());
                self.entries.push(Entry {
                    id: id.clone(),
                    pos,
                });
            }
        }
        if let Some(old) = self.held.remove(&id) {
            self.held_bytes = self.held_bytes.saturating_sub(size_of(&old));
        }
        let bytes = size_of(&item);
        self.held.insert(id.clone(), item);
        self.held_bytes += bytes;
        if pos.is_some() {
            self.next_stamp += 1;
            self.stamps.insert(id.clone(), self.next_stamp);
            self.cache.push_back((id, bytes, self.next_stamp));
            self.cache_bytes += bytes;
            self.evict();
        } else {
            self.stamps.remove(&id);
        }
    }

    /// Lets go of the oldest cached items until the cache fits.
    fn evict(&mut self) {
        while self.cache_bytes > CACHE_BYTES {
            let Some((id, bytes, stamp)) = self.cache.pop_front() else {
                break;
            };
            self.cache_bytes = self.cache_bytes.saturating_sub(bytes);
            if self.stamps.get(&id) == Some(&stamp) {
                self.stamps.remove(&id);
                if let Some(old) = self.held.remove(&id) {
                    self.held_bytes = self.held_bytes.saturating_sub(size_of(&old));
                }
            }
        }
    }

    /// How many bytes of items are held whole in memory.
    pub fn held_bytes(&self) -> usize {
        self.held_bytes
    }

    fn get(&self, entry: &Entry, load: Loader<'_>) -> Option<Item> {
        match self.held.get(&entry.id) {
            Some(item) => Some(item.clone()),
            None => entry.pos.and_then(load),
        }
    }

    /// The session as `session.get` reports it.
    pub fn info(&self) -> SessionInfo {
        self.info.clone()
    }

    /// One open action, whole (nothing cut).
    pub fn action(&self, id: &str) -> Option<PendingAction> {
        self.pending.iter().find(|a| a.action_id == id).cloned()
    }

    /// The open actions, oldest first, whole (an answer is built from the original input).
    pub fn pending(&self) -> &[PendingAction] {
        &self.pending
    }

    /// The items before `before` (an item id; none means the end), at most `limit` of them, oldest first and cut
    /// to [`ITEM_TEXT_LIMIT`]; and whether older ones remain. Only items held in memory are found.
    pub fn history(&self, before: Option<&str>, limit: usize) -> (Vec<Item>, bool) {
        self.history_with(before, limit, &|_| None)
    }

    /// Like [`Projection::history`], reading items that are no longer in memory with `load`.
    pub fn history_with(
        &self,
        before: Option<&str>,
        limit: usize,
        load: Loader<'_>,
    ) -> (Vec<Item>, bool) {
        let end = match before {
            Some(id) => match self.positions.get(id) {
                Some(&at) => at,
                None => return (Vec::new(), false),
            },
            None => self.entries.len(),
        };
        let start = end.saturating_sub(limit);
        let items = self.entries[start..end]
            .iter()
            .filter_map(|entry| self.get(entry, load).map(cut))
            .collect();
        (items, start > 0)
    }

    /// One item, whole. Only an item held in memory is found.
    pub fn item(&self, id: &str) -> Option<Item> {
        self.item_with(id, &|_| None)
    }

    /// Like [`Projection::item`], reading an item that is no longer in memory with `load`.
    pub fn item_with(&self, id: &str, load: Loader<'_>) -> Option<Item> {
        self.positions
            .get(id)
            .and_then(|&at| self.get(&self.entries[at], load))
    }

    /// The state to hand a client that joins now: the newest items that fit [`SNAPSHOT_BYTES`], each cut to
    /// [`ITEM_TEXT_LIMIT`], and whether older ones exist. Only items held in memory are found.
    pub fn snapshot(&self) -> SessionSnapshot {
        self.snapshot_with(&|_| None)
    }

    /// Like [`Projection::snapshot`], reading items that are no longer in memory with `load`. Open actions are
    /// shown with their input cut (`truncated`); the originals stay for answering.
    pub fn snapshot_with(&self, load: Loader<'_>) -> SessionSnapshot {
        let mut used = 0usize;
        let mut start = self.entries.len();
        let mut items = Vec::new();
        while start > 0 {
            let Some(whole) = self.get(&self.entries[start - 1], load) else {
                start -= 1;
                continue;
            };
            let item = cut(whole);
            let size = serde_json::to_string(&item).map_or(0, |text| text.len());
            if used + size > SNAPSHOT_BYTES && !items.is_empty() {
                break;
            }
            used += size;
            items.push(item);
            start -= 1;
        }
        items.reverse();
        SessionSnapshot {
            session: self.info(),
            items,
            older_items: start > 0,
            pending_actions: self.pending.iter().map(cut_action).collect(),
            screen: self.screen.as_ref().map(Screen::snapshot),
        }
    }
}

fn clip(text: &str) -> Option<String> {
    if text.len() <= ITEM_TEXT_LIMIT {
        return None;
    }
    let mut end = ITEM_TEXT_LIMIT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    Some(text[..end].to_owned())
}

/// Fields of an input up to this size stay whole in a cut view; only the big ones are cut.
const SMALL_FIELD: usize = 4 * 1024;

/// An input that fits [`ITEM_TEXT_LIMIT`] as it is; one that does not keeps its small fields whole (the file, the
/// command, the URL it is about) and has only its big fields cut, so what it targets is always in sight.
fn cut_input(input: &serde_json::Value) -> Option<serde_json::Value> {
    use serde_json::Value;
    let whole = input.to_string();
    if whole.len() <= ITEM_TEXT_LIMIT {
        return None;
    }
    if let Value::Object(map) = input {
        let size = |v: &Value| v.to_string().len();
        let small_total: usize = map.values().map(size).filter(|n| *n <= SMALL_FIELD).sum();
        let bigs = map
            .values()
            .filter(|v| size(v) > SMALL_FIELD)
            .count()
            .max(1);
        let budget = (ITEM_TEXT_LIMIT.saturating_sub(small_total + 2048) / bigs).max(1024);
        let cut: serde_json::Map<String, Value> = map
            .iter()
            .map(|(key, value)| {
                if size(value) <= SMALL_FIELD {
                    return (key.clone(), value.clone());
                }
                let text = match value {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                let mut end = budget.min(text.len());
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                (key.clone(), Value::String(text[..end].to_owned()))
            })
            .collect();
        let cut = Value::Object(cut);
        if cut.to_string().len() <= ITEM_TEXT_LIMIT + 4096 {
            return Some(cut);
        }
    }
    Some(Value::String(clip(&whole).unwrap_or(whole)))
}

/// A copy of an open action whose input and plan are cut for a client's view, marked `truncated` when they were.
/// `inputSha256` stays that of the whole input.
fn cut_action(action: &PendingAction) -> PendingAction {
    let mut action = action.clone();
    if let Some(cut) = cut_input(&action.input) {
        action.input = cut;
        action.truncated = true;
    }
    if let Some(short) = action.plan.as_deref().and_then(clip) {
        action.plan = Some(short);
        action.truncated = true;
    }
    action
}

/// A copy of `item` whose text (or tool input) is cut to [`ITEM_TEXT_LIMIT`], marked `truncated` when it was.
fn cut(mut item: Item) -> Item {
    match &mut item {
        Item::User {
            text, truncated, ..
        }
        | Item::Assistant {
            text, truncated, ..
        }
        | Item::Thinking {
            text, truncated, ..
        }
        | Item::ToolResult {
            text, truncated, ..
        }
        | Item::Notice {
            text, truncated, ..
        }
        | Item::Compaction {
            text, truncated, ..
        } => {
            if let Some(short) = clip(text) {
                *text = short;
                *truncated = true;
            }
        }
        Item::ToolUse {
            input, truncated, ..
        } => {
            let whole = input.to_string();
            if let Some(short) = clip(&whole) {
                *input = serde_json::Value::String(short);
                *truncated = true;
            }
        }
    }
    item
}

#[cfg(test)]
mod tests {
    use session_api::{Event, EventEnvelope, SessionState, Timestamp};

    use super::*;

    fn info() -> SessionInfo {
        SessionInfo {
            session_id: "s1".into(),
            engine: Engine::Claude,
            title: "notes".into(),
            cwd: "/work/notes".into(),
            created_at: Timestamp("2026-11-28T12:00:00.000Z".into()),
            state: SessionState::Idle,
            last_seq: 0,
            pending_actions: 0,
            pid: None,
            exit: None,
            claude: None,
            account: Some("work".into()),
            waiting_since: None,
            record_error: None,
        }
    }

    #[test]
    fn waiting_since_starts_when_the_session_begins_to_wait_and_clears_when_it_leaves() {
        let mut projection = Projection::new(info());
        projection.apply(&EventEnvelope {
            session_id: "s1".into(),
            seq: 1,
            at: Timestamp("2026-11-28T12:04:00.000Z".into()),
            event: Event::State {
                state: SessionState::Waiting,
            },
        });
        assert_eq!(
            projection
                .info()
                .waiting_since
                .as_ref()
                .map(|t| t.0.as_str()),
            Some("2026-11-28T12:04:00.000Z")
        );
        projection.apply(&EventEnvelope {
            session_id: "s1".into(),
            seq: 2,
            at: Timestamp("2026-11-28T12:04:00.000Z".into()),
            event: Event::State {
                state: SessionState::Waiting,
            },
        });
        assert_eq!(
            projection
                .info()
                .waiting_since
                .as_ref()
                .map(|t| t.0.as_str()),
            Some("2026-11-28T12:04:00.000Z"),
            "a second waiting event does not move the start"
        );
        projection.apply(&EventEnvelope {
            session_id: "s1".into(),
            seq: 3,
            at: Timestamp("2026-11-28T12:09:00.000Z".into()),
            event: Event::State {
                state: SessionState::Idle,
            },
        });
        assert!(projection.info().waiting_since.is_none());
        assert_eq!(projection.info().account.as_deref(), Some("work"));
    }
}
