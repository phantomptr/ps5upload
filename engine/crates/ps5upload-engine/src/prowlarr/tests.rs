//! Prowlarr: settings and their sealed API key, the API client against a mock Prowlarr, the
//! watch folders (stability, archive sets, classification, game info) and removing imports.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::client::{self, Client, SearchQuery};
use super::watch::{self, Candidate, ImportStatus, Kind, Ledger, RunError, Seen};
use super::*;

fn scratch(tag: &str) -> PathBuf {
    let dir = crate::test_tmp::temp_path(format!("ps5u-prowlarr-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Writes a zip archive with the given entries (tests make real archives to unpack).
fn write_zip(path: &std::path::Path, entries: &[(&str, &[u8])]) {
    let file = std::fs::File::create(path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default();
    for (name, bytes) in entries {
        writer.start_file(*name, options).unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap();
}

fn settings_patch(watch: &std::path::Path) -> Patch {
    Patch {
        url: Some("http://127.0.0.1:9696/".to_string()),
        api_key: Some("secret-123".to_string()),
        watch_folder: Some(watch.to_string_lossy().into_owned()),
        min_seeders: Some(5000),
    }
}

// ── settings and the sealed key ─────────────────────────────────────────

#[test]
fn settings_default_to_an_unconfigured_integration() {
    let dir = scratch("defaults");
    let state = ProwlarrState::for_test(&dir);
    let view = state.view();
    assert_eq!(view["settings"]["url"], "");
    assert_eq!(view["settings"]["has_api_key"], false);
    assert_eq!(view["settings"]["watch_folder"], "");
    assert_eq!(view["settings"]["min_seeders"], 0);
    assert_eq!(view["status"]["configured"], false);
    assert_eq!(view["status"]["watching"], false);
}

#[test]
fn a_patch_is_checked_normalized_and_round_trips_across_a_restart() {
    let dir = scratch("roundtrip");
    let watch = dir.join("watch");
    std::fs::create_dir_all(&watch).unwrap();
    let state = ProwlarrState::for_test(&dir);
    let view = state.update(settings_patch(&watch)).unwrap();
    assert_eq!(view["settings"]["url"], "http://127.0.0.1:9696");
    assert_eq!(view["settings"]["has_api_key"], true);
    assert_eq!(view["settings"]["min_seeders"], 1000, "clamped");
    assert_eq!(
        view["settings"]["watch_folder"],
        watch.to_string_lossy().as_ref()
    );
    assert_eq!(view["status"]["configured"], true);
    assert_eq!(view["status"]["watching"], true);
    assert_eq!(view["status"]["folder_exists"], true);
    // The view never carries the key.
    assert!(!view.to_string().contains("secret-123"));

    // On disk the key is sealed, not plain.
    let file = std::fs::read_to_string(dir.join(FILE)).unwrap();
    assert!(!file.contains("secret-123"));
    assert!(file.contains("\"api_key\""));
    let on_disk: Value = serde_json::from_str(&file).unwrap();
    assert_ne!(on_disk["api_key"], "secret-123");
    assert_eq!(
        std::fs::metadata(dir.join(KEY_FILE)).unwrap().len(),
        32,
        "a per-install key was made"
    );

    // A new engine on the same folder has the settings and can still use the key.
    let restarted = ProwlarrState::for_test(&dir);
    let view = restarted.view();
    assert_eq!(view["settings"]["url"], "http://127.0.0.1:9696");
    assert_eq!(view["settings"]["has_api_key"], true);
    let (url, key) = restarted.connection(None, None).unwrap();
    assert_eq!(url, "http://127.0.0.1:9696");
    assert_eq!(key, "secret-123");

    // An empty key removes it; the rest stays.
    restarted
        .update(Patch {
            api_key: Some(String::new()),
            ..Default::default()
        })
        .unwrap();
    let restarted_again = ProwlarrState::for_test(&dir);
    assert_eq!(restarted_again.view()["settings"]["has_api_key"], false);
    assert!(restarted_again.connection(None, None).is_err());
    assert_eq!(
        restarted_again.view()["settings"]["url"],
        "http://127.0.0.1:9696"
    );
}

#[test]
fn an_invalid_patch_changes_nothing() {
    let dir = scratch("invalid");
    let watch = dir.join("watch");
    std::fs::create_dir_all(&watch).unwrap();
    let state = ProwlarrState::for_test(&dir);
    state.update(settings_patch(&watch)).unwrap();
    let before = state.view();

    for patch in [
        Patch {
            url: Some("ftp://prowlarr".to_string()),
            ..Default::default()
        },
        Patch {
            url: Some("http://".to_string()),
            ..Default::default()
        },
        Patch {
            url: Some("http://a b:9696".to_string()),
            ..Default::default()
        },
        Patch {
            watch_folder: Some("relative/folder".to_string()),
            ..Default::default()
        },
        Patch {
            watch_folder: Some(format!("{}\nrelative/folder", watch.to_string_lossy())),
            ..Default::default()
        },
    ] {
        let err = state.update(patch).unwrap_err();
        assert!(matches!(err, UpdateError::Invalid(_)), "{err:?}");
    }
    assert_eq!(state.view(), before);
    let (_, key) = state.connection(None, None).unwrap();
    assert_eq!(key, "secret-123");
}

#[test]
fn several_watch_folders_are_kept_one_per_line() {
    let dir = scratch("folders-patch");
    let first = dir.join("torrents");
    let second = dir.join("usenet");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::create_dir_all(&second).unwrap();
    let state = ProwlarrState::for_test(&dir);
    let raw = format!(
        "  {}  \n\n  {}  ",
        first.to_string_lossy(),
        second.to_string_lossy()
    );
    let view = state
        .update(Patch {
            watch_folder: Some(raw),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        view["settings"]["watch_folder"],
        format!("{}\n{}", first.to_string_lossy(), second.to_string_lossy())
    );
    assert_eq!(view["status"]["folder_exists"], true);
}

#[test]
fn a_test_connection_can_use_unsaved_values_or_the_saved_key() {
    let dir = scratch("connection");
    let state = ProwlarrState::for_test(&dir);
    assert!(state.connection(None, None).is_err());
    assert!(state.connection(Some("http://host:9696"), None).is_err());
    let err = state
        .connection(Some("ftp://prowlarr"), Some("k"))
        .unwrap_err();
    assert!(err.contains("http://"));
    let err = state.connection(Some("not a url"), Some("k")).unwrap_err();
    assert!(err.contains("spaces"));
    state
        .update(Patch {
            url: Some("http://saved:9696".to_string()),
            api_key: Some("saved-key".to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        state.connection(None, None).unwrap(),
        ("http://saved:9696".to_string(), "saved-key".to_string())
    );
    // A changed URL without retyping the key uses the saved one.
    assert_eq!(
        state
            .connection(Some("http://other:9696/"), Some(""))
            .unwrap(),
        ("http://other:9696".to_string(), "saved-key".to_string())
    );
    assert_eq!(
        state.connection(None, Some("typed-key")).unwrap().1,
        "typed-key"
    );
}

#[test]
fn tilde_paths_expand_to_home() {
    let home = std::env::var("HOME").unwrap();
    assert_eq!(expand_tilde("~/watch"), format!("{home}/watch"));
    assert_eq!(
        expand_tilde("~\\watch"),
        std::path::Path::new(&home).join("watch").to_string_lossy()
    );
    assert_eq!(expand_tilde("~"), home);
    assert_eq!(expand_tilde("/abs/path"), "/abs/path");
    assert_eq!(expand_tilde("C:\\Games\\watch"), "C:\\Games\\watch");
}

// ── the Prowlarr client ──────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct Request {
    method: String,
    target: String,
    api_key: Option<String>,
    body: String,
}

/// A tiny Prowlarr on a loopback port: the routes the engine calls, an API key to check and a
/// switch to make the first grab look expired (404, as Prowlarr's 30-minute cache does).
struct MockProwlarr {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<Request>>>,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockProwlarr {
    fn start(expire_grab_once: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let requests: Arc<Mutex<Vec<Request>>> = Arc::new(Mutex::new(Vec::new()));
        let expire_once = Arc::new(AtomicBool::new(expire_grab_once));
        let stop = Arc::new(AtomicBool::new(false));
        let thread_requests = requests.clone();
        let thread_expire = expire_once.clone();
        let thread_stop = stop.clone();
        let handle = std::thread::spawn(move || {
            while !thread_stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = answer(stream, &thread_requests, &thread_expire);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            addr,
            requests,
            stop,
            handle: Some(handle),
        }
    }

    fn base(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn requests(&self) -> Vec<Request> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockProwlarr {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn mock_releases() -> Value {
    json!([
        {
            "guid": "guid-1",
            "title": "Game PS5-DUPLEX",
            "indexerId": 2,
            "indexer": "TorrentDay",
            "size": 1000,
            "seeders": 12,
            "leechers": 1,
            "publishDate": "2026-12-06T03:33:16Z",
            "protocol": "torrent",
            "categories": [
                { "id": 1080, "name": "Console/PS3", "subCategories": [{ "id": 100018 }] }
            ],
            "downloadUrl": "http://127.0.0.1:9696/2/download?apikey=SECRET&link=x",
            "magnetUrl": "http://127.0.0.1:9696/2/download?apikey=SECRET&link=m",
            "infoUrl": "https://example.invalid/details?id=1"
        },
        {
            "guid": "no-title",
            "indexerId": 2
        }
    ])
}

fn answer(
    stream: TcpStream,
    requests: &Mutex<Vec<Request>>,
    expire_once: &AtomicBool,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    if reader.read_line(&mut line)? == 0 {
        return Ok(());
    }
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let mut headers: HashMap<String, String> = HashMap::new();
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header)? == 0 || header == "\r\n" || header == "\n" {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; length];
    if length > 0 {
        reader.read_exact(&mut body)?;
    }
    let body = String::from_utf8_lossy(&body).into_owned();
    let api_key = headers.get("x-api-key").cloned();
    requests.lock().unwrap().push(Request {
        method: method.clone(),
        target: target.clone(),
        api_key: api_key.clone(),
        body: body.clone(),
    });
    let path = target.split('?').next().unwrap_or("");
    let (status, response) = if api_key.as_deref() != Some("test-key") {
        (401, "Unauthorized".to_string())
    } else {
        match (method.as_str(), path) {
            ("GET", "/api/v1/system/status") => (
                200,
                json!({ "version": "3.1.0.5799", "appName": "Prowlarr" }).to_string(),
            ),
            ("GET", "/api/v1/indexer") => (
                200,
                json!([
                    { "id": 2, "name": "TorrentDay", "enable": true, "protocol": "torrent" },
                    { "id": 3, "name": "Off", "enable": false, "protocol": "torrent" }
                ])
                .to_string(),
            ),
            ("GET", "/api/v1/downloadclient") => (
                200,
                json!([{
                    "id": 1,
                    "name": "qBittorrent",
                    "enable": true,
                    "implementation": "QBittorrent",
                    "protocol": "torrent",
                    "fields": [
                        { "name": "host", "value": "127.0.0.1" },
                        { "name": "category", "value": "prowlarr" }
                    ]
                }])
                .to_string(),
            ),
            ("GET", "/api/v1/health") => (200, "[]".to_string()),
            ("GET", "/api/v1/search") => (200, mock_releases().to_string()),
            ("POST", "/api/v1/search") => {
                if expire_once.swap(false, Ordering::SeqCst) {
                    (
                        404,
                        json!({ "message": "Couldn't find requested release in cache, try searching again" })
                            .to_string(),
                    )
                } else {
                    (200, json!({ "guid": "guid-1", "indexerId": 2 }).to_string())
                }
            }
            _ => (404, json!({ "message": "no such route" }).to_string()),
        }
    };
    let mut out = stream;
    write!(
        out,
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
        if status == 200 { "OK" } else { "ERR" },
        response.len()
    )?;
    out.flush()
}

#[test]
fn a_release_is_normalized_without_prowlarr_proxy_links() {
    let raw = &mock_releases()[0];
    let release = client::normalize_release(raw).unwrap();
    assert_eq!(release.guid, "guid-1");
    assert_eq!(release.title, "Game PS5-DUPLEX");
    assert_eq!(release.indexer_id, 2);
    assert_eq!(release.indexer, "TorrentDay");
    assert_eq!(release.size, 1000);
    assert_eq!(release.seeders, Some(12));
    assert_eq!(release.leechers, Some(1));
    assert_eq!(release.protocol, "torrent");
    assert_eq!(
        release.info_url.as_deref(),
        Some("https://example.invalid/details?id=1")
    );
    assert_eq!(
        release.categories,
        vec![
            client::Category {
                id: 1080,
                name: "Console/PS3".to_string()
            },
            client::Category {
                id: 100018,
                name: String::new()
            },
        ]
    );
    let json = serde_json::to_string(&release).unwrap();
    assert!(!json.contains("SECRET"));
    assert!(!json.contains("downloadUrl"));
    assert!(!json.contains("magnetUrl"));
    assert!(client::normalize_release(&mock_releases()[1]).is_none());
}

#[test]
fn percent_encoding_leaves_only_unreserved_characters() {
    assert_eq!(client::percent_encode("PS5 game/x"), "PS5%20game%2Fx");
    assert_eq!(client::percent_encode("a-b_c.d~e"), "a-b_c.d~e");
    assert_eq!(client::percent_encode("ž"), "%C5%BE");
}

#[test]
fn the_client_sends_the_key_in_a_header_and_reads_status_indexers_and_clients() {
    let mock = MockProwlarr::start(false);
    let client = Client::new(&mock.base(), "test-key");
    let status = client.status().unwrap();
    assert_eq!(status.version, "3.1.0.5799");
    assert_eq!(status.app_name, "Prowlarr");
    let indexers = client.indexers().unwrap();
    assert_eq!(indexers.len(), 2);
    assert_eq!(indexers[0].id, 2);
    assert!(indexers[0].enable);
    assert!(!indexers[1].enable);
    let clients = client.download_clients().unwrap();
    assert_eq!(clients.len(), 1);
    assert_eq!(clients[0].implementation, "QBittorrent");
    assert_eq!(clients[0].category.as_deref(), Some("prowlarr"));
    let requests = mock.requests();
    assert_eq!(requests.len(), 3);
    assert!(requests
        .iter()
        .all(|r| r.api_key.as_deref() == Some("test-key")));
    assert!(requests.iter().all(|r| !r.target.contains("test-key")));
}

#[test]
fn a_wrong_api_key_is_reported_with_its_status() {
    let mock = MockProwlarr::start(false);
    let client = Client::new(&mock.base(), "wrong-key");
    let err = client.status().unwrap_err();
    assert_eq!(err.status, Some(401));
    assert_eq!(err.message, "Unauthorized");
}

#[test]
fn search_sends_the_query_the_type_and_repeated_ids() {
    let mock = MockProwlarr::start(false);
    let client = Client::new(&mock.base(), "test-key");
    let hits = client
        .search(&SearchQuery {
            query: "PS5 game".to_string(),
            categories: vec![1000, 1080, 1180],
            indexers: vec![2, 3],
            limit: 0,
            offset: 0,
        })
        .unwrap();
    assert_eq!(hits.len(), 2);
    let requests = mock.requests();
    let search = requests
        .iter()
        .find(|r| r.method == "GET" && r.target.starts_with("/api/v1/search"))
        .unwrap();
    assert!(search.target.contains("type=search"));
    assert!(search.target.contains("query=PS5%20game"));
    assert!(search
        .target
        .contains("categories=1000&categories=1080&categories=1180"));
    assert!(search.target.contains("indexerIds=2&indexerIds=3"));
}

#[test]
fn probe_reports_prowlarr_and_its_clients_with_their_categories() {
    let mock = MockProwlarr::start(false);
    let client = Client::new(&mock.base(), "test-key");
    let view = client::probe(&client).unwrap();
    assert_eq!(view["ok"], true);
    assert_eq!(view["version"], "3.1.0.5799");
    assert_eq!(view["indexers"].as_array().unwrap().len(), 2);
    let clients = view["download_clients"].as_array().unwrap();
    assert_eq!(clients.len(), 1);
    assert_eq!(clients[0]["name"], "qBittorrent");
    assert_eq!(clients[0]["category"], "prowlarr");
    assert!(view["warnings"].as_array().unwrap().is_empty());
}

#[test]
fn a_grab_posts_indexer_and_guid_and_retries_an_expired_search_once() {
    let mock = MockProwlarr::start(true);
    let client = Client::new(&mock.base(), "test-key");
    client.grab(2, "guid-1", Some("Game")).unwrap();
    let requests = mock.requests();
    let posts: Vec<&Request> = requests
        .iter()
        .filter(|r| r.method == "POST" && r.target == "/api/v1/search")
        .collect();
    assert_eq!(
        posts.len(),
        2,
        "first grab 404, then one more after a search"
    );
    for post in &posts {
        let body: Value = serde_json::from_str(&post.body).unwrap();
        assert_eq!(body["indexerId"], 2);
        assert_eq!(body["guid"], "guid-1");
        assert_eq!(body["api_key"], Value::Null);
        assert!(body.get("downloadClientId").is_none());
    }
    assert!(requests.iter().any(|r| {
        r.method == "GET"
            && r.target.starts_with("/api/v1/search?")
            && r.target.contains("query=Game")
    }));
}

#[test]
fn an_expired_release_without_a_title_is_left_for_the_app_to_search_again() {
    let mock = MockProwlarr::start(true);
    let client = Client::new(&mock.base(), "test-key");
    let err = client.grab(2, "guid-1", None).unwrap_err();
    assert_eq!(err.status, Some(404));
    assert!(err.message.contains("cache"));
}

// ── the watch folder ─────────────────────────────────────────────────────

fn candidate(kind: Kind, path: &std::path::Path, size: u64, modified_ms: u64) -> Candidate {
    let name = path.file_name().unwrap().to_string_lossy().into_owned();
    Candidate {
        path: path.to_path_buf(),
        kind,
        size,
        modified_ms,
        name: name.clone(),
        group: name,
    }
}

fn data_with(settings: Settings) -> Data {
    Data {
        settings,
        api_key: None,
        status: Status::default(),
        ledger: Ledger::default(),
        seen: Seen::default(),
        grabs: Vec::new(),
    }
}

#[test]
fn a_file_is_ready_only_after_its_size_and_modification_held_still() {
    let dir = scratch("stable");
    std::fs::write(dir.join("a.pkg"), b"0123456789").unwrap();
    let mut seen = Seen::default();
    assert!(watch::scan_folder(&dir, &mut seen, 1_000, 10)
        .unwrap()
        .is_empty());
    assert!(watch::scan_folder(&dir, &mut seen, 1_009, 10)
        .unwrap()
        .is_empty());
    let ready = watch::scan_folder(&dir, &mut seen, 1_010, 10).unwrap();
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].kind, Kind::Pkg);
    assert_eq!(ready[0].name, "a.pkg");
    assert_eq!(ready[0].size, 10);
    // A change starts the wait over.
    std::fs::write(dir.join("a.pkg"), b"0123456789ABC").unwrap();
    assert!(watch::scan_folder(&dir, &mut seen, 1_020, 10)
        .unwrap()
        .is_empty());
    assert!(watch::scan_folder(&dir, &mut seen, 1_029, 10)
        .unwrap()
        .is_empty());
    let ready = watch::scan_folder(&dir, &mut seen, 1_030, 10).unwrap();
    assert_eq!(ready[0].size, 13);
}

#[test]
fn a_download_client_still_writing_is_not_finished() {
    let dir = scratch("incomplete");
    let release = dir.join("Release");
    std::fs::create_dir_all(&release).unwrap();
    std::fs::write(release.join("game.pkg.!qB"), b"abc").unwrap();
    let mut seen = Seen::default();
    assert!(watch::scan_folder(&dir, &mut seen, 1_000, 10)
        .unwrap()
        .is_empty());
    // Renaming while writing still does not finish it.
    std::fs::rename(release.join("game.pkg.!qB"), release.join("game.pkg")).unwrap();
    let mut seen = Seen::default();
    assert!(watch::scan_folder(&dir, &mut seen, 1_000, 10)
        .unwrap()
        .is_empty());
    assert!(watch::scan_folder(&dir, &mut seen, 1_009, 10)
        .unwrap()
        .is_empty());
    let ready = watch::scan_folder(&dir, &mut seen, 1_010, 10).unwrap();
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].kind, Kind::Pkg);
    assert_eq!(ready[0].name, "game.pkg");
    assert_eq!(ready[0].group, "Release");
}

#[test]
fn a_release_folder_gives_one_item_per_package() {
    let dir = scratch("multi");
    let release = dir.join("Big Game PS5-DUPLEX");
    std::fs::create_dir_all(release.join("dlc")).unwrap();
    std::fs::write(release.join("base.pkg"), b"base!").unwrap();
    std::fs::write(release.join("update.pkg"), b"upd").unwrap();
    std::fs::write(release.join("dlc").join("dlc.pkg"), b"d").unwrap();
    std::fs::write(release.join("readme.nfo"), b"info").unwrap();
    let mut seen = Seen::default();
    assert!(watch::scan_folder(&dir, &mut seen, 1_000, 10)
        .unwrap()
        .is_empty());
    let mut ready = watch::scan_folder(&dir, &mut seen, 1_010, 10).unwrap();
    ready.sort_by(|a, b| a.path.cmp(&b.path));
    let names: Vec<&str> = ready.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["base.pkg", "dlc.pkg", "update.pkg"]);
    assert!(ready.iter().all(|c| c.kind == Kind::Pkg));
    assert!(ready.iter().all(|c| c.group == "Big Game PS5-DUPLEX"));
    let sizes: Vec<u64> = ready.iter().map(|c| c.size).collect();
    assert_eq!(sizes, [5, 1, 3]);
}

#[test]
fn archives_other_files_and_plain_folders_are_told_apart() {
    let dir = scratch("kinds");
    std::fs::write(dir.join("pack.zip"), b"zipdata").unwrap();
    std::fs::write(dir.join("notes.txt"), b"note").unwrap();
    let folder = dir.join("Stuff");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("readme.txt"), b"readme").unwrap();
    let nested = dir.join("Nested");
    std::fs::create_dir_all(nested.join("inner")).unwrap();
    std::fs::write(nested.join("inner").join("game.pkg"), b"pkg").unwrap();

    let mut seen = Seen::default();
    assert!(watch::scan_folder(&dir, &mut seen, 1_000, 10)
        .unwrap()
        .is_empty());
    let ready = watch::scan_folder(&dir, &mut seen, 1_010, 10).unwrap();
    let by_name = |name: &str| ready.iter().find(|c| c.name == name).cloned();
    assert_eq!(by_name("pack.zip").unwrap().kind, Kind::Archive);
    assert_eq!(by_name("notes.txt").unwrap().kind, Kind::Other);
    let stuff = by_name("Stuff").unwrap();
    assert_eq!(stuff.kind, Kind::Folder);
    assert_eq!(stuff.size, 6);
    let nested_pkg = by_name("game.pkg").unwrap();
    assert_eq!(nested_pkg.kind, Kind::Pkg);
    assert_eq!(nested_pkg.group, "Nested");
}

#[test]
fn a_package_that_is_not_readable_still_imports_without_game_info() {
    let dir = scratch("pkginfo");
    let path = dir.join("broken.pkg");
    std::fs::write(&path, b"not a package").unwrap();
    assert!(watch::read_package_info(&path).is_none());
    let mut data = data_with(Settings::default());
    watch::record_candidate(&mut data, candidate(Kind::Pkg, &path, 13, 1), 10);
    assert_eq!(data.ledger.items.len(), 1);
    assert!(data.ledger.items[0].package.is_none());
    let json = serde_json::to_value(&data.ledger.items[0]).unwrap();
    assert!(json.get("package").is_none());
}

#[test]
fn an_empty_folder_or_a_missing_watch_folder_yields_nothing() {
    let dir = scratch("empty");
    let empty = dir.join("Empty");
    std::fs::create_dir_all(&empty).unwrap();
    let mut seen = Seen::default();
    assert!(watch::scan_folder(&empty, &mut seen, 1_000, 10)
        .unwrap()
        .is_empty());
    assert!(watch::scan_folder(&empty, &mut seen, 1_010, 10)
        .unwrap()
        .is_empty());
    // The download client creates the category folder at the first grab.
    let missing = dir.join("not-there-yet");
    assert!(watch::scan_folder(&missing, &mut seen, 1_000, 10)
        .unwrap()
        .is_empty());
    // A file where the folder should be is a real problem.
    std::fs::write(dir.join("file"), b"x").unwrap();
    let err = watch::scan_folder(&dir.join("file"), &mut seen, 1_000, 10).unwrap_err();
    assert!(err.contains("not a folder"));
}

#[test]
fn a_candidate_is_recorded_once_and_a_newer_copy_replaces_an_unpacked_item() {
    let dir = scratch("record");
    let path = dir.join("game.pkg");
    let mut data = data_with(Settings::default());
    let first = candidate(Kind::Pkg, &path, 100, 5_000);
    watch::record_candidate(&mut data, first.clone(), 10_000);
    assert_eq!(data.ledger.items.len(), 1);
    let item = &data.ledger.items[0];
    assert_eq!(item.status, ImportStatus::Ready);
    assert_eq!(item.kind, Kind::Pkg);
    assert_eq!(item.name, "game.pkg");
    assert!(item.id.starts_with("imp-"));

    // Same path, size and modification: already known, whatever its status.
    for status in [
        ImportStatus::Ready,
        ImportStatus::Extracting,
        ImportStatus::Extracted,
        ImportStatus::Failed,
    ] {
        data.ledger.items[0].status = status;
        watch::record_candidate(&mut data, first.clone(), 20_000);
        assert_eq!(data.ledger.items.len(), 1);
    }

    // A newer copy replaces a failed item.
    data.ledger.items[0].status = ImportStatus::Failed;
    let old_id = data.ledger.items[0].id.clone();
    let newer = candidate(Kind::Pkg, &path, 101, 6_000);
    watch::record_candidate(&mut data, newer.clone(), 30_000);
    assert_eq!(data.ledger.items.len(), 1);
    assert_ne!(data.ledger.items[0].id, old_id);
    assert_eq!(data.ledger.items[0].size, 101);
    assert_eq!(data.ledger.items[0].status, ImportStatus::Ready);

    // An item being unpacked is never replaced by a half-written file.
    data.ledger.items[0].status = ImportStatus::Extracting;
    let extracting_id = data.ledger.items[0].id.clone();
    let changed = candidate(Kind::Pkg, &path, 200, 7_000);
    watch::record_candidate(&mut data, changed, 40_000);
    assert_eq!(data.ledger.items.len(), 1);
    assert_eq!(data.ledger.items[0].id, extracting_id);
    assert_eq!(data.ledger.items[0].size, 101);
}

#[test]
fn other_content_waits_ready_for_upload_and_install_or_workshop() {
    let dir = scratch("other");
    let path = dir.join("notes.txt");
    let mut data = data_with(Settings::default());
    watch::record_candidate(&mut data, candidate(Kind::Other, &path, 5, 1), 10);
    assert_eq!(data.ledger.items[0].status, ImportStatus::Ready);
    assert!(data.ledger.items[0].console.is_none());
    assert!(data.ledger.items[0].queue_item.is_none());
}

#[test]
fn a_ledger_from_the_queue_based_version_loads_as_ready_items() {
    let dir = scratch("legacy-ledger");
    let mut data = data_with(Settings::default());
    watch::record_candidate(
        &mut data,
        candidate(Kind::Other, &dir.join("a.txt"), 5, 1),
        10,
    );
    for status in [
        ImportStatus::Queued,
        ImportStatus::Done,
        ImportStatus::Ignored,
    ] {
        data.ledger.items[0].status = status;
        data.ledger.items[0].console = Some("192.168.1.50".to_string());
        data.ledger.items[0].queue_item = Some("q-1".to_string());
        let ledger = watch::Ledger::new(data.ledger.items.clone());
        assert_eq!(ledger.items[0].status, ImportStatus::Ready);
        assert!(ledger.items[0].console.is_none());
        assert!(ledger.items[0].queue_item.is_none());
    }
}

// ── archive sets ─────────────────────────────────────────────────────────

#[test]
fn a_release_of_rar_parts_is_one_archive_until_every_part_is_there_and_stable() {
    let dir = scratch("rar-parts");
    std::fs::write(dir.join("Game.part01.rar"), b"one").unwrap();
    std::fs::write(dir.join("Game.part02.rar"), b"two").unwrap();
    let mut seen = Seen::default();
    assert!(watch::scan_folder(&dir, &mut seen, 1_000, 10)
        .unwrap()
        .is_empty());
    let ready = watch::scan_folder(&dir, &mut seen, 1_010, 10).unwrap();
    assert_eq!(ready.len(), 1, "one archive, not one per part");
    assert_eq!(ready[0].kind, Kind::Archive);
    assert_eq!(ready[0].name, "Game");
    assert_eq!(ready[0].path, dir.join("Game.part01.rar"));
    assert_eq!(ready[0].size, 6);

    // A third part still being written keeps the whole set from being ready.
    std::fs::write(dir.join("Game.part03.rar.!qB"), b"three").unwrap();
    assert!(watch::scan_folder(&dir, &mut seen, 1_020, 10)
        .unwrap()
        .is_empty());
    std::fs::rename(dir.join("Game.part03.rar.!qB"), dir.join("Game.part03.rar")).unwrap();
    assert!(watch::scan_folder(&dir, &mut seen, 1_030, 10)
        .unwrap()
        .is_empty());
    let ready = watch::scan_folder(&dir, &mut seen, 1_040, 10).unwrap();
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].size, 11);
}

#[test]
fn old_style_rar_volumes_group_with_their_rar() {
    let dir = scratch("rar-old");
    std::fs::write(dir.join("Game.rar"), b"a").unwrap();
    std::fs::write(dir.join("Game.r00"), b"bb").unwrap();
    std::fs::write(dir.join("Game.r01"), b"ccc").unwrap();
    let mut seen = Seen::default();
    watch::scan_folder(&dir, &mut seen, 1_000, 10).unwrap();
    let ready = watch::scan_folder(&dir, &mut seen, 1_010, 10).unwrap();
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].kind, Kind::Archive);
    assert_eq!(ready[0].name, "Game");
    assert_eq!(ready[0].path, dir.join("Game.rar"));
    assert_eq!(ready[0].size, 6);
}

#[test]
fn a_folder_of_rar_parts_is_one_archive_set() {
    let dir = scratch("rar-folder");
    let release = dir.join("Big Game PS5-DUPLEX");
    std::fs::create_dir_all(&release).unwrap();
    std::fs::write(release.join("biggame.part01.rar"), b"one").unwrap();
    std::fs::write(release.join("biggame.part02.rar"), b"two").unwrap();
    std::fs::write(release.join("info.nfo"), b"info").unwrap();
    let mut seen = Seen::default();
    watch::scan_folder(&dir, &mut seen, 1_000, 10).unwrap();
    let ready = watch::scan_folder(&dir, &mut seen, 1_010, 10).unwrap();
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].kind, Kind::Archive);
    assert_eq!(ready[0].name, "biggame");
    assert_eq!(ready[0].group, "Big Game PS5-DUPLEX");
    assert_eq!(ready[0].path, release.join("biggame.part01.rar"));
    assert_eq!(ready[0].size, 6);
}

