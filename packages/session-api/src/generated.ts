// Generated from crates/session-api/schema/session.schema.json by scripts/generate.ts. Do not edit.
/**
 * What an action asks for.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ActionKind".
 */
export type ActionKind = "permission" | "question" | "plan";
/**
 * A person's answer to a pending action.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Answer".
 */
export type Answer =
  | {
      /**
       * The action's `inputSha256`, required when the action's input is cut anywhere.
       */
      inputSha256?: string | null;
      kind: "allow";
      /**
       * Whether to apply the suggested rules.
       */
      remember?: boolean | null;
      /**
       * An input to use instead of the original.
       */
      updatedInput?: {
        [k: string]: unknown;
      };
    }
  | {
      kind: "deny";
      /**
       * What to tell Claude.
       */
      message: string;
    }
  | {
      /**
       * The answers.
       */
      answers: {
        [k: string]: AnswerValue | undefined;
      };
      kind: "answers";
    }
  | {
      /**
       * The action's `inputSha256`, required when the plan is cut anywhere.
       */
      inputSha256?: string | null;
      kind: "approvePlan";
    }
  | {
      /**
       * What to change.
       */
      feedback: string;
      kind: "rejectPlan";
    };
/**
 * The answer to one question: free text or a list of chosen labels.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "AnswerValue".
 */
export type AnswerValue = string | string[];
/**
 * Which engine runs a session.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Engine".
 */
export type Engine = "claude" | "pty";
/**
 * Whether the engine is ready to start a session.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "EngineReadiness".
 */
export type EngineReadiness = "ok" | "missing" | "unknown";
/**
 * Something that happened in a session.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Event".
 */
export type Event =
  | {
      /**
       * The new state.
       */
      state: "starting" | "idle" | "running" | "waiting" | "exited" | "failed";
      type: "state";
    }
  | {
      /**
       * Its process id.
       */
      pid: number;
      type: "started";
    }
  | {
      /**
       * The exit code, when it exited by itself.
       */
      code?: number | null;
      /**
       * The signal name, when a signal ended it.
       */
      signal?: string | null;
      type: "exited";
    }
  | {
      /**
       * The item's id.
       */
      itemId: string;
      /**
       * Its kind.
       */
      kind: "assistant" | "thinking";
      type: "item.started";
    }
  | {
      /**
       * The item's id.
       */
      itemId: string;
      /**
       * The added text.
       */
      text: string;
      type: "item.delta";
    }
  | {
      /**
       * The item.
       */
      item:
        | {
            /**
             * The client name of the connection that sent it; null for a subagent's prompt and anything else Claude
             * Code wrote. It comes from the connection's own identity, never from a parameter.
             */
            by?: string | null;
            /**
             * The item's id.
             */
            itemId: string;
            kind: "user";
            /**
             * The hub's send receipt for an owner message echoed through the Manager session relay.
             */
            managerReceiptTag?: string | null;
            /**
             * The tool call it happened under.
             */
            parentToolUseId?: string | null;
            /**
             * The message.
             */
            text: string;
            /**
             * Whether the text was cut.
             */
            truncated?: boolean;
          }
        | {
            /**
             * Whether the text is final.
             */
            complete: boolean;
            /**
             * The item's id.
             */
            itemId: string;
            kind: "assistant";
            /**
             * The tool call it happened under.
             */
            parentToolUseId?: string | null;
            /**
             * The text so far, or all of it when `complete`.
             */
            text: string;
            /**
             * Whether the text was cut.
             */
            truncated?: boolean;
          }
        | {
            /**
             * Whether the text is final.
             */
            complete: boolean;
            /**
             * The item's id.
             */
            itemId: string;
            kind: "thinking";
            /**
             * The tool call it happened under.
             */
            parentToolUseId?: string | null;
            /**
             * The text so far, or all of it when `complete`.
             */
            text: string;
            /**
             * Whether the text was cut.
             */
            truncated?: boolean;
          }
        | {
            /**
             * The call's input; when cut, a string holding its first 64 KiB.
             */
            input: {
              [k: string]: unknown;
            };
            /**
             * The item's id.
             */
            itemId: string;
            kind: "toolUse";
            /**
             * The tool call it happened under.
             */
            parentToolUseId?: string | null;
            /**
             * The tool.
             */
            toolName: string;
            /**
             * The call's id.
             */
            toolUseId: string;
            /**
             * Whether the input was cut.
             */
            truncated?: boolean;
          }
        | {
            /**
             * Whether the tool failed.
             */
            isError: boolean;
            /**
             * The item's id.
             */
            itemId: string;
            kind: "toolResult";
            /**
             * The tool call it happened under.
             */
            parentToolUseId?: string | null;
            /**
             * The result as text.
             */
            text: string;
            /**
             * The call this answers.
             */
            toolUseId: string;
            /**
             * Whether the text was cut.
             */
            truncated?: boolean;
          }
        | {
            /**
             * For the CLI's interruption notice, the client name of the connection that interrupted; otherwise null.
             */
            by?: string | null;
            /**
             * The item's id.
             */
            itemId: string;
            kind: "notice";
            /**
             * The tool call it happened under.
             */
            parentToolUseId?: string | null;
            /**
             * What it said, without the CLI's command tags.
             */
            text: string;
            /**
             * Whether the text was cut.
             */
            truncated?: boolean;
          }
        | {
            /**
             * The item's id.
             */
            itemId: string;
            kind: "compaction";
            /**
             * The tool call it happened under.
             */
            parentToolUseId?: string | null;
            /**
             * The summary Claude Code kept.
             */
            text: string;
            /**
             * What started it: `manual` or `auto`.
             */
            trigger: string;
            /**
             * Whether the text was cut.
             */
            truncated?: boolean;
          };
      type: "item.completed";
    }
  | {
      /**
       * Its capability flags.
       */
      capabilities: string[];
      /**
       * The Claude Code version.
       */
      claudeCodeVersion?: string | null;
      /**
       * The models it offers.
       */
      models: ServerModel[];
      /**
       * The permission mode in force.
       */
      permissionMode?: string | null;
      /**
       * The account's plan, such as `Claude Max`. The account's email and organisation are dropped.
       */
      subscriptionType?: string | null;
      type: "claude.ready";
    }
  | {
      /**
       * Its capability flags.
       */
      capabilities: string[];
      /**
       * The Claude Code version.
       */
      claudeCodeVersion: string;
      /**
       * The MCP servers and their status.
       */
      mcpServers: McpServer[];
      /**
       * The model.
       */
      model: string;
      /**
       * The permission mode.
       */
      permissionMode: string;
      /**
       * The account's plan.
       */
      subscriptionType?: string | null;
      /**
       * The tools available.
       */
      tools: string[];
      type: "claude.init";
    }
  | {
      /**
       * The client name of the connection that asked; from its own identity, never from a parameter.
       */
      by?: string | null;
      type: "interrupted";
    }
  | {
      /**
       * The new model.
       */
      model?: string | null;
      /**
       * The new permission mode.
       */
      permissionMode?: string | null;
      type: "claude.settings";
    }
  | {
      /**
       * The status.
       */
      status: string;
      type: "claude.status";
    }
  | {
      /**
       * The attempt number.
       */
      attempt: number;
      /**
       * The wait before the next attempt, in milliseconds.
       */
      delayMs: number;
      /**
       * The failure.
       */
      error?: string | null;
      /**
       * The HTTP status of the failure.
       */
      errorStatus?: number | null;
      /**
       * The most attempts it will make.
       */
      maxRetries: number;
      type: "claude.retry";
    }
  | {
      /**
       * The window the status is about, such as `seven_day`.
       */
      rateLimitType?: string | null;
      /**
       * When that window resets.
       */
      resetsAt?: Timestamp | null;
      /**
       * `allowed`, `allowed_warning` or `rejected`.
       */
      status: string;
      type: "claude.rateLimit";
      /**
       * The share of that window used, 0 to 1.
       */
      utilization?: number | null;
      /**
       * Every window Claude Code reported.
       */
      windows: RateLimitWindow[];
    }
  | {
      /**
       * The session's total cost so far, in US dollars.
       */
      costUsd: number;
      /**
       * The tool uses that were denied.
       */
      denials: unknown[];
      /**
       * How long the turn took, in milliseconds.
       */
      durationMs: number;
      /**
       * Whether the turn failed or was interrupted.
       */
      isError: boolean;
      /**
       * How many model turns it took.
       */
      numTurns: number;
      /**
       * The final text, when there is one.
       */
      result?: string | null;
      /**
       * Claude Code's result subtype, such as `success`.
       */
      subtype: string;
      /**
       * Why the turn stopped.
       */
      terminalReason?: string | null;
      type: "turn.completed";
      /**
       * Token usage as Claude Code reported it.
       */
      usage: {
        [k: string]: unknown;
      };
    }
  | {
      action: PendingAction1;
      type: "action.requested";
    }
  | {
      /**
       * The action.
       */
      actionId: string;
      /**
       * The name of the client that answered, when a client did.
       */
      by?: string | null;
      /**
       * How it ended.
       */
      resolution: "allowed" | "denied" | "answered" | "approved" | "rejected" | "withdrawn" | "cancelled";
      type: "action.resolved";
    }
  | {
      /**
       * How serious it is.
       */
      level: "info" | "warn" | "error";
      /**
       * What happened.
       */
      text: string;
      type: "notice";
    }
  | {
      /**
       * The bytes, base64.
       */
      data: string;
      type: "output";
    }
  | {
      /**
       * Width in columns.
       */
      cols: number;
      /**
       * Height in rows.
       */
      rows: number;
      type: "resized";
    };
