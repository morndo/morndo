//! Checks of values clients choose.

/// The permission modes Claude Code accepts.
pub const PERMISSION_MODES: [&str; 7] = [
    "default",
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "manual",
    "dontAsk",
    "plan",
];

/// A model name: not blank, at most 200 characters, no control characters.
pub fn model(model: &str) -> Result<(), String> {
    if model.trim().is_empty() {
        return Err("a model needs a name".into());
    }
    if model.chars().count() > 200 {
        return Err("a model name is at most 200 characters".into());
    }
    if model.chars().any(char::is_control) {
        return Err("a model name holds no control characters".into());
    }
    Ok(())
}

/// The most bytes an idempotency key may have.
pub const KEY_BYTES: usize = 512;

/// An idempotency key, when one is given: not empty, at most [`KEY_BYTES`] bytes, no control characters.
pub fn idempotency_key(key: Option<&str>) -> Result<(), String> {
    match key {
        None => Ok(()),
        Some("") => Err("an idempotency key is not empty".into()),
        Some(key) if key.len() > KEY_BYTES => {
            Err(format!("an idempotency key is at most {KEY_BYTES} bytes"))
        }
        Some(key) if key.chars().any(char::is_control) => {
            Err("an idempotency key holds no control characters".into())
        }
        Some(_) => Ok(()),
    }
}

/// One of Claude Code's permission modes.
pub fn permission_mode(mode: &str) -> Result<(), String> {
    if PERMISSION_MODES.contains(&mode) {
        Ok(())
    } else {
        Err(format!(
            "the permission mode must be one of {}",
            PERMISSION_MODES.join(", ")
        ))
    }
}
