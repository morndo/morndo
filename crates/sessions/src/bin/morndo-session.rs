//! `morndo-session`: a command-line client for `morndo-sessiond`.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::PathBuf;

use base64::Engine as _;
use clap::{Parser, Subcommand, ValueEnum};
use serde_json::{Value, json};
use session_api::{
    Answer, AnswerParams, AnswerValue, CreateParams, Engine, Event, EventEnvelope, Item,
    PendingAction, PtyOptions, SessionInfo, SubscribeResult,
};
use sessions::client::{
    CallError, Client, Events, check_socket, default_socket, parse_picks, quote, sanitize,
};

#[derive(Clone, Copy, ValueEnum)]
enum EngineArg {
    Claude,
    Pty,
}

/// Talks to a running morndo-sessiond over its Unix socket.
#[derive(Parser)]
#[command(name = "morndo-session", version = sessions::VERSION)]
struct Cli {
    /// The daemon's socket (default: $MORNDO_SESSIOND_SOCKET, or sessiond.sock in the default run directory).
    #[arg(long, global = true)]
    socket: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List the sessions.
    List {
        /// Print JSON.
        #[arg(long)]
        json: bool,
    },
    /// Create a session and print its id.
    Create {
        /// The engine.
        #[arg(long, value_enum)]
        engine: EngineArg,
        /// The working directory (must exist).
        #[arg(long)]
        cwd: PathBuf,
        /// A name for people.
        #[arg(long)]
        title: Option<String>,
        /// Claude: the model.
        #[arg(long)]
        model: Option<String>,
        /// Claude: the permission mode.
        #[arg(long)]
        permission_mode: Option<String>,
        /// Claude: continue this Claude Code session id.
        #[arg(long)]
        resume: Option<String>,
        /// Claude: text appended to the system prompt.
        #[arg(long)]
        append_system_prompt: Option<String>,
        /// Environment for the process, NAME=VALUE; may be repeated. Values are never stored.
        #[arg(long = "env", value_name = "NAME=VALUE")]
        env: Vec<String>,
        /// Terminal width.
        #[arg(long, default_value_t = 80)]
        cols: u16,
        /// Terminal height.
        #[arg(long, default_value_t = 24)]
        rows: u16,
        /// Pty: the program and its arguments, after `--`.
        #[arg(last = true)]
        command: Vec<String>,
    },
    /// Watch a session and talk to it: lines you type are sent; `:help` lists the commands.
    Attach {
        /// The session.
        session: String,
    },
    /// Send a message to a claude session.
    Send {
        /// The session.
        session: String,
        /// The message; `-` reads it from stdin.
        text: Vec<String>,
    },
    /// Answer an open action.
    Answer {
        /// The session.
        session: String,
        /// The action's id (see `tail` or `attach`); `first` picks the oldest open one.
        action: String,
        #[command(subcommand)]
        answer: AnswerCommand,
    },
    /// Interrupt the current turn.
    Interrupt {
        /// The session.
        session: String,
    },
    /// Stop a session's process.
    Stop {
        /// The session.
        session: String,
        /// Kill it at once.
        #[arg(long)]
        force: bool,
    },
    /// Start an exited session again.
    Restart {
        /// The session.
        session: String,
    },
    /// Delete an exited session and its record.
    Remove {
        /// The session.
        session: String,
    },
    /// Print a session's events.
    Tail {
        /// The session.
        session: String,
        /// Start from this sequence number (default: the state now, then what follows).
        #[arg(long)]
        from: Option<u64>,
        /// Keep running and print new events.
        #[arg(long, short)]
        follow: bool,
        /// Print each event as a JSON line.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum AnswerCommand {
    /// Grant a permission.
    Allow {
        /// Also apply Claude Code's suggested rules.
        #[arg(long)]
        remember: bool,
    },
    /// Decline a permission or a question.
    Deny {
        /// What to tell Claude.
        message: Vec<String>,
    },
    /// Answer questions: each `QUESTION=ANSWER`; repeat a question's key for several choices.
    Answers {
        /// The answers.
        pairs: Vec<String>,
    },
    /// Approve a plan.
    Approve,
    /// Reject a plan.
    Reject {
        /// What to change.
        feedback: Vec<String>,
    },
}

fn fail(message: impl std::fmt::Display) -> ! {
    eprintln!("morndo-session: {}", sanitize(&message.to_string()));
    std::process::exit(1)
}

fn unwrap<T>(result: Result<T, CallError>) -> T {
    result.unwrap_or_else(|e| fail(e))
}

/// Like other command-line tools, end quietly when the reader of our output goes away (`| head`, `grep -q`)
/// instead of panicking on the broken pipe.
fn quiet_on_broken_pipe() {
    // SAFETY: restoring SIGPIPE's default action before any thread exists.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
}

fn main() {
    quiet_on_broken_pipe();
    run();
}

#[tokio::main]
async fn run() {
    let cli = Cli::parse();
    let socket = cli.socket.unwrap_or_else(default_socket);
    if let Err(why) = check_socket(&socket) {
        fail(format!("will not talk to {}: {why}", socket.display()));
    }
    let (client, events, _) = Client::connect(&socket, "morndo-session")
        .await
        .unwrap_or_else(|e| {
            fail(format!(
                "cannot reach the daemon at {}: {e}",
                socket.display()
            ))
        });
    match cli.command {
        Command::List { json } => {
            let result = unwrap(client.request("session.list", &json!({})).await);
            let sessions: Vec<SessionInfo> =
                serde_json::from_value(result["sessions"].clone()).unwrap_or_default();
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&sessions).unwrap_or_default()
                );
            } else if sessions.is_empty() {
                println!("no sessions");
            } else {
                for s in sessions {
                    println!(
                        "{}  {:8} {:7?}  {:>2} open  {}  {}",
                        s.session_id,
                        format!("{:?}", s.state).to_lowercase(),
                        s.engine,
                        s.pending_actions,
                        sanitize(&s.title),
                        sanitize(&s.cwd)
                    );
                }
            }
        }
        Command::Create {
            engine,
            cwd,
            title,
            model,
            permission_mode,
            resume,
            append_system_prompt,
            env,
            cols,
            rows,
            command,
        } => {
            let mut vars = BTreeMap::new();
            for pair in env {
                let Some((name, value)) = pair.split_once('=') else {
                    fail(format!("--env wants NAME=VALUE, got {pair:?}"))
                };
                vars.insert(name.to_owned(), value.to_owned());
            }
            let params = CreateParams {
                engine: match engine {
                    EngineArg::Claude => Engine::Claude,
                    EngineArg::Pty => Engine::Pty,
                },
                cwd: cwd.to_string_lossy().into_owned(),
                title,
                env: (!vars.is_empty()).then_some(vars),
                account: None,
                claude: matches!(engine, EngineArg::Claude).then(|| session_api::ClaudeOptions {
                    model,
                    permission_mode,
                    resume,
                    append_system_prompt,
                    ..Default::default()
                }),
                pty: matches!(engine, EngineArg::Pty).then(|| PtyOptions {
                    command,
                    cols,
                    rows,
                }),
                idempotency_key: None,
            };
            let result = unwrap(client.request("session.create", &params).await);
            println!(
                "{}",
                result["session"]["sessionId"].as_str().unwrap_or_default()
            );
        }
        Command::Send { session, text } => {
            let text = if text == ["-"] {
                let mut input = String::new();
                std::io::stdin()
                    .read_to_string(&mut input)
                    .unwrap_or_else(|e| fail(e));
                input
            } else {
                text.join(" ")
            };
            unwrap(
                client
                    .request("session.send", &json!({"sessionId": session, "text": text}))
                    .await,
            );
        }
        Command::Answer {
            session,
            action,
            answer,
        } => {
            let action = if action == "first" {
                first_open(&client, &session)
                    .await
                    .unwrap_or_else(|| fail("no action is open"))
            } else {
                action
            };
            // an allow is only given for a request this process has fetched whole and printed
            let shown = whole_action(&client, &session, &action).await;
            if matches!(answer, AnswerCommand::Allow { .. } | AnswerCommand::Approve) {
                match &shown {
                    Some(action) => Printer::default().action(action),
                    None => fail("cannot fetch the request, so it is not approved"),
                }
            }
            let sha = shown.as_ref().map(|a| a.input_sha256.clone());
            let answer = match answer {
                AnswerCommand::Allow { remember } => Answer::Allow {
                    updated_input: None,
                    remember: remember.then_some(true),
                    input_sha256: sha.clone(),
                },
                AnswerCommand::Deny { message } => Answer::Deny {
                    message: message.join(" "),
                },
                AnswerCommand::Approve => Answer::ApprovePlan { input_sha256: sha },
                AnswerCommand::Reject { feedback } => Answer::RejectPlan {
                    feedback: feedback.join(" "),
                },
                AnswerCommand::Answers { pairs } => Answer::Answers {
                    answers: parse_answers(&pairs),
                },
            };
            unwrap(
                client
                    .request(
                        "session.answer",
                        &AnswerParams {
                            session_id: session,
                            action_id: action,
                            answer,
                            idempotency_key: None,
                        },
                    )
                    .await,
            );
        }
        Command::Interrupt { session } => {
            unwrap(
                client
                    .request("session.interrupt", &json!({"sessionId": session}))
                    .await,
            );
        }
        Command::Stop { session, force } => {
            unwrap(
                client
                    .request(
                        "session.stop",
                        &json!({"sessionId": session, "force": force}),
                    )
                    .await,
            );
        }
        Command::Restart { session } => {
            unwrap(
                client
                    .request("session.restart", &json!({"sessionId": session}))
                    .await,
            );
        }
        Command::Remove { session } => {
            unwrap(
                client
                    .request("session.remove", &json!({"sessionId": session}))
                    .await,
            );
        }
        Command::Tail {
            session,
            from,
            follow,
            json,
        } => tail(client, events, &session, from, follow, json).await,
        Command::Attach { session } => attach(client, events, &session).await,
    }
}

