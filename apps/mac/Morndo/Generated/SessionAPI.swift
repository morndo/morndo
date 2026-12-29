// Generated from crates/session-api/schema/session.schema.json by packages/session-api/scripts/generate-swift.ts. Do not edit.

import Foundation

enum SessionAPI {}

extension SessionAPI {
    /// An arbitrary JSON value carried by the protocol.
    enum JSONValue: Codable, Hashable, Sendable {
        case null
        case bool(Bool)
        case integer(Int64)
        case unsigned(UInt64)
        case number(Double)
        case string(String)
        case array([JSONValue])
        case object([String: JSONValue])

        init(from decoder: any Decoder) throws {
            let container = try decoder.singleValueContainer()
            if container.decodeNil() { self = .null }
            else if let value = try? container.decode(Bool.self) { self = .bool(value) }
            else if let value = try? container.decode(Int64.self) { self = .integer(value) }
            else if let value = try? container.decode(UInt64.self) { self = .unsigned(value) }
            else if let value = try? container.decode(Double.self) { self = .number(value) }
            else if let value = try? container.decode(String.self) { self = .string(value) }
            else if let value = try? container.decode([JSONValue].self) { self = .array(value) }
            else { self = .object(try container.decode([String: JSONValue].self)) }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .null: try container.encodeNil()
            case .bool(let value): try container.encode(value)
            case .integer(let value): try container.encode(value)
            case .unsigned(let value): try container.encode(value)
            case .number(let value): try container.encode(value)
            case .string(let value): try container.encode(value)
            case .array(let value): try container.encode(value)
            case .object(let value): try container.encode(value)
            }
        }
    }

    /// What an action asks for.
    enum ActionKind: Codable, Hashable, Sendable {
        case permission
        case question
        case plan
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "permission": self = .permission
            case "question": self = .question
            case "plan": self = .plan
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .permission:
                try container.encode("permission")
            case .question:
                try container.encode("question")
            case .plan:
                try container.encode("plan")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// `session.action` params.
    struct ActionParams: Codable, Hashable, Sendable {
        /// The open action.
        var actionId: String
        /// The session.
        var sessionId: String
    }

    /// `session.action` result.
    struct ActionResult: Codable, Hashable, Sendable {
        /// The open action, whole: nothing cut.
        var action: PendingAction
    }

    /// Grant a permission, optionally with an edited input and a request to remember it.
    struct AnswerAllow: Codable, Hashable, Sendable {
        /// The action's `inputSha256`, required when the action's input is cut anywhere.
        var inputSha256: String? = nil
        /// Whether to apply the suggested rules.
        var remember: Bool? = nil
        /// An input to use instead of the original.
        var updatedInput: JSONValue? = nil
    }

    /// Decline a permission or a question, with words for Claude.
    struct AnswerDeny: Codable, Hashable, Sendable {
        /// What to tell Claude.
        var message: String
    }

    /// Answer every question, by question text.
    struct AnswerAnswers: Codable, Hashable, Sendable {
        /// The answers.
        var answers: [String: AnswerValue]
    }

    /// Approve a plan.
    struct AnswerApprovePlan: Codable, Hashable, Sendable {
        /// The action's `inputSha256`, required when the plan is cut anywhere.
        var inputSha256: String? = nil
    }

    /// Reject a plan with feedback.
    struct AnswerRejectPlan: Codable, Hashable, Sendable {
        /// What to change.
        var feedback: String
    }

    /// A person's answer to a pending action.
    enum Answer: Codable, Hashable, Sendable {
        case allow(AnswerAllow)
        case deny(AnswerDeny)
        case answers(AnswerAnswers)
        case approvePlan(AnswerApprovePlan)
        case rejectPlan(AnswerRejectPlan)
        case unknown(String)

        private enum TagKey: String, CodingKey { case tag = "kind" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "allow": self = .allow(try AnswerAllow(from: decoder))
            case "deny": self = .deny(try AnswerDeny(from: decoder))
            case "answers": self = .answers(try AnswerAnswers(from: decoder))
            case "approvePlan": self = .approvePlan(try AnswerApprovePlan(from: decoder))
            case "rejectPlan": self = .rejectPlan(try AnswerRejectPlan(from: decoder))
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .allow(let value):
                try container.encode("allow", forKey: .tag)
                try value.encode(to: encoder)
            case .deny(let value):
                try container.encode("deny", forKey: .tag)
                try value.encode(to: encoder)
            case .answers(let value):
                try container.encode("answers", forKey: .tag)
                try value.encode(to: encoder)
            case .approvePlan(let value):
                try container.encode("approvePlan", forKey: .tag)
                try value.encode(to: encoder)
            case .rejectPlan(let value):
                try container.encode("rejectPlan", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag): try container.encode(tag, forKey: .tag)
            }
        }
    }

    /// What `session.answer` takes.
    struct AnswerParams: Codable, Hashable, Sendable {
        /// The action to answer.
        var actionId: String
        /// The answer.
        var answer: Answer
        /// Names this call, as `session.send`'s does: a repeat returns the first outcome and answers nothing again.
        var idempotencyKey: String? = nil
        /// The session.
        var sessionId: String
    }

    /// The answer to one question: free text or a list of chosen labels.
    enum AnswerValue: Codable, Hashable, Sendable {
        case text(String)
        case choices([String])

        init(from decoder: any Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let value = try? container.decode(String.self) { self = .text(value); return }
            self = .choices(try container.decode([String].self))
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .text(let value): try container.encode(value)
            case .choices(let value): try container.encode(value)
            }
        }
    }

    /// What the Claude Code process reports about itself.
    struct ClaudeInfo: Codable, Hashable, Sendable {
        /// The model in use.
        var model: String? = nil
        /// The permission mode in force.
        var permissionMode: String? = nil
    }

    /// Options for a claude session.
    struct ClaudeOptions: Codable, Hashable, Sendable {
        /// `--add-dir`, once per folder.
        var addDirs: [String]? = nil
        /// `--allowedTools`.
        var allowedTools: [String]? = nil
        /// `--append-system-prompt`.
        var appendSystemPrompt: String? = nil
        /// `--disallowedTools`.
        var disallowedTools: [String]? = nil
        /// `--effort`.
        var effort: String? = nil
        /// `--model`.
        var model: String? = nil
        /// `--permission-mode`.
        var permissionMode: String? = nil
        /// A Claude Code session id to continue (`--resume`); it becomes the session's id.
        var resume: String? = nil
        /// `--setting-sources`, for example `user,project`.
        var settingSources: String? = nil
    }

    /// The client's name and version.
    struct ClientInfo: Codable, Hashable, Sendable {
        /// The name; it is what `action.resolved` reports in `by`. On the socket it is the client's own word; a relay
        /// that serves several people (the hub) sets it to the person who answered.
        var name: String
        /// The version.
        var version: String
    }

    /// What `session.create` takes.
    struct CreateParams: Codable, Hashable, Sendable {
        /// The account this session belongs to. `main` names the default config folder (no `CLAUDE_CONFIG_DIR`).
        var account: String? = nil
        /// Options of the claude engine.
        var claude: ClaudeOptions? = nil
        /// The working directory; it must exist.
        var cwd: String
        /// The engine to run.
        var engine: Engine
        /// Environment variables added to the daemon's for the process. The values reach the process and
        /// nothing else: they are not stored and never sent to a client. `CLAUDE_CONFIG_DIR` is the exception
        /// the daemon keeps: it is the account's config folder, not a secret, and a restart needs it.
        var env: [String: String]? = nil
        /// Names this call. A repeat with the same parameters returns the session the first call made, also after a daemon
        /// restart. Different parameters return InvalidParams. Only environment variable names count toward the match.
        /// At most 512 bytes, no control characters.
        var idempotencyKey: String? = nil
        /// Options of the terminal engine; required for it.
        var pty: PtyOptions? = nil
        /// A name for people.
        var title: String? = nil
    }

    /// The cursor position of a screen.
    struct Cursor: Codable, Hashable, Sendable {
        /// Zero-based column.
        var col: UInt16
        /// Zero-based row.
        var row: UInt16
    }

    /// Which engine runs a session.
    enum Engine: Codable, Hashable, Sendable {
        case claude
        case pty
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "claude": self = .claude
            case "pty": self = .pty
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .claude:
                try container.encode("claude")
            case .pty:
                try container.encode("pty")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// Whether the engine is ready to start a session.
    enum EngineReadiness: Codable, Hashable, Sendable {
        case ok
        case missing
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "ok": self = .ok
            case "missing": self = .missing
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ok:
                try container.encode("ok")
            case .missing:
                try container.encode("missing")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// `engine.status` params.
    struct EngineStatusParams: Codable, Hashable, Sendable {
        /// The engine to check. Engines without a readiness check answer unknown.
        var engine: String
    }

    /// `engine.status` result.
    struct EngineStatusResult: Codable, Hashable, Sendable {
        /// Readiness in the daemon's session launch environment.
        var readiness: EngineReadiness
    }

    /// An error object inside a response.
    struct ErrorObject: Codable, Hashable, Sendable {
        /// One of the codes in [`ErrorCode`].
        var code: Int32
        /// Extra detail for programs, when there is some.
        var data: JSONValue? = nil
        /// A short sentence for people.
        var message: String
    }

    /// The session's state changed.
    struct EventState: Codable, Hashable, Sendable {
        /// The new state.
        var state: SessionState
    }

    /// The process started.
    struct EventStarted: Codable, Hashable, Sendable {
        /// Its process id.
        var pid: UInt32
    }

    /// The process ended.
    struct EventExited: Codable, Hashable, Sendable {
        /// The exit code, when it exited by itself.
        var code: Int32? = nil
        /// The signal name, when a signal ended it.
        var signal: String? = nil
    }

    /// The assistant began a text or reasoning block.
    struct EventItemStarted: Codable, Hashable, Sendable {
        /// The item's id.
        var itemId: String
        /// Its kind.
        var kind: ItemKind
    }

    /// More text for a streaming item.
    struct EventItemDelta: Codable, Hashable, Sendable {
        /// The item's id.
        var itemId: String
        /// The added text.
        var text: String
    }

    /// An item is complete.
    struct EventItemCompleted: Codable, Hashable, Sendable {
        /// The item.
        var item: Item
    }

    /// Claude Code finished its handshake.
    struct EventClaudeReady: Codable, Hashable, Sendable {
        /// Its capability flags.
        var capabilities: [String]
        /// The Claude Code version.
        var claudeCodeVersion: String? = nil
        /// The models it offers.
        var models: [ServerModel]
        /// The permission mode in force.
        var permissionMode: String? = nil
        /// The account's plan, such as `Claude Max`. The account's email and organisation are dropped.
        var subscriptionType: String? = nil
    }

    /// Claude Code announced a turn (`system/init`).
    struct EventClaudeInit: Codable, Hashable, Sendable {
        /// Its capability flags.
        var capabilities: [String]
        /// The Claude Code version.
        var claudeCodeVersion: String
        /// The MCP servers and their status.
        var mcpServers: [McpServer]
        /// The model.
        var model: String
        /// The permission mode.
        var permissionMode: String
        /// The account's plan.
        var subscriptionType: String? = nil
        /// The tools available.
        var tools: [String]
    }

    /// A client interrupted the turn.
    struct EventInterrupted: Codable, Hashable, Sendable {
        /// The client name of the connection that asked; from its own identity, never from a parameter.
        var by: String? = nil
    }

    /// The model or permission mode changed.
    struct EventClaudeSettings: Codable, Hashable, Sendable {
        /// The new model.
        var model: String? = nil
        /// The new permission mode.
        var permissionMode: String? = nil
    }

    /// Claude Code's status line, such as `requesting`.
    struct EventClaudeStatus: Codable, Hashable, Sendable {
        /// The status.
        var status: String
    }

    /// Claude Code is retrying an API call.
    struct EventClaudeRetry: Codable, Hashable, Sendable {
        /// The attempt number.
        var attempt: UInt32
        /// The wait before the next attempt, in milliseconds.
        var delayMs: UInt64
        /// The failure.
        var error: String? = nil
        /// The HTTP status of the failure.
        var errorStatus: UInt32? = nil
        /// The most attempts it will make.
        var maxRetries: UInt32
    }

    /// The subscription's rate-limit state.
    struct EventClaudeRateLimit: Codable, Hashable, Sendable {
        /// The window the status is about, such as `seven_day`.
        var rateLimitType: String? = nil
        /// When that window resets.
        var resetsAt: Timestamp? = nil
        /// `allowed`, `allowed_warning` or `rejected`.
        var status: String
        /// The share of that window used, 0 to 1.
        var utilization: Double? = nil
        /// Every window Claude Code reported.
        var windows: [RateLimitWindow]
    }

    /// A turn is over.
    struct EventTurnCompleted: Codable, Hashable, Sendable {
        /// The session's total cost so far, in US dollars.
        var costUsd: Double
        /// The tool uses that were denied.
        var denials: [JSONValue?]
        /// How long the turn took, in milliseconds.
        var durationMs: UInt64
        /// Whether the turn failed or was interrupted.
        var isError: Bool
        /// How many model turns it took.
        var numTurns: UInt32
        /// The final text, when there is one.
        var result: String? = nil
        /// Claude Code's result subtype, such as `success`.
        var subtype: String
        /// Why the turn stopped.
        var terminalReason: String? = nil
        /// Token usage as Claude Code reported it.
        var usage: JSONValue
    }

    /// An action needs an answer.
    struct EventActionRequested: Codable, Hashable, Sendable {
        /// The action.
        var action: PendingAction
    }

    /// An action is over.
    struct EventActionResolved: Codable, Hashable, Sendable {
        /// The action.
        var actionId: String
        /// The name of the client that answered, when a client did.
        var by: String? = nil
        /// How it ended.
        var resolution: Resolution
    }

    /// A note for the record: a frame Claude Code sent that this version does not know, a line that was
    /// not JSON, or something the runtime did.
    struct EventNotice: Codable, Hashable, Sendable {
        /// How serious it is.
        var level: NoticeLevel
        /// What happened.
        var text: String
    }

    /// Output of a terminal program.
    struct EventOutput: Codable, Hashable, Sendable {
        /// The bytes, base64.
        var data: String
    }

    /// A terminal was resized.
    struct EventResized: Codable, Hashable, Sendable {
        /// Width in columns.
        var cols: UInt16
        /// Height in rows.
        var rows: UInt16
    }

    /// Something that happened in a session.
    enum Event: Codable, Hashable, Sendable {
        case state(EventState)
        case started(EventStarted)
        case exited(EventExited)
        case itemStarted(EventItemStarted)
        case itemDelta(EventItemDelta)
        case itemCompleted(EventItemCompleted)
        case claudeReady(EventClaudeReady)
        case claudeInit(EventClaudeInit)
        case interrupted(EventInterrupted)
        case claudeSettings(EventClaudeSettings)
        case claudeStatus(EventClaudeStatus)
        case claudeRetry(EventClaudeRetry)
        case claudeRateLimit(EventClaudeRateLimit)
        case turnCompleted(EventTurnCompleted)
        case actionRequested(EventActionRequested)
        case actionResolved(EventActionResolved)
        case notice(EventNotice)
        case output(EventOutput)
        case resized(EventResized)
        case unknown(String)

        private enum TagKey: String, CodingKey { case tag = "type" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "state": self = .state(try EventState(from: decoder))
            case "started": self = .started(try EventStarted(from: decoder))
            case "exited": self = .exited(try EventExited(from: decoder))
            case "item.started": self = .itemStarted(try EventItemStarted(from: decoder))
            case "item.delta": self = .itemDelta(try EventItemDelta(from: decoder))
            case "item.completed": self = .itemCompleted(try EventItemCompleted(from: decoder))
            case "claude.ready": self = .claudeReady(try EventClaudeReady(from: decoder))
            case "claude.init": self = .claudeInit(try EventClaudeInit(from: decoder))
            case "interrupted": self = .interrupted(try EventInterrupted(from: decoder))
            case "claude.settings": self = .claudeSettings(try EventClaudeSettings(from: decoder))
            case "claude.status": self = .claudeStatus(try EventClaudeStatus(from: decoder))
            case "claude.retry": self = .claudeRetry(try EventClaudeRetry(from: decoder))
            case "claude.rateLimit": self = .claudeRateLimit(try EventClaudeRateLimit(from: decoder))
            case "turn.completed": self = .turnCompleted(try EventTurnCompleted(from: decoder))
            case "action.requested": self = .actionRequested(try EventActionRequested(from: decoder))
            case "action.resolved": self = .actionResolved(try EventActionResolved(from: decoder))
            case "notice": self = .notice(try EventNotice(from: decoder))
            case "output": self = .output(try EventOutput(from: decoder))
            case "resized": self = .resized(try EventResized(from: decoder))
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .state(let value):
                try container.encode("state", forKey: .tag)
                try value.encode(to: encoder)
            case .started(let value):
                try container.encode("started", forKey: .tag)
                try value.encode(to: encoder)
            case .exited(let value):
                try container.encode("exited", forKey: .tag)
                try value.encode(to: encoder)
            case .itemStarted(let value):
                try container.encode("item.started", forKey: .tag)
                try value.encode(to: encoder)
            case .itemDelta(let value):
                try container.encode("item.delta", forKey: .tag)
                try value.encode(to: encoder)
            case .itemCompleted(let value):
                try container.encode("item.completed", forKey: .tag)
                try value.encode(to: encoder)
            case .claudeReady(let value):
                try container.encode("claude.ready", forKey: .tag)
                try value.encode(to: encoder)
            case .claudeInit(let value):
                try container.encode("claude.init", forKey: .tag)
                try value.encode(to: encoder)
            case .interrupted(let value):
                try container.encode("interrupted", forKey: .tag)
                try value.encode(to: encoder)
            case .claudeSettings(let value):
                try container.encode("claude.settings", forKey: .tag)
                try value.encode(to: encoder)
            case .claudeStatus(let value):
                try container.encode("claude.status", forKey: .tag)
                try value.encode(to: encoder)
            case .claudeRetry(let value):
                try container.encode("claude.retry", forKey: .tag)
                try value.encode(to: encoder)
            case .claudeRateLimit(let value):
                try container.encode("claude.rateLimit", forKey: .tag)
                try value.encode(to: encoder)
            case .turnCompleted(let value):
                try container.encode("turn.completed", forKey: .tag)
                try value.encode(to: encoder)
            case .actionRequested(let value):
                try container.encode("action.requested", forKey: .tag)
                try value.encode(to: encoder)
            case .actionResolved(let value):
                try container.encode("action.resolved", forKey: .tag)
                try value.encode(to: encoder)
            case .notice(let value):
                try container.encode("notice", forKey: .tag)
                try value.encode(to: encoder)
            case .output(let value):
                try container.encode("output", forKey: .tag)
                try value.encode(to: encoder)
            case .resized(let value):
                try container.encode("resized", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag): try container.encode(tag, forKey: .tag)
            }
        }
    }

    /// An event with its place in the session's record. It is the params of every `session.event`
    /// notification.
    struct EventEnvelope: Codable, Hashable, Sendable {
        /// When the event was recorded.
        var at: Timestamp
        /// The event.
        var event: Event
        /// The event's sequence number: 1 for the first, never reused, no gaps.
        var seq: UInt64
        /// The session.
        var sessionId: String
    }

    /// How a session's process ended.
    struct ExitInfo: Codable, Hashable, Sendable {
        /// When the exit was noticed.
        var at: Timestamp
        /// The exit code, when the process exited by itself.
        var code: Int32? = nil
        /// The signal name, such as `SIGKILL`, when a signal ended it.
        var signal: String? = nil
    }

    /// `session.history` params.
    struct HistoryParams: Codable, Hashable, Sendable {
        /// Return the items before this one (an `itemId`); without it, the newest.
        var before: String? = nil
        /// At most this many items (default 50, most 200).
        var limit: UInt32? = nil
        /// The session.
        var sessionId: String
    }

    /// `session.history` result.
    struct HistoryResult: Codable, Hashable, Sendable {
        /// The items, oldest first; item text over 64 KiB is cut and marked `truncated`.
        var items: [Item]
        /// Whether there are items older than the first returned.
        var more: Bool
    }

    /// `initialize` params.
    struct InitializeParams: Codable, Hashable, Sendable {
        /// The client.
        var client: ClientInfo
        /// The protocol version the client speaks; the major number must match the server's.
        var protocolVersion: String
    }

    /// `initialize` result.
    struct InitializeResult: Codable, Hashable, Sendable {
        /// The engines it offers.
        var engines: [String]
        /// The protocol version the server speaks.
        var protocolVersion: String
        /// The server.
        var server: ServerInfo
    }

    /// `session.input` params.
    struct InputParams: Codable, Hashable, Sendable {
        /// The bytes to type, base64.
        var data: String
        /// The session.
        var sessionId: String
    }

    /// What a `session.interrupt` did.
    enum InterruptOutcome: Codable, Hashable, Sendable {
        case now
        case atStart
        case nothing
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "now": self = .now
            case "at-start": self = .atStart
            case "nothing": self = .nothing
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .now:
                try container.encode("now")
            case .atStart:
                try container.encode("at-start")
            case .nothing:
                try container.encode("nothing")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// `session.interrupt` params.
    struct InterruptParams: Codable, Hashable, Sendable {
        /// Names this call, as `session.send`'s does: a repeat returns the first outcome and stops nothing again.
        var idempotencyKey: String? = nil
        /// The session.
        var sessionId: String
    }

    /// `session.interrupt` result: what the stop did.
    struct InterruptResult: Codable, Hashable, Sendable {
        /// What the stop did. Every server of protocol 1.4.0 or later sends it; an earlier one answered `{}`.
        var stopped: InterruptOutcome? = nil
    }

    /// A message a client sent, or a subagent's prompt.
    struct ItemUser: Codable, Hashable, Sendable {
        /// The client name of the connection that sent it; null for a subagent's prompt and anything else Claude
        /// Code wrote. It comes from the connection's own identity, never from a parameter.
        var by: String? = nil
        /// The item's id.
        var itemId: String
        /// The hub's send receipt for an owner message echoed through the Manager session relay.
        var managerReceiptTag: String? = nil
        /// The tool call it happened under.
        var parentToolUseId: String? = nil
        /// The message.
        var text: String
        /// Whether the text was cut.
        var truncated: Bool? = nil
    }

    /// Text of the assistant. `itemId` is `<message id>:<block index>`, the same while it streams.
    struct ItemAssistant: Codable, Hashable, Sendable {
        /// Whether the text is final.
        var complete: Bool
        /// The item's id.
        var itemId: String
        /// The tool call it happened under.
        var parentToolUseId: String? = nil
        /// The text so far, or all of it when `complete`.
        var text: String
        /// Whether the text was cut.
        var truncated: Bool? = nil
    }

    /// Reasoning of the assistant.
    struct ItemThinking: Codable, Hashable, Sendable {
        /// Whether the text is final.
        var complete: Bool
        /// The item's id.
        var itemId: String
        /// The tool call it happened under.
        var parentToolUseId: String? = nil
        /// The text so far, or all of it when `complete`.
        var text: String
        /// Whether the text was cut.
        var truncated: Bool? = nil
    }

    /// A tool call.
    struct ItemToolUse: Codable, Hashable, Sendable {
        /// The call's input; when cut, a string holding its first 64 KiB.
        var input: JSONValue
        /// The item's id.
        var itemId: String
        /// The tool call it happened under.
        var parentToolUseId: String? = nil
        /// The tool.
        var toolName: String
        /// The call's id.
        var toolUseId: String
        /// Whether the input was cut.
        var truncated: Bool? = nil
    }

    /// The result of a tool call.
    struct ItemToolResult: Codable, Hashable, Sendable {
        /// Whether the tool failed.
        var isError: Bool
        /// The item's id.
        var itemId: String
        /// The tool call it happened under.
        var parentToolUseId: String? = nil
        /// The result as text.
        var text: String
        /// The call this answers.
        var toolUseId: String
        /// Whether the text was cut.
        var truncated: Bool? = nil
    }

    /// Something Claude Code said outside the conversation, such as "[Request interrupted by user]".
    struct ItemNotice: Codable, Hashable, Sendable {
        /// For the CLI's interruption notice, the client name of the connection that interrupted; otherwise null.
        var by: String? = nil
        /// The item's id.
        var itemId: String
        /// The tool call it happened under.
        var parentToolUseId: String? = nil
        /// What it said, without the CLI's command tags.
        var text: String
        /// Whether the text was cut.
        var truncated: Bool? = nil
    }

    /// The conversation was compacted: the earlier part is replaced by a summary.
    struct ItemCompaction: Codable, Hashable, Sendable {
        /// The item's id.
        var itemId: String
        /// The tool call it happened under.
        var parentToolUseId: String? = nil
        /// The summary Claude Code kept.
        var text: String
        /// What started it: `manual` or `auto`.
        var trigger: String
        /// Whether the text was cut.
        var truncated: Bool? = nil
    }

    /// One entry of a conversation. Every item names the tool call it happened under (`parentToolUseId`, null for the
    /// main conversation), so a subagent's work nests under its call. `truncated` is set on an item whose text or
    /// input was cut to 64 KiB for a snapshot or a history page; `session.item` returns it whole.
    enum Item: Codable, Hashable, Sendable {
        case user(ItemUser)
        case assistant(ItemAssistant)
        case thinking(ItemThinking)
        case toolUse(ItemToolUse)
        case toolResult(ItemToolResult)
        case notice(ItemNotice)
        case compaction(ItemCompaction)
        case unknown(String)

        private enum TagKey: String, CodingKey { case tag = "kind" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "user": self = .user(try ItemUser(from: decoder))
            case "assistant": self = .assistant(try ItemAssistant(from: decoder))
            case "thinking": self = .thinking(try ItemThinking(from: decoder))
            case "toolUse": self = .toolUse(try ItemToolUse(from: decoder))
            case "toolResult": self = .toolResult(try ItemToolResult(from: decoder))
            case "notice": self = .notice(try ItemNotice(from: decoder))
            case "compaction": self = .compaction(try ItemCompaction(from: decoder))
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .user(let value):
                try container.encode("user", forKey: .tag)
                try value.encode(to: encoder)
            case .assistant(let value):
                try container.encode("assistant", forKey: .tag)
                try value.encode(to: encoder)
            case .thinking(let value):
                try container.encode("thinking", forKey: .tag)
                try value.encode(to: encoder)
            case .toolUse(let value):
                try container.encode("toolUse", forKey: .tag)
                try value.encode(to: encoder)
            case .toolResult(let value):
                try container.encode("toolResult", forKey: .tag)
                try value.encode(to: encoder)
            case .notice(let value):
                try container.encode("notice", forKey: .tag)
                try value.encode(to: encoder)
            case .compaction(let value):
                try container.encode("compaction", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag): try container.encode(tag, forKey: .tag)
            }
        }
    }

    /// The kind of an item that is being streamed.
    enum ItemKind: Codable, Hashable, Sendable {
        case assistant
        case thinking
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "assistant": self = .assistant
            case "thinking": self = .thinking
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .assistant:
                try container.encode("assistant")
            case .thinking:
                try container.encode("thinking")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// `session.item` params.
    struct ItemParams: Codable, Hashable, Sendable {
        /// The item.
        var itemId: String
        /// The session.
        var sessionId: String
    }

    /// `session.item` result.
    struct ItemResult: Codable, Hashable, Sendable {
        /// The item, whole.
        var item: Item
    }

    /// `session.list` result.
    struct ListResult: Codable, Hashable, Sendable {
        /// Every session, oldest first.
        var sessions: [SessionInfo]
    }

    /// An MCP server and whether it connected.
    struct McpServer: Codable, Hashable, Sendable {
        /// The server's name.
        var name: String
        /// Its status, such as `connected`.
        var status: String
    }

    /// How serious a notice is.
    enum NoticeLevel: Codable, Hashable, Sendable {
        case info
        case warn
        case error
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "info": self = .info
            case "warn": self = .warn
            case "error": self = .error
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .info:
                try container.encode("info")
            case .warn:
                try container.encode("warn")
            case .error:
                try container.encode("error")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// Something a session waits for a person to decide.
    struct PendingAction: Codable, Hashable, Sendable {
        /// The action's id (Claude Code's request id); stable across daemon restarts.
        var actionId: String
        /// The subagent that asks, when Claude Code names one.
        var agentId: String? = nil
        /// Whether "no" should be the preselected answer.
        var defaultToNo: Bool? = nil
        /// What the tool is about to do, such as a file name or a command's purpose.
        var description: String? = nil
        /// The tool's input, exactly as Claude Code sent it.
        var input: JSONValue
        /// The hex SHA-256 of the whole input as the daemon holds it (its JSON text). An `allow` or `approvePlan` of an
        /// action whose input is cut anywhere (over 64 KiB) must carry it back, which proves the whole request was
        /// fetched (`session.action`) and shown.
        var inputSha256: String? = nil
        /// What it asks for.
        var kind: ActionKind
        /// The plan, markdown, of a plan action.
        var plan: String? = nil
        /// The questions of a question action.
        var questions: [Question]? = nil
        /// Why Claude Code asks, with escape codes stripped.
        var reason: String? = nil
        /// When the action was requested.
        var requestedAt: Timestamp
        /// Whether the person must decide; no automatic answer fits.
        var requiresUserInteraction: Bool? = nil
        /// Permission rules Claude Code suggests remembering.
        var suggestions: [JSONValue?]? = nil
        /// Whether remembering the decision is not offered.
        var suppressAlwaysAllow: Bool? = nil
        /// A short title for people, the tool's display name.
        var title: String
        /// The tool concerned.
        var toolName: String
        /// The tool call concerned.
        var toolUseId: String
        /// Whether `input` (and `plan`) were cut to 64 KiB for this view. The live `action.requested` event carries
        /// them whole, and answering hands Claude Code the original.
        var truncated: Bool? = nil
    }

    /// Options for a terminal session.
    struct PtyOptions: Codable, Hashable, Sendable {
        /// Terminal width in columns.
        var cols: UInt16
        /// The program and its arguments.
        var command: [String]
        /// Terminal height in rows.
        var rows: UInt16
    }

    /// One question of an `AskUserQuestion` action.
    struct Question: Codable, Hashable, Sendable {
        /// A short label.
        var header: String? = nil
        /// Whether several choices may be given.
        var multiSelect: Bool? = nil
        /// The choices.
        var options: [QuestionOption]? = nil
        /// The question; it is also the key of its answer.
        var question: String
    }

    /// One choice of a question.
    struct QuestionOption: Codable, Hashable, Sendable {
        /// What the choice means.
        var description: String? = nil
        /// The text to show and to answer with.
        var label: String
    }

    /// One rate-limit window of the subscription.
    struct RateLimitWindow: Codable, Hashable, Sendable {
        /// The window, such as `seven_day`.
        var name: String
        /// When the window resets.
        var resetsAt: Timestamp? = nil
        /// The window's status.
        var status: String? = nil
        /// The share of the window used, 0 to 1.
        var utilization: Double? = nil
    }

    /// A request or, without an `id`, a notification sent by a client.
    struct Request: Codable, Hashable, Sendable {
        /// The id to echo in the response; absent for a notification.
        var id: RequestId? = nil
        /// Always `"2.0"`.
        var jsonrpc: String
        /// The method name, for example `session.create`.
        var method: String
        /// The method's parameters, an object.
        var params: JSONValue? = nil
    }

    /// The id of a request: a string, a number or null, echoed in the response.
    enum RequestId: Codable, Hashable, Sendable {
        case text(String)
        case number(Int64)

        init(from decoder: any Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let value = try? container.decode(String.self) { self = .text(value); return }
            self = .number(try container.decode(Int64.self))
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .text(let value): try container.encode(value)
            case .number(let value): try container.encode(value)
            }
        }
    }

    /// `session.resize` params.
    struct ResizeParams: Codable, Hashable, Sendable {
        /// Width in columns.
        var cols: UInt16
        /// Height in rows.
        var rows: UInt16
        /// The session.
        var sessionId: String
    }

    /// How an action ended.
    enum Resolution: Codable, Hashable, Sendable {
        case allowed
        case denied
        case answered
        case approved
        case rejected
        case withdrawn
        case cancelled
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "allowed": self = .allowed
            case "denied": self = .denied
            case "answered": self = .answered
            case "approved": self = .approved
            case "rejected": self = .rejected
            case "withdrawn": self = .withdrawn
            case "cancelled": self = .cancelled
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .allowed:
                try container.encode("allowed")
            case .denied:
                try container.encode("denied")
            case .answered:
                try container.encode("answered")
            case .approved:
                try container.encode("approved")
            case .rejected:
                try container.encode("rejected")
            case .withdrawn:
                try container.encode("withdrawn")
            case .cancelled:
                try container.encode("cancelled")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// A response to a request: a `result` or an `error`.
    struct Response: Codable, Hashable, Sendable {
        /// The error of a failed call.
        var error: ErrorObject? = nil
        /// The id of the request this answers; null when the request could not be read.
        var id: RequestId? = nil
        /// Always `"2.0"`.
        var jsonrpc: String
        /// The result of a successful call.
        var result: JSONValue? = nil
    }

    /// `session.restart` params.
    struct RestartParams: Codable, Hashable, Sendable {
        /// Environment variables for the new process. Values are never stored, so after a daemon restart
        /// the client must give them again.
        var env: [String: String]? = nil
        /// Names this call, as `session.send`'s does: a repeat returns the session as it is now and starts nothing again.
        /// Only environment variable names count toward the match.
        var idempotencyKey: String? = nil
        /// The session.
        var sessionId: String
    }

    /// The params of a `session.resync` notification: the subscription to this session ended because the client
    /// fell too far behind; subscribe again (with a `fromSeq` it still holds, or for a snapshot).
    struct ResyncNotice: Codable, Hashable, Sendable {
        /// The sequence number of the newest event at that moment.
        var lastSeq: UInt64
        /// The session.
        var sessionId: String
    }

    /// The state of a terminal session's screen.
    struct ScreenSnapshot: Codable, Hashable, Sendable {
        /// Whether the alternate screen is in use.
        var alternate: Bool
        /// Width in columns.
        var cols: UInt16
        /// Where the cursor is.
        var cursor: Cursor
        /// Height in rows.
        var rows: UInt16
        /// The plain text of the screen, one line per row.
        var text: String
        /// The window title the program set.
        var title: String? = nil
        /// Base64 of the escape codes that redraw the screen with its colours and attributes.
        var vt: String
    }

    /// `session.send` params.
    struct SendParams: Codable, Hashable, Sendable {
        /// Names this call. A repeat of a key the session has seen returns the first outcome and sends nothing again, also
        /// after a daemon restart; the key is kept with the message it sent (the newest 4096 keys of a session). At most
        /// 512 bytes, no control characters. Reusing the key for a different method or parameters returns InvalidParams.
        var idempotencyKey: String? = nil
        /// The session.
        var sessionId: String
        /// The message.
        var text: String
    }

    /// The server's name and version.
    struct ServerInfo: Codable, Hashable, Sendable {
        /// The name.
        var name: String
        /// The version.
        var version: String
    }

    /// A model the Claude Code process offers.
    struct ServerModel: Codable, Hashable, Sendable {
        /// A name for people.
        var displayName: String? = nil
        /// The value to pass to `session.setModel`.
        var value: String
    }

    /// A session as `session.list`, `session.get` and `session.create` describe it. It never names an
    /// environment value.
    struct SessionInfo: Codable, Hashable, Sendable {
        /// The account the session was created for (`main`, or a named account). Absent on a record from before
        /// this was stored.
        var account: String? = nil
        /// The claude engine's details.
        var claude: ClaudeInfo? = nil
        /// When the session was created.
        var createdAt: Timestamp
        /// The working directory of the process.
        var cwd: String
        /// The engine running it.
        var engine: Engine
        /// How the process ended, once it has.
        var exit: ExitInfo? = nil
        /// The sequence number of the newest event, 0 before the first.
        var lastSeq: UInt64
        /// How many actions are open.
        var pendingActions: UInt32
        /// The process id of the running process.
        var pid: UInt32? = nil
        /// Set while the daemon cannot write the session's record (a full or failing disk), and why. Meanwhile nothing the
        /// session did is answered as done, nothing more is read from its process, and a message, an answer, an interrupt,
        /// a model or mode change and a restart are refused; it carries on by itself once the disk takes the record again.
        var recordError: String? = nil
        /// The session's id, a UUID. For a claude session it is also Claude Code's session id.
        var sessionId: String
        /// Where the session is in its life.
        var state: SessionState
        /// A name for people.
        var title: String
        /// When the session entered `waiting`, and still is. Cleared when it leaves that state.
        var waitingSince: Timestamp? = nil
    }

    /// Params of the methods that take only a session.
    struct SessionParams: Codable, Hashable, Sendable {
        /// The session.
        var sessionId: String
    }

    /// A result that holds one session.
    struct SessionResult: Codable, Hashable, Sendable {
        /// The session.
        var session: SessionInfo
    }

    /// The state of a session at one sequence number.
    struct SessionSnapshot: Codable, Hashable, Sendable {
        /// The newest items of the conversation (claude sessions), as many as fit a bound of a few MiB; any item
        /// text over 64 KiB is cut and marked `truncated`. `session.history` and `session.item` give the rest.
        var items: [Item]
        /// Whether the conversation holds items older than the first of `items`.
        var olderItems: Bool? = nil
        /// The open actions.
        var pendingActions: [PendingAction]
        /// The screen (terminal sessions).
        var screen: ScreenSnapshot? = nil
        /// The session.
        var session: SessionInfo
    }

    /// Where a session is in its life.
    enum SessionState: Codable, Hashable, Sendable {
        case starting
        case idle
        case running
        case waiting
        case exited
        case failed
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "starting": self = .starting
            case "idle": self = .idle
            case "running": self = .running
            case "waiting": self = .waiting
            case "exited": self = .exited
            case "failed": self = .failed
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .starting:
                try container.encode("starting")
            case .idle:
                try container.encode("idle")
            case .running:
                try container.encode("running")
            case .waiting:
                try container.encode("waiting")
            case .exited:
                try container.encode("exited")
            case .failed:
                try container.encode("failed")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// `session.setModel` params.
    struct SetModelParams: Codable, Hashable, Sendable {
        /// The model.
        var model: String
        /// The session.
        var sessionId: String
    }

    /// `session.setPermissionMode` params.
    struct SetPermissionModeParams: Codable, Hashable, Sendable {
        /// The mode, such as `acceptEdits`, `plan` or `default`.
        var mode: String
        /// The session.
        var sessionId: String
    }

    /// `session.stop` params.
    struct StopParams: Codable, Hashable, Sendable {
        /// Kill the process at once instead of asking it to finish.
        var force: Bool? = nil
        /// Why the session is stopping. Written into its history before the process is asked to end.
        var reason: String? = nil
        /// The session.
        var sessionId: String
    }

    /// How `session.subscribe` served the client.
    enum SubscribeMode: Codable, Hashable, Sendable {
        case replay
        case snapshot
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let tag = try decoder.singleValueContainer().decode(String.self)
            switch tag {
            case "replay": self = .replay
            case "snapshot": self = .snapshot
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .replay:
                try container.encode("replay")
            case .snapshot:
                try container.encode("snapshot")
            case .unknown(let tag): try container.encode(tag)
            }
        }
    }

    /// `session.subscribe` params.
    struct SubscribeParams: Codable, Hashable, Sendable {
        /// The first sequence number wanted. Without it, or when the daemon no longer holds it, the client
        /// gets a snapshot.
        var fromSeq: UInt64? = nil
        /// The session.
        var sessionId: String
    }

    /// What `session.subscribe` returns.
    struct SubscribeResult: Codable, Hashable, Sendable {
        /// How the client was served.
        var mode: SubscribeMode
        /// The sequence number of the first event that follows.
        var nextSeq: UInt64
        /// The snapshot, in `snapshot` mode.
        var snapshot: SessionSnapshot? = nil
    }

    /// A point in time as an RFC 3339 string in UTC, for example 2026-11-27T10:15:30.123Z.
    struct Timestamp: RawRepresentable, Codable, Hashable, Sendable, ExpressibleByStringLiteral {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            try container.encode(rawValue)
        }
    }
}
