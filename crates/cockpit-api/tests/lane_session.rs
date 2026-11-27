use cockpit_api::{Command, LaneView};
use serde_json::{Value, json};

fn lane() -> Value {
    serde_json::from_str(include_str!(
        "../../../packages/cockpit-api/fixtures/gtm/lanes/brand-list.json"
    ))
    .unwrap()
}

fn read(lane: Value) -> Value {
    serde_json::to_value(serde_json::from_value::<LaneView>(lane).unwrap()).unwrap()
}

#[test]
fn lane_session_round_trips_a_live_session_and_null() {
    let mut source = lane();
    let session = json!({
        "sessionId": "3ab8fa2a-ded3-4892-8d83-f4c41cc777a6",
        "engine": "pty", "host": "local", "state": "running"
    });
    source["session"] = session.clone();
    assert_eq!(read(source.clone()).get("session"), Some(&session));
    source["session"] = Value::Null;
    assert_eq!(read(source.clone()).get("session"), Some(&Value::Null));
    source.as_object_mut().unwrap().remove("session");
    assert!(serde_json::from_value::<LaneView>(source).is_err());
}

#[test]
fn lane_session_readers_accept_future_engine_and_state() {
    let mut source = lane();
    source["session"] = json!({
        "sessionId": "3ab8fa2a-ded3-4892-8d83-f4c41cc777a6",
        "engine": "futureEngine", "host": "local", "state": "futureState"
    });
    let read = read(source);
    assert_eq!(read["session"]["engine"], "unknown");
    assert_eq!(read["session"]["state"], "unknown");
}

#[test]
fn filing_engine_is_optional_and_accepts_only_known_engines() {
    let base = json!({ "type": "lane.file", "text": "Check the spare labels" });
    let existing: Command = serde_json::from_value(base.clone()).unwrap();
    assert!(
        serde_json::to_value(existing)
            .unwrap()
            .get("engine")
            .is_none()
    );

    let mut source = base;
    for engine in ["claude", "pty"] {
        source["engine"] = json!(engine);
        let command: Command = serde_json::from_value(source.clone()).unwrap();
        assert_eq!(serde_json::to_value(command).unwrap()["engine"], engine);
    }
    source["engine"] = json!("futureEngine");
    assert!(serde_json::from_value::<Command>(source.clone()).is_err());
    source["engine"] = Value::Null;
    assert!(serde_json::from_value::<Command>(source).is_err());
}