/**
 * A point in time as an RFC 3339 string in UTC, for example 2026-11-27T10:15:30.123Z.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Timestamp".
 */
export type Timestamp = string;
/**
 * One entry of a conversation. Every item names the tool call it happened under (`parentToolUseId`, null for the
 * main conversation), so a subagent's work nests under its call. `truncated` is set on an item whose text or
 * input was cut to 64 KiB for a snapshot or a history page; `session.item` returns it whole.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Item".
 */
export type Item =
  | {
      /**
       * The client name of the connection that sent it; null for a subagent's prompt and anything else Claude
       * Code wrote. It comes from the connection's own identity, never from a parameter.
       */
      by?: string | null;
      /**
       * The item's id.
       */
      itemId: string;
      kind: "user";
      /**
       * The hub's send receipt for an owner message echoed through the Manager session relay.
       */
      managerReceiptTag?: string | null;
      /**
       * The tool call it happened under.
       */
      parentToolUseId?: string | null;
      /**
       * The message.
       */
      text: string;
      /**
       * Whether the text was cut.
       */
      truncated?: boolean;
    }
  | {
      /**
       * Whether the text is final.
       */
      complete: boolean;
      /**
       * The item's id.
       */
      itemId: string;
      kind: "assistant";
      /**
       * The tool call it happened under.
       */
      parentToolUseId?: string | null;
      /**
       * The text so far, or all of it when `complete`.
       */
      text: string;
      /**
       * Whether the text was cut.
       */
      truncated?: boolean;
    }
  | {
      /**
       * Whether the text is final.
       */
      complete: boolean;
      /**
       * The item's id.
       */
      itemId: string;
      kind: "thinking";
      /**
       * The tool call it happened under.
       */
      parentToolUseId?: string | null;
      /**
       * The text so far, or all of it when `complete`.
       */
      text: string;
      /**
       * Whether the text was cut.
       */
      truncated?: boolean;
    }
  | {
      /**
       * The call's input; when cut, a string holding its first 64 KiB.
       */
      input: {
        [k: string]: unknown;
      };
      /**
       * The item's id.
       */
      itemId: string;
      kind: "toolUse";
      /**
       * The tool call it happened under.
       */
      parentToolUseId?: string | null;
      /**
       * The tool.
       */
      toolName: string;
      /**
       * The call's id.
       */
      toolUseId: string;
      /**
       * Whether the input was cut.
       */
      truncated?: boolean;
    }
  | {
      /**
       * Whether the tool failed.
       */
      isError: boolean;
      /**
       * The item's id.
       */
      itemId: string;
      kind: "toolResult";
      /**
       * The tool call it happened under.
       */
      parentToolUseId?: string | null;
      /**
       * The result as text.
       */
      text: string;
      /**
       * The call this answers.
       */
      toolUseId: string;
      /**
       * Whether the text was cut.
       */
      truncated?: boolean;
    }
  | {
      /**
       * For the CLI's interruption notice, the client name of the connection that interrupted; otherwise null.
       */
      by?: string | null;
      /**
       * The item's id.
       */
      itemId: string;
      kind: "notice";
      /**
       * The tool call it happened under.
       */
      parentToolUseId?: string | null;
      /**
       * What it said, without the CLI's command tags.
       */
      text: string;
      /**
       * Whether the text was cut.
       */
      truncated?: boolean;
    }
  | {
      /**
       * The item's id.
       */
      itemId: string;
      kind: "compaction";
      /**
       * The tool call it happened under.
       */
      parentToolUseId?: string | null;
      /**
       * The summary Claude Code kept.
       */
      text: string;
      /**
       * What started it: `manual` or `auto`.
       */
      trigger: string;
      /**
       * Whether the text was cut.
       */
      truncated?: boolean;
    };