/// The open action, whole, from the daemon; none when it cannot be had.
async fn whole_action(client: &Client, session: &str, action_id: &str) -> Option<PendingAction> {
    let result = client
        .request(
            "session.action",
            &json!({"sessionId": session, "actionId": action_id}),
        )
        .await
        .ok()?;
    serde_json::from_value(result["action"].clone()).ok()
}

/// Replaces the actions a snapshot shows cut by the whole ones, so the person sees the whole request.
async fn whole_actions(
    client: &Client,
    session: &str,
    actions: &[PendingAction],
) -> Vec<PendingAction> {
    let mut out = Vec::new();
    for action in actions {
        if action.truncated {
            out.push(
                whole_action(client, session, &action.action_id)
                    .await
                    .unwrap_or_else(|| action.clone()),
            );
        } else {
            out.push(action.clone());
        }
    }
    out
}

async fn first_open(client: &Client, session: &str) -> Option<String> {
    let result = unwrap(
        client
            .request("session.subscribe", &json!({"sessionId": session}))
            .await,
    );
    let result: SubscribeResult = serde_json::from_value(result).ok()?;
    let _ = client
        .request("session.unsubscribe", &json!({"sessionId": session}))
        .await;
    result
        .snapshot?
        .pending_actions
        .first()
        .map(|a| a.action_id.clone())
}

