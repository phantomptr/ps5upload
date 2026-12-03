#![cfg(unix)]
//! Cross-surface sync (payload/include/leases.h), driven over AVA1 against the real C: the lease
//! table, the RPC gate and the journal (`payload/src/leases.c`, `lease_guard.c`,
//! `console_events.c`) wired around the test server's real data plane the way the helper wires
//! them (`csrc/lease_shim.c`). What Minion (the console page) does is driven through the FFI.
//!
//! * an app's delete of a package Minion installs from is refused, naming "This PS5";
//! * an organize move of a folder an upload still writes into is refused (the implicit lease
//!   the helper derives from the running upload), and allowed once it ended;
//! * two installs of one title: the second is refused (`title_busy`), and the install slot is
//!   one per console whoever asks;
//! * the journal: "since N" resumes with the lease events, another boot says gap.
mod common;

use std::ffi::{c_char, CString};
use std::path::Path;
use std::time::Duration;

use ava1::session::{connect, Session};
use ava1::wire::Message;
use common::*;
use ps5upload_ava1::gen::{self, JobCopy, JobRun, MgmtText};
use ps5upload_ctest::*;
use serde_json::{json, Value};

// The C server is a process-wide singleton: run this binary with `--test-threads=1`.

extern "C" {
    fn ava1_test_leases_on(on: i32);
    fn ava1_test_console_install(
        title: *const c_char,
        pkg: *const c_char,
        token: *mut c_char,
        cap: usize,
    ) -> u64;
    fn ava1_test_lease_release(id: u64);
    fn ava1_test_console_delete_refused(path: *const c_char, cause: *mut c_char, cap: usize)
        -> i32;
}

const DELETE_OP: u8 = 1;

struct Rig {
    _srv: CServer,
    me: std::sync::Arc<Session>,
    d: TempDir,
}

impl Drop for Rig {
    fn drop(&mut self) {
        unsafe { ava1_test_leases_on(0) };
    }
}

async fn rig(tag: &str) -> Rig {
    let d = dir(tag);
    let (me, peers) = paired_client(&d.join("peers"));
    let srv = CServer::start_data(
        SECRET,
        &d.join("peers"),
        &d.join("jobs"),
        200,
        2000,
        2000,
        0,
    );
    unsafe { ava1_test_leases_on(1) };
    let s = connect(&srv.addr(), me, peers, "owner", calm())
        .await
        .unwrap();
    Rig {
        _srv: srv,
        me: std::sync::Arc::new(s),
        d,
    }
}

fn c(s: &str) -> CString {
    CString::new(s).unwrap()
}

/// What a C buffer holds, up to its NUL.
fn text(b: &[u8]) -> String {
    let n = b.iter().position(|&x| x == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..n]).into_owned()
}

async fn mgmt_json(s: &Session, method: u16, body: Value) -> Value {
    let req = MgmtText {
        body: body.to_string().into_bytes(),
        more: None,
    };
    let r = s.rpc(method, &req.to_bytes().unwrap()).await.unwrap();
    assert_eq!(r.status, gen::STATUS_OK, "method {method}");
    let t = MgmtText::decode(&r.body).unwrap();
    serde_json::from_slice(&t.body).unwrap()
}

async fn delete(s: &Session, p: &Path, n: u8) -> (u16, String) {
    let body = JobRun {
        job_id: [n; 16],
        op: DELETE_OP,
        args: json!({ "path": p.to_str().unwrap() })
            .to_string()
            .into_bytes(),
    };
    let r = s
        .rpc(gen::METHOD_JOB_RUN, &body.to_bytes().unwrap())
        .await
        .unwrap();
    (r.status, String::from_utf8_lossy(&r.body).into_owned())
}

