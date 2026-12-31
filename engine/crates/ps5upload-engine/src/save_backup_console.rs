//! A copy of each automatic save backup on a drive in the PS5 itself: its M.2 (extended storage),
//! a USB drive, or its internal storage (`/data`). Resetting a PS5 wipes the internal drive, the
//! copies with it, and formatting an M.2 or USB drive wipes that one; the app says so where the
//! drive is chosen, so a copy on a computer or a network share stays the safer one.
//!
//! When a drive is chosen (`Settings::console_drive`, such as `/mnt/ext0`), each backup the engine
//! makes in the backup folder (automatic, Back up now, snapshot) is checked there (every entry
//! read against its CRC), then uploaded with the engine's ordinary file upload to
//! `<drive>/ps5upload/save-backups/<title_id>/<same file name>` on the console it came from (or,
//! arranged by user, `…/save-backups/<name>_<id>/Encrypted/<PS5|PS4>/<title_id>/…`, #886). The
//! copy is hashed on the console (BLAKE3) and compared with the local file; a copy that does not
//! match is deleted. No file is renamed on the console. Then the oldest copies past the local
//! `keep` are deleted, of that save and kind only (counted in both layouts), and only files named
//! the way this app names its backups.
//!
//! A drive that is not plugged in (or not mounted, or read-only) is skipped with a note in the
//! status: the backup in the folder is made either way, and never fails because of the copy.
//!
//! The game's backups list shows the copies on the drive, and restoring one downloads it to a
//! temporary folder and puts it back as a local backup is put back (`save_backup::restore_file`),
//! which keeps the save that is there now first.

use std::path::{Path, PathBuf};

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::save_archive::{backup_tag, cleanup_temp_dir, make_temp_dir};
use ps5upload_core::volumes::Volume;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::save_backup::{self as local, enc, json_error, parse_backup_name, plain, BackupFile};
use crate::save_layout::{self as layout, Arrange, Kind, Layout, Owner};

/// The folder on the drive the copies go in, by title.
pub const FOLDER: &str = "ps5upload/save-backups";

/// What the copying needs from a console. `Live` asks the engine's own routes over loopback, the
/// way the backups themselves are made; the tests use a fake one.
pub(crate) trait Drive {
    /// The console's mounted volumes.
    fn volumes(&self) -> Result<Vec<Volume>, String>;
    /// The entries of the folder `dir`: `(name, is_dir, size)`.
    fn list(&self, dir: &str) -> Result<Vec<(String, bool, u64)>, String>;
    /// Makes `dir` and any missing parents.
    fn mkdir(&self, dir: &str) -> Result<(), String>;
    /// Uploads the local file `src` to the console file `dest`.
    fn upload(&self, src: &Path, dest: &str) -> Result<(), String>;
    /// The BLAKE3 of the console file `path` (hex).
    fn hash(&self, path: &str) -> Result<String, String>;
    /// Deletes the console file `path`.
    fn delete(&self, path: &str) -> Result<(), String>;
    /// Copies the console file `src` into the local folder `dest_dir` (same name).
    fn download(&self, src: &str, dest_dir: &Path) -> Result<(), String>;
    /// What the small console file `path` holds (its first [`SMALL_FILE`] bytes).
    fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        let name = path.rsplit('/').next().unwrap_or_default();
        let dir = make_temp_dir("read")?;
        let got = self.download(path, &dir).and_then(|()| {
            std::fs::read(dir.join(name)).map_err(|e| format!("{}: {e}", dir.display()))
        });
        let _ = cleanup_temp_dir(&dir.to_string_lossy());
        got
    }
}

/// Most bytes read of a small file on the console (a backup's `.about.json` is a few hundred).
pub const SMALL_FILE: u64 = 64 * 1024;

/// The console at `host`, through the engine's own routes.
pub(crate) struct Live<'a>(pub &'a str);

impl Drive for Live<'_> {
    fn volumes(&self) -> Result<Vec<Volume>, String> {
        let v = local::get(&format!("/api/ps5/volumes?addr={}", enc(self.0)))?;
        serde_json::from_value(v.get("volumes").cloned().unwrap_or(Value::Array(vec![])))
            .map_err(|e| format!("volumes: {e}"))
    }

    fn list(&self, dir: &str) -> Result<Vec<(String, bool, u64)>, String> {
        Ok(local::folder_entries(self.0, dir)?
            .into_iter()
            .filter_map(|e| {
                let name = e.get("name")?.as_str()?.to_string();
                let is_dir = e.get("kind").and_then(Value::as_str) == Some("dir");
                let size = e.get("size").and_then(Value::as_u64).unwrap_or(0);
                Some((name, is_dir, size))
            })
            .collect())
    }

    fn mkdir(&self, dir: &str) -> Result<(), String> {
        local::post("/api/ps5/fs/mkdir", json!({ "addr": self.0, "path": dir })).map(|_| ())
    }

    fn upload(&self, src: &Path, dest: &str) -> Result<(), String> {
        let start = local::post(
            "/api/transfer/file",
            json!({ "addr": self.0, "src": src.to_string_lossy(), "dest": dest }),
        )?;
        let job = start
            .get("job_id")
            .and_then(Value::as_str)
            .ok_or("upload did not start")?;
        local::wait_job(job)
    }

    fn hash(&self, path: &str) -> Result<String, String> {
        let v = local::post(
            "/api/ps5/fs/hash",
            json!({ "addr": self.0, "path": path, "algo": "blake3" }),
        )?;
        v.get("hash")
            .and_then(Value::as_str)
            .map(|h| h.to_ascii_lowercase())
            .ok_or_else(|| "the console did not hash the copy".to_string())
    }

    fn delete(&self, path: &str) -> Result<(), String> {
        local::post(
            "/api/ps5/fs/delete",
            json!({ "addr": self.0, "path": path }),
        )
        .map(|_| ())
    }

    fn download(&self, src: &str, dest_dir: &Path) -> Result<(), String> {
        local::download(self.0, src, dest_dir, "file")
    }

    fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        // One read through the helper, no transfer to set up for a few hundred bytes.
        ps5upload_core::fs_ops::fs_read(self.0, path, 0, SMALL_FILE).map_err(|e| format!("{e:#}"))
    }
}

/// Where a copy to the PS5 drive is, for a Back up now that waits on it (#1039).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CopyStep {
    /// The backup is being sent to the drive.
    Copying,
    /// The copy on the drive is being read back and compared.
    Checking,
}

impl CopyStep {
    pub fn as_str(self) -> &'static str {
        match self {
            CopyStep::Copying => "copying",
            CopyStep::Checking => "checking",
        }
    }
}

/// `inner`, telling `note` when a copy starts going to the drive and when it is checked there.
pub(crate) struct Noting<'a> {
    pub inner: &'a dyn Drive,
    pub note: &'a dyn Fn(CopyStep),
}

