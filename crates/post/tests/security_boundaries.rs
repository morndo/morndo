mod common;

use std::fs;
use std::process::Command;

use common::{BIN, Home};

#[test]
fn product_binary_ignores_the_test_clock() {
    let home = Home::new();
    home.clock(123);
    let product = std::env::var("MORNDO_POST_PRODUCT_BIN").unwrap_or_else(|_| BIN.into());
    let output = Command::new(product)
        .env("MORNDO_POST_HOME", &home.0)
        .env("MORNDO_POST_TEST_CLOCK", home.0.with_extension("clock"))
        .args(["key", "reed@fen"])
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(home.state()["now"].as_u64().unwrap() > 123);
}

#[test]
fn a_future_home_floor_cannot_be_read_or_rewritten() {
    let home = Home::new();
    home.key("reed@fen", true);
    let path = home.0.join("state.json");
    let mut state = home.state();
    state["name"] = serde_json::json!({"floor": 999, "line": "reed@fen"});
    let bytes = serde_json::to_vec(&state).unwrap();
    fs::write(&path, &bytes).unwrap();
    let result = home.run(&["status", "--json"]);
    assert_ne!(result.code, Some(0));
    assert!(result.err.contains("newer version"), "{}", result.err);
    assert_eq!(fs::read(path).unwrap(), bytes);
}

#[test]
fn signed_home_is_fenced_from_old_formats() {
    let home = Home::new();
    home.key("reed@fen", true);
    let state = home.state();
    assert_eq!(
        state["name"],
        serde_json::json!({"floor": 2, "line": "reed@fen"})
    );
    assert_eq!(state["owner_key"], home.owner_key());
}

#[test]
fn an_earlier_signed_test_home_is_refused_without_rewriting_it() {
    let home = Home::new();
    home.key("reed@fen", true);
    let path = home.0.join("state.json");
    let current = home.state();
    for name in [
        serde_json::json!({"floor": 1, "line": "reed@fen"}),
        serde_json::json!("reed@fen"),
    ] {
        let mut state = current.clone();
        state["name"] = name;
        let bytes = serde_json::to_vec(&state).unwrap();
        fs::write(&path, &bytes).unwrap();
        let result = home.run(&["status", "--json"]);
        assert_ne!(result.code, Some(0));
        assert!(
            result.err.contains("Discard this test home"),
            "{}",
            result.err
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}
