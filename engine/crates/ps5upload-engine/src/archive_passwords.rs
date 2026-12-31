//! Archive passwords a person saved, tried before one is asked for (#1436):
//! `GET/POST/DELETE /api/archive-passwords`, `DELETE /api/archive-passwords/{id}`.
//!
//! What a client can rely on:
//! - The passwords are kept on the engine's computer, in `<data dir>/archive-passwords.json`,
//!   sealed as one piece with the key of the saved servers (`connections.key`). Without that key
//!   nothing is written: they then last until the engine stops. Nothing goes to a console.
//! - No answer, log line or error has a password. The list gives each as its length and, from
//!   [`ENDS_FROM`] characters on, its last character: enough to tell them apart and take one out.
//! - They are tried only for a RAR that needs a password when none was given for it (the only
//!   kind of archive the engine opens with a password): by the lists of links, and by the routes
//!   that list or unpack an archive (`/api/rar/inspect`, `/api/rar/packages`,
//!   `/api/archive/entries`, `/api/transfer/rar`). One that opens the archive is used as if it
//!   had been given. When none does, or the archive cannot tell a wrong password before it is
//!   unpacked ([`ps5upload_core::rar_password`]), the route answers as it always did and the
//!   person is asked.
//! - At most [`MAX_SAVED`] are kept, each at most [`MAX_BYTES`] bytes.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
};

use crate::queue_api::fail;
use crate::remote::store::{load_or_create_key, open_sealed, replace_private, seal};

const FILE: &str = "archive-passwords.json";
/// How many are kept.
pub(crate) const MAX_SAVED: usize = 50;
/// The longest one, in bytes.
pub(crate) const MAX_BYTES: usize = 256;
/// A password's last character is shown from this many characters on: of a shorter one it would
/// be too large a part.
pub(crate) const ENDS_FROM: usize = 6;

/// One saved password. No `Debug`: it holds the password.
#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    /// Made up when it was added: what a removal names it by. Not made from the password.
    id: String,
    password: String,
    #[serde(default)]
    added_at_ms: u64,
}

/// The file: the whole list as one sealed piece, so not even their number shows.
#[derive(Serialize, Deserialize)]
struct Stored {
    version: u32,
    sealed: String,
}

struct Inner {
    path: Option<PathBuf>,
    key: Option<[u8; 32]>,
    entries: Mutex<Vec<Entry>>,
}

/// The saved passwords. Cheap to clone.
#[derive(Clone)]
pub struct Saved(Arc<Inner>);

/// Why a password was not saved. Never the password itself.
#[derive(Debug)]
pub(crate) enum Refusal {
    Empty,
    TooLong,
    /// A character UnRAR cannot be given.
    Unusable,
    Full,
    /// The archive it was typed for does not open with it.
    Wrong,
    NotWritten(String),
}

impl Refusal {
    fn answer(self) -> Response {
        let bad = StatusCode::BAD_REQUEST;
        match self {
            Self::Empty => fail(bad, "bad_request", "password is empty"),
            Self::TooLong => {
                let e = format!("a password is at most {MAX_BYTES} bytes long");
                fail(bad, "bad_request", e)
            }
            Self::Unusable => fail(bad, "bad_request", "a password cannot hold a NUL character"),
            Self::Full => {
                let e = format!("{MAX_SAVED} passwords are saved already: remove one first");
                fail(StatusCode::CONFLICT, "archive_passwords_full", e)
            }
            Self::Wrong => fail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "rar_password_wrong",
                "that password does not open the archive: it was not saved",
            ),
            Self::NotWritten(e) => fail(StatusCode::INTERNAL_SERVER_ERROR, "not_saved", e),
        }
    }
}

/// What looking among the saved passwords for an archive's own found.
pub(crate) enum Found {
    /// This one opens it.
    Opens(String),
    /// Nothing was asked: nothing is saved, the file is no RAR or could not be read, or nothing
    /// in it is locked.
    NotAsked,
    /// It is locked, and none of this many passwords opens it.
    NoneOpens(usize),
    /// It is locked, and cannot tell a wrong password before it is unpacked.
    CannotTell,
}