impl Drive for Noting<'_> {
    fn volumes(&self) -> Result<Vec<Volume>, String> {
        self.inner.volumes()
    }
    fn list(&self, dir: &str) -> Result<Vec<(String, bool, u64)>, String> {
        self.inner.list(dir)
    }
    fn mkdir(&self, dir: &str) -> Result<(), String> {
        self.inner.mkdir(dir)
    }
    fn upload(&self, src: &Path, dest: &str) -> Result<(), String> {
        (self.note)(CopyStep::Copying);
        self.inner.upload(src, dest)
    }
    fn hash(&self, path: &str) -> Result<String, String> {
        (self.note)(CopyStep::Checking);
        self.inner.hash(path)
    }
    fn delete(&self, path: &str) -> Result<(), String> {
        self.inner.delete(path)
    }
    fn download(&self, src: &str, dest_dir: &Path) -> Result<(), String> {
        self.inner.download(src, dest_dir)
    }
    fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        self.inner.read(path)
    }
}

/// The internal storage, as a drive the copies may go to.
pub const INTERNAL: &str = "/data";

/// The PS5's M.2 drive (measured on a real PS5, firmware 13.60: `/mnt/ext1` is the M.2 slot,
/// `/mnt/ext0` USB extended storage, `/mnt/usb<N>` plain USB drives).
pub const M2: &str = "/mnt/ext1";

/// Whether `path` is the M.2 drive or on it. A reset of the PS5 can take what is on it with the
/// internal storage (Sony's own advice is to take an M.2 out first to keep it), so a backup that
/// is only there is not one that outlives a reset.
pub fn on_m2(path: &str) -> bool {
    path == M2
        || path
            .strip_prefix(M2)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// The drive the console path `path` is on (`/mnt/usb0/savedata` → `/mnt/usb0`); None for a path
/// that is on no drive under `/mnt`.
pub fn drive_of(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("/mnt/")?;
    let name = rest.split('/').next().filter(|n| !n.is_empty())?;
    Some(&path[.."/mnt/".len() + name.len()])
}

/// A drive path the copies may go to: the internal storage (`/data`), or a top-level M.2
/// (`/mnt/ext<N>`) or USB (`/mnt/usb<N>`) mount. Never a disk image or anything under another
/// folder.
pub fn drive_path_ok(drive: &str) -> bool {
    if drive == INTERNAL {
        return true;
    }
    let Some(rest) = drive
        .strip_prefix("/mnt/ext")
        .or_else(|| drive.strip_prefix("/mnt/usb"))
    else {
        return false;
    };
    !rest.is_empty() && rest.len() <= 2 && rest.bytes().all(|b| b.is_ascii_digit())
}

/// `internal`, `ext` (M.2 / extended storage) or `usb`, for a drive path that `drive_path_ok`
/// takes.
pub fn drive_kind(drive: &str) -> &'static str {
    if drive == INTERNAL {
        "internal"
    } else if drive.starts_with("/mnt/usb") {
        "usb"
    } else {
        "ext"
    }
}

/// Whether `v` is a drive the copies can go to now: the internal storage, or an M.2 or USB
/// mount, really there, writable, and not a disk image.
pub fn eligible(v: &Volume) -> bool {
    drive_path_ok(&v.path)
        && !v.is_placeholder
        && v.writable
        && (v.path == INTERNAL || !v.is_internal_user_storage())
        && !v.is_attached_image()
}

/// The folder of `title_id`'s copies on `drive`.
pub fn title_folder(drive: &str, title_id: &str) -> Result<String, String> {
    if !drive_path_ok(drive) {
        return Err(format!("{drive} is not a PS5 drive (internal, M.2 or USB)"));
    }
    if !plain(title_id) {
        return Err("unexpected title id".into());
    }
    Ok(format!("{drive}/{FOLDER}/{title_id}"))
}

/// Where the copy of the backup `file` of `title_id` goes on `drive`: the same file name.
pub fn copy_path(drive: &str, title_id: &str, file: &str) -> Result<String, String> {
    if !ours(title_id, file) {
        return Err("unexpected backup name".into());
    }
    Ok(format!("{}/{file}", title_folder(drive, title_id)?))
}

/// Whether `name` is a backup of `title_id` named the way this app names them:
/// `<title>_user<8 hex>_<YYYY-MM-DD_HHMMSS>[_<tag>].zip`. Anything else in the folder (a file the
/// person put there, a copy cut short) is never listed, restored or deleted.
pub fn ours(title_id: &str, name: &str) -> bool {
    layout::ours(title_id, name)
}

/// Where the copies go on `drive`: `<drive>/ps5upload/save-backups`.
pub fn root_of(drive: &str) -> Result<String, String> {
    if !drive_path_ok(drive) {
        return Err(format!("{drive} is not a PS5 drive (internal, M.2 or USB)"));
    }
    Ok(format!("{drive}/{FOLDER}"))
}

/// The copies' folder `root` on the console as `save_layout` sees it.
fn drive_list<'a>(
    c: &'a dyn Drive,
    root: &'a str,
) -> impl Fn(&str) -> Result<layout::Entries, String> + 'a {
    move |rel| c.list(&layout::join(root, rel))
}

/// The volume at `drive` on the console, when it is one the copies can go to; why not otherwise.
pub(crate) fn check_drive(c: &dyn Drive, drive: &str) -> Result<(), String> {
    if !drive_path_ok(drive) {
        return Err(format!("{drive} is not a PS5 drive (internal, M.2 or USB)"));
    }
    let vols = c.volumes()?;
    match vols.iter().find(|v| v.path == drive) {
        None => Err(format!("{drive} is not plugged in or not mounted")),
        Some(v) if v.is_placeholder => Err(format!("{drive} is not plugged in or not mounted")),
        Some(v) if !v.writable => Err(format!("{drive} is read-only")),
        Some(v) if !eligible(v) => Err(format!("{drive} can't hold the copies")),
        Some(_) => Ok(()),
    }
}

/// What copying one backup to the console did.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// On the drive at this path, checked.
    Copied(String),
    /// Not copied, and not an error of the copy (the drive is not there).
    Skipped(String),
    /// The copy failed (and nothing of it was left).
    Failed(String),
}

