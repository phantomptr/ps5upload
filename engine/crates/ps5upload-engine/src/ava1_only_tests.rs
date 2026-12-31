//! The engine speaks one protocol. These tests pin the cutover's visible contract: a console
//! without an AVA1 listener or without pairing is an actionable error (never a silent second
//! protocol), the renamed environment variables, and that no retired-protocol symbol is left.

use super::*;

fn engine_src_dir() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src")
}

async fn wait_failed(
    jobs: &Arc<Mutex<HashMap<Uuid, JobState>>>,
) -> (String, Option<String>, Option<String>) {
    for _ in 0..500 {
        if let Some(JobState::Failed {
            error,
            error_reason,
            error_detail,
            ..
        }) = jobs.lock().unwrap().values().next().cloned()
        {
            return (error, error_reason, error_detail);
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("the job never failed");
}

fn state_for(jobs: &Arc<Mutex<HashMap<Uuid, JobState>>>) -> AppState {
    let (events_tx, _rx) = broadcast::channel(16);
    AppState {
        jobs: Arc::clone(jobs),
        default_ps5_addr: "127.0.0.1".to_string(),
        events_tx,
    }
}

/// Nothing listens on port 9120 of this host: the console "has no AVA1 listener". The job
/// fails at once with the token the client keys on (send the helper again), not after
/// retries and not by trying another protocol.
#[tokio::test(flavor = "multi_thread")]
async fn no_ava1_listener_surfaces_helper_not_running() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let src = dir.join("one.bin");
    std::fs::write(&src, b"hello").unwrap();
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferFileReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest: "/data/x/one.bin".to_string(),
        src: src.to_string_lossy().into_owned(),
        bandwidth_cap_mbps: None,
    };
    let resp = transfer_file_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    let (error, reason, detail) = wait_failed(&jobs).await;
    assert_eq!(reason.as_deref(), Some("helper_not_ava1"), "{error}");
    // Nothing listens on the helper's port; whether a loader answers on 9021 decides the
    // wording (#447), and this machine normally has none.
    let msg = not_running_message();
    assert_eq!(detail.as_deref(), Some(msg));
    assert_eq!(error, msg);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The message a console with nothing on the helper's port gets (#447): it depends on
/// whether a payload loader answers on this machine's port 9021 (normally not).
fn not_running_message() -> &'static str {
    let loader_up = std::net::TcpStream::connect_timeout(
        &"127.0.0.1:9021".parse().unwrap(),
        std::time::Duration::from_secs(1),
    )
    .is_ok();
    if loader_up {
        ps5upload_ava1::console::HELPER_DOWN_LOADER_UP_MESSAGE
    } else {
        ps5upload_ava1::console::HELPER_DOWN_LOADER_DOWN_MESSAGE
    }
}

async fn assert_helper_not_ava1(jobs: &Arc<Mutex<HashMap<Uuid, JobState>>>) {
    let (error, reason, _) = wait_failed(jobs).await;
    assert_eq!(reason.as_deref(), Some("helper_not_ava1"), "{error}");
    assert_eq!(error, not_running_message());
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_dir_with_no_ava1_listener_is_helper_not_ava1() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-dir-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("a.bin"), b"hello").unwrap();
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferDirReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        src_dir: dir.to_string_lossy().into_owned(),
        excludes: vec![],
        bandwidth_cap_mbps: None,
        skip_existing: None,
        unescape_names: false,
        recover: false,
    };
    let resp = transfer_dir_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

