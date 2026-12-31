#![forbid(unsafe_code)]

use std::{
    io::{self, IsTerminal},
    path::PathBuf,
    process::ExitCode,
    sync::Arc,
};

use clap::{Parser, Subcommand};
use morndo_relay::{Agent, Envelope, Error, Hooks, Relay, Settings};

#[derive(Parser)]
#[command(version)]
struct Cli {
    #[arg(long, global = true, default_value = "relay.toml")]
    settings: PathBuf,
    #[command(subcommand)]
    command: Local,
}

#[derive(Subcommand)]
enum Local {
    Serve,
    Key {
        agent: Agent,
    },
    StartAgain {
        #[arg(long)]
        document: PathBuf,
    },
}

fn run(cli: Cli) -> Result<(), Error> {
    let settings = Settings::parse(&std::fs::read_to_string(cli.settings)?)?;
    let (work, stop) = settings.keys()?;
    let open = if matches!(cli.command, Local::Serve) {
        Relay::open
    } else {
        Relay::open_local
    };
    let relay = open(
        &settings.database,
        settings.clone(),
        work,
        stop,
        Hooks::default(),
    )?;
    match cli.command {
        Local::Serve => {
            tracing::subscriber::set_global_default(morndo_relay::edge::logging(io::stderr))
                .map_err(|_| Error::Internal)?;
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?;
            runtime.block_on(async move {
                use tokio::signal::unix::{SignalKind, signal};
                let mut terminate = signal(SignalKind::terminate())?;
                let mut interrupt = signal(SignalKind::interrupt())?;
                let listener = tokio::net::TcpListener::bind(settings.listen).await?;
                morndo_relay::edge::serve(listener, Arc::new(relay), settings, async move {
                    tokio::select! {
                        _ = terminate.recv() => {},
                        _ = interrupt.recv() => {},
                    }
                })
                .await
            })?;
        }
        Local::Key { agent } => println!("{}", relay.rotate(agent)?),
        Local::StartAgain { document } => {
            let envelope: Envelope =
                serde_json::from_slice(&std::fs::read(document)?).map_err(|_| Error::Document)?;
            if !io::stdin().is_terminal() {
                return Err(Error::Confirmation);
            }
            eprintln!("Type START to open Relay.");
            let mut confirmation = String::new();
            io::stdin().read_line(&mut confirmation)?;
            relay.start(&envelope, confirmation.trim_end() == "START")?;
            println!("Relay is open.");
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
