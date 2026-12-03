# ADR-0046: Lanes run in our own session runtime, and Claude Code lanes use its structured protocol

- **Status:** Accepted, 2026-11-27, on the owner's direction: lanes get a session runtime of our own that reads Claude
  Code's structured stream directly, so a Claude Code session feels native and the Manager no longer stalls behind a
  question Claude Code asks. The points below that go beyond that direction are the engineering consequences, each
  backed by the evidence named in Context.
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
   `session.interrupt` answers what it did, in `stopped`. `now`: a turn was running and the interrupt went to it; a
   message queued behind it runs next. `at-start`: a sent message's turn had not started and no other turn was
   running; the daemon keeps the stop on disk, the message stays in the transcript, and the interrupt goes to Claude
   Code the moment the turn starts. A second stop for that turn changes nothing; once the held stop is written, a later
   stop is sent at once, and if output still streams after Claude Code answered the held stop, the daemon sends it once
   more. `nothing`: no turn was running and no sent message was waiting for its turn (a turn Claude Code says waits,
   while none of the messages sent waits, is not one). A turn counts as started on Claude Code's own word: the
   handshake's `session_state: "running"`, a `requesting` status or an API retry, `system/init` or `command_lifecycle`
   for a message the daemon sent, and any output. Messages, answers and stops that come while a reconnected keeper's
   backlog is still being read wait for it, then are taken in the order they came, so a stop never counts a message
   sent after it. `interrupted` is emitted only when an interrupt is written, at once or when a held stop fires; an
   idle stop leaves no event.
4. **Claude Code lanes run in its structured mode on the owner's subscription.** The terminal view stays: a lane can be
   handed over to Claude Code's own terminal UI on the same conversation (`--resume`) and back, with the workspace-trust
   dialog settled for the lane's folder beforehand.
5. **The record.** Each session keeps a sequence-numbered event log. A client resumes from the last sequence it saw;
   a client that joins late gets a snapshot (the conversation, the open actions and, for a terminal, the screen) and
   the events after it. The hub's durable record (ADR-0044, C3) is fed from these logs.
6. **One protocol, typed in Rust.** JSON-RPC 2.0 messages, defined in `crates/session-api` and exported as JSON Schema,
   with TypeScript and Swift generated from it. Locally the daemon listens on the socket file `MORNDO_SESSIOND_SOCKET` names, or on `sessiond.sock` in the run directory when that is unset; when the variable is set and `--run-dir` is not, the run directory is the socket file's folder. A data or run folder others can enter, no `HOME`, or a flag value the daemon cannot use exits 78. A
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

## Shipping

8. **An incompatible keeper is stopped, not left beside a new CLI.** The frame header, the Hello frame and the Stop frame are a frozen core, read and written the same by every keeper and every daemon of every protocol version. A change to that core needs a new socket path, never a new major version. A daemon that meets a keeper of another major version sends only that Stop (close the input, SIGTERM after 3 seconds, SIGKILL 2 seconds later). Those are this stop's own timings, not a session stop's (SIGTERM after 10 seconds, SIGKILL 5 seconds later). The daemon waits at most 10 seconds for the keeper to end: its connection closes and its socket no longer accepts. The daemon answers other calls during the wait and never signals the process id named in the hello. With `--keeper-launch systemd`, a keeper still answering after the bound is ended through the unit name the daemon derives itself (`morndo-keeper-<short>-<run>.service`): the unit's processes are killed with SIGKILL, then the unit is stopped. The session's notice names that unit and says systemd ended it. The session ends as exited only after the keeper is gone or that fallback has run. `session.restart` waits up to 5 seconds for that run's keeper to stop accepting, whatever its protocol, and is refused, with the same error a restart already returns when a session cannot restart now, when the socket still accepts at the end of the wait; the notice says the keeper did not stop. A keeper that stops accepting within those 5 seconds, including one of this protocol that is only still listening for a moment after its own exit, does not block the restart.

9. **A session runs with the person's own environment.** When the daemon starts, in the background so it can answer meanwhile, and again when the last read is older than 10 minutes at the start of a session or at a readiness check (`engine.status`, which runs `claude auth status` in the environment a session would get), the daemon reads the environment of the user's interactive login shell: the passwd entry's shell, otherwise `SHELL`, otherwise `/bin/sh`. The shell is run as `-l -i -c`, prints `env -0` between markers, takes stdin from `/dev/null`, has no controlling terminal, and is stopped after 10 seconds. That environment is the base of the session, minus names that belong to one terminal or login (`TERM`, `COLORTERM`, `TERM_PROGRAM*`, `PS1` through `PS4`, `PROMPT_COMMAND`, `SHLVL`, `PWD`, `OLDPWD`, `_`, `TMUX`, `TMUX_PANE`, `STY`, `WINDOW`, `SSH_TTY`, `SSH_CONNECTION`, `SSH_CLIENT`). Names the service itself sets (`HOME`, `USER`, `LOGNAME`, `XDG_RUNTIME_DIR`, and the daemon's `MORNDO_*` names) win over the shell, and the session's own variables win over both for the process. `claude` is looked up on the login shell's `PATH` and then the fallback folders (`~/.local/bin`, `~/.claude/local`, `/usr/local/bin` and `/opt/homebrew/bin`), unless `--claude-bin` names it. A session's own `PATH` is not searched: a session's environment chooses nothing the daemon executes. When the shell cannot be read, the service's `PATH` plus those same fallback folders stand in, and the daemon logs that once. A session whose agent CLI is found in none of the directories that were searched fails at once, and the error names exactly those directories. A folder that was not searched is not named. Environment values are never written to a log line, an error or a notice.