fn tiny_zip(path: &std::path::Path) {
    use std::io::Write;
    let mut w = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
    w.start_file("a.txt", zip::write::SimpleFileOptions::default())
        .unwrap();
    w.write_all(b"hello").unwrap();
    w.finish().unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_zip_with_no_ava1_listener_is_helper_not_ava1() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-zip-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let zp = dir.join("g.zip");
    tiny_zip(&zp);
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferZipReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        zip_path: zp.to_string_lossy().into_owned(),
        excludes: vec![],
        bandwidth_cap_mbps: None,
    };
    let resp = transfer_zip_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_7z_with_no_ava1_listener_is_helper_not_ava1() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-7z-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let ap = dir.join("g.7z");
    {
        use sevenz_rust2::{ArchiveEntry, ArchiveWriter, SourceReader};
        let mut w = ArchiveWriter::create(&ap).unwrap();
        w.push_archive_entries(
            vec![ArchiveEntry::new_file("a.txt")],
            vec![SourceReader::new(&b"hello"[..])],
        )
        .unwrap();
        w.finish().unwrap();
    }
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = Transfer7zReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        archive_path: ap.to_string_lossy().into_owned(),
        excludes: vec![],
        bandwidth_cap_mbps: None,
    };
    let resp = transfer_7z_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_tar_with_no_ava1_listener_is_helper_not_ava1() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-tar-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // A lone .zst by hand: one single-segment frame, content size 5, one raw block "hello".
    let ap = dir.join("a.txt.zst");
    std::fs::write(
        &ap,
        [
            0x28, 0xB5, 0x2F, 0xFD, 0x20, 5, 0x29, 0, 0, b'h', b'e', b'l', b'l', b'o',
        ],
    )
    .unwrap();
    let req = |path: &std::path::Path| TransferTarReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        archive_path: path.to_string_lossy().into_owned(),
        excludes: vec![],
        bandwidth_cap_mbps: None,
    };
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let resp = transfer_tar_handler(State(state_for(&jobs)), Json(req(&ap)))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    // Not a tar or .zst by name, or not there at all: refused before a job exists.
    for bad in [dir.join("a.zip"), dir.join("missing.tar")] {
        let resp = transfer_tar_handler(State(state_for(&jobs)), Json(req(&bad)))
            .await
            .into_response();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{}", bad.display());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_rar_with_no_ava1_listener_is_helper_not_ava1() {
    // Needs the ps5upload-unrar helper beside the test binary; a build without it (the stress
    // job builds the engine alone) can't list a .rar at all, so there is nothing to check here.
    if !ps5upload_core::rar_helper::helper_path().is_file() {
        eprintln!("skipped: no ps5upload-unrar helper in this build");
        return;
    }
    let rar = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../ps5upload-core/testdata/rar/crypted.rar");
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferRarReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        archive_path: rar.to_string_lossy().into_owned(),
        excludes: vec![],
        bandwidth_cap_mbps: None,
        password: Some("unrar".to_string()),
    };
    let resp = transfer_rar_handler(State(state_for(&jobs)), None, Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
}

/// A RAR whose names are encrypted, sent without a password: refused before a job exists, as
/// ever; with the saved archive passwords behind the route (#1436) the one that opens it is used
/// and the upload starts.
#[tokio::test(flavor = "multi_thread")]
async fn transfer_rar_takes_a_saved_password_when_none_is_given() {
    if !ps5upload_core::rar_helper::helper_path().is_file() {
        eprintln!("skipped: no ps5upload-unrar helper in this build");
        return;
    }
    let rar = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../ps5upload-core/testdata/rar/comment-hpw-password.rar");
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = || TransferRarReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        archive_path: rar.to_string_lossy().into_owned(),
        excludes: vec![],
        bandwidth_cap_mbps: None,
        password: None,
    };
    let saved = crate::archive_passwords::Saved::new(None);
    saved.add("not this one").unwrap();
    let with = |saved: &crate::archive_passwords::Saved| Some(axum::Extension(saved.clone()));
    for behind in [None, with(&saved)] {
        let resp = transfer_rar_handler(State(state_for(&jobs)), behind, Json(req()))
            .await
            .into_response();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let said = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let said = String::from_utf8_lossy(&said).into_owned();
        assert!(said.contains("rar_password_required"), "{said}");
    }
    assert!(jobs.lock().unwrap().is_empty());
    saved.add("password").unwrap();
    let resp = transfer_rar_handler(State(state_for(&jobs)), with(&saved), Json(req()))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_file_list_with_no_ava1_listener_is_helper_not_ava1() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-fl-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("a.bin"), b"hello").unwrap();
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferFileListReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        files: vec![FileListEntryReq {
            src: dir.join("a.bin").to_string_lossy().into_owned(),
            dest: "a.bin".to_string(),
        }],
        bandwidth_cap_mbps: None,
    };
    let resp = transfer_file_list_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A file that cannot be read leaves the job, and the answer names it: the run must not report
