use cockpit_api::{ManagerKind, SidebarView};
use serde_json::json;

fn sidebar(extra: serde_json::Value) -> serde_json::Value {
    let mut view = json!({
        "pinLimit": 0, "kindWord": "dev", "groups": [], "managerLanes": [], "pins": [], "pinnable": []
    });
    if let (Some(object), Some(more)) = (view.as_object_mut(), extra.as_object()) {
        object.extend(more.clone());
    }
    view
}

#[test]
fn the_managers_lane_is_optional_and_round_trips() {
    let without: SidebarView = serde_json::from_value(sidebar(json!({}))).unwrap();
    assert!(without.manager.is_none());
    assert!(
        serde_json::to_value(&without)
            .unwrap()
            .get("manager")
            .is_none()
    );

    let value = sidebar(json!({"manager": {"laneId": "pc-manager-1a2b3c4d", "kind": "session"}}));
    let with: SidebarView = serde_json::from_value(value.clone()).unwrap();
    let manager = with.manager.as_ref().unwrap();
    assert_eq!(manager.kind, ManagerKind::Session);
    assert_eq!(serde_json::to_value(&with).unwrap(), value);
}

#[test]
fn a_place_a_newer_server_adds_reads_as_unknown() {
    let view: SidebarView = serde_json::from_value(sidebar(
        json!({"manager": {"laneId": "a-1", "kind": "cloud"}}),
    ))
    .unwrap();
    assert_eq!(view.manager.unwrap().kind, ManagerKind::Unknown);
}

#[test]
fn sidebar_activity_round_trips_with_and_without_the_optional_fields() {
    let mut lane = json!({
        "id": "paper", "fresh": false, "leadName": "You", "state": "ok",
        "stateWord": "working", "title": "Paper"
    });
    let old: SidebarView =
        serde_json::from_value(sidebar(json!({"managerLanes": [lane]}))).unwrap();
    assert_eq!(serde_json::to_value(old).unwrap()["managerLanes"][0], lane);
    lane["doing"] = json!("Sorting pages");
    lane["changedAt"] = json!("2026-12-30T09:10:00Z");
    let value = sidebar(json!({"managerLanes": [lane]}));
    let view: SidebarView = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(view).unwrap(), value);
}
