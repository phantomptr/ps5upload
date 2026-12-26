//! The public catalogue of PS5 homebrew (prosperostore.net), read and checked: for a
//! Homebrew screen to come. Reading only; nothing here reaches a console.
//!
//! - `GET /api/homebrew/catalog[?refresh=1]`  every app, newest catalogue first asked for
//! - `GET /api/homebrew/apps/{id}`            one app: its notes, download and checksum
//!
//! The catalogue's rules (<https://github.com/darkxex/ps5-homebrew-catalog/blob/main/docs/api.md>):
//! `manifest.json` names the SHA-256 of every other file and is signed (Ed25519, `manifest.sig`,
//! one of [`KEYS`]). A catalogue that isn't signed, or is older than one we accepted before
//! (`sequence`), is not used at all; a file that doesn't match its checksum is not used either.
//! The last good copy is kept in the engine's data folder and served, marked `offline`, when the
//! site can't be reached. It is checked again each time it is read from there.

use std::collections::BTreeMap;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const BASE: &str = "https://prosperostore.net/api/v1/";
/// The site asks clients to check no more often than every few hours.
const FRESH: Duration = Duration::from_secs(3 * 60 * 60);
/// Someone pressing Refresh again and again asks the site at most this often.
const REFRESH_MIN: Duration = Duration::from_secs(5 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// After the site couldn't be asked, the kept copy is served this long before it is asked again:
/// every screen that opens would otherwise wait for the same failure.
const RETRY_AFTER: Duration = Duration::from_secs(60);
/// Far above today's sizes (index 250 KB, manifest 30 KB, an app 4 KB).
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// The two keys that may sign the catalogue: the one its builds use and the spare kept offline.
const KEYS: [&str; 2] = [
    "87391bf1698ecef101bf5e29dc8585ee5947d571e19470de7411c5d3b137b5cf",
    "509bcfab7edfb4e5ed23639488517c6ef2657c13b6b7f2bf699c8989d9b0dd7b",
];

/// Shelves the app leaves out: other stores bring catalogues of their own that nobody checked here.
const HIDDEN_CATEGORIES: [&str; 1] = ["store"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CatalogError {
    /// The site didn't answer (or not with the file).
    Unreachable(String),
    /// It answered with something that isn't the signed catalogue.
    Untrusted(String),
    NotListed,
}

impl CatalogError {
    fn answer(&self) -> Response {
        let (status, code, why) = match self {
            Self::Unreachable(why) => (StatusCode::BAD_GATEWAY, "catalog_unreachable", why.clone()),
            Self::Untrusted(why) => (StatusCode::BAD_GATEWAY, "catalog_untrusted", why.clone()),
            Self::NotListed => (
                StatusCode::NOT_FOUND,
                "app_not_listed",
                "the catalogue has no such app".to_string(),
            ),
        };
        (status, Json(json!({ "error": why, "code": code }))).into_response()
    }
}

/// Gets one file of the catalogue by its path under [`BASE`].
type Fetch = Arc<dyn Fn(&str) -> Result<Vec<u8>, CatalogError> + Send + Sync>;

fn fetch_from_site(path: &str) -> Result<Vec<u8>, CatalogError> {
    let unreachable = |e: ureq::Error| CatalogError::Unreachable(format!("{path}: {e}"));
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(REQUEST_TIMEOUT))
        .https_only(true)
        .max_redirects(0)
        .build()
        .into();
    agent
        .get(format!("{BASE}{path}"))
        .header(
            "User-Agent",
            concat!("ps5upload/", env!("CARGO_PKG_VERSION")),
        )
        .call()
        .map_err(unreachable)?
        .body_mut()
        .with_config()
        .limit(MAX_FILE_BYTES)
        .read_to_vec()
        .map_err(unreachable)
}

#[derive(Debug, Clone, Deserialize)]
struct Manifest {
    sequence: u64,
    files: BTreeMap<String, String>,
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    if !s.is_ascii() || !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

/// The manifest, when one of `keys` signed exactly these bytes.
fn signed_manifest(bytes: &[u8], sig: &[u8], keys: &[Vec<u8>]) -> Result<Manifest, CatalogError> {
    let signed = keys.iter().any(|k| {
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, k)
            .verify(bytes, sig)
            .is_ok()
    });
    if !signed {
        return Err(CatalogError::Untrusted(
            "the catalogue's signature is wrong".into(),
        ));
    }
    serde_json::from_slice(bytes)
        .map_err(|e| CatalogError::Untrusted(format!("the catalogue's manifest: {e}")))
}

/// `bytes` when they are the file `path` the manifest names.
fn listed_file(manifest: &Manifest, path: &str, bytes: Vec<u8>) -> Result<Vec<u8>, CatalogError> {
    let want = manifest.files.get(path).ok_or(CatalogError::NotListed)?;
    let got: String = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if got.eq_ignore_ascii_case(want) {
        Ok(bytes)
    } else {
        Err(CatalogError::Untrusted(format!(
            "{path} is not the file the catalogue signed"
        )))
    }
}

/// An app's `id`: its title ID, or `<title ID>-<owner>` when two apps share one. It becomes part
/// of an address, so nothing else gets through.
fn is_app_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

#[derive(Clone)]
struct Loaded {
    manifest: Manifest,
    apps: Vec<Value>,
    generated: Option<String>,
    /// When the site last confirmed this catalogue (Unix seconds).
    checked_at: u64,
}

#[derive(Serialize)]
struct CatalogView {
    apps: Vec<Value>,
    sequence: u64,
    generated: Option<String>,
    checked_at: u64,
    /// The site couldn't be asked just now: this is the last good copy.
    offline: bool,
    /// Why, when `offline`.
    #[serde(skip_serializing_if = "Option::is_none")]
    problem: Option<String>,
}

#[derive(Clone)]
pub(crate) struct Catalog {
    fetch: Fetch,
    keys: Arc<Vec<Vec<u8>>>,
    /// Where the last good copy is kept; `None` keeps it in memory only.
    dir: Option<PathBuf>,
    loaded: Arc<Mutex<Option<Loaded>>>,
    /// The last time the site couldn't be asked, and why.
    failed: Arc<Mutex<Option<(std::time::Instant, CatalogError)>>>,
}

impl Catalog {
    pub(crate) fn new() -> Self {
        Self {
            fetch: Arc::new(fetch_from_site),
            keys: Arc::new(KEYS.iter().filter_map(|k| from_hex(k)).collect()),
            dir: ps5upload_core::state_dir::state_dir().map(|d| d.join("homebrew-catalog")),
            loaded: Arc::default(),
            failed: Arc::default(),
        }
    }

    /// The apps in a signed index: both of its lists (`shared` holds the apps that share a title
    /// ID or have another prefix), without the shelves the app leaves out.
    fn parse(
        &self,
        manifest: Manifest,
        index: &[u8],
        checked_at: u64,
    ) -> Result<Loaded, CatalogError> {
        #[derive(Deserialize)]
        struct Index {
            #[serde(default)]
            generated: Option<String>,
            apps: Vec<Value>,
            #[serde(default)]
            shared: Vec<Value>,
        }
        let index: Index = serde_json::from_slice(index)
            .map_err(|e| CatalogError::Untrusted(format!("the catalogue's list: {e}")))?;
        let apps = index
            .apps
            .into_iter()
            .chain(index.shared)
            .filter(|a| a["id"].as_str().is_some_and(is_app_id))
            .filter(|a| !HIDDEN_CATEGORIES.contains(&a["category"].as_str().unwrap_or_default()))
            .collect();
        Ok(Loaded {
            manifest,
            apps,
            generated: index.generated,
            checked_at,
        })
    }

    fn read_kept(&self) -> Option<Loaded> {
        let dir = self.dir.as_deref()?;
        let read = |name: &str| std::fs::read(dir.join(name)).ok();
        let manifest =
            signed_manifest(&read("manifest.json")?, &read("manifest.sig")?, &self.keys).ok()?;
        let index = listed_file(&manifest, "index.json", read("index.json")?).ok()?;
        let checked_at = std::fs::read_to_string(dir.join("checked-at"))
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        self.parse(manifest, &index, checked_at).ok()
    }

    /// The highest `sequence` ever accepted. Kept apart from the copy, so that a damaged copy
    /// doesn't open the way for an old catalogue.
    fn highest(&self, kept: Option<&Loaded>) -> u64 {
        let on_disk = self
            .dir
            .as_deref()
            .and_then(|d| std::fs::read_to_string(d.join("sequence")).ok())
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        on_disk.max(kept.map_or(0, |k| k.manifest.sequence))
    }

    /// Asks the site, and once more when the files don't belong together: it is rebuilt many times
    /// a day, and a rebuild between two of the requests looks just like that.
    fn ask_site(&self, highest: u64) -> Result<Loaded, CatalogError> {
        let last = |s: &Self| s.failed.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some((_, e)) = last(self).filter(|(at, _)| at.elapsed() < RETRY_AFTER) {
            return Err(e);
        }
        let answer = match self.ask_site_once(highest) {
            Err(CatalogError::Untrusted(_)) => self.ask_site_once(highest),
            other => other,
        };
        *self.failed.lock().unwrap_or_else(|e| e.into_inner()) = answer
            .as_ref()
            .err()
            .map(|e| (std::time::Instant::now(), e.clone()));
        answer
    }

    fn ask_site_once(&self, highest: u64) -> Result<Loaded, CatalogError> {
        let bytes = (self.fetch)("manifest.json")?;
        let sig = (self.fetch)("manifest.sig")?;
        let manifest = signed_manifest(&bytes, &sig, &self.keys)?;
        if manifest.sequence < highest {
            return Err(CatalogError::Untrusted(format!(
                "the site sent an older catalogue ({} after {highest})",
                manifest.sequence
            )));
        }
        let index = listed_file(&manifest, "index.json", (self.fetch)("index.json")?)?;
        let loaded = self.parse(manifest, &index, now_secs())?;
        if let Some(dir) = self.dir.as_deref() {
            if let Err(e) = keep(dir, &bytes, &sig, &index, &loaded) {
                crate::log_warn!("[homebrew] the catalogue's copy was not kept: {e}");
            }
        }
        Ok(loaded)
    }

    /// The catalogue: asked for when the copy is older than [`FRESH`] (with `refresh`, than
    /// [`REFRESH_MIN`]). The error beside it says why it couldn't be asked.
    fn load(&self, refresh: bool) -> Result<(Loaded, Option<CatalogError>), CatalogError> {
        // Held while asking: two screens opening at once ask the site once.
        let mut slot = self.loaded.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = self.read_kept();
        }
        let max_age = if refresh { REFRESH_MIN } else { FRESH };
        let now = now_secs();
        if let Some(k) = slot.as_ref() {
            // A copy from the future (the clock was set back) counts as old.
            if k.checked_at <= now && now - k.checked_at < max_age.as_secs() {
                return Ok((k.clone(), None));
            }
        }
        match self.ask_site(self.highest(slot.as_ref())) {
            Ok(l) => {
                *slot = Some(l.clone());
                Ok((l, None))
            }
            Err(e) => match slot.as_ref() {
                Some(k) => Ok((k.clone(), Some(e))),
                None => Err(e),
            },
        }
    }

    fn view(&self, refresh: bool) -> Result<CatalogView, CatalogError> {
        let (l, problem) = self.load(refresh)?;
        Ok(CatalogView {
            apps: l.apps,
            sequence: l.manifest.sequence,
            generated: l.generated,
            checked_at: l.checked_at,
            offline: problem.is_some(),
            problem: problem.map(|p| match p {
                CatalogError::Unreachable(w) | CatalogError::Untrusted(w) => w,
                CatalogError::NotListed => "the catalogue has no list".into(),
            }),
        })
    }

    /// One app's own file, checked against the manifest. The site rebuilds the catalogue many
    /// times a day, so a file that doesn't match is most often from a newer build than our
    /// manifest: ask for the manifest once more before calling it wrong.
    pub(crate) fn app(&self, id: &str) -> Result<Value, CatalogError> {
        if !is_app_id(id) {
            return Err(CatalogError::NotListed);
        }
        let path = format!("apps/{id}.json");
        let (l, _) = self.load(false)?;
        if !l.apps.iter().any(|a| a["id"] == id) {
            return Err(CatalogError::NotListed);
        }
        let bytes = (self.fetch)(&path)?;
        let checked = match listed_file(&l.manifest, &path, bytes) {
            Err(CatalogError::Untrusted(_)) => {
                let newer = {
                    let mut slot = self.loaded.lock().unwrap_or_else(|e| e.into_inner());
                    let newer = self.ask_site(self.highest(slot.as_ref()))?;
                    *slot = Some(newer.clone());
                    newer
                };
                listed_file(&newer.manifest, &path, (self.fetch)(&path)?)?
            }
            other => other?,
        };
        serde_json::from_slice(&checked)
            .map_err(|e| CatalogError::Untrusted(format!("{path}: {e}")))
    }
}

