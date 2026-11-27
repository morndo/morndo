# ADR-0046: Lanes run in our own session runtime, and Claude Code lanes use its structured protocol

- **Status:** Accepted, 2026-11-27. The owner set the direction on 27 November: "what we also need is our own tmux
  management so we get the api stream directly instead of the way we currently do it", "we really want to make a claude
  code session feel native and not like morndo is right now in the web where the manager sometimes hangs bc of the
  claude code questions", and, for this work, "really ignore tos and legal stuff". The points below that go beyond those
  words are the engineering consequences, each backed by the evidence named in Context.
- **Amends:** ADR-0044 decision 6 ("Lanes stay interactive ... in tmux", "A terminal server of our own in Rust replaces
  tmux only if measurements blame tmux") and `docs/design/cockpit/backend-map.md` section 8 ("Headless runs are only for
  the hub's small judgement jobs (C5), never a replacement for lanes"). Both are replaced by the decisions below.
- **Builds on:** ADR-0044 (the cockpit; Rust types are the source of the API), ADR-0045 (the Mac app over a Rust core).

## Context

Today a lane is a tmux window on a node. The hub asks for a capture of its screen every 80 ms
(`apps/hub/src/adapters/http.ts:63`), state comes from regular expressions over captured screens
(`packages/node-ops/src/tmux.ts:69-116`), and every message to a lane, the Manager's included, is typed into its pane.
While any dialog is open (a permission prompt, a question, the workspace-trust dialog, a menu) the delivery fails as
`menu_open`, `no_input_box` or `draft_present` and is retried every 5 seconds for up to 24 hours, with later messages
queued behind it (`apps/node-agent/src/deliveries/deliverer.ts:82,211,251-272,363-370`). Nothing answers a dialog on
its own. That is the hang the owner sees: it is built into the design, not a bug in one place.

Evidence gathered on 27 November (`.keryx/runs/mac-foundation/evidence/`, kept out of the repository):

- **Claude Code has a complete structured protocol.** Run with `--input-format stream-json --output-format
  stream-json --verbose --permission-prompt-tool=stdio` (the arguments the official Agent SDK 0.3.332 uses), Claude
  Code 2.1.332 streams typed frames: an initialize handshake, `system/init` with the model, tools, MCP servers and 23
  capability flags, text and thinking deltas, tool calls and results, `rate_limit_event` with the subscription's
  utilization, `system/api_retry`, and a `result` per turn with cost and usage. Every permission and every question is a
  `can_use_tool` control request with a stable id: tool permissions carry a display name, a description and suggested
  rules; `AskUserQuestion` carries its questions, options and multi-select flag and is answered with
  `updatedInput.answers`; plan mode's approval is `ExitPlanMode` with the plan as markdown. Answers, interrupts, model
  and permission-mode changes go back on stdin. Three real runs on the owner's subscription confirmed each of these
  ([headless docs](https://code.claude.com/docs/en/headless), [user input](https://code.claude.com/docs/en/agent-sdk/user-input)).
- **An answer may wait indefinitely; the process that holds the pipes may not go away.** When stdin closes while a
  question is open, Claude Code cancels it and ends the turn (`aborted_tools`). A resume with
  `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` continues the turn and asks again. So the pipes must outlive any daemon
  restart, and a pending question must never be dropped silently.
- **The same conversation opens in the terminal UI** with `--resume <id>`, where it first stops on the workspace-trust
  dialog with "No, exit" preselected: the kind of screen today's lanes hang on.
- **tmux control mode** (`man tmux`, CONTROL MODE; tmux 3.6a) streams each pane's bytes as `%output`, but carries no
  agent events, cannot hold a pipe-based structured engine and offers no replay from a sequence number.
- **Keeping processes past a daemon restart:** systemd kills a unit's whole control group on stop and advises against
  `KillMode=process`; a transient user unit per session is the clean way. launchd kills only the job's process group, so
  a process that calls `setsid()` survives ([systemd.kill](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html),
  launchd.plist(5)).
- **Other engines:** Codex 0.169's `codex app-server` publishes a JSON Schema of a JSON-RPC protocol with command and
  file-change approval requests; Cursor's CLI streams JSON with `-p --output-format stream-json` but has no approval
  channel.
- **Terminal state:** `vt100` 0.18.1 reproduces a screen's full state as escape codes (`state_formatted`,
  `state_diff`), so a client that attaches late gets an exact snapshot first and the live bytes after.

## Decision

1. **Our own session runtime.** A daemon per machine, `morndo-sessiond` (Rust), runs every lane as a session. Each
   session's process is held by a small `morndo-keeper` process of its own, which owns the child's pipes or terminal,
   writes everything the child prints to an append-only log, and outlives the daemon: it calls `setsid()`, and on
   systemd nodes it runs as a transient user unit. The daemon reconnects to its keepers after a restart and reads on
   from where it stopped. tmux is no longer used for lanes once every lane kind runs here; until then both run side by
   side and new lanes start in the runtime.
2. **Engines.** A session has an engine. Where a CLI offers a structured protocol, the engine speaks it: Claude Code's
   stream-json control protocol first; Codex's app-server and Cursor's stream-json next. A terminal engine runs any other
   program in a pseudo-terminal, keeps a screen model of it, and serves the terminal view and taking over.
3. **Questions are pending actions, never screens.** Every permission, question, plan approval or other prompt becomes
   a pending action with a stable id, shown to every client, answered by any of them; the first answer wins and the
   others are told who answered. Messages go to the engine's input and never wait behind a dialog. What a lane is
   waiting for, and for whom, is data.
4. **Claude Code lanes run in its structured mode on the owner's subscription.** The terminal view stays: a lane can be
   handed over to Claude Code's own terminal UI on the same conversation (`--resume`) and back, with the workspace-trust
   dialog settled for the lane's folder beforehand.
5. **The record.** Each session keeps a sequence-numbered event log. A client resumes from the last sequence it saw;
   a client that joins late gets a snapshot (the conversation, the open actions and, for a terminal, the screen) and
   the events after it. The hub's durable record (ADR-0044, C3) is fed from these logs.
6. **One protocol, typed in Rust.** JSON-RPC 2.0 messages, defined in `crates/session-api` and exported as JSON Schema,
   with TypeScript and Swift generated from it. Locally the daemon listens on a Unix socket in a private directory; a
   WebSocket gateway with a bearer token serves remote clients. The hub relays sessions to the web and the Mac app,
   deciding who may see and answer what (ADR-0044 decision 3).
7. **Secrets and identity stay out of the record.** Environment values given to a session reach its process and are
   never written to disk or sent to a client; the account's email and organisation from Claude Code's handshake are
   dropped, its subscription type kept.

## Consequences

- The node agent starts lanes through the runtime instead of tmux; a delivery becomes a `session.send`; the screen
  regexes, the 80 ms frame polling and the menu-identity checks retire for every lane that runs here.
- The Manager runs as a structured Claude Code session, so its own questions reach the owner as pending actions and
  messages to it never queue behind a dialog.
- The web needs a structured lane view next to its terminal view; the Mac app draws lanes natively from the same events.
- Running Claude Code's structured mode on a subscription is outside what its terms allow for third-party products; the
  owner accepted that on 27 November.
- New code to own: a daemon, a keeper, a protocol and its schema, and engine adapters that follow each CLI's releases.
  Each adapter feature-detects through the CLI's capability flags rather than its version string.

## Open

- Retention of session logs on nodes and how the hub's record ingests them.
- The order in which Codex and Cursor lanes move to their structured engines.