/**
 * What a `session.interrupt` did.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "InterruptOutcome".
 */
export type InterruptOutcome = "now" | "at-start" | "nothing";
/**
 * The kind of an item that is being streamed.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ItemKind".
 */
export type ItemKind = "assistant" | "thinking";
/**
 * How serious a notice is.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "NoticeLevel".
 */
export type NoticeLevel = "info" | "warn" | "error";
/**
 * The id of a request: a string, a number or null, echoed in the response.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "RequestId".
 */
export type RequestId = string | number;
/**
 * How an action ended.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Resolution".
 */
export type Resolution = "allowed" | "denied" | "answered" | "approved" | "rejected" | "withdrawn" | "cancelled";
/**
 * Where a session is in its life.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SessionState".
 */
export type SessionState = "starting" | "idle" | "running" | "waiting" | "exited" | "failed";
/**
 * How `session.subscribe` served the client.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SubscribeMode".
 */
export type SubscribeMode = "replay" | "snapshot";

/**
 * `session.action` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ActionParams".
 */
export interface ActionParams {
  /**
   * The open action.
   */
  actionId: string;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * `session.action` result.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ActionResult".
 */
export interface ActionResult {
  action: PendingAction;
}
/**
 * The open action, whole: nothing cut.
 */
export interface PendingAction {
  /**
   * The action's id (Claude Code's request id); stable across daemon restarts.
   */
  actionId: string;
  /**
   * The subagent that asks, when Claude Code names one.
   */
  agentId?: string | null;
  /**
   * Whether "no" should be the preselected answer.
   */
  defaultToNo?: boolean | null;
  /**
   * What the tool is about to do, such as a file name or a command's purpose.
   */
  description?: string | null;
  /**
   * The tool's input, exactly as Claude Code sent it.
   */
  input: {
    [k: string]: unknown;
  };
  /**
   * The hex SHA-256 of the whole input as the daemon holds it (its JSON text). An `allow` or `approvePlan` of an
   * action whose input is cut anywhere (over 64 KiB) must carry it back, which proves the whole request was
   * fetched (`session.action`) and shown.
   */
  inputSha256?: string;
  /**
   * What it asks for.
   */
  kind: "permission" | "question" | "plan";
  /**
   * The plan, markdown, of a plan action.
   */
  plan?: string | null;
  /**
   * The questions of a question action.
   */
  questions?: Question[] | null;
  /**
   * Why Claude Code asks, with escape codes stripped.
   */
  reason?: string | null;
  /**
   * When the action was requested.
   */
  requestedAt: string;
  /**
   * Whether the person must decide; no automatic answer fits.
   */
  requiresUserInteraction?: boolean | null;
  /**
   * Permission rules Claude Code suggests remembering.
   */
  suggestions?: unknown[] | null;
  /**
   * Whether remembering the decision is not offered.
   */
  suppressAlwaysAllow?: boolean | null;
  /**
   * A short title for people, the tool's display name.
   */
  title: string;
  /**
   * The tool concerned.
   */
  toolName: string;
  /**
   * The tool call concerned.
   */
  toolUseId: string;
  /**
   * Whether `input` (and `plan`) were cut to 64 KiB for this view. The live `action.requested` event carries
   * them whole, and answering hands Claude Code the original.
   */
  truncated?: boolean;
}
/**
 * One question of an `AskUserQuestion` action.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Question".
 */
export interface Question {
  /**
   * A short label.
   */
  header?: string | null;
  /**
   * Whether several choices may be given.
   */
  multiSelect?: boolean;
  /**
   * The choices.
   */
  options?: QuestionOption[];
  /**
   * The question; it is also the key of its answer.
   */
  question: string;
}
/**
 * One choice of a question.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "QuestionOption".
 */
export interface QuestionOption {
  /**
   * What the choice means.
   */
  description?: string | null;
  /**
   * The text to show and to answer with.
   */
  label: string;
}
/**
 * What `session.answer` takes.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "AnswerParams".
 */
export interface AnswerParams {
  /**
   * The action to answer.
   */
  actionId: string;
  /**
   * The answer.
   */
  answer:
    | {
        /**
         * The action's `inputSha256`, required when the action's input is cut anywhere.
         */
        inputSha256?: string | null;
        kind: "allow";
        /**
         * Whether to apply the suggested rules.
         */
        remember?: boolean | null;
        /**
         * An input to use instead of the original.
         */
        updatedInput?: {
          [k: string]: unknown;
        };
      }
    | {
        kind: "deny";
        /**
         * What to tell Claude.
         */
        message: string;
      }
    | {
        /**
         * The answers.
         */
        answers: {
          [k: string]: AnswerValue | undefined;
        };
        kind: "answers";
      }
    | {
        /**
         * The action's `inputSha256`, required when the plan is cut anywhere.
         */
        inputSha256?: string | null;
        kind: "approvePlan";
      }
    | {
        /**
         * What to change.
         */
        feedback: string;
        kind: "rejectPlan";
      };
  /**
   * Names this call, as `session.send`'s does: a repeat returns the first outcome and answers nothing again.
   */
  idempotencyKey?: string | null;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * What the Claude Code process reports about itself.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ClaudeInfo".
 */
export interface ClaudeInfo {
  /**
   * The model in use.
   */
  model?: string | null;
  /**
   * The permission mode in force.
   */
  permissionMode?: string | null;
}
/**
 * Options for a claude session.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ClaudeOptions".
 */
export interface ClaudeOptions {
  /**
   * `--add-dir`, once per folder.
   */
  addDirs?: string[] | null;
  /**
   * `--allowedTools`.
   */
  allowedTools?: string[] | null;
  /**
   * `--append-system-prompt`.
   */
  appendSystemPrompt?: string | null;
  /**
   * `--disallowedTools`.
   */
  disallowedTools?: string[] | null;
  /**
   * `--effort`.
   */
  effort?: string | null;
  /**
   * `--model`.
   */
  model?: string | null;
  /**
   * `--permission-mode`.
   */
  permissionMode?: string | null;
  /**
   * A Claude Code session id to continue (`--resume`); it becomes the session's id.
   */
  resume?: string | null;
  /**
   * `--setting-sources`, for example `user,project`.
   */
  settingSources?: string | null;
}
/**
 * The client's name and version.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ClientInfo".
 */
export interface ClientInfo {
  /**
   * The name; it is what `action.resolved` reports in `by`. On the socket it is the client's own word; a relay
   * that serves several people (the hub) sets it to the person who answered.
   */
  name: string;
  /**
   * The version.
   */
  version: string;
}
/**
 * What `session.create` takes.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "CreateParams".
 */
export interface CreateParams {
  /**
   * The account this session belongs to. `main` names the default config folder (no `CLAUDE_CONFIG_DIR`).
   */
  account?: string | null;
  /**
   * Options of the claude engine.
   */
  claude?: ClaudeOptions | null;
  /**
   * The working directory; it must exist.
   */
  cwd: string;
  /**
   * The engine to run.
   */
  engine: "claude" | "pty";
  /**
   * Environment variables added to the daemon's for the process. The values reach the process and
   * nothing else: they are not stored and never sent to a client. `CLAUDE_CONFIG_DIR` is the exception
   * the daemon keeps: it is the account's config folder, not a secret, and a restart needs it.
   */
  env?: {
    [k: string]: string | undefined;
  } | null;
  /**
   * Names this call. A repeat with the same parameters returns the session the first call made, also after a daemon
   * restart. Different parameters return InvalidParams. Only environment variable names count toward the match.
   * At most 512 bytes, no control characters.
   */
  idempotencyKey?: string | null;
  /**
   * Options of the terminal engine; required for it.
   */
  pty?: PtyOptions | null;
  /**
   * A name for people.
   */
  title?: string | null;
}
/**
 * Options for a terminal session.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "PtyOptions".
 */
export interface PtyOptions {
  /**
   * Terminal width in columns.
   */
  cols: number;
  /**
   * The program and its arguments.
   */
  command: string[];
  /**
   * Terminal height in rows.
   */
  rows: number;
}
/**
 * The cursor position of a screen.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Cursor".
 */
export interface Cursor {
  /**
   * Zero-based column.
   */
  col: number;
  /**
   * Zero-based row.
   */
  row: number;
}
/**
 * `engine.status` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "EngineStatusParams".
 */
export interface EngineStatusParams {
  /**
   * The engine to check. Engines without a readiness check answer unknown.
   */
  engine: string;
}
/**
 * `engine.status` result.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "EngineStatusResult".
 */
export interface EngineStatusResult {
  /**
   * Readiness in the daemon's session launch environment.
   */
  readiness: "ok" | "missing" | "unknown";
}
/**
 * An error object inside a response.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ErrorObject".
 */
export interface ErrorObject {
  /**
   * One of the codes in [`ErrorCode`].
   */
  code: number;
  /**
   * Extra detail for programs, when there is some.
   */
  data?: {
    [k: string]: unknown;
  };
  /**
   * A short sentence for people.
   */
  message: string;
}
/**
 * A model the Claude Code process offers.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ServerModel".
 */
export interface ServerModel {
  /**
   * A name for people.
   */
  displayName?: string | null;
  /**
   * The value to pass to `session.setModel`.
   */
  value: string;
}
/**
 * An MCP server and whether it connected.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "McpServer".
 */
export interface McpServer {
  /**
   * The server's name.
   */
  name: string;
  /**
   * Its status, such as `connected`.
   */
  status: string;
}
/**
 * One rate-limit window of the subscription.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "RateLimitWindow".
 */
export interface RateLimitWindow {
  /**
   * The window, such as `seven_day`.
   */
  name: string;
  /**
   * When the window resets.
   */
  resetsAt?: Timestamp | null;
  /**
   * The window's status.
   */
  status?: string | null;
  /**
   * The share of the window used, 0 to 1.
   */
  utilization?: number | null;
}
/**
 * The action.
 */
export interface PendingAction1 {
  /**
   * The action's id (Claude Code's request id); stable across daemon restarts.
   */
  actionId: string;
  /**
   * The subagent that asks, when Claude Code names one.
   */
  agentId?: string | null;
  /**
   * Whether "no" should be the preselected answer.
   */
  defaultToNo?: boolean | null;
  /**
   * What the tool is about to do, such as a file name or a command's purpose.
   */
  description?: string | null;
  /**
   * The tool's input, exactly as Claude Code sent it.
   */
  input: {
    [k: string]: unknown;
  };
  /**
   * The hex SHA-256 of the whole input as the daemon holds it (its JSON text). An `allow` or `approvePlan` of an
   * action whose input is cut anywhere (over 64 KiB) must carry it back, which proves the whole request was
   * fetched (`session.action`) and shown.
   */
  inputSha256?: string;
  /**
   * What it asks for.
   */
  kind: "permission" | "question" | "plan";
  /**
   * The plan, markdown, of a plan action.
   */
  plan?: string | null;
  /**
   * The questions of a question action.
   */
  questions?: Question[] | null;
  /**
   * Why Claude Code asks, with escape codes stripped.
   */
  reason?: string | null;
  /**
   * When the action was requested.
   */
  requestedAt: string;
  /**
   * Whether the person must decide; no automatic answer fits.
   */
  requiresUserInteraction?: boolean | null;
  /**
   * Permission rules Claude Code suggests remembering.
   */
  suggestions?: unknown[] | null;
  /**
   * Whether remembering the decision is not offered.
   */
  suppressAlwaysAllow?: boolean | null;
  /**
   * A short title for people, the tool's display name.
   */
  title: string;
  /**
   * The tool concerned.
   */
  toolName: string;
  /**
   * The tool call concerned.
   */
  toolUseId: string;
  /**
   * Whether `input` (and `plan`) were cut to 64 KiB for this view. The live `action.requested` event carries
   * them whole, and answering hands Claude Code the original.
   */
  truncated?: boolean;
}
/**
 * An event with its place in the session's record. It is the params of every `session.event`
 * notification.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "EventEnvelope".
 */
export interface EventEnvelope {
  /**
   * A point in time as an RFC 3339 string in UTC, for example 2026-11-27T10:15:30.123Z.
   */
  at: string;
  /**
   * The event.
   */
  event:
    | {
        /**
         * The new state.
         */
        state: "starting" | "idle" | "running" | "waiting" | "exited" | "failed";
        type: "state";
      }
    | {
        /**
         * Its process id.
         */
        pid: number;
        type: "started";
      }
    | {
        /**
         * The exit code, when it exited by itself.
         */
        code?: number | null;
        /**
         * The signal name, when a signal ended it.
         */
        signal?: string | null;
        type: "exited";
      }
    | {
        /**
         * The item's id.
         */
        itemId: string;
        /**
         * Its kind.
         */
        kind: "assistant" | "thinking";
        type: "item.started";
      }
    | {
        /**
         * The item's id.
         */
        itemId: string;
        /**
         * The added text.
         */
        text: string;
        type: "item.delta";
      }
    | {
        /**
         * The item.
         */
        item:
          | {
              /**
               * The client name of the connection that sent it; null for a subagent's prompt and anything else Claude
               * Code wrote. It comes from the connection's own identity, never from a parameter.
               */
              by?: string | null;
              /**
               * The item's id.
               */
              itemId: string;
              kind: "user";
              /**
               * The hub's send receipt for an owner message echoed through the Manager session relay.
               */
              managerReceiptTag?: string | null;
              /**
               * The tool call it happened under.
               */
              parentToolUseId?: string | null;
              /**
               * The message.
               */
              text: string;
              /**
               * Whether the text was cut.
               */
              truncated?: boolean;
            }
          | {
              /**
               * Whether the text is final.
               */
              complete: boolean;
              /**
               * The item's id.
               */
              itemId: string;
              kind: "assistant";
              /**
               * The tool call it happened under.
               */
              parentToolUseId?: string | null;
              /**
               * The text so far, or all of it when `complete`.
               */
              text: string;
              /**
               * Whether the text was cut.
               */
              truncated?: boolean;
            }
          | {
              /**
               * Whether the text is final.
               */
              complete: boolean;
              /**
               * The item's id.
               */
              itemId: string;
              kind: "thinking";
              /**
               * The tool call it happened under.
               */
              parentToolUseId?: string | null;
              /**
               * The text so far, or all of it when `complete`.
               */
              text: string;
              /**
               * Whether the text was cut.
               */
              truncated?: boolean;
            }
          | {
              /**
               * The call's input; when cut, a string holding its first 64 KiB.
               */
              input: {
                [k: string]: unknown;
              };
              /**
               * The item's id.
               */
              itemId: string;
              kind: "toolUse";
              /**
               * The tool call it happened under.
               */
              parentToolUseId?: string | null;
              /**
               * The tool.
               */
              toolName: string;
              /**
               * The call's id.
               */
              toolUseId: string;
              /**
               * Whether the input was cut.
               */
              truncated?: boolean;
            }
          | {
              /**
               * Whether the tool failed.
               */
              isError: boolean;
              /**
               * The item's id.
               */
              itemId: string;
              kind: "toolResult";
              /**
               * The tool call it happened under.
               */
              parentToolUseId?: string | null;
              /**
               * The result as text.
               */
              text: string;
              /**
               * The call this answers.
               */
              toolUseId: string;
              /**
               * Whether the text was cut.
               */
              truncated?: boolean;
            }
          | {
              /**
               * For the CLI's interruption notice, the client name of the connection that interrupted; otherwise null.
               */
              by?: string | null;
              /**
               * The item's id.
               */
              itemId: string;
              kind: "notice";
              /**
               * The tool call it happened under.
               */
              parentToolUseId?: string | null;
              /**
               * What it said, without the CLI's command tags.
               */
              text: string;
              /**
               * Whether the text was cut.
               */
              truncated?: boolean;
            }
          | {
              /**
               * The item's id.
               */
              itemId: string;
              kind: "compaction";
              /**
               * The tool call it happened under.
               */
              parentToolUseId?: string | null;
              /**
               * The summary Claude Code kept.
               */
              text: string;
              /**
               * What started it: `manual` or `auto`.
               */
              trigger: string;
              /**
               * Whether the text was cut.
               */
              truncated?: boolean;
            };
        type: "item.completed";
      }
    | {
        /**
         * Its capability flags.
         */
        capabilities: string[];
        /**
         * The Claude Code version.
         */
        claudeCodeVersion?: string | null;
        /**
         * The models it offers.
         */
        models: ServerModel[];
        /**
         * The permission mode in force.
         */
        permissionMode?: string | null;
        /**
         * The account's plan, such as `Claude Max`. The account's email and organisation are dropped.
         */
        subscriptionType?: string | null;
        type: "claude.ready";
      }
    | {
        /**
         * Its capability flags.
         */
        capabilities: string[];
        /**
         * The Claude Code version.
         */
        claudeCodeVersion: string;
        /**
         * The MCP servers and their status.
         */
        mcpServers: McpServer[];
        /**
         * The model.
         */
        model: string;
        /**
         * The permission mode.
         */
        permissionMode: string;
        /**
         * The account's plan.
         */
        subscriptionType?: string | null;
        /**
         * The tools available.
         */
        tools: string[];
        type: "claude.init";
      }
    | {
        /**
         * The client name of the connection that asked; from its own identity, never from a parameter.
         */
        by?: string | null;
        type: "interrupted";
      }
    | {
        /**
         * The new model.
         */
        model?: string | null;
        /**
         * The new permission mode.
         */
        permissionMode?: string | null;
        type: "claude.settings";
      }
    | {
        /**
         * The status.
         */
        status: string;
        type: "claude.status";
      }
    | {
        /**
         * The attempt number.
         */
        attempt: number;
        /**
         * The wait before the next attempt, in milliseconds.
         */
        delayMs: number;
        /**
         * The failure.
         */
        error?: string | null;
        /**
         * The HTTP status of the failure.
         */
        errorStatus?: number | null;
        /**
         * The most attempts it will make.
         */
        maxRetries: number;
        type: "claude.retry";
      }
    | {
        /**
         * The window the status is about, such as `seven_day`.
         */
        rateLimitType?: string | null;
        /**
         * When that window resets.
         */
        resetsAt?: Timestamp | null;
        /**
         * `allowed`, `allowed_warning` or `rejected`.
         */
        status: string;
        type: "claude.rateLimit";
        /**
         * The share of that window used, 0 to 1.
         */
        utilization?: number | null;
        /**
         * Every window Claude Code reported.
         */
        windows: RateLimitWindow[];
      }
    | {
        /**
         * The session's total cost so far, in US dollars.
         */
        costUsd: number;
        /**
         * The tool uses that were denied.
         */
        denials: unknown[];
        /**
         * How long the turn took, in milliseconds.
         */
        durationMs: number;
        /**
         * Whether the turn failed or was interrupted.
         */
        isError: boolean;
        /**
         * How many model turns it took.
         */
        numTurns: number;
        /**
         * The final text, when there is one.
         */
        result?: string | null;
        /**
         * Claude Code's result subtype, such as `success`.
         */
        subtype: string;
        /**
         * Why the turn stopped.
         */
        terminalReason?: string | null;
        type: "turn.completed";
        /**
         * Token usage as Claude Code reported it.
         */
        usage: {
          [k: string]: unknown;
        };
      }
    | {
        action: PendingAction1;
        type: "action.requested";
      }
    | {
        /**
         * The action.
         */
        actionId: string;
        /**
         * The name of the client that answered, when a client did.
         */
        by?: string | null;
        /**
         * How it ended.
         */
        resolution: "allowed" | "denied" | "answered" | "approved" | "rejected" | "withdrawn" | "cancelled";
        type: "action.resolved";
      }
    | {
        /**
         * How serious it is.
         */
        level: "info" | "warn" | "error";
        /**
         * What happened.
         */
        text: string;
        type: "notice";
      }
    | {
        /**
         * The bytes, base64.
         */
        data: string;
        type: "output";
      }
    | {
        /**
         * Width in columns.
         */
        cols: number;
        /**
         * Height in rows.
         */
        rows: number;
        type: "resized";
      };
  /**
   * The event's sequence number: 1 for the first, never reused, no gaps.
   */
  seq: number;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * How a session's process ended.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ExitInfo".
 */
export interface ExitInfo {
  /**
   * A point in time as an RFC 3339 string in UTC, for example 2026-11-27T10:15:30.123Z.
   */
  at: string;
  /**
   * The exit code, when the process exited by itself.
   */
  code?: number | null;
  /**
   * The signal name, such as `SIGKILL`, when a signal ended it.
   */
  signal?: string | null;
}
/**
 * `session.history` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "HistoryParams".
 */
export interface HistoryParams {
  /**
   * Return the items before this one (an `itemId`); without it, the newest.
   */
  before?: string | null;
  /**
   * At most this many items (default 50, most 200).
   */
  limit?: number | null;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * `session.history` result.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "HistoryResult".
 */
export interface HistoryResult {
  /**
   * The items, oldest first; item text over 64 KiB is cut and marked `truncated`.
   */
  items: Item[];
  /**
   * Whether there are items older than the first returned.
   */
  more: boolean;
}
/**
 * `initialize` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "InitializeParams".
 */
export interface InitializeParams {
  client: ClientInfo1;
  /**
   * The protocol version the client speaks; the major number must match the server's.
   */
  protocolVersion: string;
}
/**
 * The client.
 */
export interface ClientInfo1 {
  /**
   * The name; it is what `action.resolved` reports in `by`. On the socket it is the client's own word; a relay
   * that serves several people (the hub) sets it to the person who answered.
   */
  name: string;
  /**
   * The version.
   */
  version: string;
}
/**
 * `initialize` result.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "InitializeResult".
 */
export interface InitializeResult {
  /**
   * The engines it offers.
   */
  engines: string[];
  /**
   * The protocol version the server speaks.
   */
  protocolVersion: string;
  server: ServerInfo;
}
/**
 * The server.
 */
export interface ServerInfo {
  /**
   * The name.
   */
  name: string;
  /**
   * The version.
   */
  version: string;
}
/**
 * `session.input` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "InputParams".
 */
export interface InputParams {
  /**
   * The bytes to type, base64.
   */
  data: string;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * `session.interrupt` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "InterruptParams".
 */
export interface InterruptParams {
  /**
   * Names this call, as `session.send`'s does: a repeat returns the first outcome and stops nothing again.
   */
  idempotencyKey?: string | null;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * `session.interrupt` result: what the stop did.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "InterruptResult".
 */
export interface InterruptResult {
  /**
   * What the stop did. Every server of protocol 1.4.0 or later sends it; an earlier one answered `{}`.
   */
  stopped?: InterruptOutcome | null;
}
/**
 * `session.item` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ItemParams".
 */
export interface ItemParams {
  /**
   * The item.
   */
  itemId: string;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * `session.item` result.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ItemResult".
 */
export interface ItemResult {
  /**
   * One entry of a conversation. Every item names the tool call it happened under (`parentToolUseId`, null for the
   * main conversation), so a subagent's work nests under its call. `truncated` is set on an item whose text or
   * input was cut to 64 KiB for a snapshot or a history page; `session.item` returns it whole.
   */
  item:
    | {
        /**
         * The client name of the connection that sent it; null for a subagent's prompt and anything else Claude
         * Code wrote. It comes from the connection's own identity, never from a parameter.
         */
        by?: string | null;
        /**
         * The item's id.
         */
        itemId: string;
        kind: "user";
        /**
         * The hub's send receipt for an owner message echoed through the Manager session relay.
         */
        managerReceiptTag?: string | null;
        /**
         * The tool call it happened under.
         */
        parentToolUseId?: string | null;
        /**
         * The message.
         */
        text: string;
        /**
         * Whether the text was cut.
         */
        truncated?: boolean;
      }
    | {
        /**
         * Whether the text is final.
         */
        complete: boolean;
        /**
         * The item's id.
         */
        itemId: string;
        kind: "assistant";
        /**
         * The tool call it happened under.
         */
        parentToolUseId?: string | null;
        /**
         * The text so far, or all of it when `complete`.
         */
        text: string;
        /**
         * Whether the text was cut.
         */
        truncated?: boolean;
      }
    | {
        /**
         * Whether the text is final.
         */
        complete: boolean;
        /**
         * The item's id.
         */
        itemId: string;
        kind: "thinking";
        /**
         * The tool call it happened under.
         */
        parentToolUseId?: string | null;
        /**
         * The text so far, or all of it when `complete`.
         */
        text: string;
        /**
         * Whether the text was cut.
         */
        truncated?: boolean;
      }
    | {
        /**
         * The call's input; when cut, a string holding its first 64 KiB.
         */
        input: {
          [k: string]: unknown;
        };
        /**
         * The item's id.
         */
        itemId: string;
        kind: "toolUse";
        /**
         * The tool call it happened under.
         */
        parentToolUseId?: string | null;
        /**
         * The tool.
         */
        toolName: string;
        /**
         * The call's id.
         */
        toolUseId: string;
        /**
         * Whether the input was cut.
         */
        truncated?: boolean;
      }
    | {
        /**
         * Whether the tool failed.
         */
        isError: boolean;
        /**
         * The item's id.
         */
        itemId: string;
        kind: "toolResult";
        /**
         * The tool call it happened under.
         */
        parentToolUseId?: string | null;
        /**
         * The result as text.
         */
        text: string;
        /**
         * The call this answers.
         */
        toolUseId: string;
        /**
         * Whether the text was cut.
         */
        truncated?: boolean;
      }
    | {
        /**
         * For the CLI's interruption notice, the client name of the connection that interrupted; otherwise null.
         */
        by?: string | null;
        /**
         * The item's id.
         */
        itemId: string;
        kind: "notice";
        /**
         * The tool call it happened under.
         */
        parentToolUseId?: string | null;
        /**
         * What it said, without the CLI's command tags.
         */
        text: string;
        /**
         * Whether the text was cut.
         */
        truncated?: boolean;
      }
    | {
        /**
         * The item's id.
         */
        itemId: string;
        kind: "compaction";
        /**
         * The tool call it happened under.
         */
        parentToolUseId?: string | null;
        /**
         * The summary Claude Code kept.
         */
        text: string;
        /**
         * What started it: `manual` or `auto`.
         */
        trigger: string;
        /**
         * Whether the text was cut.
         */
        truncated?: boolean;
      };
}
/**
 * `session.list` result.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ListResult".
 */
export interface ListResult {
  /**
   * Every session, oldest first.
   */
  sessions: SessionInfo[];
}
/**
 * A session as `session.list`, `session.get` and `session.create` describe it. It never names an
 * environment value.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SessionInfo".
 */
export interface SessionInfo {
  /**
   * The account the session was created for (`main`, or a named account). Absent on a record from before
   * this was stored.
   */
  account?: string | null;
  /**
   * The claude engine's details.
   */
  claude?: ClaudeInfo | null;
  /**
   * A point in time as an RFC 3339 string in UTC, for example 2026-11-27T10:15:30.123Z.
   */
  createdAt: string;
  /**
   * The working directory of the process.
   */
  cwd: string;
  /**
   * The engine running it.
   */
  engine: "claude" | "pty";
  /**
   * How the process ended, once it has.
   */
  exit?: ExitInfo | null;
  /**
   * The sequence number of the newest event, 0 before the first.
   */
  lastSeq: number;
  /**
   * How many actions are open.
   */
  pendingActions: number;
  /**
   * The process id of the running process.
   */
  pid?: number | null;
  /**
   * Set while the daemon cannot write the session's record (a full or failing disk), and why. Meanwhile nothing the
   * session did is answered as done, nothing more is read from its process, and a message, an answer, an interrupt,
   * a model or mode change and a restart are refused; it carries on by itself once the disk takes the record again.
   */
  recordError?: string | null;
  /**
   * The session's id, a UUID. For a claude session it is also Claude Code's session id.
   */
  sessionId: string;
  /**
   * Where the session is in its life.
   */
  state: "starting" | "idle" | "running" | "waiting" | "exited" | "failed";
  /**
   * A name for people.
   */
  title: string;
  /**
   * When the session entered `waiting`, and still is. Cleared when it leaves that state.
   */
  waitingSince?: Timestamp | null;
}
/**
 * Something a session waits for a person to decide.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "PendingAction".
 */
export interface PendingAction2 {
  /**
   * The action's id (Claude Code's request id); stable across daemon restarts.
   */
  actionId: string;
  /**
   * The subagent that asks, when Claude Code names one.
   */
  agentId?: string | null;
  /**
   * Whether "no" should be the preselected answer.
   */
  defaultToNo?: boolean | null;
  /**
   * What the tool is about to do, such as a file name or a command's purpose.
   */
  description?: string | null;
  /**
   * The tool's input, exactly as Claude Code sent it.
   */
  input: {
    [k: string]: unknown;
  };
  /**
   * The hex SHA-256 of the whole input as the daemon holds it (its JSON text). An `allow` or `approvePlan` of an
   * action whose input is cut anywhere (over 64 KiB) must carry it back, which proves the whole request was
   * fetched (`session.action`) and shown.
   */
  inputSha256?: string;
  /**
   * What it asks for.
   */
  kind: "permission" | "question" | "plan";
  /**
   * The plan, markdown, of a plan action.
   */
  plan?: string | null;
  /**
   * The questions of a question action.
   */
  questions?: Question[] | null;
  /**
   * Why Claude Code asks, with escape codes stripped.
   */
  reason?: string | null;
  /**
   * When the action was requested.
   */
  requestedAt: string;
  /**
   * Whether the person must decide; no automatic answer fits.
   */
  requiresUserInteraction?: boolean | null;
  /**
   * Permission rules Claude Code suggests remembering.
   */
  suggestions?: unknown[] | null;
  /**
   * Whether remembering the decision is not offered.
   */
  suppressAlwaysAllow?: boolean | null;
  /**
   * A short title for people, the tool's display name.
   */
  title: string;
  /**
   * The tool concerned.
   */
  toolName: string;
  /**
   * The tool call concerned.
   */
  toolUseId: string;
  /**
   * Whether `input` (and `plan`) were cut to 64 KiB for this view. The live `action.requested` event carries
   * them whole, and answering hands Claude Code the original.
   */
  truncated?: boolean;
}
/**
 * A request or, without an `id`, a notification sent by a client.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Request".
 */
export interface Request {
  /**
   * The id to echo in the response; absent for a notification.
   */
  id?: RequestId | null;
  /**
   * Always `"2.0"`.
   */
  jsonrpc: string;
  /**
   * The method name, for example `session.create`.
   */
  method: string;
  /**
   * The method's parameters, an object.
   */
  params?: {
    [k: string]: unknown;
  };
}
/**
 * `session.resize` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ResizeParams".
 */
export interface ResizeParams {
  /**
   * Width in columns.
   */
  cols: number;
  /**
   * Height in rows.
   */
  rows: number;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * A response to a request: a `result` or an `error`.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "Response".
 */
export interface Response {
  /**
   * The error of a failed call.
   */
  error?: ErrorObject | null;
  /**
   * The id of the request this answers; null when the request could not be read.
   */
  id?: RequestId | null;
  /**
   * Always `"2.0"`.
   */
  jsonrpc: string;
  /**
   * The result of a successful call.
   */
  result?: {
    [k: string]: unknown;
  };
}
/**
 * `session.restart` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "RestartParams".
 */
export interface RestartParams {
  /**
   * Environment variables for the new process. Values are never stored, so after a daemon restart
   * the client must give them again.
   */
  env?: {
    [k: string]: string | undefined;
  } | null;
  /**
   * Names this call, as `session.send`'s does: a repeat returns the session as it is now and starts nothing again.
   * Only environment variable names count toward the match.
   */
  idempotencyKey?: string | null;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * The params of a `session.resync` notification: the subscription to this session ended because the client
 * fell too far behind; subscribe again (with a `fromSeq` it still holds, or for a snapshot).
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ResyncNotice".
 */
export interface ResyncNotice {
  /**
   * The sequence number of the newest event at that moment.
   */
  lastSeq: number;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * The state of a terminal session's screen.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ScreenSnapshot".
 */
export interface ScreenSnapshot {
  /**
   * Whether the alternate screen is in use.
   */
  alternate: boolean;
  /**
   * Width in columns.
   */
  cols: number;
  cursor: Cursor1;
  /**
   * Height in rows.
   */
  rows: number;
  /**
   * The plain text of the screen, one line per row.
   */
  text: string;
  /**
   * The window title the program set.
   */
  title?: string | null;
  /**
   * Base64 of the escape codes that redraw the screen with its colours and attributes.
   */
  vt: string;
}
/**
 * Where the cursor is.
 */
export interface Cursor1 {
  /**
   * Zero-based column.
   */
  col: number;
  /**
   * Zero-based row.
   */
  row: number;
}
/**
 * `session.send` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SendParams".
 */
export interface SendParams {
  /**
   * Names this call. A repeat of a key the session has seen returns the first outcome and sends nothing again, also
   * after a daemon restart; the key is kept with the message it sent (the newest 4096 keys of a session). At most
   * 512 bytes, no control characters. Reusing the key for a different method or parameters returns InvalidParams.
   */
  idempotencyKey?: string | null;
  /**
   * The session.
   */
  sessionId: string;
  /**
   * The message.
   */
  text: string;
}
/**
 * The server's name and version.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "ServerInfo".
 */
export interface ServerInfo1 {
  /**
   * The name.
   */
  name: string;
  /**
   * The version.
   */
  version: string;
}
/**
 * Params of the methods that take only a session.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SessionParams".
 */
export interface SessionParams {
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * A result that holds one session.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SessionResult".
 */
export interface SessionResult {
  session: SessionInfo1;
}
/**
 * A session as `session.list`, `session.get` and `session.create` describe it. It never names an
 * environment value.
 */
export interface SessionInfo1 {
  /**
   * The account the session was created for (`main`, or a named account). Absent on a record from before
   * this was stored.
   */
  account?: string | null;
  /**
   * The claude engine's details.
   */
  claude?: ClaudeInfo | null;
  /**
   * A point in time as an RFC 3339 string in UTC, for example 2026-11-27T10:15:30.123Z.
   */
  createdAt: string;
  /**
   * The working directory of the process.
   */
  cwd: string;
  /**
   * The engine running it.
   */
  engine: "claude" | "pty";
  /**
   * How the process ended, once it has.
   */
  exit?: ExitInfo | null;
  /**
   * The sequence number of the newest event, 0 before the first.
   */
  lastSeq: number;
  /**
   * How many actions are open.
   */
  pendingActions: number;
  /**
   * The process id of the running process.
   */
  pid?: number | null;
  /**
   * Set while the daemon cannot write the session's record (a full or failing disk), and why. Meanwhile nothing the
   * session did is answered as done, nothing more is read from its process, and a message, an answer, an interrupt,
   * a model or mode change and a restart are refused; it carries on by itself once the disk takes the record again.
   */
  recordError?: string | null;
  /**
   * The session's id, a UUID. For a claude session it is also Claude Code's session id.
   */
  sessionId: string;
  /**
   * Where the session is in its life.
   */
  state: "starting" | "idle" | "running" | "waiting" | "exited" | "failed";
  /**
   * A name for people.
   */
  title: string;
  /**
   * When the session entered `waiting`, and still is. Cleared when it leaves that state.
   */
  waitingSince?: Timestamp | null;
}
/**
 * The state of a session at one sequence number.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SessionSnapshot".
 */
export interface SessionSnapshot {
  /**
   * The newest items of the conversation (claude sessions), as many as fit a bound of a few MiB; any item
   * text over 64 KiB is cut and marked `truncated`. `session.history` and `session.item` give the rest.
   */
  items: Item[];
  /**
   * Whether the conversation holds items older than the first of `items`.
   */
  olderItems?: boolean;
  /**
   * The open actions.
   */
  pendingActions: PendingAction2[];
  /**
   * The screen (terminal sessions).
   */
  screen?: ScreenSnapshot | null;
  session: SessionInfo2;
}
/**
 * A session as `session.list`, `session.get` and `session.create` describe it. It never names an
 * environment value.
 */
export interface SessionInfo2 {
  /**
   * The account the session was created for (`main`, or a named account). Absent on a record from before
   * this was stored.
   */
  account?: string | null;
  /**
   * The claude engine's details.
   */
  claude?: ClaudeInfo | null;
  /**
   * A point in time as an RFC 3339 string in UTC, for example 2026-11-27T10:15:30.123Z.
   */
  createdAt: string;
  /**
   * The working directory of the process.
   */
  cwd: string;
  /**
   * The engine running it.
   */
  engine: "claude" | "pty";
  /**
   * How the process ended, once it has.
   */
  exit?: ExitInfo | null;
  /**
   * The sequence number of the newest event, 0 before the first.
   */
  lastSeq: number;
  /**
   * How many actions are open.
   */
  pendingActions: number;
  /**
   * The process id of the running process.
   */
  pid?: number | null;
  /**
   * Set while the daemon cannot write the session's record (a full or failing disk), and why. Meanwhile nothing the
   * session did is answered as done, nothing more is read from its process, and a message, an answer, an interrupt,
   * a model or mode change and a restart are refused; it carries on by itself once the disk takes the record again.
   */
  recordError?: string | null;
  /**
   * The session's id, a UUID. For a claude session it is also Claude Code's session id.
   */
  sessionId: string;
  /**
   * Where the session is in its life.
   */
  state: "starting" | "idle" | "running" | "waiting" | "exited" | "failed";
  /**
   * A name for people.
   */
  title: string;
  /**
   * When the session entered `waiting`, and still is. Cleared when it leaves that state.
   */
  waitingSince?: Timestamp | null;
}
/**
 * `session.setModel` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SetModelParams".
 */
export interface SetModelParams {
  /**
   * The model.
   */
  model: string;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * `session.setPermissionMode` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SetPermissionModeParams".
 */
export interface SetPermissionModeParams {
  /**
   * The mode, such as `acceptEdits`, `plan` or `default`.
   */
  mode: string;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * `session.stop` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "StopParams".
 */
export interface StopParams {
  /**
   * Kill the process at once instead of asking it to finish.
   */
  force?: boolean | null;
  /**
   * Why the session is stopping. Written into its history before the process is asked to end.
   */
  reason?: string | null;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * `session.subscribe` params.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SubscribeParams".
 */
export interface SubscribeParams {
  /**
   * The first sequence number wanted. Without it, or when the daemon no longer holds it, the client
   * gets a snapshot.
   */
  fromSeq?: number | null;
  /**
   * The session.
   */
  sessionId: string;
}
/**
 * What `session.subscribe` returns.
 *
 * This interface was referenced by `SessionSchemaRoot`'s JSON-Schema
 * via the `definition` "SubscribeResult".
 */
export interface SubscribeResult {
  /**
   * How the client was served.
   */
  mode: "replay" | "snapshot";
  /**
   * The sequence number of the first event that follows.
   */
  nextSeq: number;
  /**
   * The snapshot, in `snapshot` mode.
   */
  snapshot?: SessionSnapshot | null;
}