impl Saved {
    /// `path`: where they are kept; `None` keeps them in memory only.
    pub(crate) fn new(path: Option<PathBuf>) -> Self {
        let key = path.as_ref().and_then(|p| {
            load_or_create_key(&p.with_file_name("connections.key"))
                .map_err(|e| crate::log_warn!("archive passwords: not kept over a restart: {e}"))
                .ok()
        });
        let stored = path
            .as_ref()
            .and_then(|p| crate::state_io::read_json::<Stored>("archive passwords", p));
        let entries = match (&key, stored) {
            (Some(key), Some(stored)) => open_sealed(key, &stored.sealed)
                .and_then(|bytes| serde_json::from_slice::<Vec<Entry>>(&bytes).ok())
                .unwrap_or_else(|| {
                    crate::log_warn!(
                        "archive passwords: the saved ones do not open with this computer's key; starting with none"
                    );
                    Vec::new()
                }),
            _ => Vec::new(),
        };
        Self(Arc::new(Inner {
            path,
            key,
            entries: Mutex::new(entries),
        }))
    }

    /// The saved passwords of the running engine.
    pub fn from_env() -> Self {
        // A test must never read or write the user's passwords: tests name their own file.
        let path = if cfg!(test) {
            None
        } else {
            ps5upload_core::state_dir::state_dir().map(|dir| dir.join(FILE))
        };
        Self::new(path)
    }

    fn entries(&self) -> MutexGuard<'_, Vec<Entry>> {
        self.0.entries.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether they outlast the engine.
    fn kept(&self) -> bool {
        self.0.path.is_some() && self.0.key.is_some()
    }

    /// How many are saved.
    pub(crate) fn count(&self) -> usize {
        self.entries().len()
    }

    /// What a client is shown: never a password.
    fn view(&self) -> Value {
        let passwords: Vec<Value> = self
            .entries()
            .iter()
            .map(|e| {
                let length = e.password.chars().count();
                let mut shown = json!({
                    "id": e.id, "length": length, "added_at_ms": e.added_at_ms,
                });
                if length >= ENDS_FROM {
                    shown["ends_with"] = json!(e.password.chars().last());
                }
                shown
            })
            .collect();
        json!({
            "count": passwords.len(), "max": MAX_SAVED, "kept": self.kept(),
            "passwords": passwords,
        })
    }

    /// Writes `entries`, sealed. Nothing is written without a key.
    fn write(&self, entries: &[Entry]) -> anyhow::Result<()> {
        let (Some(path), Some(key)) = (&self.0.path, &self.0.key) else {
            return Ok(());
        };
        let stored = Stored {
            version: 1,
            sealed: seal(key, &serde_json::to_vec(entries)?)?,
        };
        replace_private(path, &serde_json::to_vec_pretty(&stored)?)
    }

    /// Changes the list and writes it; a list that could not be written stays as it was.
    fn change<T>(
        &self,
        f: impl FnOnce(&mut Vec<Entry>) -> Result<T, Refusal>,
    ) -> Result<T, Refusal> {
        let mut entries = self.entries();
        let before = entries.clone();
        let done = f(&mut entries)?;
        if let Err(e) = self.write(&entries) {
            *entries = before;
            return Err(Refusal::NotWritten(format!("{e:#}")));
        }
        Ok(done)
    }

    /// Whether `password` is one that can be saved at all.
    fn usable(password: &str) -> Result<(), Refusal> {
        if password.is_empty() {
            return Err(Refusal::Empty);
        }
        if password.len() > MAX_BYTES {
            return Err(Refusal::TooLong);
        }
        if password.contains('\0') {
            return Err(Refusal::Unusable);
        }
        Ok(())
    }

    /// Saves `password`: its id, and whether it is new (one that is saved already stays once).
    pub(crate) fn add(&self, password: &str) -> Result<(String, bool), Refusal> {
        Self::usable(password)?;
        self.change(|entries| {
            if let Some(known) = entries.iter().find(|e| e.password == password) {
                return Ok((known.id.clone(), false));
            }
            if entries.len() >= MAX_SAVED {
                return Err(Refusal::Full);
            }
            let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_string();
            entries.push(Entry {
                id: id.clone(),
                password: password.to_string(),
                added_at_ms: crate::now_ms(),
            });
            Ok((id, true))
        })
    }

    /// Takes one out; false when there is none of that id.
    pub(crate) fn remove(&self, id: &str) -> Result<bool, Refusal> {
        self.change(|entries| {
            let before = entries.len();
            entries.retain(|e| e.id != id);
            Ok(entries.len() < before)
        })
    }