async fn move_dir(s: &Session, src: &Path, dest: &Path, n: u8) -> (u16, String) {
    let body = JobCopy {
        job_id: [n; 16],
        src: src.to_str().unwrap().into(),
        dest: dest.to_str().unwrap().into(),
        flags: gen::JF_MOVE,
    };
    let r = s
        .rpc(gen::METHOD_JOB_COPY, &body.to_bytes().unwrap())
        .await
        .unwrap();
    (r.status, String::from_utf8_lossy(&r.body).into_owned())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_app_delete_of_a_package_minion_installs_from_is_refused() {
    let r = rig("lease-delete-vs-install").await;
    let pkgs = r.d.join("pkgs");
    std::fs::create_dir_all(&pkgs).unwrap();
    std::fs::write(pkgs.join("game.pkg"), b"pkg").unwrap();
    let mut tok = [0u8; 64];
    let id = unsafe {
        ava1_test_console_install(
            c("PPSA01234").as_ptr(),
            c(pkgs.join("game.pkg").to_str().unwrap()).as_ptr(),
            tok.as_mut_ptr() as *mut c_char,
            tok.len(),
        )
    };
    assert!(id > 0, "Minion takes its install: {}", text(&tok));
    // the app deletes the folder holding it: refused, readable by any app
    let (st, cause) = delete(&r.me, &pkgs, 1).await;
    assert_eq!(st, gen::ERR_BUSY, "{cause}");
    assert!(cause.starts_with("path_reading: This PS5"), "{cause}");
    assert!(pkgs.join("game.pkg").exists());
    // the app's own install of the same title: title_busy; the slot is one per console
    let a = mgmt_json(
        &r.me,
        gen::METHOD_LEASE,
        json!({"op":"take","keys":[{"key":"title:ppsa01234"}],"client":"w1","label":"Installing"}),
    )
    .await;
    assert_eq!(a["got"], false);
    assert_eq!(a["conflict"]["token"], "title_busy");
    assert_eq!(a["conflict"]["device_name"], "This PS5");
    // an older app's mesh lock name is an alias of the slot
    let a = mgmt_json(
        &r.me,
        gen::METHOD_LEASE,
        json!({"op":"check","keys":[{"key":"install"}],"client":"w1"}),
    )
    .await;
    assert_eq!(a["free"], false);
    assert_eq!(a["conflict"]["token"], "install_busy");
    // the install ends: the delete goes through
    unsafe { ava1_test_lease_release(id) };
    let (st, cause) = delete(&r.me, &pkgs, 2).await;
    assert_eq!(st, gen::STATUS_OK, "{cause}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_installs_of_one_title_and_the_one_install_slot() {
    let r = rig("lease-two-installs").await;
    // the app installs first
    let a = mgmt_json(
        &r.me,
        gen::METHOD_LEASE,
        json!({"op":"take","keys":[{"key":"slot:install"},{"key":"title:PPSA09999"}],"client":"eng","surface":"engine_queue","label":"Installing Astro"}),
    )
    .await;
    assert_eq!(a["got"], true, "{a}");
    let held = a["id"].as_u64().unwrap();
    // Minion's queue: the same title is refused, another title waits for the slot
    let mut tok = [0u8; 64];
    let none = unsafe {
        ava1_test_console_install(
            c("PPSA09999").as_ptr(),
            c("/data/x.pkg").as_ptr(),
            tok.as_mut_ptr() as *mut c_char,
            tok.len(),
        )
    };
    assert_eq!(none, 0);
    assert_eq!(text(&tok), "install_busy"); // the slot is met first
    let none = unsafe {
        ava1_test_console_install(
            c("PPSA07777").as_ptr(),
            c("/data/y.pkg").as_ptr(),
            tok.as_mut_ptr() as *mut c_char,
            tok.len(),
        )
    };
    assert_eq!(none, 0);
    assert_eq!(text(&tok), "install_busy");
    // fencing: held now; released, the number no longer fences
    let f = mgmt_json(&r.me, gen::METHOD_LEASE, json!({"op":"fence","id":held})).await;
    assert_eq!(f["held"], true);
    let _ = mgmt_json(&r.me, gen::METHOD_LEASE, json!({"op":"release","id":held})).await;
    let f = mgmt_json(&r.me, gen::METHOD_LEASE, json!({"op":"fence","id":held})).await;
    assert_eq!(f["held"], false);
    let ok = unsafe {
        ava1_test_console_install(
            c("PPSA07777").as_ptr(),
            c("/data/y.pkg").as_ptr(),
            tok.as_mut_ptr() as *mut c_char,
            tok.len(),
        )
    };
    assert!(ok > held, "ids only rise");
    unsafe { ava1_test_lease_release(ok) };
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organize_moves_nothing_an_upload_still_writes_into() {
    let d = dir("lease-organize-vs-upload");
    let (me, peers) = paired_client(&d.join("peers"));
    // another device watches and organizes: one identity per session, as two devices are
    let (obs, obs_peers) = paired_client(&d.join("peers"));
    // a slow drive (fsync), so the upload is still running when the move is asked
    let srv = CServer::start_data(
        SECRET,
        &d.join("peers"),
        &d.join("jobs"),
        200,
        2000,
        2000,
        20_000,
    );
    unsafe { ava1_test_leases_on(1) };
    let s = connect(&srv.addr(), obs, obs_peers, "organizer", calm())
        .await
        .unwrap();
    let src = d.join("src");
    write_tree(&src, 300, |_| 4096);
    let games = d.join("games");
    std::fs::create_dir_all(&games).unwrap();
    let root = games.join("X");
    let (addr, root_s, src2) = (srv.addr(), root.to_str().unwrap().to_string(), src.clone());
    let up =
        tokio::spawn(
            async move { upload(&addr, me, peers, &src2, &root_s, [7; 16], |_| {}).await },
        );
    // wait until the helper sees the upload's root
    let mut seen = false;
    for _ in 0..200 {
        let l = mgmt_json(&s, gen::METHOD_LEASE, json!({"op":"list"})).await;
        if l["leases"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["implicit"] == true)
        {
            seen = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(seen, "the running upload holds an implicit write lease");
    // organize: move the games folder (which holds the upload) elsewhere — refused
    let (st, cause) = move_dir(&s, &games, &d.join("sorted"), 3).await;
    assert_eq!(st, gen::ERR_BUSY, "{cause}");
    assert!(
        cause.starts_with("path_writing: X is still being copied"),
        "{cause}"
    );
    // a delete from the console's page is refused too
    let mut buf = [0u8; 512];
    let refused = unsafe {
        ava1_test_console_delete_refused(
            c(root.to_str().unwrap()).as_ptr(),
            buf.as_mut_ptr() as *mut c_char,
            buf.len(),
        )
    };
    assert_eq!(refused, 1, "{}", text(&buf));
    let (report, _) = up.await.unwrap();
    assert!(report.files > 0);
    assert!(same_tree(&src, &root));
    // the upload ended: the move goes through
    let (st, cause) = move_dir(&s, &games, &d.join("sorted"), 4).await;
    assert_eq!(st, gen::STATUS_OK, "{cause}");
    unsafe { ava1_test_leases_on(0) };
    drop(srv);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_journal_resumes_from_since_and_says_gap_on_another_boot() {
    let r = rig("lease-journal").await;
    let first = mgmt_json(&r.me, gen::METHOD_EVENTS, json!({"since":0})).await;
    let (seq0, boot) = (
        first["seq"].as_u64().unwrap(),
        first["boot"].as_u64().unwrap(),
    );
    assert_eq!(first["gap"], false);
    let a = mgmt_json(
        &r.me,
        gen::METHOD_LEASE,
        json!({"op":"take","keys":[{"key":"path:/data/g","mode":"write"}],"client":"w","label":"Uploading g"}),
    )
    .await;
    let id = a["id"].as_u64().unwrap();
    let _ = mgmt_json(&r.me, gen::METHOD_LEASE, json!({"op":"release","id":id})).await;
    let ev = mgmt_json(&r.me, gen::METHOD_EVENTS, json!({"since":seq0,"boot":boot})).await;
    let kinds: Vec<&str> = ev["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["lease.taken", "lease.released"], "{ev}");
    assert_eq!(ev["events"][0]["data"]["label"], "Uploading g");
    // resume from the middle
    let mid = ev["events"][0]["seq"].as_u64().unwrap();
    let ev2 = mgmt_json(&r.me, gen::METHOD_EVENTS, json!({"since":mid,"boot":boot})).await;
    assert_eq!(ev2["events"].as_array().unwrap().len(), 1);
    // a long-poll answers as soon as something happens
    let s2 = r.me.clone();
    let seq = ev["seq"].as_u64().unwrap();
    let waiter = tokio::spawn(async move {
        mgmt_json(
            &s2,
            gen::METHOD_EVENTS,
            json!({"since":seq,"boot":boot,"wait_ms":5000}),
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    let _ = mgmt_json(
        &r.me,
        gen::METHOD_LEASE,
        json!({"op":"take","keys":[{"key":"title:PPSA1"}],"client":"w","label":"x"}),
    )
    .await;
    let got = tokio::time::timeout(Duration::from_secs(3), waiter)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(got["events"][0]["kind"], "lease.taken");
    // another boot: gap, re-read the snapshots
    let g = mgmt_json(
        &r.me,
        gen::METHOD_EVENTS,
        json!({"since":seq,"boot":boot + 1}),
    )
    .await;
    assert_eq!(g["gap"], true);
}