fn parse_answers(pairs: &[String]) -> BTreeMap<String, AnswerValue> {
    let mut answers: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for pair in pairs {
        let Some((question, answer)) = pair.split_once('=') else {
            fail(format!("answers are QUESTION=ANSWER, got {pair:?}"))
        };
        answers
            .entry(question.to_owned())
            .or_default()
            .push(answer.to_owned());
    }
    answers
        .into_iter()
        .map(|(q, mut a)| {
            (
                q,
                if a.len() == 1 {
                    AnswerValue::One(a.remove(0))
                } else {
                    AnswerValue::Many(a)
                },
            )
        })
        .collect()
}

// ---- rendering

#[derive(Default)]
struct Printer {
    streaming: Option<String>,
    /// The next streamed character starts a line.
    at_line_start: bool,
    /// Write terminal output bytes as they are (only when this process is the terminal view).
    raw: bool,
}

impl Printer {
    /// A line the CLI itself prints. It never starts with the model-text prefix `│ `.
    fn line(&mut self, text: &str) {
        if self.streaming.take().is_some() {
            println!();
        }
        println!("{}", sanitize(text));
    }

    /// Words a model chose, quoted line by line so none can pass for one of the CLI's own lines.
    fn model(&mut self, text: &str) {
        if self.streaming.take().is_some() {
            println!();
        }
        println!("{}", quote(text));
    }

