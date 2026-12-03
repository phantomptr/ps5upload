//! The payload↔engine JSON key contract for cross-surface sync: the fixtures in
//! `tests/fixtures/sync` were written by the payload's own code (`payload/tests/lease_selftest.c`
//! and `console_events_selftest.c` with `LEASE_FIXTURE_DIR` / `CEV_FIXTURE_DIR`), never by hand.
//! Every key the helper sends must be a field the engine reads, and every field the engine reads
//! must be a key the helper sends, so a spelling drift fails here instead of reading as zero.

use std::collections::BTreeSet;

use ps5upload_core::leases::{ConsoleEvent, EventsReply, Lease, LeaseHit, LeaseList};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

fn fixture(name: &str) -> Value {
    let p = format!(
        "{}/tests/fixtures/sync/{name}.json",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap()
}

fn keys(v: &Value) -> BTreeSet<String> {
    v.as_object().unwrap().keys().cloned().collect()
}

/// The object's keys equal the Rust type's fields, both ways.
fn same_keys<T: DeserializeOwned + Serialize>(v: &Value, what: &str) {
    let parsed: T = serde_json::from_value(v.clone()).unwrap();
    let back = serde_json::to_value(&parsed).unwrap();
    assert_eq!(
        keys(v),
        keys(&back),
        "{what}: payload keys vs engine fields"
    );
}

#[test]
fn a_lease_list_has_the_fields_the_engine_reads() {
    let v = fixture("lease_list");
    let list: LeaseList = serde_json::from_value(v.clone()).unwrap();
    assert!(!list.leases.is_empty());
    for l in v["leases"].as_array().unwrap() {
        same_keys::<Lease>(l, "lease");
    }
    assert!(list
        .leases
        .iter()
        .any(|l| l.surface == "engine_queue" && l.job == "q7"));
}

#[test]
fn a_refusal_and_a_check_name_the_holder() {
    let v = fixture("lease_take_refused");
    same_keys::<LeaseHit>(&v["conflict"], "conflict");
    let hit: LeaseHit = serde_json::from_value(v["conflict"].clone()).unwrap();
    assert_eq!(hit.token, "install_busy");
    assert_eq!(hit.device_name, "Desktop");
    assert!(!hit.message.is_empty());
    let v = fixture("lease_check_in_use");
    same_keys::<LeaseHit>(&v["conflict"], "check conflict");
    assert_eq!(v["free"], false);
    let v = fixture("lease_check_free");
    assert_eq!(v["free"], true);
    let v = fixture("lease_take_got");
    assert!(v["id"].as_u64().unwrap() > 0);
}

#[test]
fn journal_replies_have_the_fields_the_engine_reads() {
    for name in ["events_resume", "events_gap", "events_titles"] {
        let v = fixture(name);
        same_keys::<EventsReply>(
            &{
                let mut o = v.clone();
                o.as_object_mut().unwrap().remove("ok");
                o
            },
            name,
        );
        for e in v["events"].as_array().unwrap() {
            same_keys::<ConsoleEvent>(e, "event");
        }
    }
    let r: EventsReply = serde_json::from_value(fixture("events_gap")).unwrap();
    assert!(r.gap && r.events.is_empty());
    let r: EventsReply = serde_json::from_value(fixture("events_titles")).unwrap();
    assert_eq!(r.events[0].kind, "titles.changed");
    assert_eq!(r.events[0].data["title_id"], "PPSA01234");
}