/// success with the file simply absent (R2-1 F25).
#[tokio::test(flavor = "multi_thread")]
async fn transfer_file_list_names_the_files_it_could_not_read() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-fl-skip-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("a.bin"), b"hello").unwrap();
    let missing = dir.join("gone.bin").to_string_lossy().into_owned();
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferFileListReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        files: vec![
            FileListEntryReq {
                src: dir.join("a.bin").to_string_lossy().into_owned(),
                dest: "a.bin".to_string(),
            },
            FileListEntryReq {
                src: missing.clone(),
                dest: "gone.bin".to_string(),
            },
        ],
        bandwidth_cap_mbps: None,
    };
    let resp = transfer_file_list_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(v["job_id"].is_string());
    let skipped = v["skipped_unreadable"].as_array().unwrap();
    assert_eq!(skipped.len(), 1);
    assert_eq!(skipped[0]["path"], missing.as_str());
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_dir_reconcile_with_no_ava1_listener_is_helper_not_ava1() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-rc-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("a.bin"), b"hello").unwrap();
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferDirReconcileReq {
        addr: Some("127.0.0.1:9113".to_string()),
        tx_id: None,
        dest_root: "/data/x".to_string(),
        src_dir: dir.to_string_lossy().into_owned(),
        mode: Some("safe".to_string()),
        excludes: vec![],
        bandwidth_cap_mbps: None,
    };
    let resp = transfer_dir_reconcile_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_download_with_no_ava1_listener_is_helper_not_ava1() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-dl-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferDownloadReq {
        addr: Some("127.0.0.1:9113".to_string()),
        src_path: "/data/x/file.bin".to_string(),
        dest_dir: dir.to_string_lossy().into_owned(),
        kind: "file".to_string(),
        unsafe_read: false,
        escape_names: false,
        remove_source: false,
    };
    let resp = transfer_download_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// #729: a console name this computer can't hold (`a\b`, `CON`) is refused up front, unless the