    /// Streamed model text: every line it starts carries the prefix.
    fn stream(&mut self, item_id: &str, text: &str) {
        if self.streaming.as_deref() != Some(item_id) {
            if self.streaming.is_some() {
                println!();
            }
            self.streaming = Some(item_id.to_owned());
            self.at_line_start = true;
        }
        for (i, part) in sanitize(text).split('\n').enumerate() {
            if i > 0 {
                println!();
                self.at_line_start = true;
            }
            if !part.is_empty() {
                if self.at_line_start {
                    print!("│ ");
                    self.at_line_start = false;
                }
                print!("{part}");
            }
        }
        let _ = std::io::stdout().flush();
    }

    fn event(&mut self, envelope: &EventEnvelope) {
        match &envelope.event {
            Event::ItemDelta { item_id, text } => self.stream(item_id, text),
            Event::ItemCompleted { item } => self.item(item),
            Event::ActionRequested { action } => self.action(action),
            Event::ActionResolved {
                action_id,
                resolution,
                by,
            } => {
                self.line(&format!(
                    "[resolved {action_id}: {resolution:?}{}]",
                    by.as_ref().map(|b| format!(" by {b}")).unwrap_or_default()
                ));
            }
            Event::Interrupted { by } => self.line(&format!(
                "[interrupted{}]",
                by.as_ref().map(|b| format!(" by {b}")).unwrap_or_default()
            )),
            Event::TurnCompleted {
                is_error, cost_usd, ..
            } => {
                self.line(&format!(
                    "[turn {} · ${cost_usd:.4}]",
                    if *is_error { "failed" } else { "done" },
                ));
            }
            Event::State { state } => self.line(&format!("[state {state:?}]")),
            Event::Exited { code, signal } => {
                self.line(&format!("[exited code={code:?} signal={signal:?}]"))
            }
            Event::Notice { level, text } => {
                self.line(&format!("[{level:?}]"));
                self.model(text);
            }
            Event::ClaudeSettings {
                model,
                permission_mode,
            } => self.line(&format!(
                "[settings model={} mode={}]",
                model.clone().unwrap_or_default(),
                permission_mode.clone().unwrap_or_default()
            )),
            Event::ClaudeRateLimit {
                status,
                utilization,
                rate_limit_type,
                ..
            } => {
                self.line(&format!(
                    "[rate limit {status} {} {}]",
                    rate_limit_type.clone().unwrap_or_default(),
                    utilization
                        .map(|u| format!("{:.0}%", u * 100.0))
                        .unwrap_or_default()
                ));
            }
            Event::ClaudeRetry {
                attempt,
                max_retries,
                error_status,
                ..
            } => self.line(&format!(
                "[retry {attempt}/{max_retries} status={error_status:?}]"
            )),
            Event::Output { data } => {
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) {
                    if self.raw {
                        let _ = std::io::stdout().write_all(&bytes);
                    } else {
                        print!("{}", sanitize(&String::from_utf8_lossy(&bytes)));
                    }
                    let _ = std::io::stdout().flush();
                }
            }
            _ => {}
        }
    }

    fn item(&mut self, item: &Item) {
        match item {
            Item::User { text, by, .. } => {
                self.line(&format!(
                    "[message{}]",
                    by.as_ref()
                        .map(|b| format!(" from {b}"))
                        .unwrap_or_default()
                ));
                self.model(text);
            }
            Item::Assistant { item_id, text, .. } | Item::Thinking { item_id, text, .. } => {
                if self.streaming.as_deref() == Some(item_id) {
                    self.streaming = None;
                    println!();
                } else {
                    self.model(text);
                }
            }
            Item::ToolUse {
                tool_name, input, ..
            } => {
                self.line(&format!("[tool {}]", sanitize(tool_name)));
                self.model(&clip(&input.to_string(), 160));
            }
            Item::ToolResult { text, is_error, .. } => {
                self.line(&format!(
                    "[result{}]",
                    if *is_error { " error" } else { "" }
                ));
                self.model(&clip(text, 200));
            }
            Item::Notice { text, .. } => {
                self.line("[note]");
                self.model(text);
            }
            Item::Compaction { trigger, text, .. } => {
                self.line(&format!("[compacted ({trigger})]"));
                self.model(&clip(text, 300));
            }
        }
    }

    /// An action as the person who answers it must see it: the whole request, every word of it quoted.
    fn action(&mut self, action: &PendingAction) {
        self.line(&format!(
            "[ASK {}] {:?}{}",
            action.action_id,
            action.kind,
            action
                .agent_id
                .as_ref()
                .map(|a| format!(" (agent {a})"))
                .unwrap_or_default()
        ));
        self.model(&format!("tool: {}", action.title));
        if let Some((key, value)) = target_of(&action.input) {
            self.model(&format!("target: {key} = {value}"));
        }
        if let Some(description) = &action.description {
            self.model(&format!("description: {description}"));
        }
        if let Some(reason) = &action.reason {
            self.model(&format!("why: {reason}"));
        }
        if action.questions.is_none() && action.plan.is_none() {
            let whole = match &action.input {
                serde_json::Value::String(text) if action.truncated => text.clone(),
                other => serde_json::to_string_pretty(other).unwrap_or_default(),
            };
            self.model(&format!("input:\n{whole}"));
        }
        for (i, q) in action.questions.iter().flatten().enumerate() {
            self.model(&format!(
                "{}. {}{}",
                i + 1,
                q.question,
                if q.multi_select {
                    " (several allowed)"
                } else {
                    ""
                }
            ));
            for o in &q.options {
                self.model(&format!("     - {}", o.label));
            }
        }
        if let Some(plan) = &action.plan {
            self.model(plan);
        }
        if action.truncated {
            self.line(
                "[this request is cut here and could not be fetched whole: do not approve it]",
            );
        }
    }
}