/// Copies the backup `zip` (just made in the backup folder) of `owner`'s save to `drive` on the
/// console, arranged `how`, then prunes the copies there past `keep`. `kind`: `Decrypted` for the
/// openable copy of a backup. `drive_ok`: what
/// `check_drive` answered, asked once per console and pass.
#[allow(clippy::too_many_arguments)]
pub(crate) fn copy_one(
    c: &dyn Drive,
    drive: &str,
    drive_ok: &Result<(), String>,
    owner: &Owner,
    how: Layout,
    kind: Kind,
    zip: &Path,
    keep: u32,
) -> Outcome {
    if let Err(why) = drive_ok {
        return Outcome::Skipped(why.clone());
    }
    let title_id = owner.title_id.as_str();
    let Some(file) = zip.file_name().and_then(|f| f.to_str()) else {
        return Outcome::Failed("unexpected backup name".into());
    };
    let Some((user, _)) = parse_backup_name(title_id, file) else {
        return Outcome::Failed(format!("{file} is not a backup of {title_id}"));
    };
    if !ours(title_id, file) || !plain(title_id) {
        return Outcome::Failed("unexpected backup name".into());
    }
    let root = match root_of(drive) {
        Ok(r) => r,
        Err(e) => return Outcome::Failed(e),
    };
    let list = drive_list(c, &root);
    let folder = match layout::place(&list, how, kind, owner) {
        Ok(rel) => layout::join(&root, &rel),
        Err(e) => return Outcome::Failed(e),
    };
    let dest = format!("{folder}/{file}");
    // Only a backup that reads back whole here goes to the console.
    if let Err(e) = crate::save_backup_server::check_zip(zip) {
        return Outcome::Failed(format!("{file}: {e}"));
    }
    if let Err(e) = send_checked(c, zip, &folder, &dest) {
        return Outcome::Failed(format!("{file}: {e}"));
    }
    if kind == Kind::Encrypted {
        put_about(c, crate::save_about::text_of(zip), &dest);
    }
    // Older copies go only once the new one is there and checked, counted in both layouts.
    // Only this PS5's own: a drive moved between consoles holds the other's too.
    let files = match kind {
        Kind::Encrypted => layout::backup_files(&list, title_id),
        Kind::Decrypted => layout::decrypted_files(&list, title_id),
    };
    let (tag, console) = (backup_tag(file), owner.console.as_deref());
    for old in layout::to_prune_unread(&files, title_id, user, tag, keep, console, file) {
        let path = layout::join(&root, &old.rel());
        if path != dest {
            let _ = c.delete(&path);
            // Only one that is there: a delete of nothing is an error on the console.
            if let Some(about) = crate::save_about::file_of(&path)
                .filter(|a| files.iter().any(|f| layout::join(&root, &f.rel()) == *a))
            {
                let _ = c.delete(&about);
            }
        }
    }
    local::note_shared_left(&root, &files, title_id, user, tag, console);
    Outcome::Copied(dest)
}

/// Writes what the backup at `backup` on the console is (`text`, `save_about`) in a small file
/// beside it. One that can't be written is only logged.
pub(crate) fn put_about(c: &dyn Drive, text: Option<String>, backup: &str) {
    let (Some(text), Some(at)) = (text, crate::save_about::file_of(backup)) else {
        return;
    };
    let sent = make_temp_dir("about").and_then(|tmp| {
        let file = tmp.join("about.json");
        let r = std::fs::write(&file, text)
            .map_err(|e| e.to_string())
            .and_then(|()| c.upload(&file, &at));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
        r
    });
    if let Err(e) = sent {
        crate::log_warn!("save backup: {at} was not written: {e}");
    }
}

/// Sends the local file `zip` to `dest` in the console folder `folder` and compares it there; one
/// that does not match, or can't be checked, is deleted.
pub(crate) fn send_checked(
    c: &dyn Drive,
    zip: &Path,
    folder: &str,
    dest: &str,
) -> Result<(), String> {
    let want = blake3_file(zip)?;
    let sent = c
        .mkdir(folder)
        .and_then(|()| c.upload(zip, dest))
        .and_then(|()| match c.hash(dest) {
            Ok(got) if got == want => Ok(()),
            Ok(_) => Err("the copy on the PS5 does not match".to_string()),
            Err(e) => Err(format!("could not check the copy on the PS5: {e}")),
        });
    if sent.is_err() {
        let _ = c.delete(dest);
    }
    sent
}

/// Where `copy_one` puts the backup `file` of `owner`'s save on `drive`, arranged `how` (the run's
/// record names it before the copy is made).
pub(crate) fn copy_target(
    c: &dyn Drive,
    drive: &str,
    owner: &Owner,
    how: Layout,
    file: &str,
) -> Result<String, String> {
    if !ours(&owner.title_id, file) {
        return Err("unexpected backup name".into());
    }
    let root = root_of(drive)?;
    let rel = layout::place(&drive_list(c, &root), how, Kind::Encrypted, owner)?;
    Ok(format!("{}/{file}", layout::join(&root, &rel)))
}

/// What the last copies to a PS5 drive did, for the Saves screen and a bug report. Kept across
/// restarts with the network-share backups' status.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct CopyStatus {
    /// Unix ms of the last copy (or skip).
    pub at: u64,
    /// The drive, such as `/mnt/ext0`.
    pub drive: String,
    pub copied: u32,
    pub skipped: u32,
    pub failed: u32,
    /// Why the last one was skipped or failed; None when they all went.
    pub note: Option<String>,
}

/// The copies of one backup pass (or one Back up now): the drive checked once per console.
pub(crate) struct Copies {
    drive: String,
    keep: u32,
    arrange: Arrange,
    checked: std::collections::BTreeMap<String, Result<(), String>>,
    pub status: CopyStatus,
}

impl Copies {
    /// None when no drive is chosen. `arrange`: the layout of the place the backups are made
    /// for, which the copies follow.
    pub fn new(drive: &str, keep: u32, arrange: Arrange) -> Option<Self> {
        let drive = drive.trim();
        (!drive.is_empty()).then(|| Copies {
            drive: drive.to_string(),
            keep,
            arrange,
            checked: Default::default(),
            status: CopyStatus {
                drive: drive.to_string(),
                ..CopyStatus::default()
            },
        })
    }

    /// Why `host`'s drive can't take copies now (asked once per console and pass); None when it
    /// can. A save due only for its copy is not read off the console while the drive is away.
    pub fn unready(&mut self, c: &dyn Drive, host: &str) -> Option<String> {
        self.checked_for(c, host).err()
    }

    /// The drive, such as `/mnt/ext0`.
    pub fn drive(&self) -> &str {
        &self.drive
    }

    /// Versions of each save (or folder) kept on the drive.
    pub fn keep(&self) -> u32 {
        self.keep
    }

    /// Counts a copy made apart from `copy` (a console folder's, #899): `Ok` copied, `Err(None)`
    /// skipped, `Err(Some(why))` failed (`why` noted either way).
    pub fn count(&mut self, r: Result<(), (bool, String)>) {
        self.status.at = local::now_ms();
        match r {
            Ok(()) => self.status.copied += 1,
            Err((failed, why)) => {
                if failed {
                    self.status.failed += 1;
                } else {
                    self.status.skipped += 1;
                }
                self.status.note = Some(why);
            }
        }
    }

    fn checked_for(&mut self, c: &dyn Drive, host: &str) -> Result<(), String> {
        self.checked
            .entry(host.to_string())
            .or_insert_with(|| check_drive(c, &self.drive))
            .clone()
    }

