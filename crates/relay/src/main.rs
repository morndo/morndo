#![forbid(unsafe_code)]

use std::{
    io::{self, IsTerminal},
    path::PathBuf,
    process::ExitCode,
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
    let relay = Relay::open(
        &settings.database,
        settings.clone(),
        work,
        stop,
        Hooks::default(),
    )?;
    match cli.command {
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
