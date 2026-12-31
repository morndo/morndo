// Built explicitly by the process integration tests. The shipped binary
// has its own entry point and uses the system clock.
#![forbid(unsafe_code)]

use std::{fs, io, path::PathBuf, sync::Arc};

use clap::{Parser, Subcommand};
use morndo_relay::{Agent, Envelope, Error, Hooks, Relay, Settings};

#[derive(Parser)]
struct Cli {
    #[arg(long)]
    clock_file: PathBuf,
    #[arg(long)]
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
        #[arg(long)]
        confirm: bool,
    },
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    let args = Cli::parse();
    let settings = Settings::parse(&fs::read_to_string(args.settings)?)?;
    let (work, stop) = settings.keys()?;
    let hooks = Hooks::new(
        move || {
            fs::read_to_string(&args.clock_file)
                .expect("test clock file")
                .trim()
                .parse()
                .expect("test clock Unix seconds")
        },
        |bytes| getrandom::fill(bytes).map_err(|_| Error::Random),
        |_| {},
    );
    let open = if matches!(args.command, Local::Serve) {
        Relay::open
    } else {
        Relay::open_local
    };
    let relay = open(&settings.database, settings.clone(), work, stop, hooks)?;
    match args.command {
        Local::Serve => {
            tracing::subscriber::set_global_default(morndo_relay::edge::logging(io::stderr))
                .map_err(|_| Error::Internal)?;
            let listener = tokio::net::TcpListener::bind(settings.listen).await?;
            use tokio::signal::unix::{SignalKind, signal};
            let mut terminate = signal(SignalKind::terminate())?;
            morndo_relay::edge::serve(listener, Arc::new(relay), settings, async move {
                terminate.recv().await;
            })
            .await
        }
        Local::Key { agent } => {
            println!("{}", relay.rotate(agent)?);
            Ok(())
        }
        Local::StartAgain { document, confirm } => {
            let envelope: Envelope =
                serde_json::from_slice(&fs::read(document)?).map_err(|_| Error::Document)?;
            relay.start(&envelope, confirm)?;
            Ok(())
        }
    }
}
