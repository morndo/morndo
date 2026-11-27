//! The state of a session at a sequence number, folded from its events: what `session.get` and
//! `session.subscribe` snapshots report. Folding every event of a log rebuilds it after a restart.

use std::collections::HashMap;

use base64::Engine as _;
use session_api::{
    ClaudeInfo, Engine, Event, EventEnvelope, ExitInfo, Item, ItemKind, PendingAction, SessionInfo,
    SessionSnapshot,
};

use crate::screen::Screen;

/// A session's state, built by applying its events in order.
pub struct Projection {
    info: SessionInfo,
    items: Vec<Item>,
    positions: HashMap<String, usize>,
    pending: Vec<PendingAction>,
    screen: Option<Screen>,
}

impl Projection {
    /// A projection of a session that has no events yet; `info` says what it is.
    pub fn new(info: SessionInfo) -> Self {
        let screen = (info.engine == Engine::Pty).then(|| Screen::new(24, 80));
        Self {
            info,
            items: Vec::new(),
            positions: HashMap::new(),
            pending: Vec::new(),
            screen,
        }
    }

    /// Applies the next event.
    pub fn apply(&mut self, envelope: &EventEnvelope) {
        self.info.last_seq = envelope.seq;
        match &envelope.event {
            Event::State { state } => self.info.state = *state,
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
                self.put(item);
            }
            Event::ItemDelta { item_id, text } => {
                if let Some(&at) = self.positions.get(item_id)
                    && let Item::Assistant { text: so_far, .. }
                    | Item::Thinking { text: so_far, .. } = &mut self.items[at]
                {
                    so_far.push_str(text);
                }
            }
            Event::ItemCompleted { item } => self.put(item.clone()),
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
                self.info
                    .claude
                    .get_or_insert_with(ClaudeInfo::default)
                    .permission_mode
                    .get_or_insert_with(|| mode.clone());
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
                self.pending.push(action.clone());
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

    fn put(&mut self, item: Item) {
        match self.positions.get(item.id()) {
            Some(&at) => self.items[at] = item,
            None => {
                self.positions
                    .insert(item.id().to_owned(), self.items.len());
                self.items.push(item);
            }
        }
    }

    /// The session as `session.get` reports it.
    pub fn info(&self) -> SessionInfo {
        self.info.clone()
    }

    /// The open actions, oldest first.
    pub fn pending(&self) -> &[PendingAction] {
        &self.pending
    }

    /// The items before `before` (an item id; none means the end), at most `limit` of them, oldest first and cut
    /// to [`ITEM_TEXT_LIMIT`]; and whether older ones remain.
    pub fn history(&self, before: Option<&str>, limit: usize) -> (Vec<Item>, bool) {
        let end = match before {
            Some(id) => match self.positions.get(id) {
                Some(&at) => at,
                None => return (Vec::new(), false),
            },
            None => self.items.len(),
        };
        let start = end.saturating_sub(limit);
        (self.items[start..end].iter().map(cut).collect(), start > 0)
    }

    /// One item, whole.
    pub fn item(&self, id: &str) -> Option<Item> {
        self.positions.get(id).map(|&at| self.items[at].clone())
    }

    /// The state to hand a client that joins now: the newest items that fit [`SNAPSHOT_BYTES`], each cut to
    /// [`ITEM_TEXT_LIMIT`], and whether older ones exist.
    pub fn snapshot(&self) -> SessionSnapshot {
        let mut used = 0usize;
        let mut start = self.items.len();
        let mut items = Vec::new();
        while start > 0 {
            let item = cut(&self.items[start - 1]);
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
            pending_actions: self.pending.clone(),
            screen: self.screen.as_ref().map(Screen::snapshot),
        }
    }
}

/// The most text of one item a snapshot or a history page carries.
pub const ITEM_TEXT_LIMIT: usize = 64 * 1024;
/// The most serialized bytes of items a snapshot carries.
pub const SNAPSHOT_BYTES: usize = 2 * 1024 * 1024;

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

/// A copy of `item` whose text (or tool input) is cut to [`ITEM_TEXT_LIMIT`], marked `truncated` when it was.
fn cut(item: &Item) -> Item {
    let mut item = item.clone();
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