/// What a request is about, if it names one: the file, the address or the command.
fn target_of(input: &serde_json::Value) -> Option<(&'static str, String)> {
    for key in ["file_path", "path", "notebook_path", "url", "command"] {
        if let Some(value) = input.get(key).and_then(|v| v.as_str()) {
            let first: String = value
                .lines()
                .next()
                .unwrap_or("")
                .chars()
                .take(300)
                .collect();
            return Some((key, first));
        }
    }
    None
}

fn clip(text: &str, max: usize) -> String {
    let text = text.replace('\n', " ");
    if text.chars().count() <= max {
        text
    } else {
        format!("{}…", text.chars().take(max).collect::<String>())
    }
}

async fn tail(
    client: Client,
    mut events: Events,
    session: &str,
    from: Option<u64>,
    follow: bool,
    as_json: bool,
) {
    let result = unwrap(
        client
            .request(
                "session.subscribe",
                &match from {
                    Some(from) => json!({"sessionId": session, "fromSeq": from}),
                    None => json!({"sessionId": session}),
                },
            )
            .await,
    );
    let result: SubscribeResult = serde_json::from_value(result).unwrap_or_else(|e| fail(e));
    let mut printer = Printer::default();
    if let Some(snapshot) = &result.snapshot {
        if as_json {
            println!("{}", serde_json::to_string(snapshot).unwrap_or_default());
        } else {
            for item in &snapshot.items {
                printer.item(item);
            }
            if let Some(screen) = &snapshot.screen {
                printer.line(&format!("[screen {}x{}]", screen.cols, screen.rows));
                println!("{}", sanitize(&screen.text));
            }
            for action in whole_actions(&client, session, &snapshot.pending_actions).await {
                printer.action(&action);
            }
        }
    }
    let info = unwrap(
        client
            .request("session.get", &json!({"sessionId": session}))
            .await,
    );
    let target = info["session"]["lastSeq"].as_u64().unwrap_or(0);
    let mut seen = result.next_seq.saturating_sub(1);
    if seen >= target && !follow {
        return;
    }
    while let Some(envelope) = events.recv().await {
        seen = envelope.seq;
        if as_json {
            println!("{}", serde_json::to_string(&envelope).unwrap_or_default());
        } else {
            printer.event(&envelope);
        }
        if !follow && seen >= target {
            break;
        }
    }
}

