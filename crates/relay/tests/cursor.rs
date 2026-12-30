mod common;

use std::{fs, sync::atomic::Ordering::SeqCst};

use common::*;
use morndo_relay::{Agent, Error, Relay, Settings};
use serde_json::{Value, json};

const DAY: i64 = 86_400;

struct Hub {
    cursor: i64,
    mark: String,
    stop: i64,
}

impl Hub {
    fn new() -> Self {
        Self {
            cursor: 0,
            mark: nonce(0),
            stop: 1,
        }
    }

    fn lease(&self, relay: &Relay, now: i64) -> Result<Value, Error> {
        relay.lease(&lease_with_mark(
            self.stop,
            self.cursor,
            &self.mark,
            now,
            120,
        ))
    }

    fn renew(&mut self, relay: &Relay, now: i64, mut recovering: bool) -> Result<usize, Error> {
        let mut pages = 0;
        loop {
            let page = relay.read(&read(self.cursor, now))?;
            pages += 1;
            // Reproduce the previous protocol on a server that omits the field.
            if !recovering
                && page
                    .get("after_mark")
                    .is_some_and(|mark| *mark != self.mark)
            {
                return self.lease(relay, now).map(|_| pages);
            }
            recovering = false;
            self.stop = page["stop"].as_i64().unwrap();
            let rows = page["rows"].as_array().unwrap();
            if let Some(row) = rows.last() {
                self.cursor = row["row"].as_i64().unwrap();
                self.mark = row["mark"].as_str().unwrap().to_owned();
            }
            if self.cursor == page["highest"] {
                return self.lease(relay, now).map(|_| pages);
            }
            assert!(!rows.is_empty(), "a page must advance toward highest");
        }
    }
}

fn assert_copy_recovery(two_stops: bool) {
    let t = Talk::new();
    let path = t.dir.path().join("relay");
    let file = path.join("relay.sqlite3");
    t.relay.maintain().unwrap();
    let backup = fs::read(&file).unwrap();
    let live_key = t.relay.rotate(Agent::Grok).unwrap();
    assert_ne!(live_key, t.grok);
    let mut hub = Hub::new();
    hub.renew(&t.relay, AM, false).unwrap();
    let saved = (hub.cursor, hub.mark.clone(), hub.stop);
    drop(t.relay);

    fs::write(&file, backup).unwrap();
    let restored = relay_with_seed(&path, settings(), &t.time, 80, |_| {});
    restored.stop(&stop(2, AM)).unwrap();
    let copy_asker = if two_stops {
        restored.stop(&stop(3, AM)).unwrap();
        restored.start(&start(3, AM), true).unwrap();
        t.asker.clone()
    } else {
        restored.start(&start(2, AM), true).unwrap();
        restored.rotate(Agent::Asker).unwrap()
    };
    let copy = restored.read(&read(hub.cursor, AM)).unwrap();
    assert!(copy["highest"].as_i64().unwrap() > hub.cursor);
    assert!(!copy["rows"].as_array().unwrap().is_empty());
    assert_eq!(
        hub.renew(&restored, AM, false).unwrap_err().code(),
        "old_state"
    );
    assert_eq!((hub.cursor, hub.mark.clone(), hub.stop), saved);
    assert_eq!(restored.fetch(&t.grok).unwrap_err().code(), "unauthorized");
    assert_eq!(
        restored.fetch(&copy_asker).unwrap_err().code(),
        "unauthorized"
    );

    let closed = restored.read(&read(hub.cursor, AM)).unwrap();
    assert_eq!(closed["state"], "closed");
    assert_eq!(latest(&closed)["reason"], "old_state");
    let stopped = closed["stop"].as_i64().unwrap().max(hub.stop) + 1;
    assert_eq!(restored.stop(&stop(stopped, AM)).unwrap()["changed"], true);
    restored.start(&start(stopped, AM), true).unwrap();
    let grok = restored.rotate(Agent::Grok).unwrap();
    let asker = restored.rotate(Agent::Asker).unwrap();
    hub.renew(&restored, AM, true).unwrap();
    assert_eq!(hub.stop, stopped);
    assert!(hub.cursor > saved.0);
    assert_eq!(restored.fetch(&grok).unwrap()["message"], Value::Null);
    assert_eq!(restored.fetch(&asker).unwrap()["message"], Value::Null);
    hub.renew(&restored, AM, false).unwrap();
}

#[test]
fn a_hub_detects_and_recovers_from_a_copy_that_grew_past_its_cursor_after_two_stops() {
    assert_copy_recovery(true);
}

#[test]
fn a_hub_detects_and_recovers_from_a_copy_that_grew_past_its_cursor_after_a_rotation() {
    assert_copy_recovery(false);
}

#[test]
fn a_healthy_hub_checks_each_page_and_leases_after_ninety_one_quiet_days() {
    let t = Talk::new();
    let mut hub = Hub::new();
    hub.renew(&t.relay, AM, false).unwrap();
    for _ in 0..4_000 {
        t.relay.rotate(Agent::Grok).unwrap();
    }
    let mut now = AM;
    assert!(hub.renew(&t.relay, now, false).unwrap() >= 3);
    let caught_up = (hub.cursor, hub.mark.clone());
    now += 91 * DAY;
    t.time.store(now, SeqCst);
    t.relay.maintain().unwrap();
    assert_eq!(hub.renew(&t.relay, now, false).unwrap(), 1);
    assert_eq!((hub.cursor, hub.mark), caught_up);
}

#[test]
fn read_reports_the_zero_mark_and_null_for_a_missing_cursor() {
    let t = Talk::new();
    let initial = t.rows();
    let unavailable = t
        .relay
        .read(&read(initial["highest"].as_i64().unwrap() + 1, AM))
        .unwrap();
    assert_eq!(initial["after_mark"], nonce(0));
    assert_eq!(unavailable.get("after_mark"), Some(&Value::Null));
}

#[test]
fn a_full_database_can_rotate_keys_and_lease_from_the_emergency_mark() {
    let relay_settings = Settings {
        database_bytes: 128 * 1024,
        ..settings()
    };
    let t = Talk::with(relay_settings, true);
    let last = fill_audit(&t.dir.path().join("relay"));
    let key = t
        .relay
        .rotate(Agent::Grok)
        .expect("a full audit must not block key replacement");
    assert_ne!(key, t.grok);
    assert_eq!(t.relay.fetch(&t.grok).unwrap_err().code(), "unauthorized");
    assert_eq!(t.relay.fetch(&key).unwrap()["message"], Value::Null);
    let copy = t.relay.read(&read(last, AM)).unwrap();
    let rotated = latest(&copy);
    assert_eq!(rotated["row"], last + 1);
    assert_eq!(rotated["event"], "key");
    assert_eq!(rotated["agent"], "grok");
    let after = t.relay.read(&read(last + 1, AM)).unwrap();
    assert_eq!(after["after_mark"], rotated["mark"]);
    assert_eq!(after["rows"], json!([]));
    assert_eq!(
        t.relay.lease(&lease_from_row(1, rotated, AM, 120)).unwrap()["lease_end"],
        AM + 120
    );
}