/// Keeps a checked catalogue. Each file is replaced whole; a stop in between leaves files that
/// don't match each other, which [`Catalog::read_kept`] refuses, and the site is asked again.
fn keep(
    dir: &FsPath,
    manifest: &[u8],
    sig: &[u8],
    index: &[u8],
    loaded: &Loaded,
) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let put = |name: &str, bytes: &[u8]| {
        let tmp = dir.join(format!("{name}.new"));
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, dir.join(name))
    };
    put("sequence", loaded.manifest.sequence.to_string().as_bytes())?;
    put("index.json", index)?;
    put("manifest.json", manifest)?;
    put("manifest.sig", sig)?;
    put("checked-at", loaded.checked_at.to_string().as_bytes())
}

pub(crate) fn routes<S: Clone + Send + Sync + 'static>(catalog: Catalog) -> Router<S> {
    Router::new()
        .route("/api/homebrew/catalog", get(list))
        .route("/api/homebrew/apps/{id}", get(one))
        .with_state(catalog)
}

async fn blocking<T: Serialize + Send + 'static>(
    f: impl FnOnce() -> Result<T, CatalogError> + Send + 'static,
) -> Response {
    match tokio::task::spawn_blocking(f).await {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => e.answer(),
        Err(e) => crate::json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
struct ListQuery {
    /// `1`: ask the site now, unless it was asked in the last five minutes.
    #[serde(default)]
    refresh: Option<String>,
}

/// `GET /api/homebrew/catalog[?refresh=1]` → `{apps, sequence, generated, checked_at, offline,
/// problem?}`: the public catalogue of PS5 homebrew, its signature checked. `offline` is the last
/// good copy when the site can't be asked. Reads the internet only, never a console.
async fn list(State(c): State<Catalog>, Query(q): Query<ListQuery>) -> Response {
    let refresh = q
        .refresh
        .as_deref()
        .is_some_and(|v| v == "1" || v == "true");
    blocking(move || c.view(refresh)).await
}

/// `GET /api/homebrew/apps/{id}` → one app of the catalogue: what it is, its notes, its download
/// and that file's SHA-256, checked against the signed list. 404 `app_not_listed`.
async fn one(State(c): State<Catalog>, Path(id): Path<String>) -> Response {
    blocking(move || c.app(&id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::collections::HashMap;

    type Site = Arc<Mutex<HashMap<String, Vec<u8>>>>;

    /// A folder of this test's own, removed afterwards.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let d =
                std::env::temp_dir().join(format!("ps5upload-homebrew-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&d).unwrap();
            Self(d)
        }
        fn path(&self) -> &FsPath {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn signer(seed: u8) -> Ed25519KeyPair {
        Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap()
    }

    fn sha(b: &[u8]) -> String {
        Sha256::digest(b)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn app_entry(id: &str, category: &str) -> Value {
        json!({ "id": id, "titleid": &id[..9], "name": id, "category": category })
    }

    /// Puts a catalogue of `sequence` on the pretend site, signed by `key`.
    fn publish(site: &Site, sequence: u64, key: &Ed25519KeyPair, note: &str) {
        let index = json!({
            "schema": 3, "generated": "2026-12-26T10:00:00Z",
            "apps": [app_entry("PPSA99203", "emulators"), app_entry("PPSA99000", "store")],
            "shared": [app_entry("FAKE99261", "streaming")],
        })
        .to_string();
        let app = json!({ "id": "PPSA99203", "sha256": "00", "release_notes": note }).to_string();
        let manifest = json!({
            "schema": 3, "sequence": sequence,
            "files": { "index.json": sha(index.as_bytes()), "apps/PPSA99203.json": sha(app.as_bytes()) },
        })
        .to_string();
        let mut s = site.lock().unwrap();
        s.insert(
            "manifest.sig".into(),
            key.sign(manifest.as_bytes()).as_ref().to_vec(),
        );
        s.insert("manifest.json".into(), manifest.into_bytes());
        s.insert("index.json".into(), index.into_bytes());
        s.insert("apps/PPSA99203.json".into(), app.into_bytes());
    }

    fn catalog(site: &Site, dir: Option<PathBuf>) -> Catalog {
        let site = site.clone();
        Catalog {
            fetch: Arc::new(move |p| {
                let found = site.lock().unwrap().get(p).cloned();
                found.ok_or_else(|| CatalogError::Unreachable(p.to_string()))
            }),
            keys: Arc::new(vec![
                signer(1).public_key().as_ref().to_vec(),
                signer(2).public_key().as_ref().to_vec(),
            ]),
            dir,
            loaded: Arc::default(),
            failed: Arc::default(),
        }
    }

    /// Makes the kept copy old enough that the site is asked again.
    fn make_old(c: &Catalog) {
        if let Some(l) = c.loaded.lock().unwrap().as_mut() {
            l.checked_at = 1;
        }
    }

    fn ids(v: &CatalogView) -> Vec<&str> {
        v.apps.iter().filter_map(|a| a["id"].as_str()).collect()
    }

    #[test]
    fn both_lists_are_shown_and_other_stores_are_not() {
        let site = Site::default();
        publish(&site, 5, &signer(1), "a");
        let v = catalog(&site, None).view(false).unwrap();
        assert_eq!(ids(&v), ["PPSA99203", "FAKE99261"]);
        assert_eq!((v.sequence, v.offline), (5, false));
    }

    #[test]
    fn the_spare_key_signs_too_and_a_foreign_key_does_not() {
        let site = Site::default();
        publish(&site, 5, &signer(2), "a");
        assert!(catalog(&site, None).view(false).is_ok());
        publish(&site, 6, &signer(9), "a");
        assert!(matches!(
            catalog(&site, None).view(false),
            Err(CatalogError::Untrusted(_))
        ));
    }

    #[test]
    fn a_changed_file_is_not_used() {
        let site = Site::default();
        publish(&site, 5, &signer(1), "a");
        site.lock()
            .unwrap()
            .get_mut("index.json")
            .unwrap()
            .push(b' ');
        assert!(matches!(
            catalog(&site, None).view(false),
            Err(CatalogError::Untrusted(_))
        ));
        publish(&site, 5, &signer(1), "a");
        let c = catalog(&site, None);
        site.lock()
            .unwrap()
            .get_mut("apps/PPSA99203.json")
            .unwrap()
            .push(b' ');
        assert!(matches!(
            c.app("PPSA99203"),
            Err(CatalogError::Untrusted(_))
        ));
    }

    #[test]
    fn an_older_catalogue_is_refused_even_when_the_copy_is_gone() {
        let dir = TempDir::new();
        let site = Site::default();
        publish(&site, 9, &signer(1), "a");
        catalog(&site, Some(dir.path().into())).view(false).unwrap();
        std::fs::remove_file(dir.path().join("index.json")).unwrap();
        publish(&site, 8, &signer(1), "a");
        let again = catalog(&site, Some(dir.path().into()));
        assert!(matches!(again.view(false), Err(CatalogError::Untrusted(_))));
    }

    #[test]
    fn offline_the_last_good_copy_is_served_and_says_so() {
        let dir = TempDir::new();
        let site = Site::default();
        publish(&site, 9, &signer(1), "a");
        catalog(&site, Some(dir.path().into())).view(false).unwrap();
        site.lock().unwrap().clear();

        let later = catalog(&site, Some(dir.path().into()));
        assert!(
            !later.view(false).unwrap().offline,
            "a fresh copy needs no site"
        );
        make_old(&later);
        let v = later.view(false).unwrap();
        assert!(v.offline && v.problem.is_some());
        assert_eq!(ids(&v), ["PPSA99203", "FAKE99261"]);
    }

    #[test]
    fn a_rebuild_between_two_requests_is_not_a_forgery() {
        let site = Site::default();
        publish(&site, 5, &signer(1), "a");
        let mut c = catalog(&site, None);
        let (inner, seen) = (c.fetch.clone(), Arc::new(Mutex::new(0)));
        // The manifest is the old one; everything after it is from the next build.
        c.fetch = Arc::new(move |p| {
            let got = inner(p);
            let mut n = seen.lock().unwrap();
            *n += 1;
            if *n == 1 {
                publish(&site, 6, &signer(1), "b");
            }
            got
        });
        assert_eq!(c.view(false).unwrap().sequence, 6);
    }

    #[test]
    fn a_site_that_failed_is_left_alone_for_a_minute() {
        let site = Site::default();
        publish(&site, 5, &signer(1), "a");
        let mut c = catalog(&site, None);
        c.view(false).unwrap();
        make_old(&c);
        let asked = Arc::new(Mutex::new(0));
        let n = asked.clone();
        c.fetch = Arc::new(move |p| {
            *n.lock().unwrap() += 1;
            Err(CatalogError::Unreachable(p.to_string()))
        });
        for _ in 0..5 {
            let v = c.view(true).unwrap();
            assert!(v.offline && v.problem.is_some());
        }
        assert_eq!(*asked.lock().unwrap(), 1);
    }

    #[test]
    fn a_copy_changed_on_disk_is_not_used() {
        let dir = TempDir::new();
        let site = Site::default();
        publish(&site, 9, &signer(1), "a");
        catalog(&site, Some(dir.path().into())).view(false).unwrap();
        std::fs::write(dir.path().join("index.json"), b"{\"apps\":[]}").unwrap();
        site.lock().unwrap().clear();
        assert!(matches!(
            catalog(&site, Some(dir.path().into())).view(false),
            Err(CatalogError::Unreachable(_))
        ));
    }

    #[test]
    fn an_app_from_a_newer_build_is_read_with_the_newer_manifest() {
        let site = Site::default();
        publish(&site, 5, &signer(1), "old notes");
        let c = catalog(&site, None);
        c.view(false).unwrap();
        publish(&site, 6, &signer(1), "new notes");
        assert_eq!(c.app("PPSA99203").unwrap()["release_notes"], "new notes");
        assert_eq!(c.view(false).unwrap().sequence, 6);
    }

    #[test]
    fn only_a_listed_id_reaches_the_site() {
        let site = Site::default();
        publish(&site, 5, &signer(1), "a");
        let c = catalog(&site, None);
        for id in [
            "",
            "../index",
            "PPSA99203/../x",
            "PPSA00000",
            "PPSA99000",
            "a b",
        ] {
            assert_eq!(c.app(id), Err(CatalogError::NotListed), "{id}");
        }
    }

    #[test]
    fn the_real_keys_are_whole() {
        assert_eq!(
            Catalog::new().keys.iter().map(Vec::len).collect::<Vec<_>>(),
            [32, 32]
        );
    }

    /// The live site against the real keys: `cargo test -- --ignored live_catalogue`.
    #[test]
    #[ignore = "asks the internet"]
    fn live_catalogue() {
        let c = Catalog {
            dir: None,
            ..Catalog::new()
        };
        let v = c.view(false).unwrap();
        assert!(v.apps.len() > 100, "{}", v.apps.len());
        let play = c.app("FAKE99261").unwrap();
        assert_eq!(play["sha256"].as_str().map(str::len), Some(64));
        println!(
            "{} apps, sequence {}, Play {}",
            v.apps.len(),
            v.sequence,
            play["version"]
        );
    }
}