    /// Notes a copy not tried because the drive is away (`ready` said no).
    pub fn note_skipped(&mut self, c: &dyn Drive, host: &str) {
        if let Err(why) = self.checked_for(c, host) {
            self.status.at = local::now_ms();
            self.status.skipped += 1;
            self.status.note = Some(why);
        }
    }

    /// Copies the backup `zip` of `owner`'s save, just made from `host`, to that console's
    /// drive. Never fails: what happened goes in `status` (and the log), and is answered.
    pub fn copy(&mut self, c: &dyn Drive, host: &str, owner: &Owner, zip: &Path) -> Outcome {
        let ok = self.checked_for(c, host);
        self.status.at = local::now_ms();
        let out = copy_one(
            c,
            &self.drive,
            &ok,
            owner,
            self.arrange.layout,
            Kind::Encrypted,
            zip,
            self.keep,
        );
        match &out {
            Outcome::Copied(_) => self.status.copied += 1,
            Outcome::Skipped(why) => {
                if self.status.skipped == 0 {
                    crate::log_info!("save backup: no copy on {host}: {why}");
                }
                self.status.skipped += 1;
                self.status.note = Some(why.clone());
            }
            Outcome::Failed(why) => {
                crate::log_warn!("save backup: copy on {host} {}: {why}", self.drive);
                self.status.failed += 1;
                self.status.note = Some(why.clone());
            }
        }
        out
    }
}

impl Copies {
    /// Copies the openable copy `zip` of a backup to the console's drive too. Not counted with the
    /// backups: one that does not get there is only said in the answer.
    pub fn copy_openable(
        &mut self,
        c: &dyn Drive,
        host: &str,
        owner: &Owner,
        zip: &Path,
    ) -> Result<(), String> {
        let ok = self.checked_for(c, host);
        let how = self.arrange.layout;
        match copy_one(
            c,
            &self.drive,
            &ok,
            owner,
            how,
            Kind::Decrypted,
            zip,
            self.keep,
        ) {
            Outcome::Copied(_) => Ok(()),
            Outcome::Skipped(why) | Outcome::Failed(why) => Err(why),
        }
    }
}

fn blake3_file(path: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut h = blake3::Hasher::new();
    std::io::copy(&mut f, &mut h).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(h.finalize().to_hex().to_string())
}

/// The copies of `title_id` on `drive` (by game and by user), newest first.
pub(crate) fn list_copies(
    c: &dyn Drive,
    drive: &str,
    title_id: &str,
) -> Result<Vec<BackupFile>, String> {
    title_folder(drive, title_id)?;
    let root = root_of(drive)?;
    // No folder yet (nothing copied, or the drive is away): no copies.
    let mut out: Vec<BackupFile> = layout::backup_files(&drive_list(c, &root), title_id)
        .into_iter()
        .filter(|f| ours(title_id, &f.name))
        .filter_map(|f| {
            let (user_id, stamp) = parse_backup_name(title_id, &f.name)?;
            Some(BackupFile {
                tag: backup_tag(&f.name).map(String::from),
                made_on: f.console().map(String::from),
                title_id: title_id.to_string(),
                user_id,
                stamp,
                size: f.size,
                file: f.name,
            })
        })
        .collect();
    out.sort_by(|a, b| b.stamp.cmp(&a.stamp));
    Ok(out)
}

/// Copies the copy `file` of `title_id` off `drive` into the local file `dest`, and checks it
/// reads back whole.
pub(crate) fn fetch(
    c: &dyn Drive,
    drive: &str,
    title_id: &str,
    file: &str,
    dest: &Path,
) -> Result<(), String> {
    let by_game = copy_path(drive, title_id, file)?;
    let root = root_of(drive)?;
    let src = layout::find(&drive_list(c, &root), title_id, file)
        .map(|f| layout::join(&root, &f.rel()))
        .unwrap_or(by_game);
    let dir = dest.parent().ok_or("no folder to download into")?;
    c.download(&src, dir)?;
    let got = dir.join(file);
    if got != dest {
        std::fs::rename(&got, dest).map_err(|e| format!("{}: {e}", got.display()))?;
    }
    crate::save_backup_server::check_zip(dest).map(|_| ())
}

/// The drives the settings name: the automatic backups' and the network-share backups' (#885),
/// once each.
pub(crate) fn chosen_drives() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for d in [
        local::settings().console_drive,
        crate::save_backup_server::settings().console_drive,
    ] {
        let d = d.trim().to_string();
        if !d.is_empty() && !out.contains(&d) {
            out.push(d);
        }
    }
    out
}

/// The copies of `title_id` on every drive of `drives`, newest first; a name on two drives is
/// listed once, from the first.
pub(crate) fn list_copies_on(c: &dyn Drive, drives: &[String], title_id: &str) -> Vec<BackupFile> {
    let mut out: Vec<BackupFile> = Vec::new();
    for d in drives {
        for b in list_copies(c, d, title_id).unwrap_or_default() {
            if !out.iter().any(|o| o.file == b.file) {
                out.push(b);
            }
        }
    }
    out.sort_by(|a, b| b.stamp.cmp(&a.stamp));
    out
}

/// The first of `drives` holding the copy `file` of `title_id`, or Err saying none does.
pub(crate) fn drive_holding(
    c: &dyn Drive,
    drives: &[String],
    title_id: &str,
    file: &str,
) -> Result<String, String> {
    if drives.is_empty() {
        return Err("no PS5 drive is chosen for save backup copies".into());
    }
    drives
        .iter()
        .find(|d| {
            list_copies(c, d, title_id)
                .map(|l| l.iter().any(|b| b.file == file))
                .unwrap_or(false)
        })
        .cloned()
        .ok_or_else(|| format!("no copy {file} on {}", drives.join(" or ")))
}

/// Copies the backup file `file` of `title_id` off the chosen drive on `host` into the local
/// file `dest` (restoring one to another user, `save_copy`).
pub(crate) fn fetch_to(host: &str, title_id: &str, file: &str, dest: &Path) -> Result<(), String> {
    let c = Live(host);
    let drive = drive_holding(&c, &chosen_drives(), title_id, file)?;
    fetch(&c, &drive, title_id, file, dest)
}

/// Copies the openable copy (`save_openable`) of the backup `file` off the chosen drive on `host`
/// into the local file `dest`; None when there is none, Err when there is one that does not come
/// over whole (or the drive the backup itself just came from can't be looked at any more).
pub(crate) fn fetch_openable(
    host: &str,
    title_id: &str,
    file: &str,
    dest: &Path,
) -> Result<Option<PathBuf>, String> {
    let c = Live(host);
    let drive = drive_holding(&c, &chosen_drives(), title_id, file)?;
    let root = root_of(&drive)?;
    let Some(found) = layout::openable_of(&drive_list(&c, &root), title_id, file) else {
        return Ok(None);
    };
    bring(&c, &layout::join(&root, &found.rel()), dest)
        .map(Some)
        .inspect_err(|e| {
            crate::log_warn!("save backup: the openable copy of {file} was not fetched: {e}")
        })
}

