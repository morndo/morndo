//! Sealed letters between homes.

mod approval;
mod client;
mod clock;
mod fail;
mod fsutil;
mod home;
mod limits;
mod net;
mod seal;
mod server;
mod text;
mod wire;

use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand, error::ErrorKind};
use fail::{Fail, Result};

#[derive(Parser)]
#[command(version, about = "Exchange sealed letters with known homes")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Make a home offline and print its line.
    Key {
        name: String,
        /// Accepted for compatibility. Every home uses drafts.
        #[arg(long)]
        drafts: bool,
        #[arg(long)]
        json: bool,
    },
    /// Print this home's line.
    Line {
        #[arg(long)]
        json: bool,
    },
    /// Pin a correspondent's line and owner public key.
    Add {
        line: String,
        #[arg(long)]
        owner: String,
    },
    /// Pin this home's owner public key.
    Owner { key: String },
    /// Stop accepting and sending letters for this correspondent.
    Remove { name: String },
    /// Register the home at a mailbox.
    Join {
        #[arg(long)]
        mailbox: String,
    },
    /// Save a letter as a draft from stdin or a file.
    Send {
        to: String,
        #[arg(hide = true)]
        text: Option<String>,
        #[arg(long, hide = true)]
        about: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
        /// Read a JSON object with subject and body instead of a plain body.
        #[arg(long)]
        message_json: bool,
        #[arg(long)]
        reply: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// List unread letters.
    List {
        #[arg(long)]
        json: bool,
        /// Fetch incoming mail without retrying sealed outgoing letters.
        #[arg(long)]
        no_retry: bool,
    },
    /// Read a letter, or open the oldest new letter.
    Read {
        id: Option<String>,
        #[arg(long)]
        json: bool,
        /// Fetch incoming mail without retrying sealed outgoing letters.
        #[arg(long)]
        no_retry: bool,
    },
    /// Wait for an unread letter.
    Wait {
        #[arg(long)]
        seconds: Option<u64>,
        #[arg(long)]
        json: bool,
    },
    /// Show recent incoming and outgoing letters.
    History {
        #[arg(long)]
        json: bool,
        /// Return at most this many letters, from 1 to 128.
        #[arg(long, requires = "json")]
        limit: Option<usize>,
        /// Continue after the cursor returned by the previous page.
        #[arg(long, requires = "limit")]
        after: Option<String>,
        /// Omit incoming letters kept from before owner signatures.
        #[arg(long)]
        verified_only: bool,
    },
    /// Show drafts awaiting release.
    Drafts {
        #[arg(long)]
        json: bool,
    },
    /// Export the complete letter for owner approval.
    Approval {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Release a draft with its signed approval on stdin.
    Release {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Recover a prior mailbox acceptance without sending.
    Receipt {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Discard a draft or cancel a queued letter.
    Discard { id: String },
    /// Stop letter activity at this home.
    Stop,
    /// Resume letter activity at this home.
    Start,
    /// Show the home's local status.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Mark pin notices through this record number as seen.
    PinsSeen { id: u64 },
    /// Keep a mailbox.
    Mailbox {
        #[command(subcommand)]
        command: Mailbox,
    },
}

#[derive(Subcommand)]
enum Mailbox {
    Serve {
        #[arg(long)]
        listen: String,
        #[arg(long)]
        store: PathBuf,
        /// The HTTP origin used through an external private transport.
        #[arg(long)]
        origin: Option<String>,
    },
    Allow {
        line: String,
        #[arg(long)]
        store: PathBuf,
    },
    Remove {
        name: String,
        #[arg(long)]
        store: PathBuf,
    },
    Stop {
        #[arg(long)]
        store: PathBuf,
    },
    Start {
        #[arg(long)]
        store: PathBuf,
    },
}

fn run(command: Command) -> Result<()> {
    match command {
        Command::Key { name, json, .. } => client::key(&name, json),
        Command::Line { json } => client::line(json),
        Command::Add { line, owner } => client::add(&line, &owner),
        Command::Owner { key } => client::owner(&key),
        Command::Remove { name } => client::remove(&name),
        Command::Join { mailbox } => client::join(&mailbox),
        Command::Send {
            to,
            text,
            about,
            file,
            message_json,
            reply,
            json,
        } => client::send(
            &to,
            text.is_some() || about.is_some(),
            file.as_deref(),
            message_json,
            reply,
            json,
        ),
        Command::List { json, no_retry } => client::list(json, no_retry),
        Command::Read { id, json, no_retry } => client::read(id.as_deref(), json, no_retry),
        Command::Wait { seconds, json } => client::wait(seconds, json),
        Command::History {
            json,
            limit,
            after,
            verified_only,
        } => client::history(json, limit, after.as_deref(), verified_only),
        Command::Drafts { json } => client::drafts(json),
        Command::Approval { id, json } => client::approval(&id, json),
        Command::Release { id, json } => client::release(&id, json),
        Command::PinsSeen { id } => client::pins_seen(id),
        Command::Receipt { id, json } => client::delivery_receipt(&id, json),
        Command::Discard { id } => client::discard(&id),
        Command::Stop => client::stop(true),
        Command::Start => client::stop(false),
        Command::Status { json } => client::status(json),
        Command::Mailbox { command } => match command {
            Mailbox::Serve {
                listen,
                store,
                origin,
            } => server::serve(&listen, store, origin.as_deref()),
            Mailbox::Allow { line, store } => server::allow(&store, &line),
            Mailbox::Remove { name, store } => server::remove(&store, &name),
            Mailbox::Stop { store } => server::stop(&store, true),
            Mailbox::Start { store } => server::stop(&store, false),
        },
    }
}

fn main() -> ExitCode {
    // Panic details from a dependency may include the input it was handling.
    std::panic::set_hook(Box::new(|_| {
        eprintln!("morndo-post: an internal operation failed")
    }));
    let result = match Cli::try_parse() {
        Ok(cli) => run(cli.command),
        Err(e) if matches!(e.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) => {
            return if e.print().is_ok() {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(74)
            };
        }
        // Clap's detailed errors include argument values, which may be letter text.
        Err(_) => Err(Fail::new(
            64,
            "invalid command or arguments; see morndo-post --help",
        )),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(f) => {
            eprintln!("morndo-post: {f}");
            ExitCode::from(f.code)
        }
    }
}