async fn attach(client: Client, mut events: Events, session: &str) {
    let result = unwrap(
        client
            .request("session.subscribe", &json!({"sessionId": session}))
            .await,
    );
    let result: SubscribeResult = serde_json::from_value(result).unwrap_or_else(|e| fail(e));
    let snapshot = result
        .snapshot
        .unwrap_or_else(|| fail("the daemon sent no snapshot"));
    if snapshot.session.engine == Engine::Pty {
        attach_terminal(client, events, session, snapshot).await;
        return;
    }
    let mut printer = Printer::default();
    for item in &snapshot.items {
        printer.item(item);
    }
    let mut open: Vec<PendingAction> =
        whole_actions(&client, session, &snapshot.pending_actions).await;
    for action in &open {
        printer.action(action);
    }
    println!("[attached; type a message, or :help]");
    let (lines_tx, mut lines_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        let mut line = String::new();
        while std::io::stdin()
            .read_line(&mut line)
            .map(|n| n > 0)
            .unwrap_or(false)
        {
            if lines_tx
                .send(line.trim_end_matches(['\n', '\r']).to_owned())
                .is_err()
            {
                break;
            }
            line.clear();
        }
    });
    loop {
        tokio::select! {
            event = events.recv() => {
                let Some(envelope) = event else { fail("the daemon closed the connection") };
                match &envelope.event {
                    Event::ActionRequested { action } => open.push(action.clone()),
                    Event::ActionResolved { action_id, .. } => open.retain(|a| &a.action_id != action_id),
                    _ => {}
                }
                printer.event(&envelope);
            }
            line = lines_rx.recv() => {
                let Some(line) = line else { return };
                if let Some(command) = line.strip_prefix(':') {
                    let mut parts = command.splitn(2, ' ');
                    let word = parts.next().unwrap_or("");
                    let rest = parts.next().unwrap_or("").trim().to_owned();
                    if word == "quit" || word == "q" {
                        return;
                    }
                    let outcome = chat_command(&client, session, word, &rest, open.first()).await;
                    if let Err(e) = outcome {
                        println!("[{}]", sanitize(&e.to_string()));
                    }
                } else if !line.trim().is_empty()
                    && let Err(e) = client.request("session.send", &json!({"sessionId": session, "text": line})).await {
                        println!("[{}]", sanitize(&e.to_string()));
                    }
            }
        }
    }
}