/// Copies the console file `from` into the local file `dest`, and checks it reads back whole.
pub(crate) fn bring(c: &dyn Drive, from: &str, dest: &Path) -> Result<PathBuf, String> {
    let name = from.rsplit('/').next().unwrap_or_default();
    let dir = make_temp_dir("openable")?;
    let got = c
        .download(from, &dir)
        .and_then(|()| crate::save_backup_server::check_zip(&dir.join(name)))
        .and_then(|_| std::fs::copy(dir.join(name), dest).map_err(|e| e.to_string()));
    let _ = cleanup_temp_dir(&dir.to_string_lossy());
    got.map(|_| dest.to_path_buf())
}

/// Puts the copy `file` of `title_id` on the chosen drive back into the save folder `save_path`
/// on `host`, the way a backup in the backup folder is put back (the save there now kept first).
fn restore(
    host: &str,
    title_id: &str,
    file: &str,
    save_path: &str,
    user_id: u32,
) -> Result<(), String> {
    let drive = drive_holding(&Live(host), &chosen_drives(), title_id, file)?;
    let tmp = make_temp_dir(title_id)?;
    let tmp_s = tmp.to_string_lossy().into_owned();
    let result = (|| {
        let zip: PathBuf = tmp.join(file);
        fetch(&Live(host), &drive, title_id, file, &zip)?;
        let get = || fetch_openable(host, title_id, file, &tmp.join("openable.zip"));
        local::restore_file(
            host,
            title_id,
            &zip,
            save_path,
            user_id,
            None,
            None,
            Some(&get),
        )
    })();
    let _ = cleanup_temp_dir(&tmp_s);
    if result.is_ok() {
        crate::log_info!("save backup: {file} restored from {drive} on {host} ({save_path})");
        local::mark_restored(host, save_path);
    }
    result
}

// ── HTTP ────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
pub struct AddrQuery {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
}

/// One drive the copies can go to.
#[derive(Debug, Serialize)]
pub struct DriveChoice {
    /// The mount, such as `/mnt/ext0`.
    pub path: String,
    /// `internal` (`/data`), `ext` (M.2 / extended storage) or `usb`.
    pub kind: &'static str,
    pub total_bytes: u64,
    pub free_bytes: u64,
}

