//! The Claude Code engine: its stream-json frames as events.
//!
//! The engine is a pure state machine over the keeper's records, in log order: what Claude Code printed
//! (stdout, stderr), what the runtime wrote to it (stdin, each with a [`Tag`] saying what it was), and how
//! it ended. Because the runtime's own writes arrive through the same log, an answer is resolved exactly
//! when it reached the process, and a restarted daemon that reads on from a saved [`Checkpoint`] reaches
//! the same state as one that never stopped. What the runtime still owes the process (the initialize
//! request, an error reply to a control request it does not support) is derived from that state as
//! [`Obligation`]s, so nothing is written twice and nothing is forgotten.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use session_api::{
    ActionKind, Event, Item, ItemKind, McpServer, NoticeLevel, PendingAction, Question,
    RateLimitWindow, Resolution, ServerModel, SessionState, Timestamp,
};

use crate::keeper::log::{Channel, ExitRecord, Record, StartRecord};

/// What a write to Claude Code's stdin was, stored in the keeper log next to the bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "k", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Tag {
    /// The initialize request.
    Init,
    /// A user message, and the client name of the connection that sent it.
    User {
        /// The sender.
        #[serde(default)]
        by: Option<String>,
    },
    /// An interrupt request, and the client name of the connection that asked.
    Interrupt {
        /// The asker.
        #[serde(default)]
        by: Option<String>,
    },
    /// An answer to an action.
    Answer {
        /// The action answered.
        action_id: String,
        /// How it counts as resolved.
        resolution: Resolution,
        /// The client that answered.
        by: Option<String>,
    },
    /// An error reply to a control request the runtime does not support.
    Reply {
        /// The request replied to.
        request_id: String,
    },
    /// A `set_model` request.
    SetModel {
        /// The request's id.
        request_id: String,
        /// The model asked for.
        model: String,
    },
    /// A `set_permission_mode` request.
    SetPermissionMode {
        /// The request's id.
        request_id: String,
        /// The mode asked for.
        mode: String,
    },
}

impl Tag {
    /// The bytes stored in the log.
    pub fn encode(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }
}

/// Something the runtime still has to write to the process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Obligation {
    /// The initialize request, which must go before any user message.
    Initialize {
        /// The request id to use.
        request_id: String,
    },
    /// An error reply to a control request that is not supported.
    ReplyUnsupported {
        /// The request to answer.
        request_id: String,
        /// Its subtype, named in the reply.
        subtype: String,
    },
    /// A stop held until its turn started, or its one repeat.
    Interrupt {
        /// The request id to use.
        request_id: String,
        /// The first client that asked.
        by: String,
    },
}

/// What a stop asked for now does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopPlan {
    /// A turn runs: the interrupt goes to it now.
    Now,
    /// A sent message's turn has not started, and no other turn runs: the stop is held until it starts.
    Hold,
    /// A stop is already held for the turn that has not started: nothing changes.
    Held,
    /// No turn runs or waits to start: there is nothing to stop.
    Nothing,
}

impl Obligation {
    /// The tag and the line (newline included) that settle the obligation.
    pub fn line(&self) -> (Tag, String) {
        match self {
            Obligation::Initialize { request_id } => (
                Tag::Init,
                format!(
                    "{}\n",
                    json!({"type": "control_request", "request_id": request_id, "request": {"subtype": "initialize", "hooks": null}})
                ),
            ),
            Obligation::ReplyUnsupported {
                request_id,
                subtype,
            } => (
                Tag::Reply {
                    request_id: request_id.clone(),
                },
                format!(
                    "{}\n",
                    json!({"type": "control_response", "response": {"subtype": "error", "request_id": request_id,
                        "error": format!("morndo-sessiond does not support control requests of type {subtype}")}})
                ),
            ),
            Obligation::Interrupt { request_id, by } => (
                Tag::Interrupt {
                    by: Some(by.clone()),
                },
                format!(
                    "{}\n",
                    json!({"type": "control_request", "request_id": request_id, "request": {"subtype": "interrupt"}})
                ),
            ),
        }
    }
}