/// download keeps names (`escape_names`, the saves code): then it starts.
#[tokio::test(flavor = "multi_thread")]
async fn transfer_download_takes_a_name_windows_refuses_only_when_keeping_names() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-kept-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for src in ["/data/x/options\\gabindings.xml", "/data/x/CON"] {
        for escape_names in [false, true] {
            let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
            let req = TransferDownloadReq {
                addr: Some("127.0.0.1:9113".to_string()),
                src_path: src.to_string(),
                dest_dir: dir.to_string_lossy().into_owned(),
                kind: "file".to_string(),
                unsafe_read: false,
                escape_names,
                remove_source: false,
            };
            let resp = transfer_download_handler(State(state_for(&jobs)), Json(req))
                .await
                .into_response();
            if escape_names {
                assert_eq!(resp.status(), StatusCode::ACCEPTED, "{src}");
                assert_helper_not_ava1(&jobs).await;
            } else {
                assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{src}");
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// #953: a move off the console (`remove_source`) goes only to a saved server, never takes a
/// drive or a top folder as a whole, and never rides on `unsafe_read`; each is refused up front.
#[tokio::test(flavor = "multi_thread")]
async fn transfer_download_refuses_a_move_it_should_not_make() {
    let cases = [
        ("/data/x", "/tmp/somewhere", false),
        ("/data", "remote://abc/games", false),
        ("/mnt/usb0", "remote://abc/games", false),
        ("/mnt/usb0/", "remote://abc/games", false),
        ("/data/x", "remote://abc/games", true),
    ];
    for (src, dest, unsafe_read) in cases {
        let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
        let req = TransferDownloadReq {
            addr: Some("127.0.0.1:9113".to_string()),
            src_path: src.to_string(),
            dest_dir: dest.to_string(),
            kind: "folder".to_string(),
            unsafe_read,
            escape_names: false,
            remove_source: true,
        };
        let resp = transfer_download_handler(State(state_for(&jobs)), Json(req))
            .await
            .into_response();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{src} -> {dest}");
        assert!(jobs.lock().unwrap().is_empty(), "{src}: no job starts");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn transfer_download_zip_with_no_ava1_listener_is_helper_not_ava1() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-dz-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = TransferDownloadZipReq {
        addr: Some("127.0.0.1:9113".to_string()),
        src_path: "/data/x".to_string(),
        kind: "folder".to_string(),
        dest_zip: dir.join("x.zip").to_string_lossy().into_owned(),
        unsafe_read: false,
        compression: None,
        existing: None,
    };
    let resp = transfer_download_zip_handler(State(state_for(&jobs)), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A finished download renames over its destination: an earlier backup under that name would be
/// gone without a word. The person has to have chosen that (the save dialog asks; a script says so).
#[tokio::test(flavor = "multi_thread")]
async fn transfer_download_zip_refuses_an_existing_archive_unless_told_to_replace_it() {
    let dir = crate::test_tmp::temp_path(format!("p5-dz-existing-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let zip = dir.join("x.zip");
    std::fs::write(&zip, b"an earlier backup").unwrap();
    let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
    let req = |existing: Option<&str>| TransferDownloadZipReq {
        addr: Some("127.0.0.1".to_string()),
        src_path: "/data/x".to_string(),
        kind: "folder".to_string(),
        dest_zip: zip.to_string_lossy().into_owned(),
        unsafe_read: false,
        compression: None,
        existing: existing.map(str::to_string),
    };
    let resp = transfer_download_zip_handler(State(state_for(&jobs)), Json(req(None)))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let body = axum::body::to_bytes(resp.into_body(), 1 << 16)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["existing_bytes"], 17);
    assert!(jobs.lock().unwrap().is_empty(), "no job was started");
    assert_eq!(std::fs::read(&zip).unwrap(), b"an earlier backup");
    let resp = transfer_download_zip_handler(State(state_for(&jobs)), Json(req(Some("replace"))))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    assert_helper_not_ava1(&jobs).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn fs_copy_with_no_ava1_listener_is_helper_not_ava1() {
    let req = FsMoveReq {
        addr: Some("127.0.0.1:9113".to_string()),
        from: "/data/a".to_string(),
        to: "/data/b".to_string(),
        op_id: 0,
        overwrite: false,
    };
    let resp = ps5_fs_copy(State(state_for(&Default::default())), Json(req))
        .await
        .into_response();
    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    let body = axum::body::to_bytes(resp.into_body(), 1 << 16)
        .await
        .unwrap();
    let text = String::from_utf8_lossy(&body);
    assert!(text.contains("helper_not_ava1"), "{text}");
}

/// The same for a management call: no fallback to a second protocol.
#[tokio::test(flavor = "multi_thread")]
async fn a_management_call_with_no_ava1_listener_is_helper_not_ava1() {
    let r = tokio::task::spawn_blocking(|| {
        ps5upload_ava1::mgmt::install();
        ps5upload_core::volumes::list_volumes("127.0.0.1")
    })
    .await
    .unwrap();
    let e = format!("{:#}", r.unwrap_err());
    assert!(e.contains("helper_not_ava1"), "{e}");
}

/// A console that has not accepted this app fails with `not_paired` (the pairing dialog's
/// trigger), as a job failure and as a management refusal.
#[test]
fn not_paired_surfaces_not_paired() {
    let f = ps5upload_ava1::console::not_paired();
    let state = job_failed_from_err(1, 2, &anyhow::Error::from(f));
    match state {
        JobState::Failed {
            error_reason,
            error_detail,
            ..
        } => {
            assert_eq!(error_reason.as_deref(), Some("not_paired"));
            assert!(error_detail.unwrap().contains("Pair it"));
        }
        _ => panic!("expected Failed"),
    }
}

/// A relay's failure names the console it came from, so the client opens that console's
/// pairing dialog and not the other one's.
#[test]
fn a_console_failure_names_its_console_in_the_job() {
    let f = ps5upload_ava1::upload::ConsoleFailure::on(
        "10.0.0.2",
        ps5upload_ava1::console::not_paired(),
    );
    match job_failed_from_err(1, 2, &anyhow::Error::from(f)) {
        JobState::Failed {
            error_reason,
            error_console,
            ..
        } => {
            assert_eq!(error_reason.as_deref(), Some("not_paired"));
            assert_eq!(error_console.as_deref(), Some("10.0.0.2"));
        }
        _ => panic!("expected Failed"),
    }
    // A plain failure names no console.
    match job_failed_from_err(
        1,
        2,
        &anyhow::Error::from(ps5upload_ava1::console::not_paired()),
    ) {
        JobState::Failed { error_console, .. } => assert_eq!(error_console, None),
        _ => panic!("expected Failed"),
    }
}

/// The relay checks BOTH consoles before it starts, source first, and the failure names
/// the one that is not ready.
#[test]
fn a_relay_checks_both_consoles_and_names_the_one_that_is_not_ready() {
    use std::cell::RefCell;
    let seen = RefCell::new(Vec::new());
    let ok = |c: &str| {
        seen.borrow_mut().push(c.to_string());
        Ok(())
    };
    assert!(relay_preflight("10.0.0.2", "10.0.0.3", ok).is_ok());
    assert_eq!(*seen.borrow(), ["10.0.0.2", "10.0.0.3"], "both are checked");
    let only_dest_bad = |c: &str| {
        if c == "10.0.0.3" {
            Err(ps5upload_ava1::console::not_paired())
        } else {
            Ok(())
        }
    };
    let e = relay_preflight("10.0.0.2", "10.0.0.3", only_dest_bad).unwrap_err();
    assert_eq!(e.console, "10.0.0.3");
    let both_bad = |_: &str| Err(ps5upload_ava1::console::not_paired());
    assert_eq!(
        relay_preflight("10.0.0.2", "10.0.0.3", both_bad)
            .unwrap_err()
            .console,
        "10.0.0.2",
        "the source first"
    );
}

#[test]
fn old_env_names_are_accepted_once_with_a_warning() {
    let env = |k: &str| match k {
        "FTX2_ZIP_RAM_THRESHOLD_MB" => Some("512".to_string()),
        _ => None,
    };
    let warned = Mutex::new(std::collections::HashSet::new());
    let (v, first) = renamed_env_with(
        "PS5UPLOAD_ZIP_RAM_THRESHOLD_MB",
        "FTX2_ZIP_RAM_THRESHOLD_MB",
        &env,
        &warned,
    );
    assert_eq!(v.as_deref(), Some("512"), "the old name still works");
    assert!(first, "the first read warns");
    let (v, again) = renamed_env_with(
        "PS5UPLOAD_ZIP_RAM_THRESHOLD_MB",
        "FTX2_ZIP_RAM_THRESHOLD_MB",
        &env,
        &warned,
    );
    assert_eq!(v.as_deref(), Some("512"));
    assert!(!again, "and only once");
    // The new name wins and never warns.
    let both = |k: &str| match k {
        "PS5UPLOAD_ZIP_RAM_THRESHOLD_MB" => Some("64".to_string()),
        "FTX2_ZIP_RAM_THRESHOLD_MB" => Some("512".to_string()),
        _ => None,
    };
    let warned = Mutex::new(std::collections::HashSet::new());
    let (v, w) = renamed_env_with(
        "PS5UPLOAD_ZIP_RAM_THRESHOLD_MB",
        "FTX2_ZIP_RAM_THRESHOLD_MB",
        &both,
        &warned,
    );
    assert_eq!((v.as_deref(), w), (Some("64"), false));
}

/// The five transport-tuning variables tuned the retired protocol's shards; they are gone: setting them
/// changes nothing about the transfer configuration.
#[test]
fn the_retired_tuning_variables_are_not_read() {
    let old = [
        "INFLIGHT_SHARDS",
        "INFLIGHT_BYTES",
        "PACK_SIZE",
        "PACK_FILE_MAX",
    ];
    let prefix = ["FT", "X2_"].concat();
    for name in old {
        std::env::set_var(format!("{prefix}{name}"), "1");
    }
    let cfg = make_transfer_config("127.0.0.1");
    let base = TransferConfig::new("127.0.0.1");
    assert_eq!(cfg.addr, base.addr);
    assert_eq!(cfg.bandwidth_cap_bps, base.bandwidth_cap_bps);
    for name in old {
        std::env::remove_var(format!("{prefix}{name}"));
    }
}

/// The bandwidth cap is the one transport knob that stays: `PS5UPLOAD_BANDWIDTH_MBPS` (the old
/// name still works, with a deprecation line), mapped to the config's cap in bytes per second.
#[test]
fn the_bandwidth_cap_env_is_renamed_and_maps_to_bytes_per_second() {
    let warned = Mutex::new(std::collections::HashSet::new());
    let old = ["FT", "X2_BANDWIDTH_MBPS"].concat();
    let env = |vars: Vec<(String, &'static str)>| {
        move |k: &str| {
            vars.iter()
                .find(|(n, _)| n == k)
                .map(|(_, v)| v.to_string())
        }
    };
    let cap = |get: &dyn Fn(&str) -> Option<String>| bandwidth_cap_from_env(get, &warned);
    assert_eq!(cap(&env(vec![])), None);
    assert_eq!(
        cap(&env(vec![("PS5UPLOAD_BANDWIDTH_MBPS".into(), "10")])),
        Some(10 * 1024 * 1024)
    );
    assert_eq!(
        cap(&env(vec![("PS5UPLOAD_BANDWIDTH_MBPS".into(), "1.5")])),
        Some(1_572_864)
    );
    // A tiny cap is still a cap: it never rounds to 0 ("no cap").
    assert_eq!(
        cap(&env(vec![("PS5UPLOAD_BANDWIDTH_MBPS".into(), "1e-9")])),
        Some(1)
    );
    let mut cfg = TransferConfig::new("10.0.0.1");
    apply_per_request_bandwidth(&mut cfg, Some(1e-9));
    assert_eq!(cfg.bandwidth_cap_bps, Some(1));
    // The old name is read, and warned about once.
    assert_eq!(cap(&env(vec![(old.clone(), "4")])), Some(4 * 1024 * 1024));
    assert!(warned.lock().unwrap().contains(&old));
    // 0, negative and junk mean "no cap", as before.
    for v in ["0", "-3", "fast", ""] {
        assert_eq!(
            cap(&env(vec![("PS5UPLOAD_BANDWIDTH_MBPS".into(), v)])),
            None,
            "{v}"
        );
    }
}

#[test]
fn console_addr_is_the_host_only() {
    assert_eq!(console_addr("192.168.1.50:9113"), "192.168.1.50");
    assert_eq!(console_addr("192.168.1.50:9114"), "192.168.1.50");
    assert_eq!(console_addr("192.168.1.50"), "192.168.1.50");
    assert_eq!(console_addr("[::1]:9113"), "[::1]");
    assert_eq!(console_addr("[::1]"), "[::1]");
    assert_eq!(console_addr("fe80::1"), "fe80::1");
    assert_eq!(console_addr_or_default(None, "10.0.0.1:9113"), "10.0.0.1");
}

#[test]
fn the_startup_line_names_the_directory_the_key_and_the_paired_count() {
    assert_eq!(
        ava1_startup_line("/home/u/.ps5upload/ava", "1a2b3c4d", 2),
        "ava1: dir=/home/u/.ps5upload/ava identity=1a2b3c4d paired=2"
    );
}

/// No retired-protocol symbol survives in this crate.
#[test]
fn engine_has_no_ftx2_symbol() {
    let needle = ["ft", "x2"].concat();
    let allowed = [
        // this file names the retired variables to prove they are renamed
        "ava1_only_tests.rs",
    ];
    let mut hits = Vec::new();
    let mut stack = vec![engine_src_dir()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().is_some_and(|x| x == "rs") {
                let name = p.file_name().unwrap().to_string_lossy().into_owned();
                if allowed.contains(&name.as_str()) {
                    continue;
                }
                let text = std::fs::read_to_string(&p).unwrap().to_lowercase();
                for (i, line) in text.lines().enumerate() {
                    if line.contains(&needle) {
                        hits.push(format!("{}:{}: {}", p.display(), i + 1, line.trim()));
                    }
                }
            }
        }
    }
    let manifest = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"),
    )
    .unwrap()
    .to_lowercase();
    if manifest.contains(&needle) {
        hits.push("Cargo.toml depends on the retired protocol crate".to_string());
    }
    assert!(
        hits.is_empty(),
        "retired-protocol symbols:\n{}",
        hits.join("\n")
    );
}

/// The routing seam is gone: nothing in the engine decides between protocols.
#[test]
fn engine_has_no_routing_seam() {
    let mut stack = vec![engine_src_dir()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().is_some_and(|x| x == "rs")
                && p.file_name().is_some_and(|n| n != "ava1_only_tests.rs")
            {
                let text = std::fs::read_to_string(&p).unwrap();
                for banned in [
                    "route::use_ava1",
                    "route::mode",
                    "PS5UPLOAD_TRANSFER",
                    "mgmt_addr_for",
                ] {
                    assert!(!text.contains(banned), "{} mentions {banned}", p.display());
                }
            }
        }
    }
}

/// Convert reads a console's files over AVA1 management calls: the console's FTP server
/// (ftpsrv) is not part of the engine any more (review 015 #01, issue #351).
#[test]
fn engine_does_not_read_console_files_through_ftpsrv() {
    let banned = [["ftp", "srv"].concat(), "CONSOLE_FTP_PORT".to_string()];
    let mut stack = vec![engine_src_dir()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().is_some_and(|x| x == "rs")
                && p.file_name().is_some_and(|n| n != "ava1_only_tests.rs")
            {
                let text = std::fs::read_to_string(&p).unwrap().to_lowercase();
                for b in &banned {
                    assert!(
                        !text.contains(&b.to_lowercase()),
                        "{} mentions {b}",
                        p.display()
                    );
                }
            }
        }
    }
}

/// Review 009 #4 end to end: a transfer that fails leaves a `job_summary` the API serves,
/// and the record holds neither the source path nor the console's address.
#[test]
fn a_failed_transfer_leaves_a_record_with_no_local_path_and_no_address() {
    let dir = crate::test_tmp::temp_path(format!("p5-ava1only-telem-{}", std::process::id()));
    let src_dir = dir.join("Secret Games Folder");
    std::fs::create_dir_all(&src_dir).unwrap();
    let src = src_dir.join("one.bin");
    std::fs::write(&src, b"hello").unwrap();
    let records = dir.join("jobs");
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let rec = telemetry::with_test_dir(&records, || {
        rt.block_on(async {
            let jobs: Arc<Mutex<HashMap<Uuid, JobState>>> = Arc::new(Mutex::new(HashMap::new()));
            let req = TransferFileReq {
                addr: Some("127.0.0.1:9113".to_string()),
                tx_id: None,
                dest: "/mnt/usb0/x/one.bin".to_string(),
                src: src.to_string_lossy().into_owned(),
                bandwidth_cap_mbps: None,
            };
            let resp = transfer_file_handler(State(state_for(&jobs)), Json(req))
                .await
                .into_response();
            assert_eq!(resp.status(), StatusCode::ACCEPTED);
            wait_failed(&jobs).await;
            let id = *jobs.lock().unwrap().keys().next().unwrap();
            for _ in 0..200 {
                if let Some(r) = telemetry::read_record(&records, id) {
                    return r;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            panic!("no job summary was written");
        })
    });
    assert_eq!(rec["kind"], "file");
    assert_eq!(rec["result"], "failed");
    assert_eq!(rec["code"], "helper_not_ava1");
    assert_eq!(rec["drive"], "/mnt/usb0");
    let text = rec.to_string();
    for banned in [
        "Secret",
        "one.bin",
        "127.0.0.1",
        ":9113",
        &*dir.to_string_lossy(),
    ] {
        assert!(!text.contains(banned), "{banned} leaked: {text}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}