async fn chat_command(
    client: &Client,
    session: &str,
    word: &str,
    rest: &str,
    action: Option<&PendingAction>,
) -> Result<(), CallError> {
    let need =
        |what: &str| CallError::Io(std::io::Error::other(format!("no open action to {what}")));
    let answer = match word {
        "help" | "h" => {
            println!(
                ":allow  :allow! (remember)  :deny [why]  :approve  :reject [why]  :pick N=label ...  :interrupt  :stop  :quit"
            );
            return Ok(());
        }
        "interrupt" => {
            client
                .request("session.interrupt", &json!({"sessionId": session}))
                .await?;
            return Ok(());
        }
        "stop" => {
            client
                .request("session.stop", &json!({"sessionId": session}))
                .await?;
            return Ok(());
        }
        "allow" => Answer::Allow {
            updated_input: None,
            remember: None,
            input_sha256: action.map(|a| a.input_sha256.clone()),
        },
        "allow!" => Answer::Allow {
            updated_input: None,
            remember: Some(true),
            input_sha256: action.map(|a| a.input_sha256.clone()),
        },
        "deny" => Answer::Deny {
            message: if rest.is_empty() {
                "No.".to_owned()
            } else {
                rest.to_owned()
            },
        },
        "approve" => Answer::ApprovePlan {
            input_sha256: action.map(|a| a.input_sha256.clone()),
        },
        "reject" => Answer::RejectPlan {
            feedback: rest.to_owned(),
        },
        "pick" => {
            let action = action.ok_or_else(|| need("answer"))?;
            let questions = action.questions.clone().unwrap_or_default();
            let mut answers: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for (n, label) in parse_picks(rest) {
                let Some(q) = questions.get(n.wrapping_sub(1)) else {
                    continue;
                };
                answers.entry(q.question.clone()).or_default().push(label);
            }
            Answer::Answers {
                answers: answers
                    .into_iter()
                    .map(|(q, mut a)| {
                        (
                            q,
                            if a.len() == 1 {
                                AnswerValue::One(a.remove(0))
                            } else {
                                AnswerValue::Many(a)
                            },
                        )
                    })
                    .collect(),
            }
        }
        other => {
            return Err(CallError::Io(std::io::Error::other(format!(
                "unknown command :{other}; try :help"
            ))));
        }
    };
    let action = action.ok_or_else(|| need("answer"))?;
    client
        .request(
            "session.answer",
            &AnswerParams {
                session_id: session.to_owned(),
                action_id: action.action_id.clone(),
                answer,
                idempotency_key: None,
            },
        )
        .await?;
    Ok(())
}

async fn attach_terminal(
    client: Client,
    mut events: Events,
    session: &str,
    snapshot: session_api::SessionSnapshot,
) {
    use rustix::termios::{self, OptionalActions};
    let stdin = std::io::stdin();
    let original = termios::tcgetattr(&stdin).ok();
    if let Some(original) = &original {
        let mut raw = original.clone();
        raw.make_raw();
        let _ = termios::tcsetattr(&stdin, OptionalActions::Now, &raw);
    }
    if let Ok(size) = termios::tcgetwinsize(&stdin) {
        let _ = client
            .request(
                "session.resize",
                &json!({"sessionId": session, "cols": size.ws_col, "rows": size.ws_row}),
            )
            .await;
    }
    if let Some(screen) = &snapshot.screen
        && let Ok(vt) = base64::engine::general_purpose::STANDARD.decode(&screen.vt)
    {
        let _ = std::io::stdout().write_all(b"\x1b[2J\x1b[H");
        let _ = std::io::stdout().write_all(&vt);
        let _ = std::io::stdout().flush();
    }
    let (keys_tx, mut keys_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        while let Ok(n) = std::io::stdin().read(&mut buffer) {
            if n == 0 || keys_tx.send(buffer[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut printer = Printer {
        raw: true,
        ..Printer::default()
    };
    let mut last = std::time::Instant::now();
    loop {
        tokio::select! {
            event = events.recv() => {
                let Some(envelope) = event else { break };
                if let Event::Exited { .. } = envelope.event {
                    printer.event(&envelope);
                    break;
                }
                printer.event(&envelope);
            }
            keys = keys_rx.recv() => {
                let Some(keys) = keys else { break };
                if keys.contains(&0x1d) {
                    break; // Ctrl-]
                }
                let data = base64::engine::general_purpose::STANDARD.encode(&keys);
                if client.request("session.input", &json!({"sessionId": session, "data": data})).await.is_err() {
                    break;
                }
                if last.elapsed() > std::time::Duration::from_secs(1)
                    && let Ok(size) = termios::tcgetwinsize(std::io::stdin()) {
                        let _ = client.request("session.resize", &json!({"sessionId": session, "cols": size.ws_col, "rows": size.ws_row})).await;
                    }
                last = std::time::Instant::now();
            }
        }
    }
    if let Some(original) = original {
        let _ = termios::tcsetattr(&stdin, OptionalActions::Now, &original);
    }
    println!("\r\n[detached]");
    let _: Value = Value::Null;
}
