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