// ── the watcher ──────────────────────────────────────────────────────────

#[tokio::test]
async fn a_stable_package_becomes_a_ready_import_without_being_queued() {
    let dir = scratch("tick-ready");
    let watch_dir = dir.join("watch");
    std::fs::create_dir_all(&watch_dir).unwrap();
    let pkg_path = watch_dir.join("game.pkg");
    std::fs::write(&pkg_path, b"pkgdata").unwrap();

    let state = ProwlarrState::for_test(&dir);
    state
        .update(Patch {
            url: Some("http://127.0.0.1:9696".to_string()),
            api_key: Some("key".to_string()),
            watch_folder: Some(watch_dir.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .unwrap();

    // The first look only remembers the folder's state.
    state.tick_at(1_000, 10).await;
    assert!(state.imports_view()["items"].as_array().unwrap().is_empty());
    // Stable for the whole window: one ready item, nothing queued or installed by the engine.
    state.tick_at(1_010, 10).await;
    let items = state.imports_view()["items"].clone();
    let items = items.as_array().unwrap();
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(item["kind"], "pkg");
    assert_eq!(item["status"], "ready");
    assert!(item.get("queue_item").is_none());
    assert_eq!(item["path"].as_str().unwrap(), pkg_path.to_string_lossy());
    // Running a package is not the Prowlarr engine's job: Upload & Install handles it.
    let id = item["id"].as_str().unwrap().to_string();
    let err = state.run_import(&id, None).await.unwrap_err();
    assert!(matches!(err, RunError::Bad(_)));

    // A second look does not add it again; it survives a restart.
    state.tick_at(1_020, 10).await;
    assert_eq!(state.imports_view()["items"].as_array().unwrap().len(), 1);
    let restarted = ProwlarrState::for_test(&dir);
    let items = restarted.imports_view()["items"].clone();
    assert_eq!(items.as_array().unwrap().len(), 1);
    assert_eq!(items[0]["status"], "ready");
}

#[tokio::test]
async fn an_archive_waits_ready_until_unpack_is_pressed_then_unpacks_with_progress_cleared() {
    let dir = scratch("tick-archive");
    let watch_dir = dir.join("watch");
    std::fs::create_dir_all(&watch_dir).unwrap();
    write_zip(
        &watch_dir.join("pack.zip"),
        &[
            ("Release/game.pkg", b"pkgdata"),
            ("Release/readme.nfo", b"info"),
        ],
    );
    let state = ProwlarrState::for_test(&dir);
    state
        .update(Patch {
            watch_folder: Some(watch_dir.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .unwrap();
    state.tick_at(1_000, 10).await;
    state.tick_at(1_010, 10).await;
    let items = state.imports_view()["items"].clone();
    let items = items.as_array().unwrap();
    assert_eq!(
        items.len(),
        1,
        "the archive waits: nothing is unpacked by itself"
    );
    let archive = &items[0];
    assert_eq!(archive["kind"], "archive");
    assert_eq!(archive["status"], "ready");
    assert!(archive.get("extracted_to").is_none());
    assert!(!watch_dir.join(".extracted").exists());
    let archive_id = archive["id"].as_str().unwrap().to_string();

    // Pressing Unpack unpacks it into .extracted and records what it held.
    let unpacked = state.run_import(&archive_id, None).await.unwrap();
    assert_eq!(unpacked["status"], "extracted");
    let items = state.imports_view()["items"].clone();
    let items = items.as_array().unwrap();
    assert_eq!(
        items.len(),
        2,
        "the archive and the package inside it: {items:?}"
    );
    let archive = items.iter().find(|i| i["kind"] == "archive").unwrap();
    assert_eq!(archive["status"], "extracted");
    assert!(archive.get("progress_done").is_none());
    assert!(archive.get("progress_total").is_none());
    let extracted_to = archive["extracted_to"].as_str().unwrap();
    assert!(extracted_to.contains(".extracted"));
    assert!(Path::new(extracted_to).join("Release/game.pkg").is_file());
    let package = items
        .iter()
        .find(|i| i["kind"] == "pkg" && i["path"].as_str().unwrap().contains(".extracted"))
        .expect("the package from the archive");
    assert_eq!(package["status"], "ready");
    assert_eq!(package["name"], "game.pkg");
    assert_eq!(package["group"], "pack.zip");
}

#[tokio::test]
async fn an_unpacked_archive_without_packages_is_a_ready_folder_for_upload_and_install() {
    let dir = scratch("tick-archive-folder");
    let watch_dir = dir.join("watch");
    std::fs::create_dir_all(&watch_dir).unwrap();
    write_zip(
        &watch_dir.join("Game Backport.zip"),
        &[
            ("Game/sce_sys/param.json", b"{}"),
            ("Game/eboot.bin", b"bin"),
        ],
    );
    let state = ProwlarrState::for_test(&dir);
    state
        .update(Patch {
            watch_folder: Some(watch_dir.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .unwrap();
    state.tick_at(1_000, 10).await;
    state.tick_at(1_010, 10).await;
    let items = state.imports_view()["items"].clone();
    let archive_id = items.as_array().unwrap()[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    state.run_import(&archive_id, None).await.unwrap();
    let items = state.imports_view()["items"].clone();
    let items = items.as_array().unwrap();
    let folder = items
        .iter()
        .find(|i| i["kind"] == "folder")
        .expect("the unpacked folder");
    assert_eq!(folder["name"], "Game Backport");
    assert_eq!(folder["status"], "ready");
    assert!(folder.get("queue_item").is_none());
    let folder_id = folder["id"].as_str().unwrap().to_string();
    // Sending files and folders belongs to Upload & Install.
    let err = state.run_import(&folder_id, None).await.unwrap_err();
    assert!(matches!(err, RunError::Bad(_)));
}

#[tokio::test]
async fn an_empty_watch_folder_setting_only_marks_the_scan_time() {
    let dir = scratch("tick-empty");
    let state = ProwlarrState::for_test(&dir);
    state.tick_at(5_000, 10).await;
    let view = state.view();
    assert_eq!(view["status"]["last_scan_ms"], 5_000);
    assert_eq!(view["status"]["watching"], false);
    assert_eq!(view["status"]["last_error"], Value::Null);
}

// ── waits, several folders, removing imports and cleaning unpacked copies ─

#[test]
fn a_grabbed_release_waits_in_the_imports_view_until_an_import_arrives() {
    let dir = scratch("grabs");
    let state = ProwlarrState::for_test(&dir);
    state.record_grab("Game PS5-DUPLEX", "TorrentDay", 1234, "torrent", "guid-1");
    let view = state.imports_view();
    let grabs = view["grabs"].as_array().unwrap();
    assert_eq!(grabs.len(), 1);
    assert_eq!(grabs[0]["title"], "Game PS5-DUPLEX");
    assert_eq!(grabs[0]["indexer"], "TorrentDay");
    assert_eq!(grabs[0]["size"], 1234);
    assert_eq!(grabs[0]["protocol"], "torrent");
    assert!(grabs[0].get("arrived_ms").is_none());

    // The waiting grab is kept across a restart.
    let restarted = ProwlarrState::for_test(&dir);
    assert_eq!(
        restarted.imports_view()["grabs"].as_array().unwrap().len(),
        1
    );

    // The first import recorded after it counts the grab as arrived.
    let path = dir.join("game.pkg");
    let mut data = restarted.lock();
    watch::record_candidate(&mut data, candidate(Kind::Other, &path, 10, 1), 100);
    restarted.save_best_effort(&data);
    drop(data);
    assert!(restarted.imports_view()["grabs"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn several_watch_folders_are_scanned_into_one_list() {
    let dir = scratch("two-folders");
    let first = dir.join("torrents");
    let second = dir.join("usenet");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::create_dir_all(&second).unwrap();
    std::fs::write(first.join("one.pkg"), b"one").unwrap();
    std::fs::write(second.join("two.pkg"), b"two").unwrap();
    let state = ProwlarrState::for_test(&dir);
    state
        .update(Patch {
            watch_folder: Some(format!(
                "{}\n{}",
                first.to_string_lossy(),
                second.to_string_lossy()
            )),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(state.view()["status"]["folder_exists"], true);
    state.tick_at(1_000, 10).await;
    state.tick_at(1_010, 10).await;
    let items = state.imports_view()["items"].clone();
    let names: Vec<String> = items
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["name"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(names.len(), 2, "{names:?}");
    assert!(names.contains(&"one.pkg".to_string()));
    assert!(names.contains(&"two.pkg".to_string()));
    // One folder missing makes folder_exists false, but the other is still watched.
    std::fs::remove_dir_all(&second).unwrap();
    assert_eq!(state.view()["status"]["folder_exists"], false);
    state.tick_at(1_020, 10).await;
    assert_eq!(state.imports_view()["items"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn an_import_can_be_forgotten_or_deleted_with_its_files() {
    let dir = scratch("remove");
    let watch_dir = dir.join("watch");
    std::fs::create_dir_all(&watch_dir).unwrap();
    let note = watch_dir.join("notes.txt");
    std::fs::write(&note, b"hello").unwrap();
    let state = ProwlarrState::for_test(&dir);
    state
        .update(Patch {
            watch_folder: Some(watch_dir.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .unwrap();
    state.tick_at(1_000, 10).await;
    state.tick_at(1_010, 10).await;
    let items = state.imports_view()["items"].clone();
    let items = items.as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["status"], "ready");
    let id = items[0]["id"].as_str().unwrap().to_string();

    // Forget: off the list, the file stays.
    let removed = state.remove_import(&id, false).await.unwrap();
    assert_eq!(removed["ok"], true);
    assert!(state.imports_view()["items"].as_array().unwrap().is_empty());
    assert!(note.is_file(), "the file stays when only forgetting");

    // A fresh scan records it again; deleting removes the file too.
    state.tick_at(1_020, 10).await;
    let items = state.imports_view()["items"].clone();
    let id = items.as_array().unwrap()[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    state.remove_import(&id, true).await.unwrap();
    assert!(!note.exists(), "delete_files removes the file");
    assert!(state.imports_view()["items"].as_array().unwrap().is_empty());

    // Unknown ids are not found.
    let err = state.remove_import("imp-nope", false).await.unwrap_err();
    assert!(matches!(err, RunError::NotFound(_)));
}

#[tokio::test]
async fn deleting_an_unpacked_archive_removes_its_extracted_items_too() {
    let dir = scratch("remove-archive");
    let watch_dir = dir.join("watch");
    std::fs::create_dir_all(&watch_dir).unwrap();
    let archive = watch_dir.join("pack.zip");
    write_zip(&archive, &[("Release/game.pkg", b"pkgdata")]);
    let state = ProwlarrState::for_test(&dir);
    state
        .update(Patch {
            watch_folder: Some(watch_dir.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .unwrap();
    state.tick_at(1_000, 10).await;
    state.tick_at(1_010, 10).await;
    let items = state.imports_view()["items"].clone();
    let archive_id = items.as_array().unwrap()[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    state.run_import(&archive_id, None).await.unwrap();
    let items = state.imports_view()["items"].clone();
    let items = items.as_array().unwrap();
    assert_eq!(items.len(), 2);
    let archive_item = items.iter().find(|i| i["kind"] == "archive").unwrap();
    let extracted_to = archive_item["extracted_to"].as_str().unwrap().to_string();
    assert!(Path::new(&extracted_to).is_dir());

    // Deleting the archive also removes the unpacked copy and the item it produced.
    state.remove_import(&archive_id, true).await.unwrap();
    assert!(state.imports_view()["items"].as_array().unwrap().is_empty());
    assert!(!archive.exists(), "the archive file is deleted");
    assert!(
        !Path::new(&extracted_to).exists(),
        "the .extracted folder is deleted with it"
    );
}

#[tokio::test]
async fn an_item_being_unpacked_cannot_be_removed() {
    let dir = scratch("remove-busy");
    let watch_dir = dir.join("watch");
    std::fs::create_dir_all(&watch_dir).unwrap();
    std::fs::write(watch_dir.join("pack.zip"), b"not yet").unwrap();
    let state = ProwlarrState::for_test(&dir);
    state
        .update(Patch {
            watch_folder: Some(watch_dir.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .unwrap();
    state.tick_at(1_000, 10).await;
    state.tick_at(1_010, 10).await;
    let id = {
        let mut data = state.lock();
        data.ledger.items[0].status = ImportStatus::Extracting;
        let id = data.ledger.items[0].id.clone();
        state.save_best_effort(&data);
        id
    };
    let err = state.remove_import(&id, false).await.unwrap_err();
    assert!(matches!(err, RunError::Conflict(_)));
}