    /// Takes all out: how many there were.
    pub(crate) fn clear(&self) -> Result<usize, Refusal> {
        self.change(|entries| Ok(std::mem::take(entries).len()))
    }

    /// Looks for the password of `archive` (a RAR's first part): among `first` (what the caller
    /// has for it already), then the saved ones. Reads the archive: not for an async task. With
    /// nothing saved nothing is looked at, so nothing changes for anyone who saved none.
    pub(crate) fn find(&self, archive: &str, first: &[String]) -> Found {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            use ps5upload_core::rar_password::{try_passwords, Tried};
            if !archive.to_ascii_lowercase().ends_with(".rar") {
                return Found::NotAsked;
            }
            let saved: Vec<String> = self.entries().iter().map(|e| e.password.clone()).collect();
            if saved.is_empty() {
                return Found::NotAsked;
            }
            let mut all: Vec<String> = Vec::new();
            for password in first.iter().chain(&saved) {
                if !password.is_empty() && !all.contains(password) {
                    all.push(password.clone());
                }
            }
            match try_passwords(std::path::Path::new(archive), &all) {
                Tried::Opens(at) => Found::Opens(all.swap_remove(at)),
                Tried::NoneOpens => Found::NoneOpens(all.len()),
                Tried::CannotTell => Found::CannotTell,
                Tried::NotLocked | Tried::Unreadable => Found::NotAsked,
            }
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (archive, first);
            Found::NotAsked
        }
    }

    /// False only when `archive` says for certain that `password` is not its own. Reads the
    /// archive: not for an async task.
    pub(crate) fn opens(archive: &str, password: &str) -> bool {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            use ps5upload_core::rar_password::{try_passwords, Tried};
            let tried = try_passwords(std::path::Path::new(archive), &[password.to_string()]);
            tried != Tried::NoneOpens
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (archive, password);
            true
        }
    }

    /// Saves a password a person asked to have remembered, typed for `archives`: unless every
    /// one of them says for certain that it is not its own. An archive that cannot check it
    /// leaves it as typed. Reads the archives: not for an async task.
    pub(crate) fn remember(
        &self,
        password: &str,
        archives: &[String],
    ) -> Result<(String, bool), Refusal> {
        Self::usable(password)?;
        if !archives.is_empty() && !archives.iter().any(|a| Self::opens(a, password)) {
            return Err(Refusal::Wrong);
        }
        self.add(password)
    }
}

/// The saved passwords a bug report counts ([`diag_summary`]): those of the running engine.
static REPORTED: std::sync::OnceLock<Saved> = std::sync::OnceLock::new();

impl Saved {
    /// Makes these the ones a bug report counts. The first engine of a process wins.
    pub(crate) fn report_in_diagnostics(&self) {
        let _ = REPORTED.set(self.clone());
    }
}

/// For a bug report (`/api/diag/features`): how many archive passwords are saved, and whether
/// they are written down. Nothing of any of them.
pub(crate) fn diag_summary() -> Value {
    let saved = REPORTED.get();
    json!({
        "count": saved.map_or(0, Saved::count),
        "kept": saved.is_some_and(Saved::kept),
    })
}