/// `GET /api/save-backup/console/drives?addr=` — `{drives: [{path, kind, total_bytes,
/// free_bytes}]}`, the console's drives a copy of each save backup can go to: its internal
/// storage (`/data`), M.2 and USB drives.
pub async fn get_drives(Query(q): Query<AddrQuery>) -> Response {
    let host = q.addr.trim().to_string();
    match tokio::task::spawn_blocking(move || Live(&host).volumes()).await {
        Ok(Ok(vols)) => {
            let drives: Vec<DriveChoice> = vols
                .iter()
                .filter(|v| eligible(v))
                .map(|v| DriveChoice {
                    path: v.path.clone(),
                    kind: drive_kind(&v.path),
                    total_bytes: v.total_bytes,
                    free_bytes: v.free_bytes,
                })
                .collect();
            Json(json!({ "drives": drives })).into_response()
        }
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
}

/// `GET /api/save-backup/console/list?addr=&title_id=` — `{drive, kind, backups}`: that game's
/// backup copies on the chosen PS5 drives of that console (the automatic backups' and the
/// network-share backups'), newest first (none when no drive is chosen, or they hold none).
/// `drive` and `kind` name the first chosen drive.
pub async fn get_list(Query(q): Query<ListQuery>) -> Response {
    let drives = chosen_drives();
    let title = q.title_id.trim().to_ascii_uppercase();
    if !plain(&title) {
        return json_error(StatusCode::BAD_REQUEST, "unexpected title id");
    }
    let Some(drive) = drives.first().cloned() else {
        return Json(json!({ "drive": "", "kind": "", "backups": [] })).into_response();
    };
    let host = q.addr.trim().to_string();
    match tokio::task::spawn_blocking(move || list_copies_on(&Live(&host), &drives, &title)).await {
        Ok(list) => Json(json!({
            "drive": drive,
            "kind": drive_kind(&drive),
            "backups": crate::save_moments::tell(list),
        }))
        .into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// `POST /api/save-backup/console/restore` `{addr, title_id, file, save_path, user_id}` — puts a
/// backup copy on a chosen PS5 drive back, with the refusals and the backup first of `restore`.
pub async fn post_restore(Json(b): Json<local::RestoreBody>) -> Response {
    let r = tokio::task::spawn_blocking(move || {
        restore(
            b.addr.trim(),
            &b.title_id.trim().to_ascii_uppercase(),
            b.file.trim(),
            b.save_path.trim(),
            b.user_id,
        )
    })
    .await;
    match r {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(e)) => json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    /// A console with drives and files in memory.
    #[derive(Default)]
    pub(crate) struct Fake {
        pub(crate) vols: Vec<Volume>,
        pub(crate) files: RefCell<BTreeMap<String, Vec<u8>>>,
        pub(crate) deleted: RefCell<Vec<String>>,
        pub(crate) uploads: RefCell<u32>,
        /// The console garbles what it is sent.
        pub(crate) corrupt: bool,
        /// The console can't hash.
        pub(crate) no_hash: bool,
    }

    /// What listing a folder that is not there answers.
    pub(crate) const NO_SUCH_FOLDER: &str = "fs_list_dir_opendir_errno_2";

    pub(crate) fn vol(path: &str, from: &str) -> Volume {
        serde_json::from_value(json!({
            "path": path, "mount_from": from, "fs_type": "ufs",
            "total_bytes": 1u64 << 40, "free_bytes": 1u64 << 39, "writable": true,
        }))
        .unwrap()
    }

    pub(crate) fn with_m2() -> Fake {
        Fake {
            vols: vec![
                vol("/data", "/dev/ssd0.user"),
                vol("/user", "/dev/ssd0.user"),
                vol("/mnt/ext0", "/dev/nvme1"),
            ],
            ..Fake::default()
        }
    }

    impl Drive for Fake {
        fn volumes(&self) -> Result<Vec<Volume>, String> {
            Ok(self.vols.clone())
        }
        fn list(&self, dir: &str) -> Result<Vec<(String, bool, u64)>, String> {
            let prefix = format!("{dir}/");
            let files = self.files.borrow();
            let mut out: BTreeMap<String, (bool, u64)> = BTreeMap::new();
            for (p, b) in files.iter() {
                let Some(rest) = p.strip_prefix(&prefix) else {
                    continue;
                };
                match rest.split_once('/') {
                    Some((d, _)) => {
                        out.insert(d.to_string(), (true, 0));
                    }
                    None => {
                        out.insert(rest.to_string(), (false, b.len() as u64));
                    }
                }
            }
            if out.is_empty() {
                // As the helper says it of a folder that is not there.
                return Err(NO_SUCH_FOLDER.into());
            }
            Ok(out.into_iter().map(|(n, (d, s))| (n, d, s)).collect())
        }
        fn mkdir(&self, _dir: &str) -> Result<(), String> {
            Ok(())
        }
        fn upload(&self, src: &Path, dest: &str) -> Result<(), String> {
            *self.uploads.borrow_mut() += 1;
            let mut b = std::fs::read(src).map_err(|e| e.to_string())?;
            if self.corrupt {
                b[0] ^= 0xff;
            }
            self.files.borrow_mut().insert(dest.to_string(), b);
            Ok(())
        }
        fn hash(&self, path: &str) -> Result<String, String> {
            if self.no_hash {
                return Err("unknown frame".into());
            }
            let files = self.files.borrow();
            let b = files.get(path).ok_or("no such file")?;
            Ok(blake3::hash(b).to_hex().to_string())
        }
        fn delete(&self, path: &str) -> Result<(), String> {
            self.deleted.borrow_mut().push(path.to_string());
            self.files.borrow_mut().remove(path);
            Ok(())
        }
        fn download(&self, src: &str, dest_dir: &Path) -> Result<(), String> {
            let files = self.files.borrow();
            let b = files.get(src).ok_or("no such file")?;
            let name = src.rsplit('/').next().unwrap();
            std::fs::write(dest_dir.join(name), b).map_err(|e| e.to_string())
        }
    }

    /// A real backup zip named `name` in a fresh temp folder.
    fn backup_zip(name: &str) -> (PathBuf, PathBuf) {
        let tmp = make_temp_dir("console-copy-test").unwrap();
        let src = tmp.join("src").join("PPSA01234");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("sdimg_SAVE"), b"save bytes").unwrap();
        let zip = tmp.join(name);
        ps5upload_core::save_archive::zip_folder_noted(&tmp.join("src"), "PPSA01234", &zip, "")
            .unwrap();
        (tmp, zip)
    }

    const T: &str = "PPSA01234";

    /// User 1's PS5 save of `T`, named Alex.
    fn alex() -> Owner {
        Owner {
            title_id: T.into(),
            user: 1,
            platform: Some(layout::Platform::Ps5),
            name: Some("Alex".into()),
            game: None,
            console: None,
        }
    }

    #[test]
    fn copies_go_under_the_drive_by_title_with_the_same_name() {
        assert_eq!(
            copy_path(
                "/mnt/ext0",
                T,
                "PPSA01234_user1a2b3c4d_2026-11-17_101500.zip"
            )
            .unwrap(),
            "/mnt/ext0/ps5upload/save-backups/PPSA01234/PPSA01234_user1a2b3c4d_2026-11-17_101500.zip"
        );
        assert_eq!(
            title_folder("/mnt/usb1", T).unwrap(),
            "/mnt/usb1/ps5upload/save-backups/PPSA01234"
        );
        // The internal storage, as /data.
        assert_eq!(
            title_folder("/data", T).unwrap(),
            "/data/ps5upload/save-backups/PPSA01234"
        );
        // Never another name of the internal storage, a folder below a drive, or a name of
        // another shape.
        for bad in [
            "/data/x",
            "/user",
            "/mnt/ext",
            "/mnt/ext0/x",
            "/mnt/sandbox",
            "",
            "/mnt/usbX",
        ] {
            assert!(title_folder(bad, T).is_err(), "{bad}");
        }
        assert!(copy_path("/mnt/ext0", T, "../evil.zip").is_err());
        assert!(copy_path("/mnt/ext0", T, "PPSA01234_user1a2b3c4d_notes.zip").is_err());
        assert!(title_folder("/mnt/ext0", "../x").is_err());
    }

    #[test]
    fn only_our_names_are_ours() {
        assert!(ours(T, "PPSA01234_user1a2b3c4d_2026-11-17_101500.zip"));
        assert!(ours(T, "PPSA01234_user1a2b3c4d_2026-11-17_101500_snap.zip"));
        assert!(!ours(
            T,
            "PPSA01234_user1a2b3c4d_2026-11-17_101500.zip.part"
        ));
        assert!(!ours(T, "PPSA01234_user1a2b3c4d_mine.zip"));
        assert!(!ours(T, "PPSA01234_user1a2b3c4d_2026-11-17_101500_Old.zip"));
        assert!(!ours(T, "PPSA09999_user1a2b3c4d_2026-11-17_101500.zip"));
        assert!(!ours(T, "notes.txt"));
    }

    #[test]
    fn pruning_keeps_the_newest_of_this_save_and_kind_and_touches_nothing_else() {
        let names: Vec<String> = [
            "PPSA01234_user00000001_2026-11-01_000000.zip",
            "PPSA01234_user00000001_2026-11-02_000000.zip",
            "PPSA01234_user00000001_2026-11-03_000000.zip",
            "PPSA01234_user00000001_2026-11-01_000000_snap.zip",
            "PPSA01234_user00000002_2026-10-01_000000.zip",
            "PPSA01234_user00000001_keep-me.zip",
            "PPSA01234_user00000001_2026-10-01_000000.zip.part",
            "my notes.txt",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let files: Vec<layout::Found> = names
            .iter()
            .map(|n| layout::Found {
                dir: T.into(),
                name: n.clone(),
                size: 1,
            })
            .collect();
        for n in &names {
            local::note_made("one-ps5", n);
        }
        let to_prune = |user, tag, keep| -> Vec<String> {
            layout::to_prune_unread(&files, T, user, tag, keep, None, &names[2])
                .into_iter()
                .map(|f| f.name)
                .collect()
        };
        assert_eq!(
            to_prune(1, None, 2),
            vec!["PPSA01234_user00000001_2026-11-01_000000.zip".to_string()]
        );
        assert!(to_prune(1, Some("snap"), 1).is_empty());
        assert!(to_prune(2, None, 1).is_empty());
    }

    #[test]
    fn internal_m2_and_usb_drives_are_offered() {
        let mut img = vol("/mnt/ext1", "/dev/lvd2");
        img.source_image = "/data/x.exfat".into();
        let mut ro = vol("/mnt/usb0", "/dev/da0");
        ro.writable = false;
        let mut ph = vol("/mnt/usb1", "tmpfs");
        ph.is_placeholder = true;
        let vols = [
            vol("/data", "/dev/ssd0.user"),
            vol("/user", "/dev/ssd0.user"),
            vol("/mnt/ext0", "/dev/nvme1"),
            vol("/mnt/usb2", "/dev/da1"),
            vol("/mnt/sandbox/PPSA01234_000", "/dev/lvd3"),
            img,
            ro,
            ph,
        ];
        let ok: Vec<&str> = vols
            .iter()
            .filter(|v| eligible(v))
            .map(|v| v.path.as_str())
            .collect();
        assert_eq!(ok, vec!["/data", "/mnt/ext0", "/mnt/usb2"]);
        assert_eq!(drive_kind("/data"), "internal");
        assert_eq!(drive_kind("/mnt/ext0"), "ext");
        assert_eq!(drive_kind("/mnt/usb2"), "usb");
    }

    #[test]
    fn a_missing_drive_is_skipped_and_nothing_is_sent() {
        let fake = Fake {
            vols: vec![vol("/data", "/dev/ssd0.user")],
            ..Fake::default()
        };
        let ok = check_drive(&fake, "/mnt/ext0");
        assert!(
            ok.as_ref().unwrap_err().contains("not plugged in"),
            "{ok:?}"
        );
        let (tmp, zip) = backup_zip("PPSA01234_user00000001_2026-11-17_101500.zip");
        match copy_one(
            &fake,
            "/mnt/ext0",
            &ok,
            &alex(),
            Layout::ByGame,
            Kind::Encrypted,
            &zip,
            5,
        ) {
            Outcome::Skipped(why) => assert!(why.contains("/mnt/ext0"), "{why}"),
            other => panic!("{other:?}"),
        }
        assert_eq!(*fake.uploads.borrow(), 0);
        let mut ro = with_m2();
        ro.vols[2].writable = false;
        assert!(check_drive(&ro, "/mnt/ext0")
            .unwrap_err()
            .contains("read-only"));
        assert!(check_drive(&with_m2(), "/data").is_ok());
        assert!(check_drive(&with_m2(), "/user").is_err());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn a_copy_is_checked_and_older_ones_of_ours_are_pruned() {
        let fake = with_m2();
        let folder = title_folder("/mnt/ext0", T).unwrap();
        for old in [
            "PPSA01234_user00000001_2026-11-01_000000.zip",
            "PPSA01234_user00000001_2026-11-02_000000.zip",
            "PPSA01234_user00000001_old-by-hand.zip",
        ] {
            fake.files
                .borrow_mut()
                .insert(format!("{folder}/{old}"), b"old".to_vec());
            local::note_made("h", old);
        }
        let (tmp, zip) = backup_zip("PPSA01234_user00000001_2026-11-17_101500.zip");
        local::note_made("h", "PPSA01234_user00000001_2026-11-17_101500.zip");
        let ok = check_drive(&fake, "/mnt/ext0");
        assert!(ok.is_ok());
        let got = copy_one(
            &fake,
            "/mnt/ext0",
            &ok,
            &alex(),
            Layout::ByGame,
            Kind::Encrypted,
            &zip,
            2,
        );
        let dest = format!("{folder}/PPSA01234_user00000001_2026-11-17_101500.zip");
        assert_eq!(got, Outcome::Copied(dest.clone()));
        assert_eq!(
            fake.files.borrow().get(&dest).unwrap(),
            &std::fs::read(&zip).unwrap()
        );
        assert_eq!(
            *fake.deleted.borrow(),
            vec![format!(
                "{folder}/PPSA01234_user00000001_2026-11-01_000000.zip"
            )]
        );
        assert!(fake
            .files
            .borrow()
            .contains_key(&format!("{folder}/PPSA01234_user00000001_old-by-hand.zip")));
        // It lists, newest first, only ours; and it comes back whole.
        let listed = list_copies(&fake, "/mnt/ext0", T).unwrap();
        let files: Vec<&str> = listed.iter().map(|b| b.file.as_str()).collect();
        assert_eq!(
            files,
            vec![
                "PPSA01234_user00000001_2026-11-17_101500.zip",
                "PPSA01234_user00000001_2026-11-02_000000.zip"
            ]
        );
        let back = tmp.join("back").join("restore.zip");
        std::fs::create_dir_all(back.parent().unwrap()).unwrap();
        fetch(&fake, "/mnt/ext0", T, &listed[0].file, &back).unwrap();
        assert_eq!(std::fs::read(&back).unwrap(), std::fs::read(&zip).unwrap());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// #886: by user, a copy goes under the user's Encrypted/PS5 folder; the copies kept are
    /// counted with the ones made by game before, which still list and come back.
    #[test]
    fn by_user_copies_count_with_the_by_game_ones_and_both_list() {
        let fake = with_m2();
        let root = "/mnt/ext0/ps5upload/save-backups";
        let old = format!("{root}/PPSA01234/PPSA01234_user00000001_2026-11-01_000000.zip");
        let older = format!("{root}/PPSA01234/PPSA01234_user00000001_2026-10-01_000000.zip");
        let mine = format!("{root}/PPSA01234/PPSA01234_user00000001_by-hand.zip");
        let name = "PPSA01234_user00000001_2026-11-17_101500.zip";
        for p in [&old, &older, &mine] {
            fake.files.borrow_mut().insert(p.clone(), b"old".to_vec());
            local::note_made("h", p.rsplit('/').next().unwrap());
        }
        local::note_made("h", name);
        let (tmp, zip) = backup_zip(name);
        let got = copy_one(
            &fake,
            "/mnt/ext0",
            &Ok(()),
            &alex(),
            Layout::ByUser,
            Kind::Encrypted,
            &zip,
            2,
        );
        let dest = format!("{root}/Alex_00000001/Encrypted/PS5/PPSA01234/{name}");
        assert_eq!(got, Outcome::Copied(dest.clone()));
        // Keep 2 across both layouts: the oldest by-game copy went; the one by hand stays.
        assert_eq!(*fake.deleted.borrow(), vec![older.clone()]);
        assert!(fake.files.borrow().contains_key(&mine));
        let listed = list_copies(&fake, "/mnt/ext0", T).unwrap();
        let files: Vec<&str> = listed.iter().map(|b| b.file.as_str()).collect();
        assert_eq!(
            files,
            vec![name, "PPSA01234_user00000001_2026-11-01_000000.zip"]
        );
        // Each comes back from where it is.
        let back = tmp.join("back");
        std::fs::create_dir_all(&back).unwrap();
        fetch(&fake, "/mnt/ext0", T, name, &back.join("a.zip")).unwrap();
        assert_eq!(
            std::fs::read(back.join("a.zip")).unwrap(),
            std::fs::read(&zip).unwrap()
        );
        assert!(drive_holding(&fake, &["/mnt/ext0".to_string()], T, name).is_ok());
        assert!(drive_holding(&fake, &["/mnt/ext0".to_string()], T, "nope.zip").is_err());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn a_copy_that_does_not_match_is_removed_and_nothing_is_pruned() {
        let fake = Fake {
            corrupt: true,
            ..with_m2()
        };
        let folder = title_folder("/mnt/ext0", T).unwrap();
        let old = format!("{folder}/PPSA01234_user00000001_2026-11-01_000000.zip");
        fake.files.borrow_mut().insert(old.clone(), b"old".to_vec());
        let (tmp, zip) = backup_zip("PPSA01234_user00000001_2026-11-17_101500.zip");
        let got = copy_one(
            &fake,
            "/mnt/ext0",
            &Ok(()),
            &alex(),
            Layout::ByGame,
            Kind::Encrypted,
            &zip,
            1,
        );
        assert!(
            matches!(&got, Outcome::Failed(why) if why.contains("does not match")),
            "{got:?}"
        );
        let files = fake.files.borrow();
        assert_eq!(files.keys().collect::<Vec<_>>(), vec![&old]);
        drop(files);
        // A console that can't hash keeps nothing it can't vouch for either.
        let fake = Fake {
            no_hash: true,
            ..with_m2()
        };
        let got = copy_one(
            &fake,
            "/mnt/ext0",
            &Ok(()),
            &alex(),
            Layout::ByGame,
            Kind::Encrypted,
            &zip,
            1,
        );
        assert!(matches!(got, Outcome::Failed(_)));
        assert!(fake.files.borrow().is_empty());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn a_broken_local_backup_is_never_sent() {
        let fake = with_m2();
        let tmp = make_temp_dir("console-copy-bad").unwrap();
        let zip = tmp.join("PPSA01234_user00000001_2026-11-17_101500.zip");
        std::fs::write(&zip, b"not a zip").unwrap();
        assert!(matches!(
            copy_one(
                &fake,
                "/mnt/ext0",
                &Ok(()),
                &alex(),
                Layout::ByGame,
                Kind::Encrypted,
                &zip,
                5
            ),
            Outcome::Failed(_)
        ));
        assert_eq!(*fake.uploads.borrow(), 0);
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn a_copy_tells_when_it_is_sent_and_when_it_is_checked() {
        // Back up now waits on the copy to the PS5 drive (#1039): the row says which step it is
        // on, in order, and a drive that is away says nothing.
        let fake = with_m2();
        let steps = RefCell::new(Vec::new());
        let note = |s: CopyStep| steps.borrow_mut().push(s);
        let noting = Noting {
            inner: &fake,
            note: &note,
        };
        let (tmp, zip) = backup_zip("PPSA01234_user00000001_2026-11-17_101500.zip");
        let ok = check_drive(&noting, "/mnt/ext0");
        let got = copy_one(
            &noting,
            "/mnt/ext0",
            &ok,
            &alex(),
            Layout::ByGame,
            Kind::Encrypted,
            &zip,
            5,
        );
        assert!(matches!(got, Outcome::Copied(_)), "{got:?}");
        assert_eq!(*steps.borrow(), [CopyStep::Copying, CopyStep::Checking]);
        steps.borrow_mut().clear();
        let away = Fake {
            vols: vec![vol("/data", "/dev/ssd0.user")],
            ..Fake::default()
        };
        let noting = Noting {
            inner: &away,
            note: &note,
        };
        let ok = check_drive(&noting, "/mnt/ext0");
        let got = copy_one(
            &noting,
            "/mnt/ext0",
            &ok,
            &alex(),
            Layout::ByGame,
            Kind::Encrypted,
            &zip,
            5,
        );
        assert!(matches!(got, Outcome::Skipped(_)), "{got:?}");
        assert!(steps.borrow().is_empty());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The openable copy goes beside the backups on the drive, is not listed as one, and keeps its
    /// own number of versions.
    #[test]
    fn an_openable_copy_goes_to_the_drive_without_counting_as_a_backup() {
        let fake = with_m2();
        let (tmp, zip) = backup_zip("PPSA01234_user00000001_2026-11-17_101500.zip");
        let copy = tmp.join("PPSA01234_user00000001_2026-11-17_101500_decrypted.zip");
        std::fs::copy(&zip, &copy).unwrap();
        let folder = title_folder("/mnt/ext0", T).unwrap();
        let older =
            format!("{folder}/Decrypted/PPSA01234_user00000001_2026-10-01_000000_decrypted.zip");
        fake.files.borrow_mut().insert(older.clone(), b"x".to_vec());
        local::note_made("h", "PPSA01234_user00000001_2026-10-01_000000.zip");
        local::note_made("h", "PPSA01234_user00000001_2026-11-17_101500.zip");
        let mut copies = Copies::new("/mnt/ext0", 1, Arrange::default()).unwrap();
        assert!(matches!(
            copies.copy(&fake, "h", &alex(), &zip),
            Outcome::Copied(_)
        ));
        copies.copy_openable(&fake, "h", &alex(), &copy).unwrap();
        assert_eq!(*fake.deleted.borrow(), vec![older]);
        assert_eq!(copies.status.copied, 1);
        let listed = list_copies(&fake, "/mnt/ext0", T).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].tag, None);
        assert!(fake.files.borrow().contains_key(&format!(
            "{folder}/Decrypted/PPSA01234_user00000001_2026-11-17_101500_decrypted.zip"
        )));
        // Beside a backup on a USB drive; one that arrives damaged does not stay.
        let usb = "/mnt/usb0/b/PPSA01234.zip";
        let at = crate::save_openable::send_beside(&fake, &copy, usb).unwrap();
        assert_eq!(at, "/mnt/usb0/b/PPSA01234_decrypted.zip");
        let bad = Fake {
            corrupt: true,
            ..with_m2()
        };
        assert!(crate::save_openable::send_beside(&bad, &copy, usb).is_err());
        assert!(bad.files.borrow().is_empty());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// What a backup is lies beside it on the drive too, and goes when the backup is pruned.
    #[test]
    fn a_backup_on_the_drive_has_its_about_file_until_it_is_pruned() {
        let fake = with_m2();
        let folder = title_folder("/mnt/ext0", T).unwrap();
        let mut copies = Copies::new("/mnt/ext0", 1, Arrange::default()).unwrap();
        for day in ["17", "18"] {
            let name = format!("PPSA01234_user00000001_2026-11-{day}_101500.zip");
            local::note_made("h", &name);
            let (tmp, zip) = backup_zip(&name);
            let about = crate::save_about::About {
                user: Some(1),
                firmware: Some("14.42".into()),
                ..Default::default()
            };
            std::fs::create_dir_all(tmp.join("b").join(T)).unwrap();
            std::fs::write(tmp.join("b").join(T).join("sdimg_x"), b"x").unwrap();
            ps5upload_core::save_archive::zip_folder_noted(&tmp.join("b"), T, &zip, &about.note())
                .unwrap();
            let got = copies.copy(&fake, "h", &alex(), &zip);
            assert!(matches!(got, Outcome::Copied(_)), "{got:?}");
            let _ = cleanup_temp_dir(&tmp.to_string_lossy());
        }
        let files = fake.files.borrow();
        let about = format!("{folder}/PPSA01234_user00000001_2026-11-18_101500.about.json");
        assert!(String::from_utf8_lossy(&files[&about]).contains("14.42"));
        assert_eq!(files.len(), 2, "{:?}", files.keys());
    }

    #[test]
    fn a_drive_with_no_copies_lists_none() {
        assert!(list_copies(&with_m2(), "/mnt/ext0", T).unwrap().is_empty());
        assert!(list_copies(&with_m2(), "/data", T).unwrap().is_empty());
        assert!(list_copies(&with_m2(), "/user", T).is_err());
    }
}
