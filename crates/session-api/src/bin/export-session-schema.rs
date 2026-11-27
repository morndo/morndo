//! Writes `schema/session.schema.json` from the Rust protocol types, or with `--check` fails when the
//! committed file is stale.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

fn main() -> ExitCode {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("schema");
    let path = dir.join("session.schema.json");
    let text = serde_json::to_string_pretty(&session_api::schema::document())
        .expect("JSON document")
        + "\n";
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [] => match write(&dir, &path, &text) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => fail(error),
        },
        [flag] if flag == "--check" => match fs::read_to_string(&path) {
            Ok(current) if current == text => ExitCode::SUCCESS,
            Ok(_) => fail(format!(
                "{} is out of date; run export-session-schema",
                path.display()
            )),
            Err(error) => fail(format!("cannot read {}: {error}", path.display())),
        },
        _ => fail("usage: export-session-schema [--check]".to_owned()),
    }
}

fn write(dir: &Path, path: &Path, text: &str) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

fn fail(message: String) -> ExitCode {
    eprintln!("{message}");
    ExitCode::FAILURE
}