/// The name of a file for a log line.
fn leaf(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// The password a route opens `archive` with: the one it was given, else a saved one that opens
/// it. Reads the archive when something is saved: not for an async task.
pub(crate) fn for_route(
    saved: Option<&Saved>,
    archive: &str,
    given: Option<String>,
) -> Option<String> {
    if given.as_deref().is_some_and(|p| !p.is_empty()) {
        return given;
    }
    let Some(saved) = saved else { return given };
    let name = leaf(archive);
    match saved.find(archive, &[]) {
        Found::Opens(password) => {
            crate::log_info!("archive passwords: a saved password opens {name}");
            Some(password)
        }
        Found::NoneOpens(n) => {
            crate::log_info!("archive passwords: none of the {n} saved opens {name}");
            given
        }
        Found::CannotTell => {
            crate::log_info!(
                "archive passwords: {name} cannot tell a wrong password before it is unpacked: not tried"
            );
            given
        }
        Found::NotAsked => given,
    }
}

// ─── Routes ──────────────────────────────────────────────────────────────────

/// GET /api/archive-passwords — the saved archive passwords, never one of them itself:
/// `{count, max, kept, passwords: [{id, length, ends_with?, added_at_ms}]}`. `length` is in
/// characters; `ends_with` is the last one, from six characters on. `kept`: false when they are
/// not written down and end with the engine (it has no key to seal them with).
async fn list_handler(State(saved): State<Saved>) -> Json<Value> {
    Json(saved.view())
}

#[derive(Deserialize)]
struct AddBody {
    password: String,
    /// The archive the password was typed for (its first part, on the engine's computer).
    #[serde(default)]
    archive_path: Option<String>,
}

/// Runs `work` off the reactor, and answers with the list as it is then plus what `work` gave.
async fn answer(
    saved: Saved,
    work: impl FnOnce(&Saved) -> Result<Value, Refusal> + Send + 'static,
) -> Response {
    let done = tokio::task::spawn_blocking(move || {
        let extra = work(&saved)?;
        let mut view = saved.view();
        if let (Some(view), Some(extra)) = (view.as_object_mut(), extra.as_object()) {
            view.extend(extra.clone());
        }
        Ok::<Value, Refusal>(view)
    })
    .await;
    match done {
        Ok(Ok(view)) => Json(view).into_response(),
        Ok(Err(refusal)) => refusal.answer(),
        Err(e) => fail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("archive passwords task: {e}"),
        ),
    }
}

/// POST /api/archive-passwords {password, archive_path?} — saves a password (at most 256 bytes;
/// 50 are kept). Answers the list as `GET` does, with `id` and `added` (false: it was saved
/// already). With `archive_path`, the RAR it was typed for: a password that archive says for
/// certain is not its own is refused (422 `rar_password_wrong`) and not saved; an archive that
/// cannot check a password leaves it as typed. 409 `archive_passwords_full` at the limit.
async fn add_handler(State(saved): State<Saved>, Json(body): Json<AddBody>) -> Response {
    answer(saved, move |saved| {
        let archives: Vec<String> = body
            .archive_path
            .into_iter()
            .filter(|a| !a.trim().is_empty())
            .collect();
        let (id, added) = saved.remember(&body.password, &archives)?;
        Ok(json!({ "id": id, "added": added }))
    })
    .await
}

/// DELETE /api/archive-passwords/{id} — takes one out. Answers the list, with `removed: true`;
/// 404 `no_such_password` when there is none of that id.
async fn remove_handler(State(saved): State<Saved>, Path(id): Path<String>) -> Response {
    let known = saved.entries().iter().any(|e| e.id == id);
    if !known {
        return fail(
            StatusCode::NOT_FOUND,
            "no_such_password",
            "no saved password of that id",
        );
    }
    answer(saved, move |saved| {
        Ok(json!({ "removed": saved.remove(&id)? }))
    })
    .await
}

/// DELETE /api/archive-passwords — takes all of them out. Answers the (empty) list, with
/// `removed`: how many there were.
async fn clear_handler(State(saved): State<Saved>) -> Response {
    answer(saved, |saved| Ok(json!({ "removed": saved.clear()? }))).await
}

