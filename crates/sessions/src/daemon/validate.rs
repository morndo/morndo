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