/// What the engine keeps between records; saved with the event log and restored after a restart.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    /// The run of the process this engine follows.
    pub run: u32,
    /// Whether the initialize request has been written.
    pub init_written: bool,
    /// The id of the initialize request.
    pub init_id: Option<String>,
    /// Whether the handshake is over.
    pub ready: bool,
    /// The account's plan from the handshake.
    pub subscription_type: Option<String>,
    /// The permission mode the CLI last reported.
    #[serde(default)]
    pub permission_mode: Option<String>,
    /// The message whose blocks are streaming.
    pub current_message: Option<String>,
    /// How many blocks of each recent message have been completed, newest last (the last 64 messages).
    pub block_counts: Vec<(String, u32)>,
    /// Open actions, oldest first.
    pub open: Vec<String>,
    /// Control requests that are owed an error reply: id and subtype.
    pub unsupported: Vec<(String, String)>,
    /// Requests the runtime sent that await a response.
    pub awaiting: BTreeMap<String, Awaiting>,
    /// Whether the CLI is running a turn or has one queued, as its own signals say.
    pub running: bool,
    /// Whether the CLI has shown activity for the current turn. Missing in older checkpoints.
    #[serde(default)]
    turn_started: Option<bool>,
    /// A stop held for a turn that had not started when it came, until that turn ends.
    #[serde(default)]
    deferred_interrupt: Option<DeferredInterrupt>,
    /// How many sends no result has accounted for yet.
    pub outstanding: u32,
    /// The `uuid`s of those sends that carry one.
    pub uuids: Vec<String>,
    /// The `uuid`s of the last 256 messages written, so a message is never sent twice across a restart.
    #[serde(default)]
    pub sent_uuids: Vec<String>,
    /// Frame types already noted (the first of each type, at most 64), so a type the runtime does not know costs
    /// one quiet note, not one per frame.
    #[serde(default)]
    pub noted_types: Vec<String>,
    /// Who asked for the interrupt whose notice has not come yet.
    #[serde(default)]
    pub interrupted_by: Option<String>,
    /// Whether the last result ended a turn that was aborted (`aborted_tools`).
    pub aborted: bool,
    /// A compaction whose summary has not arrived: its item id and trigger.
    pub compaction: Option<(String, String)>,
    /// Whether the process was started.
    pub started: bool,
    /// Whether the process's stdin was closed.
    pub stdin_closed: bool,
    /// Whether the process ended.
    pub exited: bool,
    /// Whether it ended in the middle of a turn.
    pub interrupted: bool,
    /// Whether it could not be started.
    pub failed: bool,
    /// The state last reported.
    pub state: SessionState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct DeferredInterrupt {
    request_id: String,
    by: String,
    /// Whether the stop reached the process. From then on it is spent: a later stop is sent as any other.
    written: bool,
    /// Whether Claude Code answered the written stop. Missing in older checkpoints.
    #[serde(default)]
    answered: bool,
    /// The one repeat, owed when output still streams after Claude Code answered the stop. Missing in older checkpoints.
    #[serde(default)]
    repeat: Repeat,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Repeat {
    #[default]
    None,
    Owed,
    Written,
}

/// The request id of a held stop's one repeat.
fn repeat_id(request_id: &str) -> String {
    format!("{request_id}-again")
}

/// What a request the runtime sent is for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "k", rename_all = "camelCase")]
pub enum Awaiting {
    /// `set_model`.
    Model {
        /// The model asked for.
        model: String,
    },
    /// `set_permission_mode`.
    Mode {
        /// The mode asked for.
        mode: String,
    },
}

impl Checkpoint {
    fn new(run: u32) -> Self {
        Self {
            run,
            init_written: false,
            init_id: None,
            ready: false,
            subscription_type: None,
            permission_mode: None,
            current_message: None,
            block_counts: Vec::new(),
            open: Vec::new(),
            unsupported: Vec::new(),
            awaiting: BTreeMap::new(),
            running: false,
            turn_started: Some(false),
            deferred_interrupt: None,
            outstanding: 0,
            uuids: Vec::new(),
            aborted: false,
            sent_uuids: Vec::new(),
            interrupted_by: None,
            noted_types: Vec::new(),
            compaction: None,
            started: false,
            stdin_closed: false,
            exited: false,
            interrupted: false,
            failed: false,
            state: SessionState::Starting,
        }
    }
}

/// Follows one run of Claude Code.
#[derive(Debug)]
pub struct ClaudeEngine {
    cp: Checkpoint,
}

const MAX_NOTICE: usize = 2000;

impl ClaudeEngine {
    /// An engine for the given run of the process (counted from 1).
    pub fn new(run: u32) -> Self {
        Self {
            cp: Checkpoint::new(run),
        }
    }

    /// An engine continuing from a checkpoint.
    pub fn restore(cp: Checkpoint) -> Self {
        Self { cp }
    }

    /// What to save.
    pub fn checkpoint(&self) -> &Checkpoint {
        &self.cp
    }

    /// Whether the process ended in the middle of a turn, so a restart should continue it.
    pub fn turn_interrupted(&self) -> bool {
        self.cp.interrupted
    }

    /// Whether a turn is running or queued.
    pub fn turn_running(&self) -> bool {
        self.cp.running
    }

    pub(crate) fn turn_started(&self) -> bool {
        // A live turn adopted from an older daemon may have no further start frames to replay.
        self.cp.turn_started.unwrap_or(self.cp.running)
    }

    /// What a stop asked for now does. `unrecorded_send` says a message was accepted that the log does not hold yet.
    pub fn stop_plan(&self, unrecorded_send: bool) -> StopPlan {
        match &self.cp.deferred_interrupt {
            Some(stop) if !stop.written => StopPlan::Held,
            _ if self.turn_started() => StopPlan::Now,
            // A stop is held for the turn of a message a client sent. A turn the CLI says waits, while no such message
            // is pending, is not one: a stop held for it would wait for the next message and stop that instead.
            _ if self.message_pending() || unrecorded_send => StopPlan::Hold,
            _ => StopPlan::Nothing,
        }
    }

    /// Whether a message the runtime wrote has not been taken by a result yet.
    fn message_pending(&self) -> bool {
        self.cp.outstanding > 0 || !self.cp.uuids.is_empty()
    }

    pub(crate) fn defer_interrupt(&mut self, offset: u64, by: String) {
        self.cp.deferred_interrupt = Some(DeferredInterrupt {
            request_id: format!("early-int-{}-{offset}", self.cp.run),
            by,
            written: false,
            answered: false,
            repeat: Repeat::None,
        });
    }

    pub(crate) fn clear_deferred_interrupt(&mut self) {
        self.cp.deferred_interrupt = None;
    }

    /// Whether the message with this `uuid` has been written to the process.
    pub fn has_sent(&self, uuid: &str) -> bool {
        self.cp.sent_uuids.iter().any(|u| u == uuid)
    }

    /// Whether the process's stdin is closed or the process is gone.
    pub fn input_closed(&self) -> bool {
        self.cp.stdin_closed || self.cp.exited || self.cp.failed
    }

    /// What the runtime still has to write to the process.
    pub fn obligations(&self) -> Vec<Obligation> {
        if self.cp.exited || self.cp.failed || self.cp.stdin_closed {
            return Vec::new();
        }
        let mut owed = Vec::new();
        if !self.cp.init_written {
            owed.push(Obligation::Initialize {
                request_id: format!("init-{}", self.cp.run),
            });
        }
        if let Some(stop) = &self.cp.deferred_interrupt {
            if !stop.written && self.turn_started() {
                owed.push(Obligation::Interrupt {
                    request_id: stop.request_id.clone(),
                    by: stop.by.clone(),
                });
            } else if stop.repeat == Repeat::Owed {
                owed.push(Obligation::Interrupt {
                    request_id: repeat_id(&stop.request_id),
                    by: stop.by.clone(),
                });
            }
        }
        for (request_id, subtype) in &self.cp.unsupported {
            owed.push(Obligation::ReplyUnsupported {
                request_id: request_id.clone(),
                subtype: subtype.clone(),
            });
        }
        owed
    }

    /// Processes the record at `offset` of the keeper log and returns the events it makes, in order.
    /// `now` stamps what needs a time.
    pub fn feed(&mut self, offset: u64, record: &Record, now: &Timestamp) -> Vec<Event> {
        let mut events = Vec::new();
        match record.channel {
            Channel::Stdout => {
                for (i, line) in text_lines(&record.data).enumerate() {
                    self.stdout_line(offset, i, line, now, &mut events);
                }
            }
            Channel::Stderr => {
                for line in text_lines(&record.data) {
                    events.push(notice(NoticeLevel::Info, line.trim_end()));
                }
            }
            Channel::Stdin => self.stdin_record(offset, record, &mut events),
            Channel::CloseStdin => {
                self.cp.stdin_closed = true;
                self.clear_deferred_interrupt();
            }
            Channel::Start => {
                self.cp.started = true;
                if let Ok(start) = serde_json::from_slice::<StartRecord>(&record.data) {
                    events.push(Event::Started { pid: start.pid });
                }
            }
            Channel::Exit => {
                let exit =
                    serde_json::from_slice::<ExitRecord>(&record.data).unwrap_or(ExitRecord {
                        code: None,
                        signal: None,
                    });
                self.cancel_open(&mut events);
                self.cp.interrupted = self.cp.running || self.cp.aborted;
                self.cp.running = false;
                self.cp.turn_started = Some(false);
                self.clear_deferred_interrupt();
                self.cp.outstanding = 0;
                self.cp.uuids.clear();
                self.cp.exited = true;
                self.cp.unsupported.clear();
                self.cp.awaiting.clear();
                events.push(Event::Exited {
                    code: exit.code,
                    signal: exit.signal,
                });
            }
            Channel::Error => {
                events.push(notice(
                    NoticeLevel::Error,
                    &String::from_utf8_lossy(&record.data),
                ));
                if !self.cp.started {
                    self.cp.failed = true;
                }
            }
            Channel::Resize => {}
        }
        self.settle(&mut events);
        events
    }

    /// Emits the state event that the bookkeeping now calls for, when it differs from the last.
    fn settle(&mut self, events: &mut Vec<Event>) {
        let wanted = if self.cp.exited {
            SessionState::Exited
        } else if self.cp.failed {
            SessionState::Failed
        } else if !self.cp.ready {
            SessionState::Starting
        } else if !self.cp.open.is_empty() {
            SessionState::Waiting
        } else if self.cp.running {
            SessionState::Running
        } else {
            SessionState::Idle
        };
        if wanted != self.cp.state {
            self.cp.state = wanted;
            events.push(Event::State { state: wanted });
        }
    }

    fn stdin_record(&mut self, offset: u64, record: &Record, events: &mut Vec<Event>) {
        let Ok(tag) = serde_json::from_slice::<Tag>(&record.tag) else {
            return;
        };
        // what was written after the input closed never reached the process: it counts for nothing
        if self.cp.stdin_closed && !matches!(tag, Tag::Reply { .. }) {
            return;
        }
        match tag {
            Tag::Init => {
                self.cp.init_written = true;
                self.cp.init_id = serde_json::from_slice::<Value>(&record.data)
                    .ok()
                    .and_then(|v| v["request_id"].as_str().map(str::to_owned));
            }
            Tag::User { by } => {
                let frame = serde_json::from_slice::<Value>(&record.data).unwrap_or(Value::Null);
                let text = flatten(&frame["message"]["content"]);
                self.cp.outstanding += 1;
                if let Some(uuid) = frame["uuid"].as_str() {
                    self.cp.uuids.push(uuid.to_owned());
                    self.cp.sent_uuids.push(uuid.to_owned());
                    if self.cp.sent_uuids.len() > 256 {
                        self.cp.sent_uuids.remove(0);
                    }
                }
                if !self.cp.running {
                    self.cp.turn_started = Some(false);
                }
                self.cp.running = true;
                self.cp.aborted = false;
                events.push(Event::ItemCompleted {
                    item: Item::User {
                        item_id: format!("user:{}-{offset}", self.cp.run),
                        text,
                        by,
                        parent_tool_use_id: None,
                        manager_receipt_tag: None,
                        truncated: false,
                    },
                });
            }
            Tag::Interrupt { by } => {
                let id = serde_json::from_slice::<Value>(&record.data)
                    .ok()
                    .and_then(|frame| frame["request_id"].as_str().map(str::to_owned));
                let mut repeat = false;
                if let Some(stop) = &mut self.cp.deferred_interrupt
                    && let Some(id) = id
                {
                    if id == stop.request_id {
                        stop.written = true;
                    } else if id == repeat_id(&stop.request_id) {
                        stop.repeat = Repeat::Written;
                        repeat = true;
                    }
                }
                self.cp.interrupted_by = by.clone();
                // A stop ends the turn. A request still open is cancelled here, so the hub is not left waiting.
                self.cancel_open(events);
                // The repeat is the same stop again, already reported when it was first written.
                if !repeat {
                    events.push(Event::Interrupted { by });
                }
            }
            Tag::Answer {
                action_id,
                resolution,
                by,
            } => {
                if let Some(at) = self.cp.open.iter().position(|id| id == &action_id) {
                    self.cp.open.remove(at);
                    events.push(Event::ActionResolved {
                        action_id,
                        resolution,
                        by,
                    });
                }
            }
            Tag::Reply { request_id } => self.cp.unsupported.retain(|(id, _)| id != &request_id),
            Tag::SetModel { request_id, model } => {
                self.cp
                    .awaiting
                    .insert(request_id, Awaiting::Model { model });
            }
            Tag::SetPermissionMode { request_id, mode } => {
                self.cp.awaiting.insert(request_id, Awaiting::Mode { mode });
            }
        }
    }

    fn stdout_line(
        &mut self,
        offset: u64,
        index: usize,
        line: &str,
        now: &Timestamp,
        events: &mut Vec<Event>,
    ) {
        let Ok(frame) = serde_json::from_str::<Value>(line) else {
            events.push(notice(
                NoticeLevel::Warn,
                &format!(
                    "a line that is not JSON came from the agent: {}",
                    clip(line.trim_end(), 200)
                ),
            ));
            return;
        };
        let Some(kind) = frame["type"].as_str() else {
            events.push(notice(
                NoticeLevel::Warn,
                "a frame without a type came from the agent",
            ));
            return;
        };
        match kind {
            "control_response" => self.control_response(&frame, events),
            "system" => self.system(offset, &frame, events),
            "stream_event" => self.stream_event(offset, &frame, events),
            "assistant" => self.assistant(offset, &frame, events),
            "user" => self.user(offset, index, &frame, events),
            "result" => self.result(&frame, events),
            "rate_limit_event" => rate_limit(&frame, events),
            "control_request" => self.control_request(&frame, now, events),
            "control_cancel_request" => {
                let id = frame["request_id"].as_str().unwrap_or_default();
                if let Some(at) = self.cp.open.iter().position(|open| open == id) {
                    self.cp.open.remove(at);
                    // a stop the runtime asked for ends open actions as cancelled, whoever says so first
                    let resolution = if self.cp.stdin_closed {
                        Resolution::Cancelled
                    } else {
                        Resolution::Withdrawn
                    };
                    events.push(Event::ActionResolved {
                        action_id: id.to_owned(),
                        resolution,
                        by: None,
                    });
                } else {
                    self.cp.unsupported.retain(|(open, _)| open != id);
                }
            }
            "command_lifecycle" => {
                if frame["state"] == "started"
                    && self
                        .cp
                        .uuids
                        .first()
                        .is_some_and(|id| frame["command_uuid"] == *id)
                {
                    self.cp.turn_started = Some(true);
                }
            }
            "keep_alive"
            | "tool_progress"
            | "auth_status"
            | "tool_use_summary"
            | "prompt_suggestion"
            | "streamlined_text"
            | "streamlined_tool_use_summary" => {}
            other => {
                // a type Claude Code added: one quiet note per type per session; the raw frame is in the keeper's log
                if !self.cp.noted_types.iter().any(|t| t == other) {
                    if self.cp.noted_types.len() >= 64 {
                        self.cp.noted_types.remove(0);
                    }
                    self.cp.noted_types.push(other.to_owned());
                    events.push(notice(
                        NoticeLevel::Info,
                        &format!(
                            "a frame of a type this runtime does not know came from the agent: {}",
                            clip(other, 80)
                        ),
                    ));
                }
            }
        }
    }

    /// A frame that shows a turn is going on starts one if the runtime did not know of it.
    fn activity(&mut self) {
        if !self.cp.exited {
            self.cp.running = true;
            self.cp.turn_started = Some(true);
        }
    }

    /// Output that streams after Claude Code answered a held stop: it took the stop before it could act on it, so the
    /// stop is owed once more.
    fn output_after_stop(&mut self) {
        if let Some(stop) = &mut self.cp.deferred_interrupt
            && stop.answered
            && stop.repeat == Repeat::None
        {
            stop.repeat = Repeat::Owed;
        }
    }

    /// A stand-in message id for a stream that has no `message_start`.
    fn orphan_message(&mut self, offset: u64) -> Option<String> {
        let id = format!("stream-{}-{offset}", self.cp.run);
        self.cp.current_message = Some(id.clone());
        Some(id)
    }

    fn control_response(&mut self, frame: &Value, events: &mut Vec<Event>) {
        let response = &frame["response"];
        let id = response["request_id"].as_str().unwrap_or_default();
        let ok = response["subtype"] == "success";
        if self.cp.init_id.as_deref() == Some(id) && !self.cp.ready {
            self.cp.ready = true;
            if !ok {
                events.push(notice(
                    NoticeLevel::Error,
                    &format!(
                        "the agent's handshake failed: {}",
                        clip(response["error"].as_str().unwrap_or("no reason given"), 300)
                    ),
                ));
                return;
            }
            let body = &response["response"];
            // A process that resumes its cut-off turn by itself says so here, before any output.
            if body["session_state"] == "running" {
                self.activity();
            }
            self.cp.subscription_type = body["account"]["subscriptionType"]
                .as_str()
                .map(str::to_owned);
            self.cp.permission_mode = body["current_permission_mode"].as_str().map(str::to_owned);
            events.push(Event::ClaudeReady {
                claude_code_version: body["claude_code_version"].as_str().map(str::to_owned),
                capabilities: strings(&body["capabilities"]),
                models: body["models"]
                    .as_array()
                    .map(|models| {
                        models
                            .iter()
                            .filter_map(|m| {
                                Some(ServerModel {
                                    value: m["value"].as_str()?.to_owned(),
                                    display_name: m["displayName"].as_str().map(str::to_owned),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                subscription_type: self.cp.subscription_type.clone(),
                permission_mode: body["current_permission_mode"].as_str().map(str::to_owned),
            });
        } else if let Some(stop) = &mut self.cp.deferred_interrupt
            && stop.written
            && stop.request_id == id
        {
            // Claude Code took the held stop; output after this means it could not act on it yet.
            stop.answered = true;
        } else if let Some(awaited) = self.cp.awaiting.remove(id) {
            if !ok {
                events.push(notice(
                    NoticeLevel::Warn,
                    &format!(
                        "the agent refused a change: {}",
                        clip(response["error"].as_str().unwrap_or("no reason given"), 300)
                    ),
                ));
                return;
            }
            if let Awaiting::Mode { mode } = &awaited {
                self.cp.permission_mode = Some(mode.clone());
            }
            events.push(match awaited {
                Awaiting::Model { model } => Event::ClaudeSettings {
                    model: Some(model),
                    permission_mode: None,
                },
                Awaiting::Mode { mode } => Event::ClaudeSettings {
                    model: None,
                    permission_mode: Some(mode),
                },
            });
        }
    }

    fn system(&mut self, offset: u64, frame: &Value, events: &mut Vec<Event>) {
        match frame["subtype"].as_str() {
            Some("compact_boundary") => {
                let trigger = frame["compact_metadata"]["trigger"]
                    .as_str()
                    .unwrap_or("manual")
                    .to_owned();
                self.cp.compaction =
                    Some((format!("compaction:{}-{offset}", self.cp.run), trigger));
            }
            Some("init") => {
                if self.cp.running {
                    self.cp.turn_started = Some(true);
                }
                self.cp.permission_mode = frame["permissionMode"].as_str().map(str::to_owned);
                events.push(Event::ClaudeInit {
                    model: frame["model"].as_str().unwrap_or_default().to_owned(),
                    permission_mode: frame["permissionMode"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    claude_code_version: frame["claude_code_version"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    capabilities: strings(&frame["capabilities"]),
                    tools: strings(&frame["tools"]),
                    mcp_servers: frame["mcp_servers"]
                        .as_array()
                        .map(|servers| {
                            servers
                                .iter()
                                .map(|s| McpServer {
                                    name: s["name"].as_str().unwrap_or_default().to_owned(),
                                    status: s["status"].as_str().unwrap_or_default().to_owned(),
                                })
                                .collect()
                        })
                        .unwrap_or_default(),
                    subscription_type: self.cp.subscription_type.clone(),
                });
            }
            Some("status") => {
                // the CLI reports a mode switch (a plan approved) with a bare status frame that carries only the mode
                if let Some(mode) = frame["permissionMode"].as_str()
                    && self.cp.permission_mode.as_deref() != Some(mode)
                {
                    self.cp.permission_mode = Some(mode.to_owned());
                    events.push(Event::ClaudeSettings {
                        model: None,
                        permission_mode: Some(mode.to_owned()),
                    });
                }
                if let Some(status) = frame["status"].as_str() {
                    // a request in flight is a running turn, whoever started it
                    if status == "requesting" {
                        self.activity();
                    }
                    events.push(Event::ClaudeStatus {
                        status: status.to_owned(),
                    });
                }
            }
            Some("api_retry") => {
                // a request being retried is in flight too
                self.activity();
                events.push(Event::ClaudeRetry {
                    attempt: frame["attempt"].as_u64().unwrap_or(0) as u32,
                    max_retries: frame["max_retries"].as_u64().unwrap_or(0) as u32,
                    delay_ms: frame["retry_delay_ms"].as_f64().unwrap_or(0.0).max(0.0) as u64,
                    error_status: frame["error_status"].as_u64().map(|n| n as u32),
                    error: match &frame["error"] {
                        Value::Null => None,
                        Value::String(text) => Some(text.clone()),
                        other => Some(other.to_string()),
                    },
                });
            }
            _ => {}
        }
    }

    fn stream_event(&mut self, offset: u64, frame: &Value, events: &mut Vec<Event>) {
        self.activity();
        // A new message or block streams; the end of one cut short by a stop does not count.
        if matches!(
            frame["event"]["type"].as_str(),
            Some("message_start" | "content_block_start" | "content_block_delta")
        ) {
            self.output_after_stop();
        }
        if !frame["parent_tool_use_id"].is_null() {
            return; // a sub-agent's stream; its finished messages arrive as items
        }
        let event = &frame["event"];
        match event["type"].as_str() {
            Some("message_start") => {
                let id = event["message"]["id"].as_str().map(str::to_owned);
                self.cp.current_message = id;
            }
            Some("message_stop") => self.cp.current_message = None,
            Some("content_block_start") => {
                let Some(index) = event["index"].as_u64() else {
                    return;
                };
                let Some(message) = self
                    .cp
                    .current_message
                    .clone()
                    .or_else(|| self.orphan_message(offset))
                else {
                    return;
                };
                let kind = match event["content_block"]["type"].as_str() {
                    Some("text") => ItemKind::Assistant,
                    Some("thinking") => ItemKind::Thinking,
                    _ => return,
                };
                events.push(Event::ItemStarted {
                    item_id: format!("{message}:{index}"),
                    kind,
                });
            }
            Some("content_block_delta") => {
                let Some(index) = event["index"].as_u64() else {
                    return;
                };
                let delta = &event["delta"];
                let orphan = self.cp.current_message.is_none();
                let Some(message) = self
                    .cp
                    .current_message
                    .clone()
                    .or_else(|| self.orphan_message(offset))
                else {
                    return;
                };
                if orphan {
                    // no message_start was seen: the stream is joined in the middle of a block
                    let kind = if delta["type"] == "thinking_delta" {
                        ItemKind::Thinking
                    } else {
                        ItemKind::Assistant
                    };
                    events.push(Event::ItemStarted {
                        item_id: format!("{message}:{index}"),
                        kind,
                    });
                }
                let text = match delta["type"].as_str() {
                    Some("text_delta") => delta["text"].as_str(),
                    Some("thinking_delta") => delta["thinking"].as_str(),
                    _ => None,
                };
                if let Some(text) = text.filter(|t| !t.is_empty()) {
                    events.push(Event::ItemDelta {
                        item_id: format!("{message}:{index}"),
                        text: text.to_owned(),
                    });
                }
            }
            _ => {}
        }
    }

    fn assistant(&mut self, offset: u64, frame: &Value, events: &mut Vec<Event>) {
        self.activity();
        let message = &frame["message"];
        let parent = parent_of(frame);
        let id = message["id"]
            .as_str()
            .map_or_else(|| format!("msg-{}-{offset}", self.cp.run), str::to_owned);
        let mut next = self.block_count(&id);
        let blocks: Vec<Value> = match &message["content"] {
            Value::String(text) => vec![json!({"type": "text", "text": text})],
            Value::Array(blocks) => blocks.clone(),
            _ => Vec::new(),
        };
        for block in blocks {
            let item_id = format!("{id}:{next}");
            next += 1;
            let parent_tool_use_id = parent.clone();
            let item = match block["type"].as_str() {
                Some("text") => Item::Assistant {
                    item_id,
                    text: block["text"].as_str().unwrap_or_default().to_owned(),
                    complete: true,
                    parent_tool_use_id,
                    truncated: false,
                },
                Some("thinking") => Item::Thinking {
                    item_id,
                    text: block["thinking"].as_str().unwrap_or_default().to_owned(),
                    complete: true,
                    parent_tool_use_id,
                    truncated: false,
                },
                Some("tool_use") => Item::ToolUse {
                    item_id,
                    tool_name: block["name"].as_str().unwrap_or_default().to_owned(),
                    tool_use_id: block["id"].as_str().unwrap_or_default().to_owned(),
                    input: block["input"].clone(),
                    parent_tool_use_id,
                    truncated: false,
                },
                _ => continue,
            };
            events.push(Event::ItemCompleted { item });
        }
        self.set_block_count(id, next);
    }

    /// How many blocks of message `id` have been completed.
    fn block_count(&self, id: &str) -> u32 {
        self.cp
            .block_counts
            .iter()
            .find(|(m, _)| m == id)
            .map_or(0, |(_, n)| *n)
    }

    fn set_block_count(&mut self, id: String, count: u32) {
        let counts = &mut self.cp.block_counts;
        match counts.iter_mut().find(|(m, _)| *m == id) {
            Some(entry) => entry.1 = count,
            None => {
                counts.push((id, count));
                if counts.len() > 64 {
                    counts.remove(0);
                }
            }
        }
    }

    fn user(&mut self, offset: u64, index: usize, frame: &Value, events: &mut Vec<Event>) {
        let content = &frame["message"]["content"];
        let run = self.cp.run;
        let parent = parent_of(frame);
        let texts: Vec<(usize, String)> = match content {
            Value::String(text) => vec![(0, text.clone())],
            Value::Array(blocks) => blocks
                .iter()
                .enumerate()
                .filter(|(_, b)| b["type"] == "text")
                .map(|(i, b)| (i, b["text"].as_str().unwrap_or_default().to_owned()))
                .collect(),
            _ => Vec::new(),
        };
        if let Value::Array(blocks) = content {
            for block in blocks {
                if block["type"] == "tool_result" {
                    let tool_use_id = block["tool_use_id"].as_str().unwrap_or_default().to_owned();
                    events.push(Event::ItemCompleted {
                        item: Item::ToolResult {
                            item_id: format!("result:{tool_use_id}"),
                            tool_use_id,
                            text: flatten(&block["content"]),
                            is_error: block["is_error"].as_bool().unwrap_or(false),
                            parent_tool_use_id: parent.clone(),
                            truncated: false,
                        },
                    });
                }
            }
        }
        for (i, text) in texts {
            let item_id = format!("{run}-{offset}-{index}-{i}");
            let item = if parent.is_some() {
                // a subagent's prompt, under the call that started it
                Item::User {
                    item_id: format!("prompt:{item_id}"),
                    text: strip_command_tags(&text),
                    by: None,
                    parent_tool_use_id: parent.clone(),
                    manager_receipt_tag: None,
                    truncated: false,
                }
            } else if let Some((compaction_id, trigger)) = self
                .cp
                .compaction
                .clone()
                .filter(|_| is_summary(frame, &text))
            {
                self.cp.compaction = None;
                Item::Compaction {
                    item_id: compaction_id,
                    trigger,
                    text,
                    parent_tool_use_id: None,
                    truncated: false,
                }
            } else {
                let text = strip_command_tags(&text);
                if text.is_empty() {
                    continue;
                }
                // the CLI's own interruption notice names who asked for the interrupt
                let by = if text.contains("interrupted by user") {
                    self.cp.interrupted_by.take()
                } else {
                    None
                };
                Item::Notice {
                    item_id: format!("notice:{item_id}"),
                    text,
                    by,
                    parent_tool_use_id: None,
                    truncated: false,
                }
            };
            events.push(Event::ItemCompleted { item });
        }
    }

    fn result(&mut self, frame: &Value, events: &mut Vec<Event>) {
        // The turn is over. A request still open was not answered, so it is cancelled with the result.
        self.cancel_open(events);
        self.cp.turn_started = Some(false);
        self.clear_deferred_interrupt();
        let subtype = frame["subtype"].as_str().unwrap_or("unknown").to_owned();
        if let Some((item_id, trigger)) = self.cp.compaction.take() {
            events.push(Event::ItemCompleted {
                item: Item::Compaction {
                    item_id,
                    trigger,
                    text: String::new(),
                    parent_tool_use_id: None,
                    truncated: false,
                },
            });
        }
        events.push(Event::TurnCompleted {
            is_error: frame["is_error"].as_bool().unwrap_or(subtype != "success"),
            result: frame["result"].as_str().map(str::to_owned),
            terminal_reason: frame["terminal_reason"].as_str().map(str::to_owned),
            cost_usd: frame["total_cost_usd"].as_f64().unwrap_or(0.0),
            duration_ms: frame["duration_ms"].as_f64().unwrap_or(0.0).max(0.0) as u64,
            num_turns: frame["num_turns"].as_u64().unwrap_or(0) as u32,
            usage: if frame["usage"].is_null() {
                json!({})
            } else {
                frame["usage"].clone()
            },
            denials: frame["permission_denials"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
            subtype,
        });
        // the CLI counts turns: which sends this result consumed, and how many turns wait
        match frame["user_message_uuids"].as_array() {
            Some(consumed) => {
                for uuid in consumed.iter().filter_map(Value::as_str) {
                    if let Some(at) = self.cp.uuids.iter().position(|u| u == uuid) {
                        self.cp.uuids.remove(at);
                        self.cp.outstanding = self.cp.outstanding.saturating_sub(1);
                    }
                }
            }
            None => self.cp.outstanding = self.cp.outstanding.saturating_sub(1),
        }
        match frame["queued_turn_count"].as_u64() {
            Some(waiting) => {
                self.cp.running = waiting > 0;
                if waiting == 0 {
                    self.cp.outstanding = 0;
                    self.cp.uuids.clear();
                }
            }
            None => self.cp.running = self.cp.outstanding > 0,
        }
        self.cp.aborted = frame["terminal_reason"] == "aborted_tools";
        self.cp.current_message = None;
    }

    /// Resolves every request still open as cancelled. A later cancel for the same id finds nothing open.
    fn cancel_open(&mut self, events: &mut Vec<Event>) {
        for id in std::mem::take(&mut self.cp.open) {
            events.push(Event::ActionResolved {
                action_id: id,
                resolution: Resolution::Cancelled,
                by: None,
            });
        }
    }

    fn control_request(&mut self, frame: &Value, now: &Timestamp, events: &mut Vec<Event>) {
        let id = frame["request_id"].as_str().unwrap_or_default().to_owned();
        let request = &frame["request"];
        let subtype = request["subtype"].as_str().unwrap_or("(none)");
        if subtype != "can_use_tool" || request["tool_name"].as_str().is_none() || id.is_empty() {
            events.push(notice(NoticeLevel::Warn, &format!("the agent sent a control request of type {} that is not supported; it was answered with an error", clip(subtype, 80))));
            if !id.is_empty() {
                self.cp.unsupported.push((id, subtype.to_owned()));
            }
            return;
        }
        if self.cp.open.contains(&id) {
            return;
        }
        self.activity();
        let tool_name = request["tool_name"].as_str().unwrap_or_default().to_owned();
        let input = request["input"].clone();
        let kind = match tool_name.as_str() {
            "AskUserQuestion" => ActionKind::Question,
            "ExitPlanMode" => ActionKind::Plan,
            _ => ActionKind::Permission,
        };
        let questions = (kind == ActionKind::Question)
            .then(|| {
                input["questions"].as_array().map(|list| {
                    list.iter()
                        .filter_map(|q| serde_json::from_value::<Question>(q.clone()).ok())
                        .collect()
                })
            })
            .flatten();
        let action = PendingAction {
            action_id: id.clone(),
            kind,
            title: request["display_name"]
                .as_str()
                .unwrap_or(&tool_name)
                .to_owned(),
            tool_name,
            tool_use_id: request["tool_use_id"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            description: request["description"].as_str().map(str::to_owned),
            reason: request["decision_reason"]
                .as_str()
                .map(strip_escapes)
                .filter(|r| !r.is_empty()),
            questions,
            plan: (kind == ActionKind::Plan)
                .then(|| input["plan"].as_str().map(str::to_owned))
                .flatten(),
            suggestions: request["permission_suggestions"].as_array().cloned(),
            default_to_no: request["default_to_no"].as_bool(),
            suppress_always_allow: request["suppress_always_allow_rule"].as_bool(),
            requires_user_interaction: request["requires_user_interaction"].as_bool(),
            agent_id: request["agent_id"].as_str().map(str::to_owned),
            input_sha256: fingerprint(&input),
            truncated: false,
            requested_at: now.clone(),
            input,
        };
        self.cp.open.push(id);
        events.push(Event::ActionRequested { action });
    }
}

/// The tool call a frame happened under: its `parent_tool_use_id`, null for the main conversation.
/// The hex SHA-256 of an input's JSON text.
pub fn fingerprint(input: &Value) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(serde_json::to_vec(input).unwrap_or_default());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn parent_of(frame: &Value) -> Option<String> {
    frame["parent_tool_use_id"].as_str().map(str::to_owned)
}

/// Whether a main-conversation user message is the summary a compaction leaves behind.
fn is_summary(frame: &Value, text: &str) -> bool {
    frame["isSynthetic"].as_bool().unwrap_or(false)
        || text.starts_with("This session is being continued from a previous conversation")
}

/// `text` without the CLI's command wrappers: the output of `<local-command-stdout>` and `<local-command-stderr>`,
/// the name and arguments of a command, and nothing for its message.
pub fn strip_command_tags(text: &str) -> String {
    let mut out = text.to_owned();
    for tag in [
        "local-command-stdout",
        "local-command-stderr",
        "command-name",
        "command-args",
    ] {
        let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
        while let Some(start) = out.find(&open) {
            let inner_start = start + open.len();
            let Some(len) = out[inner_start..].find(&close) else {
                break;
            };
            let mut inner = out[inner_start..inner_start + len].trim().to_owned();
            if tag == "command-name" && !inner.is_empty() {
                inner.push(' '); // the command and its arguments read as one line
            }
            out.replace_range(start..inner_start + len + close.len(), &inner);
        }
    }
    while let (Some(start), Some(end)) = (
        out.find("<command-message>"),
        out.find("</command-message>"),
    ) {
        if end < start {
            break;
        }
        out.replace_range(start..end + "</command-message>".len(), "");
    }
    out.trim().to_owned()
}

fn rate_limit(frame: &Value, events: &mut Vec<Event>) {
    let info = &frame["rate_limit_info"];
    let timestamp = |value: &Value| {
        let seconds = value.as_f64()?;
        Timestamp::from_unix(if seconds > 1e11 {
            seconds / 1000.0
        } else {
            seconds
        })
    };
    let kind = info["rateLimitType"].as_str().map(str::to_owned);
    let windows: Vec<RateLimitWindow> = info["unifiedWindows"]
        .as_object()
        .map(|windows| {
            windows
                .iter()
                .map(|(name, w)| RateLimitWindow {
                    name: name.clone(),
                    utilization: w["utilization"].as_f64(),
                    resets_at: timestamp(&w["resetsAt"]),
                    status: w["status"].as_str().map(str::to_owned),
                })
                .collect()
        })
        .unwrap_or_default();
    let utilization = kind
        .as_ref()
        .and_then(|k| windows.iter().find(|w| &w.name == k))
        .and_then(|w| w.utilization);
    events.push(Event::ClaudeRateLimit {
        status: info["status"].as_str().unwrap_or("unknown").to_owned(),
        rate_limit_type: kind,
        utilization,
        resets_at: timestamp(&info["resetsAt"]),
        windows,
    });
}

fn notice(level: NoticeLevel, text: &str) -> Event {
    Event::Notice {
        level,
        text: clip(text, MAX_NOTICE),
    }
}

fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut clipped: String = text.chars().take(max).collect();
    clipped.push('…');
    clipped
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn text_lines(data: &[u8]) -> impl Iterator<Item = &str> {
    data.split(|b| *b == b'\n')
        .filter(|l| !l.is_empty())
        .filter_map(|l| {
            std::str::from_utf8(l)
                .ok()
                .or(Some(""))
                .filter(|s| !s.is_empty())
        })
}

/// The text of a message's content: a string as it is, text blocks joined by newlines, anything else as JSON.
fn flatten(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .map(|b| match b["text"].as_str() {
                Some(text) => text.to_owned(),
                None => b.to_string(),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// `text` without terminal escape sequences and control characters (newlines and tabs stay).
pub fn strip_escapes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    for next in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    while let Some(next) = chars.next() {
                        if next == '\u{7}'
                            || (next == '\u{1b}' && chars.next_if_eq(&'\\').is_some())
                        {
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\n' | '\t' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}