pub fn router(saved: Saved) -> Router {
    Router::new()
        .route(
            "/api/archive-passwords",
            get(list_handler).post(add_handler).delete(clear_handler),
        )
        .route("/api/archive-passwords/{id}", delete(remove_handler))
        .with_state(saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::{header, Method, Request};
    use tower::ServiceExt;

    fn scratch(name: &str) -> PathBuf {
        let id = uuid::Uuid::new_v4().simple();
        let dir = crate::test_tmp::temp_path(format!("ps5u-arcpw-{name}-{id}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn send(app: &Router, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let answer = app.clone().oneshot(request).await.unwrap();
        let status = answer.status();
        let bytes = to_bytes(answer.into_body(), 1 << 20).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// RAR's own password-protected archives (see `ps5upload_core::rar_password`'s tests).
    pub(crate) fn fixture(name: &str) -> PathBuf {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../payload/extractor/tests/fixtures")
            .join(name);
        assert!(path.is_file(), "the fixture {} is gone", path.display());
        path
    }

    pub(crate) const PW5: &str = "pässwörd RAR5";

    pub(crate) fn helper_built() -> bool {
        let built = ps5upload_core::rar_helper::helper_path().is_file();
        if !built {
            eprintln!("skipped: the ps5upload-unrar helper is not built");
        }
        built
    }

    const SECRET: &str = "hunter2-Correct-Horse";

    /// The whole life of a saved password through the API: no answer ever has it, the file has
    /// it sealed, and the next engine reads it back.
    #[tokio::test]
    async fn a_saved_password_is_never_given_out_and_never_written_in_plain_text() {
        let dir = scratch("life");
        let file = dir.join(FILE);
        let saved = Saved::new(Some(file.clone()));
        let app = router(saved.clone());
        let path = "/api/archive-passwords";
        let (status, empty) = send(&app, Method::GET, path, json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            empty,
            json!({ "count": 0, "max": 50, "kept": true, "passwords": [] })
        );
        let (status, added) = send(&app, Method::POST, path, json!({ "password": SECRET })).await;
        assert_eq!(status, StatusCode::OK, "{added}");
        assert_eq!(added["added"], true);
        assert_eq!(added["count"], 1);
        let one = &added["passwords"][0];
        assert_eq!(one["length"], 21);
        assert_eq!(one["ends_with"], "e");
        assert_eq!(one["id"], added["id"]);
        // A short one shows nothing of itself; the same one twice is kept once.
        let (_, short) = send(&app, Method::POST, path, json!({ "password": "abc12" })).await;
        assert_eq!(short["passwords"][1]["length"], 5);
        assert!(short["passwords"][1].get("ends_with").is_none(), "{short}");
        let (_, again) = send(&app, Method::POST, path, json!({ "password": SECRET })).await;
        assert_eq!(
            (&again["added"], &again["count"]),
            (&json!(false), &json!(2))
        );
        assert_eq!(again["id"], added["id"]);
        for answer in [&added, &short, &again] {
            let text = answer.to_string();
            assert!(!text.contains(SECRET) && !text.contains("abc12"), "{text}");
        }
        let on_disk = std::fs::read_to_string(&file).unwrap();
        assert!(
            !on_disk.contains(SECRET) && !on_disk.contains("abc12"),
            "{on_disk}"
        );
        assert!(!on_disk.contains("hunter2"), "{on_disk}");
        // The next engine has them: the same ids, the same order.
        let next = Saved::new(Some(file.clone()));
        assert_eq!(next.view()["passwords"], again["passwords"]);
        assert_eq!(next.entries()[0].password, SECRET);
        // One out, then all.
        let one = format!("{path}/{}", added["id"].as_str().unwrap());
        let (status, left) = send(&app, Method::DELETE, &one, json!({})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            (&left["removed"], &left["count"]),
            (&json!(true), &json!(1))
        );
        let (status, gone) = send(&app, Method::DELETE, &one, json!({})).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(gone["code"], "no_such_password");
        let (_, none) = send(&app, Method::DELETE, path, json!({})).await;
        assert_eq!((&none["removed"], &none["count"]), (&json!(1), &json!(0)));
        assert_eq!(Saved::new(Some(file)).count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_list_has_a_limit_and_a_password_has_one() {
        let saved = Saved::new(None);
        let app = router(saved.clone());
        let path = "/api/archive-passwords";
        // In memory only: said so.
        let (_, view) = send(&app, Method::GET, path, json!({})).await;
        assert_eq!(view["kept"], false);
        for bad in [String::new(), "x".repeat(MAX_BYTES + 1), "a\0b".to_string()] {
            let (status, no) = send(&app, Method::POST, path, json!({ "password": bad })).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{no}");
            assert_eq!(no["code"], "bad_request");
        }
        // 256 bytes are fine, in any script.
        let (status, _) = send(
            &app,
            Method::POST,
            path,
            json!({ "password": "x".repeat(MAX_BYTES) }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        for n in 1..MAX_SAVED {
            let (status, _) = send(
                &app,
                Method::POST,
                path,
                json!({ "password": format!("pw-{n}") }),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{n}");
        }
        let (status, full) =
            send(&app, Method::POST, path, json!({ "password": "one more" })).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(full["code"], "archive_passwords_full");
        assert_eq!(saved.count(), MAX_SAVED);
        // One that is there already is no new one.
        let (status, known) = send(&app, Method::POST, path, json!({ "password": "pw-7" })).await;
        assert_eq!((status, &known["added"]), (StatusCode::OK, &json!(false)));
    }

    /// A bug report says how many there are, and nothing of any of them.
    #[test]
    fn a_bug_report_counts_them_and_has_none_of_them() {
        let saved = Saved::new(None);
        saved.add(SECRET).unwrap();
        saved.report_in_diagnostics();
        let said = diag_summary();
        assert!(
            said["count"].is_u64() && said["kept"].is_boolean(),
            "{said}"
        );
        assert_eq!(said.as_object().unwrap().len(), 2, "{said}");
        assert!(!said.to_string().contains(SECRET), "{said}");
    }

    /// Without the key nothing is written: the passwords last until the engine stops.
    #[test]
    fn without_a_key_nothing_is_written() {
        let dir = scratch("nokey");
        // A key file of the wrong size is not replaced, and not used.
        std::fs::write(dir.join("connections.key"), b"short").unwrap();
        let file = dir.join(FILE);
        let saved = Saved::new(Some(file.clone()));
        assert!(matches!(saved.add(SECRET), Ok((_, true))));
        assert_eq!(saved.count(), 1);
        assert_eq!(saved.view()["kept"], false);
        assert!(!file.exists());
        assert_eq!(
            std::fs::read(dir.join("connections.key")).unwrap(),
            b"short"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A password typed for an archive is saved only if the archive does not refuse it.
    #[tokio::test]
    async fn a_password_remembered_for_an_archive_is_checked_against_it() {
        if !helper_built() {
            return;
        }
        let saved = Saved::new(None);
        let app = router(saved.clone());
        let path = "/api/archive-passwords";
        let archive = fixture("pw-rar5-headers.rar");
        let typed = |password: &str| json!({ "password": password, "archive_path": archive });
        let (status, wrong) = send(&app, Method::POST, path, typed("not it")).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{wrong}");
        assert_eq!(wrong["code"], "rar_password_wrong");
        assert_eq!(saved.count(), 0);
        let (status, right) = send(&app, Method::POST, path, typed(PW5)).await;
        assert_eq!(status, StatusCode::OK, "{right}");
        assert_eq!(
            (&right["added"], &right["count"]),
            (&json!(true), &json!(1))
        );
        assert!(!right.to_string().contains(PW5));
        // An archive that is not locked, or is none, says nothing against it: saved as typed.
        let open = fixture("rar5.rar");
        let body = json!({ "password": "typed for nothing", "archive_path": open });
        let (status, kept) = send(&app, Method::POST, path, body).await;
        assert_eq!((status, &kept["count"]), (StatusCode::OK, &json!(2)));
    }

    /// The password of a locked RAR is found among the saved ones, and a route is given it.
    #[test]
    fn a_route_without_a_password_gets_the_saved_one_that_opens_the_archive() {
        if !helper_built() {
            return;
        }
        let saved = Saved::new(None);
        let locked = fixture("pw-rar5-data.rar");
        let locked = locked.to_str().unwrap();
        // Nothing saved: nothing is looked at.
        assert!(matches!(saved.find(locked, &[]), Found::NotAsked));
        assert_eq!(for_route(Some(&saved), locked, None), None);
        saved.add("not it").unwrap();
        assert!(matches!(saved.find(locked, &[]), Found::NoneOpens(1)));
        assert_eq!(for_route(Some(&saved), locked, None), None);
        saved.add(PW5).unwrap();
        assert!(matches!(saved.find(locked, &[]), Found::Opens(p) if p == PW5));
        assert_eq!(for_route(Some(&saved), locked, None).as_deref(), Some(PW5));
        // What the caller has is tried first, and a password that was given is not replaced.
        assert!(matches!(saved.find(locked, &["mine".into()]), Found::Opens(p) if p == PW5));
        assert_eq!(
            for_route(Some(&saved), locked, Some("typed".into())).as_deref(),
            Some("typed")
        );
        assert_eq!(for_route(None, locked, None), None);
        // Not locked, no RAR: not asked.
        let open = fixture("rar5.rar");
        assert!(matches!(
            saved.find(open.to_str().unwrap(), &[]),
            Found::NotAsked
        ));
        assert!(matches!(saved.find("/x/game.zip", &[]), Found::NotAsked));
    }
}
