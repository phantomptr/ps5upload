//! Sharing a PS5 save with another account, and moving one to another account on the same
//! console (#612).
//!
//! A PS5 save image is encrypted with a key the console unseals itself, no account involved,
//! and an image made on one PS5 opens on another (measured on FW 13.60, #809). The account it
//! belongs to is data: its param.sfo (ACCOUNT_ID and the user id) and the console's save
//! database. So a save copied into another user's folder as it is does not load as theirs: the
//! game is told it is corrupted. Two ways make it theirs. What is inside it carries over, the
//! game's own files: a save is shared as those files, opened decrypted on the console with its
//! sce_sys left out (that is the owner's account information), and used by opening the other
//! account's own save of the same game, putting those files in it and closing it, which the
//! console encrypts again as theirs. And for a user who has no such save to put them in, the
//! whole image is made theirs: the helper writes their account and user id into its param.sfo
//! and adds its row to their save database (`restore_owned`, the helper's `save.owner`).
//!
//! A game's save is often several images in its folder (`sdimg_STARBOARD`, `sdimg_sce_sdmemory`,
//! …), and the console keeps its own backup copy of each (`sdimg_sce_bu_<name>`). They go
//! together: every image of the game (never the console's backup copies) is in the one file, as a
//! folder of its own, and each goes into the target's image of the same name. Not every game
//! makes the same images for every account: The Witcher 3 names each save of its own
//! (`Manual.53db9.7ea54c00.4f3261a`), so another user never has one of the same name. A copy to
//! a target missing any of them (or with no save of the game) sends the save as Restore to
//! another user sends a backup: the source's encrypted images, backed up, go into the target's
//! folder whole and are made theirs (`copy_whole`). A save file holds decrypted files only,
//! which go into an image the target has: one missing is refused before anything changes, as
//! is everything when the helper can't change a save's owner. Putting in only some parts could
//! leave a save the game can't read.
//!
//! - **Share** (`POST /api/save-backup/share`): the file.
//! - **Use a shared save** (`POST /api/save-backup/use-shared`): a file into a user's save.
//! - **Copy** (`POST /api/save-backup/copy`): share and use in one go, between two users of the
//!   same console, with no file through the computer's Downloads.
//! - **Restore to another user** (`POST /api/save-backup/restore-to-user`): a backup holds the
//!   encrypted images, which only a console can open. The target's save is backed up, the
//!   backup put into the target's folder as it is, shared from there, the target's own save put
//!   back, and the shared files used in it. A target with no save of the game, or without one
//!   of its images, gets the backup's images whole, each made theirs.
//! - **Restore to another PS5** (`POST /api/save-backup/restore-to-console`, #1101): the same
//!   with a backup made on another PS5, which can be off. Whether an image opens on another
//!   firmware than its own is not known, so the backup is opened on the target first, from a
//!   folder of its own (`try_backup`): one that does not open changes nothing of the target's.
//!   Then its files go into the target's save, or, for a user lacking one of
//!   its images, the images whole, as above.
//! - A backup this PS5 can't open is not the end when it has an openable copy (`save_openable`):
//!   its files go into the target's save the way a shared save does (`use_openable`), with the
//!   same backup first and the same putting back.
//! - **Convert** (`POST /api/save-backup/convert`): a user's PS4 save of one version of a game
//!   into their save of another version (another region, or the digital edition of a disc).
//!
//! The target's whole save folder is backed up first and put back, every image of it, if any
//! step fails; the game must not be running. Files shared before 10.6.0 (one image, the files at
//! the top of the folder) still load.
//!
//! The console work goes through [`Console`], so the order of the steps and every refusal can be
//! tested without a PS5; [`Live`] does it over the engine's own routes.

use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use ps5upload_core::save_archive::{
    cleanup_temp_dir, make_temp_dir, restore_prepare, unzip_strict, zip_folder,
};
use ps5upload_core::saves::SaveEntry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::save_backup::{
    self as local, is_console_backup_image, plain, BEFORE_SHARE_TAG, SHARE_MANIFEST, SYS_DIR,
};

/// The tag of the backup taken of a save before a backup of another user's replaced it.
pub const BEFORE_COPY_TAG: &str = "beforecopy";
/// The `parts` answer of Load a save file when the file was a backup, put back whole.
pub const RESTORED_WHOLE: &str = "restored-backup";
/// The manifest `kind` of a shared save holding every image of the game, one folder each. A
/// version before 10.6.0 refuses it ("only PS5 saves can be shared") instead of misreading it.
pub const SHARE_KIND: &str = "ps5-saves";
/// The manifest `kind` of a shared save from before 10.6.0: one image's files.
const OLD_SHARE_KIND: &str = "ps5";

/// Why a step was refused; `missing` names the target's images that aren't there yet.
#[derive(Debug, PartialEq)]
pub struct Failed {
    pub msg: String,
    pub missing: Vec<String>,
}

impl From<String> for Failed {
    fn from(msg: String) -> Self {
        Failed {
            msg,
            missing: Vec::new(),
        }
    }
}

impl From<&str> for Failed {
    fn from(msg: &str) -> Self {
        msg.to_string().into()
    }
}

/// The game a save says it is of, in its own param.sfo: the title ID and the game's name ("" when
/// it names none). Both are bytes of a file that may be anybody's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaveGame {
    pub title_id: String,
    pub name: String,
}

impl SaveGame {
    /// Most characters kept of the name.
    const NAME_CHARS: usize = 100;

    /// What a save's param.sfo holds as its title ID and name, made safe to show; None for a
    /// title ID that is not one.
    pub fn of(title_id: &str, name: &str) -> Option<SaveGame> {
        let title_id = title_id.trim().to_ascii_uppercase();
        let name: String = name
            .chars()
            .filter(|c| !c.is_control())
            .take(Self::NAME_CHARS)
            .collect();
        crate::looks_like_title_id(&title_id).then(|| SaveGame {
            title_id,
            name: name.trim().to_string(),
        })
    }

    /// "Astro Bot (PPSA01325)", or the ID alone.
    fn shown(&self) -> String {
        match self.name.is_empty() {
            true => self.title_id.clone(),
            false => format!("{} ({})", self.name, self.title_id),
        }
    }
}

/// An image's name for people: `sdimg_STARBOARD` is "STARBOARD", and `sce_sdmemory` (the image
/// the console's save API makes for a game's one main save) "main save".
pub fn part_label(name: &str) -> String {
    let bare = name.strip_prefix("sdimg_").unwrap_or(name);
    if bare == "sce_sdmemory" {
        "main save".into()
    } else {
        bare.to_string()
    }
}

/// What the steps need from a console.
pub trait Console {
    /// The console's address, for holding it while a save operation runs (`local::save_op`).
    /// None: a console that is not a real one.
    fn host(&self) -> Option<&str> {
        None
    }
    /// Which PS5 it is (`local::console_identity`); None when it does not say.
    fn identity(&self) -> Option<String> {
        None
    }
    /// Its firmware (`13.60`); None when it does not say.
    fn firmware(&self) -> Option<String> {
        None
    }
    /// The openable copy of the backup `zip` of `title_id` (`save_openable`), fetched only when a
    /// restore needs it; None when there is none, Err when there is one that could not be fetched.
    fn openable(&self, zip: &Path, title_id: &str) -> Result<Option<PathBuf>, String> {
        Ok(crate::save_openable::beside(zip, title_id))
    }
    /// The game the save image `image` says it is of, in the part of it the console reads without
    /// opening it (the helper's `save.owner`); None when it does not say, or the helper can't ask.
    fn game_of(&self, _image: &str) -> Option<SaveGame> {
        None
    }
    /// Every save on the console.
    fn saves(&self) -> Result<Vec<SaveEntry>, String>;
    /// Whether `title_id` runs now.
    fn running(&self, title_id: &str) -> Result<bool, String>;
    /// A save is open in Save Data (one at a time).
    fn save_open(&self) -> bool;
    /// The save image names in a PS5 save folder, without the console's backup copies.
    fn images(&self, folder: &str) -> Result<Vec<String>, String>;
    /// The size of the save image `image` (a file in a save folder): the most its files can
    /// ever hold, as the image never grows. None when it is not listed.
    fn image_size(&self, image: &str) -> Result<Option<u64>, String>;
    /// What the open save at `mount` holds in its sce_sys (kept when its files are replaced).
    fn sys_bytes(&self, mount: &str) -> Result<u64, String>;
    /// Err when the save there now can't be kept before it is replaced.
    fn can_back_up(&self) -> Result<(), String>;
    /// Backs up the save folder `entry`, every image of it (tagged `tag`); the backup zip.
    fn back_up(&self, entry: &SaveEntry, tag: &str) -> Result<PathBuf, String>;
    /// The save image open now, None when none is; Err when the console could not be asked.
    fn open_now(&self) -> Result<Option<String>, String>;
    /// Opens the save image `image` decrypted (one at a time); its mount point. `read_only`: it
    /// is only read, and its close writes nothing back over the console's save (#1186).
    fn open_image(&self, image: &str, read_only: bool) -> Result<String, String>;
    /// Copies the files of the open save at `mount` into the new local folder `dest`.
    fn copy_out(&self, mount: &str, dest: &Path) -> Result<(), String>;
    /// Empties the open save at `mount` but for sce_sys and fills it from `src`.
    fn fill(&self, mount: &str, src: &Path) -> Result<(), String>;
    /// One try at closing the open save (written back when it changed).
    fn close_once(&self) -> Result<Closed, String>;
    /// The wait between two tries at closing.
    fn pause(&self) {}
    /// Puts the folder `src` into the save folder `folder` as it is, without a backup first.
    fn put_raw(&self, title_id: &str, src: &Path, folder: &str, user_id: u32)
        -> Result<(), String>;
    /// Puts the backup zip `zip` back into `folder`, without a backup first.
    fn put_back(
        &self,
        title_id: &str,
        zip: &Path,
        folder: &str,
        user_id: u32,
    ) -> Result<(), String>;
    /// Whether this console can change a save's owner at all (`make_owner`).
    fn can_make_owner(&self) -> bool {
        false
    }
    /// Whether the console keeps a save database for `user`: it does once they have any PS5
    /// save, and a save can only be made theirs with one.
    fn user_has_saves(&self, _user: u32) -> Result<bool, String> {
        Ok(false)
    }
    /// Copies the files `names` of the save folder `from` over those of `folder`, on the console;
    /// the console's own backup copy of each image replaced is removed.
    /// Whether the save folder `folder` is there and has anything in it: None when it is not
    /// there, an error when that could not be read.
    fn folder_filled(&self, _folder: &str) -> Result<Option<bool>, String> {
        Ok(None)
    }
    fn copy_over(&self, from: &str, names: &[String], folder: &str) -> Result<(), String>;
    /// Adds the files of `src` to the save folder `folder` (made if missing), over any of the
    /// same name and leaving the rest; the console's own backup copy of each image put is removed.
    fn add_raw(&self, _src: &Path, _folder: &str) -> Result<(), String> {
        Err(OWNER_UNSUPPORTED.into())
    }
    /// Makes the PS5 save image `image` belong to the user whose folder it is in: the account
    /// and user in the save, and its row in that user's save database (the helper's save.owner).
    fn make_owner(&self, _image: &str) -> Result<(), String> {
        Err(OWNER_UNSUPPORTED.into())
    }
    /// Copies the files of `src` into `folder`, a folder that is no save's and holds nothing but
    /// what an earlier try left (`try_backup`).
    fn put_try(&self, src: &Path, folder: &str) -> Result<(), String>;
    /// Removes what `put_try` made.
    fn drop_try(&self, folder: &str) -> Result<(), String>;
    /// Takes away what `add_raw` and `make_owner` added: the console's record of each of
    /// `images`, and the files (the whole `folder` when `whole`).
    fn take_away(&self, _folder: &str, _images: &[String], _whole: bool) -> Result<(), String> {
        Ok(())
    }
}

/// What a console that can't change a save's owner answers (an older helper).
pub const OWNER_UNSUPPORTED: &str = "this helper can't change a save's owner";

/// What a close of the open save said.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Closed {
    /// A save was open (false: nothing was, it was closed already).
    pub was_open: bool,
}

/// How many times a close is tried before giving up (with [`Console::pause`] between).
const CLOSE_TRIES: usize = 5;

/// Closes the open save, trying again when a close fails: the helper can refuse one (still in
/// use, or the write-back failed and it keeps the edited copy for the next close) or the
/// connection can drop in the middle. Left open, the next open or close of any save would write
/// that copy over whatever is put in the folder meanwhile. `changed`: files were put in the save.
/// A close that worked only on a later try, finding nothing open, can't say the files were
/// written (the helper gives up on a second failed write-back and closes): an Err then. Nor can
/// a first close finding nothing open: something else closed the save while the files went in
/// (a helper restarted), so they went into an empty folder, or only some were written back.
fn close_save(c: &dyn Console, changed: bool) -> Result<(), String> {
    let mut first: Option<String> = None;
    let mut last = String::new();
    for i in 0..CLOSE_TRIES {
        if i > 0 {
            c.pause();
        }
        match c.close_once() {
            Ok(closed) => {
                return match first {
                    Some(e) if changed && !closed.was_open => Err(format!(
                        "closing the save failed ({e}), so its new files may not have been kept"
                    )),
                    None if changed && !closed.was_open => Err(
                        "the save was closed by something else while its files were put in, so they may not have been kept"
                            .into(),
                    ),
                    _ => Ok(()),
                };
            }
            Err(e) => {
                crate::log_warn!("save copy: closing the save failed (try {}): {e}", i + 1);
                first.get_or_insert_with(|| e.clone());
                last = e;
            }
        }
    }
    Err(format!("the save could not be closed ({last})"))
}

/// What `read_image` says when the save open after the read is not the one it opened.
const NOT_THE_SAVE_READ: &str =
    "another program opened or closed a save on this PS5 while this one was read, so the files read may be another save's and were not kept. Try again";

/// Copies the files of the save image `image`, opened decrypted, into the new local folder
/// `dest`; closed again after.
///
/// Every save opens at the same place on the PS5, and only this engine's own work waits its turn
/// (`hold`). Another program using the same PS5 (the app on a phone, the engine in Docker) can
/// open a save meanwhile, which closes this one: the files read are then that save's. So the PS5
/// is asked which save is open once they are read, and anything but this one is an error. That
/// save is the other program's (or nothing is open): it is not closed here.
fn read_image(c: &dyn Console, image: &str, dest: &Path) -> Result<(), String> {
    let mount = c
        .open_image(image, true)
        .map_err(|e| format!("the save image would not open ({e})"))?;
    let copied = c.copy_out(&mount, dest);
    let ours = match c.open_now() {
        Ok(Some(now)) if now == image => Ok(()),
        Ok(_) => {
            return Err(match copied {
                Err(e) => format!("{NOT_THE_SAVE_READ} ({e})"),
                Ok(()) => NOT_THE_SAVE_READ.to_string(),
            })
        }
        // It did not say: closed as ever, and what was read is not taken for this save's.
        Err(e) => Err(format!(
            "the PS5 did not say which save is open ({e}), so the files read were not kept"
        )),
    };
    // Opened read-only: closing it changes nothing on the console (#1186).
    let closed = close_save(c, false);
    copied?;
    ours?;
    closed
}

/// The bytes of every file under the local folder `dir`.
fn local_bytes(dir: &Path) -> Result<u64, String> {
    let mut total = 0u64;
    for e in std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let e = e.map_err(|e| format!("{}: {e}", dir.display()))?;
        let t = e
            .file_type()
            .map_err(|e| format!("{}: {e}", dir.display()))?;
        total += if t.is_dir() {
            local_bytes(&e.path())?
        } else {
            e.metadata().map(|m| m.len()).unwrap_or(0)
        };
    }
    Ok(total)
}

/// The refusal of a save too big for the image it goes into. A PS5 save image has a fixed size
/// (set when the game made it); a bigger one would fail part way through the upload.
fn too_small(title_id: &str, who: &str, need: u64, have: u64) -> String {
    use ps5upload_core::health::human_bytes;
    format!(
        "{title_id}'s save on {who} is too small for this save (needs {}, has {}). Start the game as {who}, make a bigger save if the game allows it, or use a save from the same game version.",
        human_bytes(need),
        human_bytes(have)
    )
}

/// Err (`too_small`) when `need` bytes can't fit the image `image` at all: its whole size, the
/// most it can ever hold. Asked before anything changes, without opening it.
fn fits_image(
    c: &dyn Console,
    title_id: &str,
    who: &str,
    image: &str,
    need: u64,
) -> Result<(), String> {
    match c.image_size(image)? {
        Some(size) if need > size => Err(too_small(title_id, who, need, size)),
        _ => Ok(()),
    }
}

/// Replaces the files in the save image `image`: opened, emptied but for sce_sys, filled from
/// `src` and closed (which the console encrypts as the folder owner's). Refused, closed again
/// with nothing deleted, when `src` is bigger than the image can hold besides its sce_sys.
fn replace_files(
    c: &dyn Console,
    title_id: &str,
    who: &str,
    image: &str,
    src: &Path,
) -> Result<(), String> {
    let need = local_bytes(src)?;
    let mount = c.open_image(image, false)?;
    let room = (|| {
        let Some(size) = c.image_size(image)? else {
            return Ok(());
        };
        let have = size.saturating_sub(c.sys_bytes(&mount)?);
        if need > have {
            return Err(too_small(title_id, who, need, have));
        }
        Ok(())
    })();
    if let Err(e) = room {
        // Nothing was changed: closing it changes nothing either.
        return match close_save(c, false) {
            Ok(()) => Err(e),
            Err(why) => Err(format!("{e} ({why})")),
        };
    }
    let filled = c.fill(&mount, src);
    let closed = close_save(c, true);
    filled?;
    closed
}

/// Puts the backup `zip` back into `folder` after a failed step; Err is the sentence telling the
/// person what to do instead. Never while a save is still open (or the console can't say): the
/// helper would write its copy over the save put back at the next open or close of any save.
fn undo(
    c: &dyn Console,
    title_id: &str,
    zip: &Path,
    folder: &str,
    user_id: u32,
) -> Result<(), String> {
    let file = zip
        .file_name()
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut open = c.open_now();
    for _ in 1..CLOSE_TRIES {
        if open.is_ok() {
            break;
        }
        c.pause();
        open = c.open_now();
    }
    if open != Ok(None) {
        crate::log_warn!(
            "save copy: not putting {file} back into {folder}: a save may still be open ({open:?})"
        );
        return Err(format!(
            "A save is still open on the PS5, so the save there before was not put back: once the PS5 can be reached, restore {file} from Save Data › Restore."
        ));
    }
    let put = c.put_back(title_id, zip, folder, user_id);
    match &put {
        Ok(()) => tell(
            false,
            format!("save copy: {title_id}: after a failed step, {file} was put back into {folder}"),
        ),
        Err(e) => tell(
            true,
            format!(
                "save copy: {title_id}: after a failed step, {file} could NOT be put back into {folder}: {}",
                brief(e)
            ),
        ),
    }
    put.map_err(|e| {
        format!(
            "Putting the save back failed too ({e}); restore {file} from the game's save backups."
        )
    })
}

/// A line of the engine log about a restore: `warn` for what did not go as asked. One line at
/// each decision, never one per file. A test reads what was told on its own thread (`TOLD`): the
/// log's ring, and its level, are every test's at once.
fn tell(warn: bool, line: String) {
    #[cfg(test)]
    TOLD.with(|t| t.borrow_mut().push(line.clone()));
    match warn {
        true => crate::log_warn!("{line}"),
        false => crate::log_info!("{line}"),
    }
}

#[cfg(test)]
thread_local! {
    /// What `tell` was given on this thread.
    static TOLD: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    /// What the last restore on this thread left for the bug report.
    static LAST_TOLD: RefCell<Value> = const { RefCell::new(Value::Null) };
}

/// Most characters of an error or a reason in one line of the engine log.
const LOG_CHARS: usize = 400;

/// `text` as a line of the engine log carries it: on one line, and no longer than `LOG_CHARS`.
pub(crate) fn brief(text: &str) -> String {
    let mut out: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(LOG_CHARS)
        .collect();
    if text.chars().nth(LOG_CHARS).is_some() {
        out.push('…');
    }
    out
}

/// How many files are under the local folder `dir` and their bytes together, for the engine log:
/// counts only, and what can't be read counts as nothing.
fn tally(dir: &Path) -> (u64, u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (0, 0);
    };
    entries
        .flatten()
        .fold((0, 0), |(files, bytes), e| match e.file_type() {
            Ok(t) if t.is_dir() => {
                let (f, b) = tally(&e.path());
                (files + f, bytes + b)
            }
            _ => (
                files + 1,
                bytes + e.metadata().map(|m| m.len()).unwrap_or(0),
            ),
        })
}

fn running_error(title_id: &str) -> String {
    format!("{title_id} is running on the PS5. Close the game, then try again.")
}

const OPEN_ERROR: &str = "A save is open in Save Data. Close it first.";

/// The title of a PS5 save folder, `/user/home/<8 hex>/savedata_prospero/<TITLE>`.
fn title_of_folder(folder: &str) -> Result<String, String> {
    local::ps5_save_image(&format!("{}/x", folder.trim_end_matches('/')))
        .map(|(t, _)| t)
        .ok_or_else(|| format!("{folder} is not a PS5 save folder"))
}

/// The user a PS5 save folder belongs to (`/user/home/<8 hex>/...`): the one the save is put
/// back as. `asked`: the user the request named, refused when it is someone else.
fn user_of_folder(folder: &str, asked: Option<u32>) -> Result<u32, String> {
    title_of_folder(folder)?;
    let hex = folder
        .trim_start_matches("/user/home/")
        .split('/')
        .next()
        .unwrap_or_default();
    let user =
        u32::from_str_radix(hex, 16).map_err(|_| format!("{folder} is not a PS5 save folder"))?;
    match asked {
        Some(a) if a != user => Err(format!("{folder} is not user {a:08x}'s save folder")),
        _ => Ok(user),
    }
}

/// Holds the consoles of an operation until dropped (`local::save_op`).
fn hold(consoles: &[&dyn Console]) -> local::SaveOp {
    let hosts: Vec<&str> = consoles.iter().filter_map(|c| c.host()).collect();
    local::save_op(&hosts)
}

fn checks(c: &dyn Console, title_id: &str) -> Result<(), String> {
    if c.running(title_id)? {
        return Err(running_error(title_id));
    }
    if c.save_open() {
        return Err(OPEN_ERROR.into());
    }
    Ok(())
}

/// Every image of the save folder `folder`, as one shared-save zip: `<TITLE>/<image>/<files>`
/// for each, sce_sys left out, and a manifest naming them. The file's name with it.
pub fn share(c: &dyn Console, folder: &str) -> Result<(String, Vec<u8>), String> {
    let shared = share_file(c, folder)?;
    let bytes = std::fs::read(&shared.zip).map_err(|e| format!("zip: {e}"))?;
    Ok((shared.name.clone(), bytes))
}

/// A shared save's zip on this computer's disk, gone with this value.
pub struct SharedZip {
    pub name: String,
    pub zip: PathBuf,
    tmp: String,
}

impl Drop for SharedZip {
    fn drop(&mut self) {
        let _ = cleanup_temp_dir(&self.tmp);
    }
}

/// [`share`], leaving the zip in a file: a save can be larger than is sensible to hold in memory.
pub fn share_file(c: &dyn Console, folder: &str) -> Result<SharedZip, String> {
    let _op = hold(&[c]);
    let started = std::time::Instant::now();
    let folder = folder.trim_end_matches('/');
    let title_id = title_of_folder(folder)?;
    checks(c, &title_id)?;
    let images = c.images(folder)?;
    if images.is_empty() {
        return Err(format!("{folder} has no save image"));
    }
    let tmp = make_temp_dir(&title_id)?;
    let tmp_s = tmp.to_string_lossy().into_owned();
    let result: Result<(String, PathBuf), String> = (|| {
        let dir = tmp.join(&title_id);
        std::fs::create_dir_all(&dir).map_err(|e| format!("copy: {e}"))?;
        for name in &images {
            let dest = dir.join(name);
            read_image(c, &format!("{folder}/{name}"), &dest)?;
            let _ = std::fs::remove_dir_all(dest.join(SYS_DIR));
        }
        let (files, bytes) = tally(&dir);
        let zip = zip_shared(&tmp, &title_id, &images)?;
        // Whoever asked for it says what became of it; a failure is theirs to say too.
        crate::log_info!(
            "save copy: {title_id}: {} image(s) of {folder} read out for a copy: {files} file(s), {bytes} bytes, {} ms",
            images.len(),
            started.elapsed().as_millis()
        );
        let file = format!(
            "{title_id} save shared {}.zip",
            local::stamp(local::now_ms())
        );
        Ok((file, zip))
    })();
    match result {
        Ok((name, zip)) => Ok(SharedZip {
            name,
            zip,
            tmp: tmp_s,
        }),
        Err(e) => {
            let _ = cleanup_temp_dir(&tmp_s);
            Err(e)
        }
    }
}

/// The images' files in `dir/<title_id>/<image>/` as a shared save's zip, `dir/share.zip`.
fn zip_shared(dir: &Path, title_id: &str, images: &[String]) -> Result<PathBuf, String> {
    let manifest = json!({
        "kind": SHARE_KIND,
        "title_id": title_id,
        "images": images,
        "shared_at_ms": local::now_ms(),
        "app": env!("CARGO_PKG_VERSION"),
    });
    std::fs::write(
        dir.join(title_id).join(SHARE_MANIFEST),
        manifest.to_string(),
    )
    .map_err(|e| format!("manifest: {e}"))?;
    let zip = dir.join("share.zip");
    zip_folder(dir, title_id, &zip).map_err(|e| format!("zip: {e:#}"))?;
    Ok(zip)
}

/// One image's files in a shared save. `name` is None for a file from before 10.6.0 that did not
/// say which image it was.
#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    pub name: Option<String>,
    pub src: PathBuf,
    /// From a file of one image (before 10.6.0).
    pub old: bool,
}

/// An image name a shared save may carry: one folder, not a backup copy. No `:` either: on
/// Windows `D:name` joined to the unpack folder is a folder on drive D, not one under it (and
/// `name:x` is a stream of another file), and the name comes from a file someone else made.
fn image_name_ok(n: &str) -> bool {
    !n.is_empty()
        && !n.starts_with('.')
        && !n.contains(['/', '\\', ':'])
        && !n.ends_with(".bin")
        && !is_console_backup_image(n)
}

/// What a shared save unpacked under `unpacked` holds, checked before anything on the console
/// changes. Err says why it can't be used.
pub fn shared_parts(unpacked: &Path, title_id: &str) -> Result<Vec<Part>, String> {
    let dir = unpacked.join(title_id);
    let manifest: Value = std::fs::read(dir.join(SHARE_MANIFEST))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or(NO_MANIFEST)?;
    if manifest.get("title_id").and_then(Value::as_str) != Some(title_id) {
        return Err(format!("this shared save is not for {title_id}"));
    }
    match manifest.get("kind").and_then(Value::as_str) {
        Some(OLD_SHARE_KIND) => {
            let name = manifest
                .get("image")
                .and_then(Value::as_str)
                .filter(|n| image_name_ok(n))
                .map(String::from);
            let src = local::shared_save_contents(unpacked, title_id)?;
            Ok(vec![Part {
                name,
                src,
                old: true,
            }])
        }
        Some(SHARE_KIND) => {
            let names: Vec<String> = manifest
                .get("images")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            if names.is_empty() {
                return Err("the shared save has no files".into());
            }
            let mut parts = Vec::new();
            for name in names {
                if !image_name_ok(&name) {
                    return Err(format!("the shared save names an odd part: {name}"));
                }
                let src = dir.join(&name);
                let _ = std::fs::remove_dir_all(src.join(SYS_DIR));
                // A part the manifest names may hold nothing but its sce_sys (some games keep an
                // image that is empty until later): it is shared as an empty folder, or none at
                // all (a zip keeps no empty folder), and goes across as that, an empty image.
                std::fs::create_dir_all(&src).map_err(|e| format!("{}: {e}", part_label(&name)))?;
                parts.push(Part {
                    name: Some(name),
                    src,
                    old: false,
                });
            }
            // Every part empty is a save that was not read, not one to empty a save with.
            let any = parts
                .iter()
                .any(|p| std::fs::read_dir(&p.src).is_ok_and(|mut d| d.next().is_some()));
            if !any {
                return Err("the shared save has no files".into());
            }
            Ok(parts)
        }
        _ => Err("only PS5 saves can be shared".into()),
    }
}

/// A zip with no share manifest in it.
const NO_MANIFEST: &str =
    "this is not a shared save (no manifest): share it from Save Data on the other console";

/// Unpacks a shared save's zip under `unpacked`; the folder holding its `<title_id>/`. A zip
/// with one more folder around that (a shared save unpacked and zipped again: Windows' "Send to
/// › Compressed folder" keeps the folder it was in) is taken too.
fn unpack_shared(zip: &Path, unpacked: &Path, title_id: &str) -> Result<PathBuf, String> {
    let strict = match unzip_strict(zip, unpacked, title_id) {
        Ok(_) => return Ok(unpacked.to_path_buf()),
        Err(e) => format!("this file is not a shared save of {title_id}: {e:#}"),
    };
    let Some(outer) = wrapper_of(zip, title_id) else {
        return Err(strict);
    };
    let again = unpacked.join("w");
    std::fs::create_dir_all(&again).map_err(|e| format!("unpack: {e}"))?;
    unzip_strict(zip, &again, &outer).map_err(|_| strict.clone())?;
    let base = again.join(&outer);
    if base.join(title_id).is_dir() {
        crate::log_info!("save backup: shared save of {title_id} found inside {outer}/");
        Ok(base)
    } else {
        Err(strict)
    }
}

/// The one folder a zip has around `<title_id>/`, when every entry is under `<it>/<title_id>/`.
fn wrapper_of(zip: &Path, title_id: &str) -> Option<String> {
    let archive = zip::ZipArchive::new(std::fs::File::open(zip).ok()?).ok()?;
    let mut outer: Option<String> = None;
    for name in archive.file_names().flatten() {
        if name.starts_with("__MACOSX/") || name.ends_with(".DS_Store") {
            continue;
        }
        let mut seg = name.split('/');
        let first = seg.next().filter(|f| !f.is_empty())?;
        match seg.next() {
            Some(t) if t == title_id => {}
            Some("") | None if name.ends_with('/') => {}
            _ => return None,
        }
        match &outer {
            Some(o) if o != first => return None,
            Some(_) => {}
            None => outer = Some(first.to_string()),
        }
    }
    outer.filter(|o| o != "..")
}

/// The parts of a zip with no share manifest in `dir` (`<title_id>/`): a save backup is refused
/// as one (#633: the zip beside a shared save, easy to pick instead; it holds sealed images, not
/// files), and a folder per part named as the
/// target's `images` (a shared save whose manifest was lost, zipped again by hand) is taken.
fn unlabelled_parts(zip: &Path, dir: &Path, images: &[String]) -> Result<Vec<Part>, String> {
    let noted = local::noted_backup(zip);
    let entries: Vec<(String, bool)> = std::fs::read_dir(dir)
        .map(|d| {
            d.flatten()
                .map(|e| {
                    let name = e.file_name().to_string_lossy().into_owned();
                    (name, e.file_type().is_ok_and(|t| t.is_dir()))
                })
                .collect()
        })
        .unwrap_or_default();
    let sealed = entries.iter().any(|(n, is_dir)| {
        !is_dir
            && (images.contains(n)
                || n.starts_with("sdimg_")
                || n.ends_with(".bin")
                || is_console_backup_image(n))
    });
    if noted || sealed {
        crate::log_info!(
            "save backup: a backup was picked as a save file ({})",
            dir.display()
        );
        return Err(
            "this file is a save backup, not a save file, so it can't be loaded here. Backups in \
                    your backup folder are in Save Data: Restore… puts one back, and Restore to \
                    another PS5… puts it on another one"
                .into(),
        );
    }
    let folders: Vec<&String> = entries
        .iter()
        .filter(|(n, is_dir)| *is_dir && n != SYS_DIR)
        .map(|(n, _)| n)
        .collect();
    let usable = !folders.is_empty()
        && folders.iter().all(|n| image_name_ok(n))
        && folders.iter().any(|n| images.contains(n));
    if !usable {
        let seen: Vec<&String> = entries.iter().map(|(n, _)| n).take(12).collect();
        crate::log_info!(
            "save backup: no share manifest in {}: {seen:?}",
            dir.display()
        );
        return Err(NO_MANIFEST.into());
    }
    let mut parts = Vec::new();
    for name in folders {
        let src = dir.join(name);
        let _ = std::fs::remove_dir_all(src.join(SYS_DIR));
        let any = std::fs::read_dir(&src).is_ok_and(|mut d| d.next().is_some());
        if !any {
            return Err(format!(
                "the shared save's {} has no files",
                part_label(name)
            ));
        }
        parts.push(Part {
            name: Some(name.clone()),
            src,
            old: false,
        });
    }
    crate::log_info!(
        "save backup: a save file without a manifest, {} parts by folder name",
        parts.len()
    );
    Ok(parts)
}

/// Which of the target's `images` each part goes into: the one of the same name. A file from
/// before 10.6.0 (one image) also goes into `compat` (the image the caller picked) or the
/// target's only image. Err lists the parts the target doesn't have.
pub fn match_parts(
    parts: &[Part],
    images: &[String],
    compat: Option<&str>,
) -> Result<Vec<(String, PathBuf)>, Vec<String>> {
    let mut out = Vec::new();
    let mut missing = Vec::new();
    for p in parts {
        let same = p
            .name
            .as_deref()
            .and_then(|n| images.iter().find(|i| i.as_str() == n));
        let fallback = || {
            if !p.old {
                return None;
            }
            compat
                .and_then(|c| images.iter().find(|i| i.as_str() == c))
                .or(if images.len() == 1 {
                    images.first()
                } else {
                    None
                })
        };
        match same.or_else(fallback) {
            Some(i) => out.push((i.clone(), p.src.clone())),
            None => missing.push(p.name.clone().unwrap_or_else(|| "save".into())),
        }
    }
    if missing.is_empty() {
        Ok(out)
    } else {
        Err(missing)
    }
}

/// Why the parts a user lacks could not be added for them.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Slots {
    /// A shared save file: decrypted files, which only go into an image the user has.
    File,
    /// A copy or a backup: the images could be added whole and made theirs, but the helper on
    /// the PS5 is too old to change a save's owner.
    Helper,
}

/// The error for parts a user's save doesn't have yet.
fn missing_error(title_id: &str, who: &str, missing: Vec<String>, why: Slots) -> Failed {
    let labels: Vec<String> = missing.iter().map(|m| part_label(m)).collect();
    // A game makes each save slot the first time it saves there (RDR2 has several, #729). Some
    // give every save a name of its own (The Witcher 3: `Manual.53db9.7ea54c00.4f3261a`), so
    // another user never gets a slot of the same name: saving again as them can't help there.
    let (what, how) = match labels.as_slice() {
        [one] if one == "main save" => ("main save".to_string(), "once"),
        [one] => (format!("save slot {one}"), "in that slot"),
        many => (
            format!("save slots {}", many.join(", ")),
            "in each of those slots",
        ),
    };
    let mut cap = who.chars();
    let who_cap: String = cap
        .next()
        .map(|c| c.to_uppercase().chain(cap).collect())
        .unwrap_or_default();
    let msg = match why {
        Slots::File => format!(
            "{who_cap} doesn't have {title_id}'s {what} yet, and a save file can only go into save slots {who} already has. Start the game as {who} and save {how}, then try again. If the game gives every save a name of its own, use Copy to another user or Copy to another console on the PS5 the save is on instead."
        ),
        Slots::Helper => format!(
            "{who_cap} doesn't have {title_id}'s {what} yet, and the helper running on the PS5 is too old to add a save slot for {who}. Send the helper from this version of the app (Connection), then try again."
        ),
    };
    Failed { msg, missing }
}

/// Put a shared save (`zip_bytes`) into the save folder `folder` of `user_id`: each image into
/// theirs of the same name, which the console then keeps as theirs. Their folder is backed up
/// first (tagged `beforeshare`), unless `backup` is one already taken, and put back, every image
/// of it, if a step fails. `compat`: the image a file from before 10.6.0 goes into. The images
/// replaced.
#[cfg(test)]
pub fn import(
    c: &dyn Console,
    folder: &str,
    user_id: u32,
    zip_bytes: &[u8],
    backup: Option<&Path>,
    compat: Option<&str>,
) -> Result<Vec<String>, Failed> {
    import_as(
        c,
        folder,
        user_id,
        "this user",
        ZipIn::Bytes(zip_bytes),
        backup,
        compat,
    )
}

/// A shared save's zip: in memory (one made here a moment ago) or a file on disk (one that came
/// over the network, which can be large). The file is only read, where it is: it can be the
/// user's own copy (Share's received save), which a move into the scratch folder deleted along
/// with the scratch folder, used or refused.
enum ZipIn<'a> {
    Bytes(&'a [u8]),
    File(&'a Path),
}

impl ZipIn<'_> {
    /// The zip on disk: `scratch`, written, for bytes; the file itself for a file.
    fn on_disk(&self, scratch: &Path) -> std::io::Result<PathBuf> {
        match self {
            ZipIn::Bytes(b) => std::fs::write(scratch, b).map(|()| scratch.to_path_buf()),
            ZipIn::File(p) => Ok(p.to_path_buf()),
        }
    }
}

/// `import`, `who` naming the user the folder belongs to in a refusal.
fn import_as(
    c: &dyn Console,
    folder: &str,
    user_id: u32,
    who: &str,
    zip_in: ZipIn<'_>,
    backup: Option<&Path>,
    compat: Option<&str>,
) -> Result<Vec<String>, Failed> {
    let _op = hold(&[c]);
    let folder = folder.trim_end_matches('/');
    let title_id = title_of_folder(folder)?;
    if backup.is_none() {
        c.can_back_up()?;
    }
    let tmp = make_temp_dir(&title_id)?;
    let tmp_s = tmp.to_string_lossy().into_owned();
    let result = (|| {
        let zip = zip_in
            .on_disk(&tmp.join("shared.zip"))
            .map_err(|e| format!("save the file: {e}"))?;
        let unpacked = tmp.join("x");
        std::fs::create_dir_all(&unpacked).map_err(|e| format!("unpack: {e}"))?;
        let base = unpack_shared(&zip, &unpacked, &title_id)?;
        let images = c.images(folder)?;
        let parts = match shared_parts(&base, &title_id) {
            Ok(p) => p,
            Err(e) if e == NO_MANIFEST => unlabelled_parts(&zip, &base.join(&title_id), &images)?,
            Err(e) => return Err(e.into()),
        };
        let pairs = match_parts(&parts, &images, compat)
            .map_err(|m| missing_error(&title_id, who, m, Slots::File))?;
        checks(c, &title_id)?;
        // A part too big for its image is refused before anything changes.
        for (image, src) in &pairs {
            fits_image(
                c,
                &title_id,
                who,
                &format!("{folder}/{image}"),
                local_bytes(src)?,
            )?;
        }
        // Theirs first, so this can be undone.
        let backup = match backup {
            Some(b) => b.to_path_buf(),
            None => {
                let theirs = SaveEntry {
                    title_id: title_id.clone(),
                    user_id: user_id as i32,
                    path: folder.to_string(),
                    size: 0,
                    mtime: 0,
                    kind: "ps5".into(),
                };
                c.back_up(&theirs, BEFORE_SHARE_TAG)
                    .map_err(|e| format!("could not back up the save there first: {e}"))?
            }
        };
        let replaced = pairs.iter().try_for_each(|(image, src)| {
            replace_files(c, &title_id, who, &format!("{folder}/{image}"), src)
                .map_err(|e| format!("{}: {e}", part_label(image)))
        });
        match replaced {
            Ok(()) => {
                crate::log_info!(
                    "save backup: shared save of {title_id} put into {folder} ({} parts)",
                    pairs.len()
                );
                Ok(pairs.into_iter().map(|(i, _)| i).collect())
            }
            Err(why) => Err(match undo(c, &title_id, &backup, folder, user_id) {
                Ok(()) => format!("{why}. The save there before was put back."),
                Err(then) => format!("{why}. {then}"),
            }
            .into()),
        }
    })();
    let _ = cleanup_temp_dir(&tmp_s);
    result
}

/// The PS5 save of `title_id` owned by `user`, from the console's list. Err says why there is
/// none (`who` names the user in it).
fn ps5_save_of<'a>(
    saves: &'a [SaveEntry],
    title_id: &str,
    user: u32,
    who: &str,
) -> Result<&'a SaveEntry, String> {
    let all: Vec<&SaveEntry> = saves
        .iter()
        .filter(|s| s.title_id.eq_ignore_ascii_case(title_id) && s.user_id as u32 == user)
        .collect();
    if let Some(s) = all.iter().find(|s| s.kind == "ps5") {
        return Ok(*s);
    }
    if !all.is_empty() {
        return Err(format!(
            "{who}'s save of {title_id} is not a PS5 save: only PS5 saves can be copied"
        ));
    }
    Err(format!("{who} has no save of {title_id}"))
}

/// A PS4 save can't be entered in a user's save database, so it needs one of theirs to go into.
pub(crate) const PS4_NOT_MADE_THEIRS: &str =
    "This backup is a PS4 save: only a PS5 save can be made another user's.";

/// The error when the user a save goes to has none of the game yet.
fn no_target_save(title_id: &str) -> String {
    format!(
        "The other user has no save of {title_id} yet. Start the game once as that user and save, then try again."
    )
}

fn target_save<'a>(
    saves: &'a [SaveEntry],
    title_id: &str,
    user: u32,
) -> Result<&'a SaveEntry, String> {
    ps5_save_of(saves, title_id, user, "The other user").map_err(|e| {
        if e.ends_with(&format!("has no save of {title_id}")) {
            no_target_save(title_id)
        } else {
            e
        }
    })
}

/// `target_save`, None when the user has no save of the game at all.
fn target_or_none<'a>(
    saves: &'a [SaveEntry],
    title_id: &str,
    user: u32,
) -> Result<Option<&'a SaveEntry>, String> {
    match target_save(saves, title_id, user) {
        Ok(to) => Ok(Some(to)),
        Err(e) if e == no_target_save(title_id) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The tag of the backup of the save a copy sends whole (`copy_whole`).
pub const COPY_SOURCE_TAG: &str = "copysource";

/// Whether a copy of `from` (on `src`) into `to` (on `dst`; None: no save of the game there) has
/// to add save slots: Some(the images the target lacks) when it does. A save's files only go
/// into an image the target has, so those are added whole and made theirs (`copy_whole`). Err,
/// changing nothing, when the helper there can't do that.
fn adds_slots(
    src: &dyn Console,
    dst: &dyn Console,
    title_id: &str,
    from: &SaveEntry,
    to: Option<&SaveEntry>,
) -> Result<Option<Vec<String>>, Failed> {
    let images = src.images(&from.path)?;
    let missing = match to {
        Some(to) => lacking(&images, &dst.images(&to.path)?),
        None => images,
    };
    if missing.is_empty() {
        return Ok(None);
    }
    if !dst.can_make_owner() {
        return Err(match to {
            Some(_) => missing_error(title_id, "the other user", missing, Slots::Helper),
            None => no_target_save(title_id).into(),
        });
    }
    Ok(Some(missing))
}

/// Copies `from` (on `src`) into `to_user`'s saves on `dst` as whole images made theirs, for a
/// target lacking some of its slots (a game that names every save its own way, like The Witcher
/// 3, never makes the same slot for another user). The source is backed up (tagged
/// `copysource`), and that backup goes in as Restore to another user puts one in: the target's
/// slots of other names stay, theirs of the same name are replaced, and their save folder is
/// backed up first and put back if a step fails.
fn copy_whole(
    src: &dyn Console,
    dst: &dyn Console,
    title_id: &str,
    from: &SaveEntry,
    to_user: u32,
    added: Vec<String>,
) -> Result<Done, Failed> {
    crate::log_info!(
        "save copy: {title_id} goes to user {to_user:08x} as whole images, adding {}",
        added.join(", ")
    );
    let zip = src
        .back_up(from, COPY_SOURCE_TAG)
        .map_err(|e| format!("could not take a copy of the save to send: {e}"))?;
    let file = zip
        .file_name()
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_default();
    let d = put_backup(dst, title_id, &file, &zip, to_user, Trust::Here)?;
    Ok(Done {
        from: from.path.clone(),
        ..d
    })
}

/// Parts in `from` that `to` lacks (names), each image matched by name.
fn lacking(from: &[String], to: &[String]) -> Vec<String> {
    from.iter().filter(|f| !to.contains(f)).cloned().collect()
}

#[derive(Debug, Clone, Deserialize)]
pub struct CopyBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
    pub from_user: u32,
    pub to_user: u32,
}

/// What a copy or restore put where: the source (a folder or a backup file), the target folder
/// and the images replaced.
#[derive(Debug, Clone, PartialEq)]
pub struct Done {
    pub from: String,
    pub to: String,
    pub parts: Vec<String>,
    /// The game the save put in says it is of, where it was asked (`try_backup`).
    pub game: Option<SaveGame>,
}

/// Copies `from_user`'s PS5 save of `title_id`, every image of it, into `to_user`'s: shared, then
/// used (their folder backed up first, put back on failure).
pub fn copy_to_user(c: &dyn Console, b: &CopyBody) -> Result<Done, Failed> {
    let _op = hold(&[c]);
    let title_id = b.title_id.trim().to_ascii_uppercase();
    if !plain(&title_id) {
        return Err("unexpected title ID".into());
    }
    if b.from_user == b.to_user {
        return Err("Pick another user: the save is already theirs.".into());
    }
    c.can_back_up()?;
    let saves = c.saves()?;
    let from = ps5_save_of(&saves, &title_id, b.from_user, "This user")?;
    let to = target_or_none(&saves, &title_id, b.to_user)?;
    checks(c, &title_id)?;
    if let Some(added) = adds_slots(c, c, &title_id, from, to)? {
        return copy_whole(c, c, &title_id, from, b.to_user, added);
    }
    let Some(to) = to else {
        return Err(no_target_save(&title_id).into());
    };
    let (_, zip) = share(c, &from.path)?;
    let parts = import_as(
        c,
        &to.path,
        b.to_user,
        "the other user",
        ZipIn::Bytes(&zip),
        None,
        None,
    )?;
    Ok(Done {
        from: from.path.clone(),
        to: to.path.clone(),
        parts,
        game: None,
    })
}

// ── another version of the game ─────────────────────────────────────────

/// The tag of the backup taken of a save before a convert replaced it.
pub const BEFORE_CONVERT_TAG: &str = "beforeconvert";

#[derive(Debug, Clone, Deserialize)]
pub struct ConvertBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub user: u32,
    /// The version the save is from (`CUSA01234`).
    pub from_title: String,
    /// The version it goes to (`CUSA05678`).
    pub to_title: String,
}

/// Copies `user`'s PS4 save of `from_title` over their save of `to_title`, another version of
/// the same game. The console loads a PS4 save as it is under another title ID, so its images and
/// keys are copied unchanged, on the console. The target must have a save with the same slots; it
/// is backed up first and put back if the copy fails.
pub fn convert_title(c: &dyn Console, b: &ConvertBody) -> Result<Done, Failed> {
    let _op = hold(&[c]);
    let from_title = b.from_title.trim().to_ascii_uppercase();
    let to_title = b.to_title.trim().to_ascii_uppercase();
    if !plain(&from_title) || !plain(&to_title) {
        return Err("unexpected title ID".into());
    }
    if from_title == to_title {
        return Err("Pick another version of the game.".into());
    }
    c.can_back_up()?;
    let saves = c.saves()?;
    let ps4_save = |title: &str| {
        saves.iter().find(|s| {
            s.kind == "ps4" && s.user_id as u32 == b.user && s.title_id.eq_ignore_ascii_case(title)
        })
    };
    let from = ps4_save(&from_title)
        .ok_or_else(|| format!("This user has no PS4 save of {from_title}"))?;
    let to = ps4_save(&to_title).ok_or_else(|| {
        format!("This user has no PS4 save of {to_title} yet. Start {to_title} once as this user and save, then try again.")
    })?;
    checks(c, &from_title)?;
    checks(c, &to_title)?;
    let images = c.images(&from.path)?;
    if images.is_empty() {
        return Err(format!("{from_title}'s save has no save image").into());
    }
    let missing = lacking(&images, &c.images(&to.path)?);
    if !missing.is_empty() {
        let labels: Vec<String> = missing.iter().map(|m| part_label(m)).collect();
        return Err(Failed {
            msg: format!(
                "{to_title} has no save slot {} yet. Start {to_title} as this user and save in it, then try again.",
                labels.join(", ")
            ),
            missing,
        });
    }
    // Each image goes with its sealed key, `<name>.bin`.
    let mut names = Vec::new();
    for image in &images {
        let key = format!("{}.bin", image.strip_prefix("sdimg_").unwrap_or(image));
        if c.image_size(&format!("{}/{key}", from.path))?.is_none() {
            return Err(format!("{from_title}'s save has no {key}").into());
        }
        names.extend([image.clone(), key]);
    }
    let backup = c
        .back_up(to, BEFORE_CONVERT_TAG)
        .map_err(|e| format!("could not back up the save there first: {e}"))?;
    c.copy_over(&from.path, &names, &to.path).map_err(|why| {
        match undo(c, &to_title, &backup, &to.path, b.user) {
            Ok(()) => format!("{why}. The save there before was put back."),
            Err(then) => format!("{why}. {then}"),
        }
    })?;
    Ok(Done {
        from: from.path.clone(),
        to: to.path.clone(),
        parts: images,
        game: None,
    })
}

/// Puts the backup zip `zip` (a backup of `title_id` by another user) into `to_user`'s save of
/// the game, every image of it: their save is backed up, the backup goes into their folder as it
/// is so the console can open it, it is shared from there, their save is put back, and the shared
/// files used in it.
pub fn restore_to_user(
    c: &dyn Console,
    title_id: &str,
    file: &str,
    zip: &Path,
    to_user: u32,
) -> Result<Done, Failed> {
    let _op = hold(&[c]);
    let title_id = title_id.trim().to_ascii_uppercase();
    if !plain(&title_id) || !plain(file) || !file.ends_with(".zip") {
        return Err("unexpected backup name".into());
    }
    let (from_user, _) = local::parse_backup_name(&title_id, file)
        .ok_or_else(|| format!("{file} is not a backup of {title_id}"))?;
    // On another PS5 the same user ID is not the same user.
    let elsewhere = made_elsewhere(c, zip);
    if from_user == to_user && !elsewhere {
        return Err("This backup is already this user's: use Restore.".into());
    }
    put_backup(c, &title_id, file, zip, to_user, Trust::of(elsewhere))
}

/// Whether the backup `zip` says it was made on another PS5 than `c`. One that does not say where
/// it was made, or a PS5 that does not say which it is (both with Remote Play off), is not.
fn made_elsewhere(c: &dyn Console, zip: &Path) -> bool {
    match (local::backup_console(zip), c.identity()) {
        (Some(made), Some(here)) => !crate::save_layout::same_console_id(&made, &here),
        _ => false,
    }
}

/// The refusal of a PS4 save for another PS5: as Copy to another console, which has none either.
pub(crate) const PS4_OTHER_PS5: &str =
    "This is a PS4 save, and a PS4 save can't be put on another PS5 this way yet. Nothing was changed.";

/// Puts the backup zip `zip`, made on another PS5, into `to_user`'s save of the game on `c`
/// (#1101): that PS5 can be off. The person says it is from another PS5, so a backup that does
/// not say where it was made (Remote Play was off there) is taken for one: it is tried first and
/// made theirs, never put in as it is, which is also right for a backup of this PS5's own. One
/// known to be this PS5's goes the way it would here.
pub fn restore_to_console(
    c: &dyn Console,
    title_id: &str,
    file: &str,
    zip: &Path,
    to_user: u32,
) -> Result<Done, Failed> {
    to_console(c, title_id, file, zip, to_user, Trust::Elsewhere)
}

/// [`restore_to_console`] for save files that are in no backup of this app's, zipped as one
/// (`save_loose`). Which game they are of is only what a folder's name or the person says, and
/// most games call their main image the same (`sdimg_sce_sdmemory`): another game's would open
/// and replace this game's save. So the save itself is asked once it is on the PS5 to be tried,
/// and one that names another game is refused there (`try_backup`).
pub fn restore_files_to_console(
    c: &dyn Console,
    title_id: &str,
    file: &str,
    zip: &Path,
    to_user: u32,
) -> Result<Done, Failed> {
    to_console(c, title_id, file, zip, to_user, Trust::Loose)
}

fn to_console(
    c: &dyn Console,
    title_id: &str,
    file: &str,
    zip: &Path,
    to_user: u32,
    trust: Trust,
) -> Result<Done, Failed> {
    let _op = hold(&[c]);
    let title_id = title_id.trim().to_ascii_uppercase();
    if !plain(&title_id) || !plain(file) || !file.ends_with(".zip") {
        return Err("unexpected backup name".into());
    }
    if local::parse_backup_name(&title_id, file).is_none() {
        return Err(format!("{file} is not a backup of {title_id}").into());
    }
    if title_id.starts_with("CUSA") {
        return Err(PS4_OTHER_PS5.into());
    }
    let here = c.identity();
    let own = local::backup_console(zip)
        .zip(here)
        .is_some_and(|(made, here)| crate::save_layout::same_console_id(&made, &here));
    if own {
        return restore_to_user(c, &title_id, file, zip, to_user);
    }
    put_backup(c, &title_id, file, zip, to_user, trust)
}

/// `restore_to_user` for a backup whose owner is not asked: one from a user this console no
/// longer has (a factory reset gives every user a new ID and account), one that does not say
/// whose it is, or one going to a user with no save of the game, which only becomes theirs once
/// it is made theirs (`restore_owned`). `file` names the backup in what is done.
pub(crate) fn restore_backup_into(
    c: &dyn Console,
    title_id: &str,
    file: &str,
    zip: &Path,
    to_user: u32,
) -> Result<Done, Failed> {
    let title_id = title_id.trim().to_ascii_uppercase();
    if !plain(&title_id) || !plain(file) || !file.ends_with(".zip") {
        return Err("unexpected backup name".into());
    }
    put_backup(
        c,
        &title_id,
        file,
        zip,
        to_user,
        Trust::of(made_elsewhere(c, zip)),
    )
}

/// What a restore does before it trusts the backup it puts in.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Trust {
    /// Made on this PS5, as far as anyone knows: put in the way that is measured, and tried first
    /// all the same when its note names another firmware.
    Here,
    /// From another PS5: opened on this one from a folder of its own before the target's save is
    /// touched (`try_backup`).
    Elsewhere,
    /// Save files that are in no backup: as `Elsewhere`, and the save is asked which game it is
    /// of, since nothing else says.
    Loose,
}

impl Trust {
    fn of(made_elsewhere: bool) -> Trust {
        match made_elsewhere {
            true => Trust::Elsewhere,
            false => Trust::Here,
        }
    }

    /// Where the backup is from, for the engine log and the bug report.
    fn said(self) -> &'static str {
        match self {
            Trust::Here => "this PS5, as far as known",
            Trust::Elsewhere => "another PS5",
            Trust::Loose => "save files in no backup",
        }
    }
}

/// The way a restore puts a backup in, for the engine log and the bug report.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Route {
    /// Stopped before a way was taken.
    #[default]
    None,
    /// The way a backup of this PS5 goes in: its sealed images, opened in the user's own folder.
    Sealed,
    /// Opened first in a folder of its own (`try_backup`).
    TriedFirst,
    /// From its copy for other PS5s (`use_openable`).
    Openable,
}

impl Route {
    fn said(self) -> &'static str {
        match self {
            Route::None => "stopped before a way was taken",
            Route::Sealed => "sealed, the way a backup of this PS5 goes in",
            Route::TriedFirst => "opened first in a folder of its own",
            Route::Openable => "from its copy for other PS5s",
        }
    }
}

/// How a failed open of a save image is taken, for the engine log: only the PS5 refusing the
/// image (`wont_open`) is a matter of which PS5 and firmware it is.
fn open_failure(refused: bool) -> &'static str {
    match refused {
        true => "the PS5 refused the image: counted as \"this PS5 can't open it\"",
        false => "not a refusal of the image: not counted as \"this PS5 can't open it\"",
    }
}

/// What a restore has done so far, for its last line in the engine log and for the bug report.
#[derive(Default)]
struct Told {
    route: Cell<Route>,
    /// The firmware here, and the backup's.
    firmwares: RefCell<(Option<String>, Option<String>)>,
}

/// What the last restore of a backup did, for the bug report (`/api/diag/features`): no path,
/// no address and no name of a person.
#[derive(Clone, Debug, Serialize)]
struct LastRestore {
    at_ms: u64,
    title_id: String,
    /// Where the backup was from (`Trust::said`).
    from: &'static str,
    route: Route,
    firmware_here: Option<String>,
    firmware_backup: Option<String>,
    ok: bool,
    /// Why it stopped, as the person was told, without local paths and addresses.
    error: Option<String>,
}

fn last_restore() -> &'static Mutex<Option<LastRestore>> {
    static LAST: OnceLock<Mutex<Option<LastRestore>>> = OnceLock::new();
    LAST.get_or_init(Default::default)
}

/// The bug report's part: the last restore of a backup since the engine started, or null.
pub(crate) fn diag_summary() -> Value {
    json!(*last_restore().lock().unwrap_or_else(|e| e.into_inner()))
}

impl Told {
    /// The restore's last line in the engine log, and what the bug report keeps of it.
    fn end(&self, title_id: &str, trust: Trust, result: &Result<Done, Failed>) {
        let route = self.route.get();
        match result {
            Ok(d) => tell(
                false,
                format!(
                    "save restore: {title_id}: done, {} ({} part(s))",
                    route.said(),
                    d.parts.len()
                ),
            ),
            Err(e) => tell(
                true,
                format!(
                    "save restore: {title_id}: not restored, {}: {}",
                    route.said(),
                    brief(&e.msg)
                ),
            ),
        }
        let (firmware_here, firmware_backup) = self.firmwares.borrow().clone();
        let last = LastRestore {
            at_ms: local::now_ms(),
            title_id: title_id.to_string(),
            from: trust.said(),
            route,
            firmware_here,
            firmware_backup,
            ok: result.is_ok(),
            error: result
                .as_ref()
                .err()
                .map(|e| crate::telemetry::scrub(&brief(&e.msg))),
        };
        #[cfg(test)]
        LAST_TOLD.with(|l| *l.borrow_mut() = json!(last));
        *last_restore().lock().unwrap_or_else(|e| e.into_inner()) = Some(last);
    }
}

/// `restore_to_user` once the backup is known to be another user's (`title_id` checked
/// already); `file` names the backup in what is done. `trust`: whether it is opened here from a
/// folder of its own before the target's save is touched (`try_backup`).
fn put_backup(
    c: &dyn Console,
    title_id: &str,
    file: &str,
    zip: &Path,
    to_user: u32,
    trust: Trust,
) -> Result<Done, Failed> {
    let told = Told::default();
    let result = put_backup_told(c, title_id, file, zip, to_user, trust, &told);
    told.end(title_id, trust, &result);
    result
}

/// [`put_backup`]; `told` takes the way it went.
fn put_backup_told(
    c: &dyn Console,
    title_id: &str,
    file: &str,
    zip: &Path,
    to_user: u32,
    trust: Trust,
    told: &Told,
) -> Result<Done, Failed> {
    let _op = hold(&[c]);
    let try_first = trust != Trust::Here;
    let title_id = title_id.to_string();
    // A save image is not tied to the PS5 that made it (measured between two on FW 13.60, #809).
    // Between two firmwares nobody has looked, hence `try_first`.
    let saves = c.saves()?;
    let to = match target_save(&saves, &title_id, to_user) {
        Ok(to) => Some(to.clone()),
        // No save of the game there: the backup's own images become theirs (`restore_owned`).
        Err(e) if e == no_target_save(&title_id) => None,
        Err(e) => return Err(e.into()),
    };
    if to.is_some() {
        c.can_back_up()?;
    }
    checks(c, &title_id)?;
    let tmp = make_temp_dir(&title_id)?;
    let tmp_s = tmp.to_string_lossy().into_owned();
    // The game the save says it is of, where it is asked (`Trust::Loose`).
    let mut game: Option<SaveGame> = None;
    let result = (|| {
        // Check and unpack the backup before anything on the console changes.
        unzip_strict(zip, &tmp, &title_id).map_err(|e| format!("unzip: {e:#}"))?;
        let src = tmp.join(&title_id);
        restore_prepare(&src).map_err(|e| format!("prepare: {e:#}"))?;
        let in_backup = image_names(
            &std::fs::read_dir(&src)
                .map_err(|e| format!("the backup: {e}"))?
                .filter_map(|e| e.ok())
                .map(|e| {
                    let dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                    json!({ "name": e.file_name().to_string_lossy(), "kind": if dir { "dir" } else { "file" } })
                })
                .collect::<Vec<_>>(),
        );
        if in_backup.is_empty() {
            return Err("the backup has no save image".into());
        }
        let missing = match &to {
            Some(to) => lacking(&in_backup, &c.images(&to.path)?),
            None => in_backup.clone(),
        };
        if !missing.is_empty() && !c.can_make_owner() {
            return Err(match &to {
                Some(_) => missing_error(&title_id, "the other user", missing, Slots::Helper),
                None => no_target_save(&title_id).into(),
            });
        }
        // Known to be from another firmware, also of this PS5's own from before an update: opened
        // away from the saves first too.
        let firmwares = Firmwares {
            made: crate::save_about::firmware_of(zip),
            here: c.firmware(),
        };
        let other_firmware =
            firmwares.differ() && !in_backup.iter().any(|i| ps4_image(&src.join(i)));
        let backup = Backup {
            title_id: &title_id,
            zip,
            images: &in_backup,
            missing: &missing,
            to: to.as_ref(),
            to_user,
            firmwares: &firmwares,
        };
        let mut tried = try_first || other_firmware;
        let copying = ps5upload_core::save_archive::backup_tag(file) == Some(COPY_SOURCE_TAG);
        *told.firmwares.borrow_mut() = (firmwares.here.clone(), firmwares.made.clone());
        told.route.set(match tried {
            true => Route::TriedFirst,
            false => Route::Sealed,
        });
        tell(
            false,
            format!(
                "save restore: {title_id}: {file} for user {to_user:08x}, from {}: {} ({}); {}; {} image(s), {} of them not in the user's save",
                trust.said(),
                told.route.get().said(),
                match (try_first, other_firmware) {
                    (true, _) => "it is not known to be this PS5's",
                    (false, true) => "its note names another firmware",
                    (false, false) => "nothing says it is from elsewhere",
                },
                firmwares.said(),
                in_backup.len(),
                missing.len()
            ),
        );
        if tried {
            if in_backup.iter().any(|i| ps4_image(&src.join(i))) {
                return Err(PS4_OTHER_PS5.into());
            }
            if !missing.is_empty() && !c.user_has_saves(to_user)? {
                return Err(NO_SAVED_DATA.into());
            }
            drop_console_copies(&src)?;
            let out = tmp.join("opened");
            let ask_game = trust == Trust::Loose;
            match try_backup(c, &backup, &src, &out.join(&title_id), ask_game) {
                Ok(own) => {
                    game = own;
                    // That took a while: the game may have been started meanwhile.
                    checks(c, &title_id)?;
                    if let (Some(to), true) = (&to, missing.is_empty()) {
                        let shared = zip_shared(&out, &title_id, &in_backup)?;
                        return import_as(
                            c,
                            &to.path,
                            to_user,
                            "the other user",
                            ZipIn::File(&shared),
                            None,
                            None,
                        );
                    }
                }
                Err(e) if e.why == TryEnd::WontOpen => {
                    return use_openable(c, &backup, None, e.msg, told)
                }
                // Tried only because its note names another firmware: a backup of this PS5's own
                // from before an update or a reset. Trying one first has never run on a real PS5,
                // and such a backup went in the way below until 14.0.21, which is the measured
                // one. So a try that fails for a reason of its own (the PS5 did not refuse the
                // image) stops nothing: nothing of any save was touched, and it goes in as before.
                Err(e) if !try_first && e.why == TryEnd::Other => {
                    tell(
                        true,
                        format!(
                            "save restore: {title_id}: it was tried first only because its note names another firmware, and the try failed by itself: going on {}",
                            Route::Sealed.said()
                        ),
                    );
                    told.route.set(Route::Sealed);
                    tried = false;
                }
                Err(e) => return Err(e.msg.into()),
            }
        }
        if !missing.is_empty() {
            // The files of a save can only go into an image the user has. With one missing, the
            // backup's images go in whole and are made theirs.
            return restore_owned(
                c,
                &title_id,
                &src,
                to.as_ref(),
                to_user,
                &in_backup,
                &missing,
            )
            .inspect_err(|e| {
                tell(
                    true,
                    format!(
                        "save restore: {title_id}: its images did not go in whole ({}); the user's saves are as before: {}: {}",
                        open_failure(wont_open(&e.failed.msg)),
                        match e.as_before {
                            true => "yes",
                            false => "NO",
                        },
                        brief(&e.failed.msg)
                    ),
                )
            })
            .or_else(|e| match (&to, e.failed.msg == OWNER_UNSUPPORTED) {
                (Some(_), true) => Err(missing_error(
                    &title_id,
                    "the other user",
                    missing.clone(),
                    Slots::Helper,
                )),
                (None, true) => Err(no_target_save(&title_id).into()),
                // The slots are still missing, and this only says what can be done about it:
                // so only when everything is back as it was. With the save there before not
                // put back, that is the one thing to see to, and "start the game and save" would
                // have the game write over what is in its place.
                // Not when it opened a moment ago, or is no backup but a copy being made.
                _ if e.as_before && !tried && !copying && wont_open(&e.failed.msg) => {
                    let why = with_rest(firmwares.cannot_open(), &e.failed.msg);
                    use_openable(c, &backup, None, why, told)
                }
                _ => Err(e.failed),
            });
        }
        let Some(to) = to.clone() else {
            return Err(no_target_save(&title_id).into());
        };
        let theirs = c
            .back_up(&to, BEFORE_COPY_TAG)
            .map_err(|e| format!("could not back up the save there first: {e}"))?;
        // The backup in the target's folder, opened from there and taken out decrypted.
        let sealed = std::cell::Cell::new(false);
        let shared = (|| {
            c.put_raw(&title_id, &src, &to.path, to_user)?;
            share(c, &to.path).map(|(_, z)| z).map_err(|e| {
                // Where it was made is not the reason (another PS5's save opens here, #809), so
                // the message does not guess one. And only the PS5 refusing the image is "this
                // PS5 can't open it": a full drive, a helper being stopped or a timeout is not.
                tell(
                    true,
                    format!(
                        "save restore: {title_id}: it did not open in the user's own folder ({}): {}; {}",
                        open_failure(wont_open(&e)),
                        brief(&e),
                        firmwares.said()
                    ),
                );
                if wont_open(&e) {
                    sealed.set(true);
                    firmwares.cannot_open()
                } else {
                    format!("the backup could not be read on this PS5: {e}")
                }
            })
        })();
        // Their own save back, whatever happened.
        let back = undo(c, &title_id, &theirs, &to.path, to_user);
        match (shared, back) {
            (Ok(zip), Ok(())) => import_as(
                c,
                &to.path,
                to_user,
                "the other user",
                ZipIn::Bytes(&zip),
                Some(&theirs),
                None,
            ),
            (Err(why), Ok(())) => {
                let why = format!("{why}. The save there before was put back.");
                match sealed.get() {
                    // Only now that their own save is back in place.
                    true => use_openable(c, &backup, Some(&theirs), why, told),
                    false => Err(why.into()),
                }
            }
            (shared, Err(then)) => {
                let why = shared.err().unwrap_or_else(|| "copy stopped".into());
                Err(format!("{why}. {then}").into())
            }
        }
    })();
    let _ = cleanup_temp_dir(&tmp_s);
    result.map(|parts| Done {
        from: file.to_string(),
        to: to
            .map(|t| t.path)
            .unwrap_or_else(|| save_folder_of(to_user, &title_id)),
        parts,
        game,
    })
}

/// Where a backup from another PS5 is opened to see whether it opens (`try_backup`): among
/// `user`'s saves, where an image from another PS5 was seen to open (#809), and hidden, so that
/// nothing lists it as a save. One per game: two apps can restore two games of a user at once, and
/// images of different games have the same names.
fn try_folder(user: u32, title_id: &str) -> String {
    format!("/user/home/{user:08x}/savedata_prospero/.ps5upload_try_{title_id}")
}

/// The backup a restore is putting in, and where it goes.
struct Backup<'a> {
    title_id: &'a str,
    zip: &'a Path,
    images: &'a [String],
    /// Those of `images` the target lacks.
    missing: &'a [String],
    to: Option<&'a SaveEntry>,
    to_user: u32,
    firmwares: &'a Firmwares,
}

/// The firmware a backup was made on and the one of the PS5 it goes to, where known.
struct Firmwares {
    made: Option<String>,
    here: Option<String>,
}

impl Firmwares {
    fn differ(&self) -> bool {
        self.made.is_some() && self.here.is_some() && self.made != self.here
    }

    /// Both, for the engine log: "firmware here 13.60, the backup's 12.40".
    fn said(&self) -> String {
        let or = |f: &Option<String>| f.clone().unwrap_or_else(|| "not known".into());
        format!(
            "firmware here {}, the backup's {}",
            or(&self.here),
            or(&self.made)
        )
    }

    /// "this PS5 (firmware 12.40) can't open the backup, …": what is known, and no guess.
    fn cannot_open(&self) -> String {
        let here = match &self.here {
            Some(h) => format!("this PS5 (firmware {h})"),
            None => "this PS5".to_string(),
        };
        let made = match &self.made {
            Some(m) if self.made == self.here => format!("made on the same firmware, {m}"),
            Some(m) => format!("made on firmware {m}"),
            None => "which doesn't say what firmware it was made on".to_string(),
        };
        format!("{here} can't open the backup, {made}")
    }

    /// What to do about a backup this PS5 can't open and that has no openable copy.
    fn next_step(&self) -> String {
        if self.made.is_some() && self.made == self.here {
            return "Try another backup of this game.".into();
        }
        let on = match &self.made {
            Some(m) => format!("a PS5 with firmware {m}"),
            None => "the PS5 it is from".to_string(),
        };
        format!(
            "This backup has no copy for other PS5s. Try to restore it on {on}, then bring the save here from there: Copy to… › Save as a file for a friend or another PS5."
        )
    }
}

/// Whether `e`, from the helper, says the PS5 would not open a save image.
fn wont_open(e: &str) -> bool {
    e.contains("save_mount_failed") || e.contains("save_key_unseal_failed")
}

/// `e` without the helper's own answer in it (`: payload rejected …: {…}`), which is for the log.
fn for_person(e: &str) -> String {
    match e.split_once("payload rejected ") {
        Some((before, answer)) => {
            let after = answer.rfind('}').map_or("", |end| &answer[end + 1..]);
            format!("{}{after}", before.trim_end_matches([' ', ':']))
        }
        None => e.to_string(),
    }
}

/// `why`, and what `e` says besides the helper's own answer: what became of the saves there.
fn with_rest(why: String, e: &str) -> String {
    let rest = for_person(e);
    let rest = rest.trim_matches(|c: char| c.is_whitespace() || ":;,.(".contains(c));
    if rest.is_empty() {
        format!("{why}.")
    } else {
        format!("{why}. {rest}.")
    }
}

/// Restores `b`, whose sealed images this PS5 can't open (`why`, a sentence that also says what
/// the saves there are now), from its openable copy: into the target's own save, as a shared save
/// goes in, their save backed up first (or `theirs`, a backup of it already taken) and put back
/// if a step fails. The target must have every image of it, since a copy holds only the files
/// inside them. Err, with nothing changed, says what the person can do instead.
fn use_openable(
    c: &dyn Console,
    b: &Backup<'_>,
    theirs: Option<&Path>,
    why: String,
    told: &Told,
) -> Result<Vec<String>, Failed> {
    let title_id = b.title_id;
    // Why the copy can't be put in, in the engine log: it is the last way there is.
    let no_way = |what: &str| {
        tell(
            true,
            format!(
                "save restore: {title_id}: this PS5 can't open the backup, and {what}; {}",
                b.firmwares.said()
            ),
        )
    };
    let copy = match c.openable(b.zip, b.title_id) {
        Ok(Some(copy)) => copy,
        Ok(None) => {
            no_way("it has no copy for other PS5s");
            return Err(format!("{why} {}", b.firmwares.next_step()).into());
        }
        // There is one, and it did not come: that is not "this backup has no copy".
        Err(e) => {
            no_way(&format!(
                "its copy for other PS5s could not be fetched ({})",
                brief(&e)
            ));
            return Err(format!(
                "{why} Its copy for other PS5s is there but could not be fetched ({e}). Try again."
            )
            .into());
        }
    };
    // One of other images is not this backup's.
    let same = shared_images(&copy, b.title_id).is_some_and(|mut names| {
        names.sort();
        names == b.images
    });
    if !same {
        no_way("its copy for other PS5s is damaged or of other images");
        return Err(format!(
            "{why} Its copy for other PS5s can't be used either: it is damaged, or not of this backup. Try another backup of this game."
        )
        .into());
    }
    let (Some(to), true) = (b.to, b.missing.is_empty()) else {
        no_way(&match b.to {
            None => "its copy for other PS5s has no save to go into: the user has none of the game".to_string(),
            Some(_) => format!(
                "its copy for other PS5s has no save to go into: the user's save lacks {} of its image(s)",
                b.missing.len()
            ),
        });
        let what = match b.to {
            None => format!(
                "this user has no save of {title_id} yet. Start the game once as them and save"
            ),
            Some(_) => {
                let labels: Vec<String> = b.missing.iter().map(|m| part_label(m)).collect();
                format!(
                    "this user's save of {title_id} doesn't have {} yet. Start the game as them and save there",
                    labels.join(", ")
                )
            }
        };
        // As `missing_error`: saving again makes no slot of the same name in a game that names
        // every save its own way, so that advice must not be all there is.
        return Err(format!(
            "{why} The backup has a copy this PS5 can use, but it only goes into a save the user already has, and {what}, then restore again. If the game gives every save a name of its own, saving there can't help: this backup then needs a PS5 that can open it."
        )
        .into());
    };
    tell(
        false,
        format!(
            "save restore: {title_id}: this PS5 can't open the backup, so its copy for other PS5s goes in instead; {}",
            b.firmwares.said()
        ),
    );
    told.route.set(Route::Openable);
    import_as(
        c,
        &to.path,
        b.to_user,
        "the other user",
        ZipIn::File(&copy),
        theirs,
        None,
    )
}

/// The images a shared save's zip says it holds, without unpacking it; None for anything else.
fn shared_images(zip: &Path, title_id: &str) -> Option<Vec<String>> {
    use std::io::Read;
    let mut archive = zip::ZipArchive::new(std::fs::File::open(zip).ok()?).ok()?;
    let entry = archive
        .by_name(&format!("{title_id}/{SHARE_MANIFEST}"))
        .ok()?;
    let mut text = Vec::new();
    entry.take(1 << 20).read_to_end(&mut text).ok()?;
    let manifest: Value = serde_json::from_slice(&text).ok()?;
    let is = |key: &str, want: &str| manifest.get(key).and_then(Value::as_str) == Some(want);
    if !is("title_id", title_id) || !is("kind", SHARE_KIND) {
        return None;
    }
    manifest
        .get("images")?
        .as_array()?
        .iter()
        .map(|n| n.as_str().map(String::from))
        .collect()
}

/// Why `try_backup` stopped.
struct TryFailed {
    msg: String,
    why: TryEnd,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum TryEnd {
    /// The PS5 would not open a sealed image (`wont_open`).
    WontOpen,
    /// The save says it is of another game than the one it was to go to.
    OtherGame,
    /// Anything else, which is about this one try: a full drive, a helper being stopped, a
    /// connection that broke.
    Other,
}

impl TryEnd {
    fn said(self) -> &'static str {
        match self {
            TryEnd::WontOpen => open_failure(true),
            TryEnd::OtherGame => "the save is of another game than the one picked",
            TryEnd::Other => open_failure(false),
        }
    }
}

/// The game the save read out into `dir` names in its own `sce_sys/param.sfo`; None when that
/// names none (a save that says it in the part the console reads keeps an empty one there).
fn game_in(dir: &Path) -> Option<SaveGame> {
    let bytes = std::fs::read(dir.join(SYS_DIR).join("param.sfo")).ok()?;
    let keys = ps5upload_core::game_meta::parse_sfo_string_keys(&bytes).ok()?;
    let name = keys.get("MAINTITLE").or_else(|| keys.get("TITLE"));
    SaveGame::of(
        keys.get("TITLE_ID")?,
        name.map(String::as_str).unwrap_or_default(),
    )
}

/// The refusal of save files that say they are of another game than `title_id`, naming both; None
/// when they say this one, or say nothing.
fn other_game(c: &dyn Console, title_id: &str, own: Option<&SaveGame>) -> Option<String> {
    let own = own.filter(|g| g.title_id != title_id)?;
    let name = c
        .host()
        .and_then(|h| local::game_name(h, title_id))
        .unwrap_or_default();
    let asked = SaveGame::of(title_id, &name).map_or_else(|| title_id.to_string(), |g| g.shown());
    Some(format!(
        "these save files are of {}, not of {asked}. Pick that game for them instead",
        own.shown()
    ))
}

/// Opens every image of the unpacked backup `src` on `c`, from a folder of its own that is removed
/// again, and takes their files out into `out/<image>/` (without the first owner's sce_sys).
/// Nothing of any save there is touched: an Err says so. `ask_game`: each save is asked which
/// game it is of, and one of another game than `b.title_id` is refused; the game they name.
fn try_backup(
    c: &dyn Console,
    b: &Backup<'_>,
    src: &Path,
    out: &Path,
    ask_game: bool,
) -> Result<Option<SaveGame>, TryFailed> {
    let folder = try_folder(b.to_user, b.title_id);
    let mut why = TryEnd::Other;
    let tried = (|| {
        std::fs::create_dir_all(out).map_err(|e| format!("copy: {e}"))?;
        c.put_try(src, &folder)
            .map_err(|e| format!("the backup could not be sent to the PS5 to try it: {e}"))?;
        let mut game: Option<SaveGame> = None;
        for i in b.images {
            let image = format!("{folder}/{i}");
            let dest = out.join(i);
            // Asked before it is opened where the image says it itself, else of the files read.
            let mut own = ask_game.then(|| c.game_of(&image)).flatten();
            if let Some(refusal) = other_game(c, b.title_id, own.as_ref()) {
                why = TryEnd::OtherGame;
                return Err(refusal);
            }
            read_image(c, &image, &dest).map_err(|e| {
                // Only the PS5 refusing the image is "this PS5 can't open it".
                if wont_open(&e) {
                    why = TryEnd::WontOpen;
                    format!("{} ({}: {e})", b.firmwares.cannot_open(), part_label(i))
                } else {
                    format!("the backup could not be read on this PS5: {e}")
                }
            })?;
            if ask_game && own.is_none() {
                own = game_in(&dest);
                if let Some(refusal) = other_game(c, b.title_id, own.as_ref()) {
                    why = TryEnd::OtherGame;
                    return Err(refusal);
                }
            }
            let _ = std::fs::remove_dir_all(dest.join(SYS_DIR));
            game = game.or(own);
        }
        Ok(game)
    })();
    if let Err(e) = c.drop_try(&folder) {
        crate::log_warn!("save copy: {folder} could not be removed: {e}");
    }
    let title_id = b.title_id;
    match &tried {
        // Which game the save itself says it is of, against the one picked.
        Ok(game) if ask_game => tell(
            false,
            format!(
                "save restore: {title_id}: opened in a folder of its own; the save itself names {}, picked {title_id}",
                game.as_ref().map_or("no game", |g| g.title_id.as_str())
            ),
        ),
        Ok(_) => tell(
            false,
            format!("save restore: {title_id}: opened in a folder of its own"),
        ),
        Err(e) => tell(
            true,
            format!(
                "save restore: {title_id}: it did not open in a folder of its own ({}): {}; {}",
                why.said(),
                brief(e),
                b.firmwares.said()
            ),
        ),
    }
    tried.map_err(|e: String| TryFailed {
        msg: format!(
            "{}. The saves on this PS5 were not touched.",
            for_person(&e)
        ),
        why,
    })
}

/// Takes the console's own backup copies (`sdimg_sce_bu_*`, still the first owner's) out of the
/// unpacked backup `src`: the console makes its own on the next save.
fn drop_console_copies(src: &Path) -> Result<(), String> {
    for e in std::fs::read_dir(src)
        .map_err(|e| format!("the backup: {e}"))?
        .flatten()
    {
        if is_console_backup_image(&e.file_name().to_string_lossy()) {
            let _ = std::fs::remove_file(e.path());
        }
    }
    Ok(())
}

/// The refusal for a user who has no save database on the PS5 yet.
const NO_SAVED_DATA: &str = "That user has no saved data on this PS5 yet, so a save can't be added for them. Start any PS5 game once as that user and save, then try again.";

/// Where user `user` keeps the PS5 saves of `title_id`.
fn save_folder_of(user: u32, title_id: &str) -> String {
    format!("/user/home/{user:08x}/savedata_prospero/{title_id}")
}

/// Whether the save image file `image` is a PS4 one (its first byte says so; a PS4 save's owner
/// is more than the account and user in its param.sfo, and is not changed here).
fn ps4_image(image: &Path) -> bool {
    use std::io::Read;
    let mut first = [0u8; 1];
    std::fs::File::open(image)
        .and_then(|mut f| f.read_exact(&mut first))
        .is_ok()
        && first[0] == 0x01
}

/// Puts the unpacked backup `src` into `to_user`'s save folder of the game as whole images and
/// makes each of them that user's (#809): for a user with no save of the game, or without some
/// of its images, whose own images the backup's files could not go into. `to`: their save folder
/// when they have one; it is backed up first and put back if a step fails, and a folder made
/// here is taken away again. `added`: the images of `images` they did not have. The console's own backup copies in the backup (`sdimg_sce_bu_*`,
/// still the first owner's) do not go across: the console makes its own on the next save.
fn restore_owned(
    c: &dyn Console,
    title_id: &str,
    src: &Path,
    to: Option<&SaveEntry>,
    to_user: u32,
    images: &[String],
    added: &[String],
) -> Result<Vec<String>, NotOwned> {
    if images.iter().any(|i| ps4_image(&src.join(i))) {
        return Err(PS4_NOT_MADE_THEIRS.into());
    }
    if !c.user_has_saves(to_user)? {
        return Err(NO_SAVED_DATA.into());
    }
    let folder = to
        .map(|t| t.path.clone())
        .unwrap_or_else(|| save_folder_of(to_user, title_id));
    // Not listed is not proof of "no save": the console leaves out a folder it could not read.
    // What is there is never written over without a backup, and only a folder made here goes
    // again when this fails.
    let made_folder = to.is_none()
        && match c.folder_filled(&folder)? {
            None => true,
            Some(false) => false,
            Some(true) => {
                return Err(format!("{folder} already holds a save that the PS5 did not list. Nothing was changed. Try again in a moment.").into())
            }
        };
    let theirs = match to {
        Some(to) => Some(
            c.back_up(to, BEFORE_COPY_TAG)
                .map_err(|e| format!("could not back up the save there first: {e}"))?,
        ),
        None => None,
    };
    drop_console_copies(src)?;
    let put = c.add_raw(src, &folder).and_then(|()| {
        images
            .iter()
            .try_for_each(|i| c.make_owner(&format!("{folder}/{i}")))
    });
    let Err(why) = put else {
        return Ok(images.to_vec());
    };
    // Back to how it was: what they had before (and no record of the images added), or nothing.
    // Their save going back and the added images going away are told apart: a failure taking
    // the images away must not hide that the save there before is back.
    let (msg, as_before) = match &theirs {
        Some(zip) => {
            let took = c.take_away(&folder, added, false);
            match (undo(c, title_id, zip, &folder, to_user), took) {
                (Ok(()), Ok(())) => (
                    format!("{why}. The save there before was put back."),
                    true,
                ),
                (Ok(()), Err(left)) => (
                    format!(
                        "{why}. The save there before was put back, but some added files could not be removed: {left}"
                    ),
                    false,
                ),
                (Err(then), _) => (format!("{why}. {then}"), false),
            }
        }
        None => match c.take_away(&folder, images, made_folder) {
            Ok(()) => (
                format!("{why}. Nothing was left in that user's saves."),
                true,
            ),
            Err(then) => (format!("{why}. {then}"), false),
        },
    };
    Err(NotOwned {
        failed: msg.into(),
        as_before,
    })
}

/// Why `restore_owned` stopped, and whether the user's saves are as they were before it: their
/// own save back in place (or still none), and nothing of the backup's left there.
struct NotOwned {
    failed: Failed,
    as_before: bool,
}

/// A refusal before anything was written.
impl<T: Into<Failed>> From<T> for NotOwned {
    fn from(refusal: T) -> Self {
        NotOwned {
            failed: refusal.into(),
            as_before: true,
        }
    }
}

// ── on a real console ───────────────────────────────────────────────────

/// A console, through the engine's own routes.
pub struct Live<'a> {
    host: &'a str,
    /// Where the copies for putting a save back live when backups go only to a server.
    scratch: ScratchDirs,
    /// With no backup folder set, where the save a restore replaces is kept. A console just reset
    /// has none set, and the person holds a backup in a folder they chose.
    keep_in: Option<PathBuf>,
    /// Gets the openable copy of the backup from where the backup is kept (a server, a PS5
    /// drive); None: it is on this computer, beside the backup.
    get_openable: Option<GetOpenable<'a>>,
}

/// Fetches the openable copy of a backup; its path here, None when there is none, Err when there
/// is one that did not come over whole.
pub(crate) type GetOpenable<'a> = &'a dyn Fn() -> Result<Option<PathBuf>, String>;

/// Temp folders removed when the change they were made for is over.
#[derive(Default)]
struct ScratchDirs(std::sync::Mutex<Vec<PathBuf>>);

impl Drop for ScratchDirs {
    fn drop(&mut self) {
        let dirs = self.0.get_mut().map(std::mem::take).unwrap_or_default();
        for dir in dirs {
            let _ = cleanup_temp_dir(&dir.to_string_lossy());
        }
    }
}

impl<'a> Live<'a> {
    pub fn new(host: &'a str) -> Self {
        Self {
            host,
            scratch: Default::default(),
            keep_in: None,
            get_openable: None,
        }
    }

    /// As it is, getting the openable copy of the backup it restores with `get`.
    pub(crate) fn getting(self, get: Option<GetOpenable<'a>>) -> Self {
        Self {
            get_openable: get,
            ..self
        }
    }

    /// As `new`, keeping replaced saves in `dir` if no backup folder is set.
    pub fn keeping_in(host: &'a str, dir: PathBuf) -> Self {
        Self {
            keep_in: Some(dir),
            ..Self::new(host)
        }
    }
}

impl Console for Live<'_> {
    fn host(&self) -> Option<&str> {
        Some(self.host)
    }
    fn identity(&self) -> Option<String> {
        local::console_identity(self.host)
    }
    fn firmware(&self) -> Option<String> {
        crate::save_about::firmware(self.host)
    }
    fn openable(&self, zip: &Path, title_id: &str) -> Result<Option<PathBuf>, String> {
        match self.get_openable {
            Some(get) => get(),
            None => Ok(crate::save_openable::beside(zip, title_id)),
        }
    }
    fn game_of(&self, image: &str) -> Option<SaveGame> {
        // Only what the image says without being opened (`block`); "none" for one that has no
        // such part, and an older helper has no such call.
        let info = owner_call(self.host, "info", image).ok()?;
        let block = info.get("block")?;
        let text = |key: &str| block.get(key).and_then(Value::as_str).unwrap_or_default();
        SaveGame::of(text("title_id"), text("main_title"))
    }
    fn saves(&self) -> Result<Vec<SaveEntry>, String> {
        local::list_all_saves(self.host)
    }
    fn running(&self, title_id: &str) -> Result<bool, String> {
        local::title_running(self.host, title_id)
    }
    fn save_open(&self) -> bool {
        local::a_save_is_open(self.host)
    }
    fn images(&self, folder: &str) -> Result<Vec<String>, String> {
        Ok(image_names(&local::folder_entries(self.host, folder)?))
    }
    fn image_size(&self, image: &str) -> Result<Option<u64>, String> {
        let name = image.rsplit('/').next().unwrap_or_default();
        Ok(local::folder_entries(self.host, local::folder_of(image))?
            .iter()
            .find(|e| e.get("name").and_then(Value::as_str) == Some(name))
            .and_then(|e| e.get("size").and_then(Value::as_u64))
            .filter(|n| *n > 0))
    }
    fn sys_bytes(&self, mount: &str) -> Result<u64, String> {
        // sce_sys holds files only (param.sfo, icon0.png, …).
        Ok(
            local::folder_entries(self.host, &format!("{mount}/{SYS_DIR}"))?
                .iter()
                .filter(|e| e.get("kind").and_then(Value::as_str) != Some("dir"))
                .filter_map(|e| e.get("size").and_then(Value::as_u64))
                .sum(),
        )
    }
    fn can_back_up(&self) -> Result<(), String> {
        if self.keep_in.is_none()
            && local::settings().dir.trim().is_empty()
            && !crate::save_backup_server::configured()
        {
            return Err("Choose a folder or a server for save backups first (Save Data › Automatic backups): the save there now is kept there before its files are replaced.".into());
        }
        Ok(())
    }
    fn back_up(&self, entry: &SaveEntry, tag: &str) -> Result<PathBuf, String> {
        let s = local::settings();
        if !s.dir.trim().is_empty() {
            return local::back_up_one(self.host, entry, &s.dir, s.keep, Some(tag), &|| Ok(()));
        }
        if let Some(dir) = &self.keep_in {
            return local::back_up_one(
                self.host,
                entry,
                &dir.to_string_lossy(),
                local::DEFAULT_KEEP,
                Some(tag),
                &|| Ok(()),
            );
        }
        // Backups go only to a server: kept there, with a copy here until this is over, to put
        // the save back from.
        let dir = make_temp_dir(&entry.title_id)?;
        if let Ok(mut held) = self.scratch.0.lock() {
            held.push(dir.clone());
        }
        let zip = local::back_up_one(
            self.host,
            entry,
            &dir.to_string_lossy(),
            1,
            Some(tag),
            &|| Ok(()),
        )?;
        crate::save_backup_server::keep_on_server(self.host, entry, &zip, tag)?;
        Ok(zip)
    }
    fn open_now(&self) -> Result<Option<String>, String> {
        local::save_open_image(self.host)
    }
    fn open_image(&self, image: &str, read_only: bool) -> Result<String, String> {
        local::open_save(self.host, image, read_only)
    }
    fn copy_out(&self, mount: &str, dest: &Path) -> Result<(), String> {
        let dl = make_temp_dir("share")?;
        let dl_s = dl.to_string_lossy().into_owned();
        let r = (|| {
            // Names this computer can't hold are kept reversibly, and `fill` puts them back (#729).
            local::download(self.host, mount, &dl, "folder")?;
            let leaf = ps5upload_core::host_names::escape_name(
                mount.rsplit('/').next().unwrap_or("save_mount"),
            )?;
            std::fs::rename(dl.join(leaf), dest).map_err(|e| format!("copy: {e}"))
        })();
        let _ = cleanup_temp_dir(&dl_s);
        r
    }
    fn fill(&self, mount: &str, src: &Path) -> Result<(), String> {
        let host = self.host;
        // Every page: a listing stops at 256 entries, and what it missed would stay, mixed with
        // the files that were meant to replace it.
        for e in local::folder_entries(host, mount)? {
            let Some(name) = e.get("name").and_then(Value::as_str) else {
                continue;
            };
            if name == "." || name == ".." || name == SYS_DIR {
                continue;
            }
            local::post(
                "/api/ps5/fs/delete",
                json!({ "addr": host, "path": format!("{mount}/{name}") }),
            )?;
        }
        // An empty part (nothing but its sce_sys on the other side): emptied is all it takes.
        if std::fs::read_dir(src).is_ok_and(|mut d| d.next().is_none()) {
            return Ok(());
        }
        local::upload_kept(host, src, mount)
    }
    fn close_once(&self) -> Result<Closed, String> {
        local::close_save(self.host).map(|was_open| Closed { was_open })
    }
    fn pause(&self) {
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    fn put_raw(
        &self,
        title_id: &str,
        src: &Path,
        folder: &str,
        user_id: u32,
    ) -> Result<(), String> {
        let s = local::settings();
        local::put_in_place(
            self.host, title_id, src, folder, user_id, &s, None, false, None, None,
        )
    }
    fn put_back(
        &self,
        title_id: &str,
        zip: &Path,
        folder: &str,
        user_id: u32,
    ) -> Result<(), String> {
        local::restore_zip_with(self.host, title_id, zip, folder, user_id, false, None)
    }
    fn can_make_owner(&self) -> bool {
        // Asked before anything is written: an older helper has no such call, and finding that
        // out after the backup's images went in leaves another user's save in the folder. Any
        // other answer (this image isn't there) is a helper that knows the call.
        let probe = format!("{}/sdimg_ps5upload_probe", save_folder_of(0, "NONE00000"));
        owner_call(self.host, "info", &probe).err().as_deref() != Some(OWNER_UNSUPPORTED)
    }
    fn user_has_saves(&self, user: u32) -> Result<bool, String> {
        // The folder is missing for a user with no PS5 save yet: a failed listing is "no".
        let dir = format!("/system_data/savedata_prospero/{user:08x}/db/user");
        Ok(local::folder_entries(self.host, &dir).is_ok_and(|entries| {
            entries
                .iter()
                .any(|e| e.get("name").and_then(Value::as_str) == Some("savedata.db"))
        }))
    }
    fn folder_filled(&self, folder: &str) -> Result<Option<bool>, String> {
        match local::folder_entries(self.host, folder) {
            Ok(entries) => Ok(Some(entries.iter().any(|e| {
                e.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|n| n != "." && n != "..")
            }))),
            Err(e) if ps5upload_core::fs_ops::is_not_found(&e) => Ok(None),
            Err(e) => Err(format!("could not read {folder}: {e}")),
        }
    }
    fn copy_over(&self, from: &str, names: &[String], folder: &str) -> Result<(), String> {
        for name in names {
            local::post(
                "/api/ps5/fs/copy",
                json!({
                    "addr": self.host,
                    "from": format!("{from}/{name}"),
                    "to": format!("{folder}/{name}"),
                    "overwrite": true,
                }),
            )?;
            // The console's backup copy of the image replaced is of the save before.
            if let Some(bare) = name.strip_prefix("sdimg_") {
                let _ = local::post(
                    "/api/ps5/fs/delete",
                    json!({ "addr": self.host, "path": format!("{folder}/sdimg_sce_bu_{bare}") }),
                );
            }
        }
        Ok(())
    }
    fn add_raw(&self, src: &Path, folder: &str) -> Result<(), String> {
        if local::folder_entries(self.host, folder).is_err() {
            local::post(
                "/api/ps5/fs/mkdir",
                json!({ "addr": self.host, "path": folder }),
            )?;
        }
        local::upload_kept(self.host, src, folder)?;
        // The console's backup copy of an image that was replaced is of the save before.
        let put: Vec<String> = std::fs::read_dir(src)
            .map_err(|e| format!("the backup: {e}"))?
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        for e in local::folder_entries(self.host, folder)? {
            let Some(name) = e.get("name").and_then(Value::as_str) else {
                continue;
            };
            let of = name
                .strip_prefix("sdimg_sce_bu_")
                .map(|n| format!("sdimg_{n}"));
            if of.is_some_and(|of| put.contains(&of)) {
                let _ = local::post(
                    "/api/ps5/fs/delete",
                    json!({ "addr": self.host, "path": format!("{folder}/{name}") }),
                );
            }
        }
        Ok(())
    }
    fn make_owner(&self, image: &str) -> Result<(), String> {
        owner_call(self.host, "set", image).map(|_| ())
    }
    fn put_try(&self, src: &Path, folder: &str) -> Result<(), String> {
        self.drop_try(folder)?;
        local::post(
            "/api/ps5/fs/mkdir",
            json!({ "addr": self.host, "path": folder }),
        )?;
        local::upload_kept(self.host, src, folder)
    }
    fn drop_try(&self, folder: &str) -> Result<(), String> {
        if self.folder_filled(folder)?.is_none() {
            return Ok(());
        }
        local::post(
            "/api/ps5/fs/delete",
            json!({ "addr": self.host, "path": folder }),
        )
        .map(|_| ())
    }
    fn take_away(&self, folder: &str, images: &[String], whole: bool) -> Result<(), String> {
        // Every image is taken away even when one can't be: a file left behind is another
        // user's save in this user's folder.
        let mut failed = None;
        for i in images {
            let image = format!("{folder}/{i}");
            if let Err(e) = owner_call(self.host, "forget", &image) {
                failed.get_or_insert(format!("The PS5 still lists {i} for that user ({e})"));
            }
            if !whole {
                let _ = local::post(
                    "/api/ps5/fs/delete",
                    json!({ "addr": self.host, "path": image }),
                );
            }
        }
        if whole {
            local::post(
                "/api/ps5/fs/delete",
                json!({ "addr": self.host, "path": folder }),
            )
            .map_err(|e| format!("The save folder put there could not be removed ({e})"))?;
        }
        failed.map_or(Ok(()), Err)
    }
}

/// One `save.owner` call through the engine's own route; an older helper's "unknown method" is
/// [`OWNER_UNSUPPORTED`].
fn owner_call(host: &str, op: &str, image: &str) -> Result<Value, String> {
    local::post(
        "/api/ps5/saves/owner",
        json!({ "addr": host, "op": op, "image": image }),
    )
    .map_err(|e| {
        let low = e.to_ascii_lowercase();
        if low.contains("unknown method") || low.contains("unknown_method") {
            OWNER_UNSUPPORTED.to_string()
        } else {
            e
        }
    })
}

/// The save images among a PS5 save folder's entries: its files, without the `.bin` keys,
/// anything hidden and the console's own backup copies (`sdimg_sce_bu_*`).
pub fn image_names(entries: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = entries
        .iter()
        .filter(|e| e.get("kind").and_then(Value::as_str) != Some("dir"))
        .filter_map(|e| e.get("name").and_then(Value::as_str))
        .filter(|n| *n != "." && *n != ".." && image_name_ok(n))
        .map(String::from)
        .collect();
    out.sort();
    out
}

// ── HTTP ────────────────────────────────────────────────────────────────

fn failed_json(f: Failed) -> Response {
    (
        StatusCode::BAD_GATEWAY,
        Json(json!({ "error": f.msg, "missing": f.missing })),
    )
        .into_response()
}

/// `{ok, from, to, parts}`, and `game: {title_id, name}` when the save was asked which game it is
/// of (save files that are in no backup).
pub(crate) fn done_json(d: Done) -> Response {
    let mut v = json!({ "ok": true, "from": d.from, "to": d.to, "parts": d.parts });
    if let Some(g) = d.game {
        v["game"] = json!({ "title_id": g.title_id, "name": g.name });
    }
    Json(v).into_response()
}

pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, Failed> + Send + 'static,
    ok: impl FnOnce(T) -> Response,
) -> Response {
    match tokio::task::spawn_blocking(f).await {
        Ok(Ok(v)) => ok(v),
        Ok(Err(e)) => failed_json(e),
        Err(e) => local::json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct ShareBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    /// The save folder (every image of it).
    #[serde(default)]
    pub folder: Option<String>,
    /// One image (an app before 10.6.0): its whole folder is shared.
    #[serde(default)]
    pub image: Option<String>,
}

/// The folder a request names, or the folder of the image it names.
fn folder_asked(folder: Option<&str>, image: Option<&str>) -> Result<String, String> {
    match (
        folder.map(str::trim).filter(|f| !f.is_empty()),
        image.map(str::trim).filter(|i| !i.is_empty()),
    ) {
        (Some(f), _) => Ok(f.trim_end_matches('/').to_string()),
        (None, Some(i)) => Ok(local::folder_of(i).to_string()),
        _ => Err("name the save".into()),
    }
}

/// `POST /api/save-backup/share` `{addr, folder}` (or `{addr, image}`): every image of the save
/// as one zip (see `share`).
pub async fn post_share(Json(b): Json<ShareBody>) -> Response {
    blocking(
        move || {
            let folder = folder_asked(b.folder.as_deref(), b.image.as_deref())?;
            let host = b.addr.trim().to_string();
            Ok(share_file(&Live::new(&host), &folder)?)
        },
        |shared| {
            let (tx, rx) = tokio::sync::mpsc::channel::<std::io::Result<axum::body::Bytes>>(4);
            let name = shared.name.replace('"', "");
            // Read a piece at a time; the temp copy goes when this ends, sent or not.
            tokio::task::spawn_blocking(move || send_file(shared, tx));
            (
                [
                    (
                        axum::http::header::CONTENT_TYPE,
                        "application/zip".to_string(),
                    ),
                    (
                        axum::http::header::CONTENT_DISPOSITION,
                        format!("attachment; filename=\"{name}\""),
                    ),
                ],
                axum::body::Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)),
            )
                .into_response()
        },
    )
    .await
}

fn send_file(shared: SharedZip, tx: tokio::sync::mpsc::Sender<std::io::Result<axum::body::Bytes>>) {
    use std::io::Read;
    let mut file = match std::fs::File::open(&shared.zip) {
        Ok(f) => f,
        Err(e) => {
            let _ = tx.blocking_send(Err(e));
            return;
        }
    };
    loop {
        let mut piece = vec![0u8; 1024 * 1024];
        match file.read(&mut piece) {
            Ok(0) => return,
            Ok(n) => {
                piece.truncate(n);
                // A send error means the other side hung up.
                if tx.blocking_send(Ok(piece.into())).is_err() {
                    return;
                }
            }
            Err(e) => {
                let _ = tx.blocking_send(Err(e));
                return;
            }
        }
    }
}

/// Far above any save a PS5 keeps: a request this long is not one.
const SHARED_ZIP_MAX: u64 = 32 * 1024 * 1024 * 1024;

/// A request body written to `dest`, without holding it in memory. `Err` carries the refusal.
async fn spool_body(
    body: axum::body::Body,
    dest: &Path,
    max: u64,
) -> Result<(), (StatusCode, String)> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;
    let trouble = |e: std::io::Error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("save the file: {e}"),
        )
    };
    let mut file = tokio::fs::File::create(dest).await.map_err(trouble)?;
    let mut stream = body.into_data_stream();
    let mut total = 0u64;
    while let Some(piece) = stream.next().await {
        let piece = piece.map_err(|e| (StatusCode::BAD_REQUEST, format!("receive: {e}")))?;
        total += piece.len() as u64;
        if total > max {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "This file is too large to be a save.".to_string(),
            ));
        }
        file.write_all(&piece).await.map_err(trouble)?;
    }
    file.flush().await.map_err(trouble)?;
    Ok(())
}

#[derive(Deserialize)]
pub struct UseSharedQuery {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    #[serde(default)]
    pub folder: Option<String>,
    /// An app before 10.6.0 names the image a one-image file goes into.
    #[serde(default)]
    pub image: Option<String>,
    /// Checked against the folder's own user, which is the one used.
    #[serde(default)]
    pub user_id: Option<u32>,
}

/// `POST /api/save-backup/use-shared?addr=&folder=&user_id=` with the shared zip as the body.
pub async fn post_use_shared(Query(q): Query<UseSharedQuery>, body: axum::body::Body) -> Response {
    // On disk, not in memory: a save can run to gigabytes. Its own temp folder, gone at the end.
    let tmp = match make_temp_dir("use-shared") {
        Ok(t) => t,
        Err(e) => return local::json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let tmp_s = tmp.to_string_lossy().into_owned();
    let incoming = tmp.join("incoming.zip");
    if let Err((status, why)) = spool_body(body, &incoming, SHARED_ZIP_MAX).await {
        let _ = cleanup_temp_dir(&tmp_s);
        return local::json_error(status, why);
    }
    let response = blocking(
        move || use_shared_file(&q, &incoming),
        |parts| Json(json!({ "ok": true, "parts": parts })).into_response(),
    )
    .await;
    let _ = tokio::task::spawn_blocking(move || cleanup_temp_dir(&tmp_s)).await;
    response
}

/// A shared save on this computer's disk (`incoming`) into the user's save `q` names: what
/// `POST /api/save-backup/use-shared` does with its body, and Share's received saves
/// (share/mod.rs). Blocking.
pub fn use_shared_file(q: &UseSharedQuery, incoming: &Path) -> Result<Vec<String>, Failed> {
    let folder = folder_asked(q.folder.as_deref(), q.image.as_deref())?;
    let compat = q
        .image
        .as_deref()
        .and_then(|i| i.rsplit('/').next())
        .map(String::from);
    let user_id = user_of_folder(&folder, q.user_id)?;
    let host = q.addr.trim().to_string();
    // A backup this app made, picked here (after a reset its user is gone, and Load a
    // save file is where a person with a backup .zip goes): put back as Restore does,
    // into this user's save even when it was another user's. The console it was made on
    // is still checked, and the save there now is kept first.
    if local::noted_backup(incoming) {
        let title_id = title_of_folder(folder.trim_end_matches('/'))?;
        let beside = ps5upload_core::state_dir::state_dir()
            .map(|d| d.join("save-backups").join("before-restore"));
        local::restore_zip_any_user(
            &host,
            &title_id,
            incoming,
            folder.trim_end_matches('/'),
            user_id,
            beside,
            None,
        )?;
        crate::log_info!("save backup: a backup loaded as a save file into {folder}");
        return Ok(vec![RESTORED_WHOLE.to_string()]);
    }
    import_as(
        &Live::new(&host),
        &folder,
        user_id,
        "this user",
        ZipIn::File(incoming),
        None,
        compat.as_deref(),
    )
}

/// `POST /api/save-backup/copy` `{addr, title_id, from_user, to_user}`: one user's PS5 save into
/// another user's save of the same game on the same console.
pub async fn post_copy(Json(b): Json<CopyBody>) -> Response {
    blocking(
        move || {
            let host = b.addr.trim().to_string();
            let d = copy_to_user(&Live::new(&host), &b)?;
            crate::log_info!("save backup: copied {} to {}", d.from, d.to);
            Ok(d)
        },
        done_json,
    )
    .await
}

/// `POST /api/save-backup/convert` `{addr, user, from_title, to_title}` (see `convert_title`).
pub async fn post_convert(Json(b): Json<ConvertBody>) -> Response {
    blocking(
        move || {
            let host = b.addr.trim().to_string();
            let d = convert_title(&Live::new(&host), &b)?;
            crate::log_info!("save backup: converted {} to {}", d.from, d.to);
            Ok(d)
        },
        done_json,
    )
    .await
}

/// Copies `from_user`'s PS5 save of `title_id` into `to_user`'s on another console (#709): shared
/// there, used here, so it's theirs when it arrives. Their folder is backed up first and put back
/// if it fails, and a game running on either console stops it before anything changes.
pub fn copy_to_console(
    from: &dyn Console,
    to: &dyn Console,
    title_id: &str,
    from_user: u32,
    to_user: u32,
) -> Result<Done, Failed> {
    let _op = hold(&[from, to]);
    let title_id = title_id.trim().to_ascii_uppercase();
    if !plain(&title_id) {
        return Err("unexpected title ID".into());
    }
    to.can_back_up()?;
    let source = from.saves()?;
    let there = to.saves()?;
    let src = ps5_save_of(&source, &title_id, from_user, "This user")?;
    let dst = target_or_none(&there, &title_id, to_user)?;
    checks(from, &title_id)?;
    checks(to, &title_id)?;
    if let Some(added) = adds_slots(from, to, &title_id, src, dst)? {
        return copy_whole(from, to, &title_id, src, to_user, added);
    }
    let Some(dst) = dst else {
        return Err(no_target_save(&title_id).into());
    };
    let (_, zip) = share(from, &src.path)?;
    let parts = import_as(
        to,
        &dst.path,
        to_user,
        "the other user",
        ZipIn::Bytes(&zip),
        None,
        None,
    )?;
    Ok(Done {
        from: src.path.clone(),
        to: dst.path.clone(),
        parts,
        game: None,
    })
}

/// What a copy to a user with no save of the game yet (save sync's one-time "first copy") would
/// refuse, read only. The copy itself is [`copy_to_console`]'s, which sends such a save whole and
/// makes each image theirs (`restore_owned`, the helper's `save.owner`: their account and user
/// in its param.sfo, its row in their save database; a game shows Continue after it, measured on
/// FW 13.60, #809). Refused: no place to keep a copy of the save sent, a helper there that can't
/// change a save's owner, or a user who has never saved any PS5 game there (they have no save
/// database yet, and making one has never been tried).
pub fn first_copy_check(to: &dyn Console, to_user: u32) -> Result<(), String> {
    to.can_back_up()?;
    if !to.can_make_owner() {
        return Err(NO_OWNER_HELPER.into());
    }
    if !to.user_has_saves(to_user)? {
        return Err(NO_SAVE_DATABASE.into());
    }
    Ok(())
}

/// [`first_copy_check`]'s words when the helper there is too old.
pub const NO_OWNER_HELPER: &str =
    "The PS5Upload helper on that PS5 is too old to make a save another user's. Update it there, then try again.";
/// [`first_copy_check`]'s words for a user with no saved data at all on that PS5.
pub const NO_SAVE_DATABASE: &str =
    "That user has never saved a PS5 game on that PS5, so a save can't be added for them yet. Start any PS5 game once as that user and save, then try again.";

/// What [`copy_to_console`] would refuse before changing anything, for save sync to say up front
/// (`save_sync_auto`): no place to keep the target's save first, no PS5 save of the game for
/// `from_user`, none of it for `to_user` yet (that is the one-time first copy, checked by
/// [`first_copy_check`]), or images the target lacks that this helper can't make theirs (#809).
/// Reads only.
pub fn copy_check(
    from: &dyn Console,
    to: &dyn Console,
    title_id: &str,
    from_user: u32,
    to_user: u32,
) -> Result<(), Failed> {
    let title_id = title_id.trim().to_ascii_uppercase();
    if !plain(&title_id) {
        return Err("unexpected title ID".into());
    }
    to.can_back_up()?;
    let source = from.saves()?;
    let there = to.saves()?;
    let src = ps5_save_of(&source, &title_id, from_user, "This user")?;
    let Some(dst) = target_or_none(&there, &title_id, to_user)? else {
        return Err(no_target_save(&title_id).into());
    };
    adds_slots(from, to, &title_id, src, Some(dst))?;
    Ok(())
}

/// An emulator's save onto another console: plain files, so they go as they are, through the
/// backup and restore every other emulator save uses (the one there is backed up first).
pub(crate) fn copy_emulator_save(
    from: &str,
    to: &str,
    entry: &SaveEntry,
    to_path: &str,
    to_user: u32,
) -> Result<(), String> {
    let _op = local::save_op(&[from, to]);
    let titles = crate::emulator_saves::titles_of(crate::emulator_saves::app_of(entry));
    if local::running_of(from, &titles)?.is_some() {
        return Err(running_error(&entry.title_id));
    }
    let tmp = make_temp_dir(&entry.title_id)?;
    let result = local::back_up_one(from, entry, &tmp.to_string_lossy(), 1, None, &|| Ok(()))
        .and_then(|zip| local::restore_zip(to, &entry.title_id, &zip, to_path, to_user, None));
    let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    result
}

#[derive(Deserialize)]
pub struct CopyConsoleBody {
    /// The console the save is on.
    pub from: String,
    /// The console it goes to.
    pub to: String,
    /// The save folder on `from` (from the saves list).
    pub from_path: String,
    /// A PS5 save: the user there. An emulator's: who the folder there belongs to.
    pub to_user: u32,
    /// An emulator's save: the folder on `to`. Left out, the same path.
    #[serde(default)]
    pub to_path: Option<String>,
}

/// `POST /api/save-backup/copy-console` `{from, to, from_path, to_user, to_path?}` (#709).
pub async fn post_copy_console(Json(b): Json<CopyConsoleBody>) -> Response {
    blocking(
        move || {
            let (from, to) = (b.from.trim().to_string(), b.to.trim().to_string());
            if from == to {
                return Err("Pick another console: the save is already on this one.".into());
            }
            let source = Live::new(&from);
            let entry = source
                .saves()?
                .into_iter()
                .find(|s| s.path == b.from_path.trim())
                .ok_or_else(|| "That save is no longer on this PS5.".to_string())?;
            let d = match entry.kind.as_str() {
                "ps5" => copy_to_console(
                    &source,
                    &Live::new(&to),
                    &entry.title_id,
                    entry.user_id as u32,
                    b.to_user,
                )?,
                "ps4" => {
                    return Err(
                        "A PS4 save can't be copied to another console this way yet.".into(),
                    )
                }
                _ => {
                    let to_path = b
                        .to_path
                        .as_deref()
                        .unwrap_or(&entry.path)
                        .trim()
                        .to_string();
                    copy_emulator_save(&from, &to, &entry, &to_path, b.to_user)?;
                    Done {
                        from: entry.path.clone(),
                        to: to_path,
                        parts: Vec::new(),
                        game: None,
                    }
                }
            };
            crate::log_info!(
                "save backup: copied {} on {from} to {} on {to}",
                d.from,
                d.to
            );
            Ok(d)
        },
        done_json,
    )
    .await
}

#[derive(Deserialize)]
pub struct CopyTargetsQuery {
    /// The console to copy to.
    pub to: String,
    pub title_id: String,
}

/// `GET /api/save-backup/copy-console/targets?to=&title_id=`: that console's saves of the game,
/// of every kind, and its users, for picking where a save goes.
pub async fn get_copy_targets(Query(q): Query<CopyTargetsQuery>) -> Response {
    let r = tokio::task::spawn_blocking(move || {
        let host = q.to.trim().to_string();
        let title = q.title_id.trim().to_string();
        let saves: Vec<SaveEntry> = local::list_saves(&host)?
            .into_iter()
            .filter(|s| s.title_id.eq_ignore_ascii_case(&title))
            .collect();
        let users = local::get(&format!("/api/profile/info?addr={}", local::enc(&host)))
            .ok()
            .and_then(|v| v.get("users").cloned())
            .unwrap_or(Value::Array(vec![]));
        Ok::<_, String>(json!({ "saves": saves, "users": users }))
    })
    .await;
    match r {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => local::json_error(StatusCode::BAD_GATEWAY, e),
        Err(e) => local::json_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct RestoreToUserBody {
    #[serde(alias = "console", alias = "host")]
    pub addr: String,
    pub title_id: String,
    /// The backup's file name (`<title>_user<8 hex>_<stamp>.zip`).
    pub file: String,
    pub to_user: u32,
    /// The backup is on the network share (#592), not in the backup folder.
    #[serde(default)]
    pub server: bool,
    /// The backup is the copy on the PS5's own drive (`save_backup_console`).
    #[serde(default)]
    pub on_console: bool,
}

/// `POST /api/save-backup/restore-to-user` `{addr, title_id, file, to_user, server?, on_console?}`: a backup
/// of one user's save into another user's save of the game.
pub async fn post_restore_to_user(Json(b): Json<RestoreToUserBody>) -> Response {
    blocking(move || restore_listed(&b, restore_to_user), done_json).await
}

/// `POST /api/save-backup/restore-to-console` `{addr, title_id, file, to_user, server?, on_console?}` (#1101):
/// a backup made on another PS5, which can be off, into the save of `to_user` on the PS5 at `addr`,
/// as theirs. It is opened there first, away from the saves: one that PS5 can't open (which may
/// happen between two firmwares) is refused with nothing changed. The save there now is backed up,
/// and put back if a step fails. PS5 saves only.
pub async fn post_restore_to_console(Json(b): Json<RestoreToUserBody>) -> Response {
    blocking(move || restore_listed(&b, restore_to_console), done_json).await
}

/// [`restore_to_user`] or [`restore_to_console`].
type Restore = fn(&dyn Console, &str, &str, &Path, u32) -> Result<Done, Failed>;

/// `restore` with the backup `b` names, from the backup folder, the network share or the PS5's
/// own drive.
fn restore_listed(b: &RestoreToUserBody, restore: Restore) -> Result<Done, Failed> {
    let title_id = b.title_id.trim().to_ascii_uppercase();
    let file = b.file.trim().to_string();
    if !plain(&title_id) || !plain(&file) || !file.ends_with(".zip") {
        return Err("unexpected backup name".into());
    }
    let host = b.addr.trim().to_string();
    let d = if b.server || b.on_console {
        let tmp = make_temp_dir(&title_id)?;
        let zip = tmp.join("restore.zip");
        let fetched = if b.on_console {
            crate::save_backup_console::fetch_to(&host, &title_id, &file, &zip)
        } else {
            crate::save_backup_server::fetch_to(&title_id, &file, &zip)
        };
        let get = || {
            let to = tmp.join("openable.zip");
            if b.on_console {
                crate::save_backup_console::fetch_openable(&host, &title_id, &file, &to)
            } else {
                crate::save_backup_server::fetch_openable(&title_id, &file, &to)
            }
        };
        let live = Live::new(&host).getting(Some(&get));
        let r = fetched
            .map_err(Failed::from)
            .and_then(|()| restore(&live, &title_id, &file, &zip, b.to_user));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
        r?
    } else {
        let zip = local::find_backup(&local::settings().read_dirs(), &title_id, &file)
            .ok_or_else(|| format!("no backup {file}"))?;
        restore(&Live::new(&host), &title_id, &file, &zip, b.to_user)?
    };
    crate::log_info!("save backup: {} restored into {} on {host}", d.from, d.to);
    Ok(d)
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn a_shared_zip_is_written_to_disk_and_a_giant_one_is_told_so() {
        let tmp = make_temp_dir("spool-test").unwrap();
        let dest = tmp.join("in.zip");
        let body = axum::body::Body::from(vec![7u8; 4096]);
        assert!(spool_body(body, &dest, 8192).await.is_ok());
        assert_eq!(std::fs::metadata(&dest).unwrap().len(), 4096);
        let body = axum::body::Body::from(vec![7u8; 4096]);
        let (status, why) = spool_body(body, &dest, 1024).await.unwrap_err();
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(why.contains("too large"));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn a_zip_from_a_file_is_read_where_it_is() {
        let tmp = make_temp_dir("zipin-test").unwrap();
        let (from, scratch) = (tmp.join("a"), tmp.join("b"));
        std::fs::write(&from, b"zip").unwrap();
        assert_eq!(ZipIn::File(&from).on_disk(&scratch).unwrap(), from);
        assert_eq!(std::fs::read(&from).unwrap(), b"zip");
        assert!(!scratch.exists());
        assert_eq!(ZipIn::Bytes(b"z").on_disk(&scratch).unwrap(), scratch);
        assert_eq!(std::fs::read(&scratch).unwrap(), b"z");
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;

    const T: &str = "PPSA01650";

    /// A shared save is a file from someone else: an image named `D:x` would, on Windows, be
    /// looked for (and its `sce_sys` deleted) on drive D instead of under the unpack folder.
    #[test]
    fn a_shared_save_cannot_name_an_image_outside_its_folder() {
        for bad in [
            "D:PPSA01650",
            "C:",
            "a:b",
            "x/y",
            "x\\y",
            "..",
            ".hidden",
            "",
        ] {
            assert!(!image_name_ok(bad), "{bad}");
        }
        assert!(image_name_ok("PPSA01650"));
        assert!(image_name_ok("sdimg_SAVEDATA00"));
        let tmp = make_temp_dir("odd-part-test").unwrap();
        let dir = tmp.join(T);
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = json!({ "title_id": T, "kind": SHARE_KIND, "images": ["D:PPSA01650"] });
        std::fs::write(dir.join(SHARE_MANIFEST), manifest.to_string()).unwrap();
        let e = shared_parts(&tmp, T).unwrap_err();
        assert!(e.contains("odd part"), "{e}");
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }
    const A: u32 = 0x1111_1111;
    const B: u32 = 0x2222_2222;
    const MAIN: &str = "sdimg_sce_sdmemory";
    const STAR: &str = "sdimg_STARBOARD";

    fn folder(user: u32) -> String {
        format!("/user/home/{user:08x}/savedata_prospero/{T}")
    }

    fn entry(user: u32, kind: &str) -> SaveEntry {
        SaveEntry {
            title_id: T.into(),
            user_id: user as i32,
            path: if kind == "ps5" {
                folder(user)
            } else {
                format!("/user/home/{user:08x}/savedata/{T}")
            },
            size: 1,
            mtime: 1,
            kind: kind.into(),
        }
    }

    /// A zip of `T` made of `files` (paths under `<T>/`).
    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let tmp = make_temp_dir("copytest").unwrap();
        for (p, b) in files {
            let f = tmp.join(T).join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, b).unwrap();
        }
        let zip = tmp.join("s.zip");
        zip_folder(&tmp, T, &zip).unwrap();
        let bytes = std::fs::read(&zip).unwrap();
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
        bytes
    }

    /// A shared save from before 10.6.0: one image's files at the top.
    fn old_zip(image: Option<&str>) -> Vec<u8> {
        let mut m = json!({ "kind": "ps5", "title_id": T });
        if let Some(i) = image {
            m["image"] = json!(i);
        }
        let m = m.to_string();
        zip_of(&[("GAME.DAT", b"old"), (SHARE_MANIFEST, m.as_bytes())])
    }

    /// A backup zip of `T`: encrypted images, keys and the console's backup copies.
    fn backup_zip(dir: &Path, images: &[&str]) -> PathBuf {
        backup_zip_from(dir, images, None)
    }

    /// `backup_zip`, noting the PS5 it was made on.
    fn backup_zip_from(dir: &Path, images: &[&str], console: Option<&str>) -> PathBuf {
        let src = dir.join("b");
        std::fs::create_dir_all(src.join(T)).unwrap();
        for i in images {
            std::fs::write(src.join(T).join(i), b"sealed").unwrap();
        }
        std::fs::write(src.join(T).join("sdimg_sce_bu_STARBOARD"), b"sealed").unwrap();
        let zip = dir.join(format!("{T}_user{A:08x}_2026-11-01_101500.zip"));
        ps5upload_core::save_archive::zip_folder_noted(
            &src,
            T,
            &zip,
            &local::backup_note(console, None),
        )
        .unwrap();
        zip
    }

    struct Fake {
        saves: Vec<SaveEntry>,
        running: bool,
        open: bool,
        no_backup_dir: bool,
        /// Each folder's images.
        images: BTreeMap<String, Vec<String>>,
        /// Replacing this image fails.
        fail_replace: Option<String>,
        fail_read: bool,
        /// Opening an image fails for a reason that is not the image's: the PS5's drive is full.
        fail_open: bool,
        /// The image open now.
        mounted: RefCell<Option<String>>,
        /// What the next closes say before one works: "reset" (the connection dropped before
        /// the close), "gone" (it dropped after the console closed it), anything else (the
        /// helper refused: still open).
        close_errors: RefCell<Vec<&'static str>>,
        /// Every close fails (still open).
        close_stuck: bool,
        /// Asking whether a save is open fails.
        probe_fails: bool,
        /// Tries at closing.
        closes: Cell<usize>,
        /// The console can change a save's owner (a helper with save.owner).
        owner: bool,
        /// The user a save goes to has no save database yet.
        no_database: bool,
        /// Making this image theirs fails.
        fail_owner: Option<String>,
        /// The target folder is there though no save is listed: whether it holds anything.
        unlisted: Option<bool>,
        /// Taking the added images away fails.
        fail_take: bool,
        /// Image (name) → its size; not listed: unknown.
        sizes: BTreeMap<String, u64>,
        /// What every save's sce_sys holds.
        sys: u64,
        calls: RefCell<Vec<String>>,
        /// Image → the game file put in it.
        replaced: RefCell<BTreeMap<String, Vec<u8>>>,
        /// What a backup of the save a copy sends whole (`copysource`) gives: a real zip.
        source_zip: Option<PathBuf>,
        /// Every open: the image's name and whether it was read-only.
        opens: RefCell<Vec<(String, bool)>>,
        /// Which PS5 it says it is.
        id: Option<&'static str>,
        /// Its firmware.
        fw: Option<&'static str>,
        /// It can't open an image from elsewhere: one being tried, or put into a save folder as
        /// it is (`put_raw`, until the save there before is back).
        seals: bool,
        raw_in: Cell<bool>,
        /// Sending a backup to be tried fails.
        fail_try: bool,
        /// The backup's openable copy is there and can't be fetched.
        fetch_fails: bool,
        /// Another program opens this image while one is read.
        swap: Option<&'static str>,
        /// What every image says it is of, without being opened: title ID and name.
        game: Option<(&'static str, &'static str)>,
        /// The param.sfo every opened save holds.
        sfo: Option<Vec<u8>>,
    }

    impl Fake {
        fn two_users(a: &[&str], b: &[&str]) -> Self {
            let v = |x: &[&str]| x.iter().map(|s| s.to_string()).collect();
            Fake {
                saves: vec![entry(A, "ps5"), entry(B, "ps5")],
                running: false,
                open: false,
                no_backup_dir: false,
                images: BTreeMap::from([(folder(A), v(a)), (folder(B), v(b))]),
                fail_replace: None,
                fail_read: false,
                fail_open: false,
                mounted: RefCell::default(),
                close_errors: RefCell::default(),
                close_stuck: false,
                probe_fails: false,
                closes: Cell::default(),
                owner: false,
                no_database: false,
                fail_owner: None,
                unlisted: None,
                fail_take: false,
                sizes: BTreeMap::new(),
                sys: 0,
                calls: RefCell::default(),
                replaced: RefCell::default(),
                source_zip: None,
                opens: RefCell::default(),
                id: None,
                fw: None,
                seals: false,
                raw_in: Cell::default(),
                fail_try: false,
                fetch_fails: false,
                swap: None,
                game: None,
                sfo: None,
            }
        }
        fn both(images: &[&str]) -> Self {
            Self::two_users(images, images)
        }
        fn log(&self, s: String) {
            self.calls.borrow_mut().push(s);
        }
        fn calls(&self) -> Vec<String> {
            self.calls.borrow().clone()
        }
        /// Anything that changes the console.
        fn wrote(&self) -> bool {
            self.calls().iter().any(|c| {
                c.starts_with("replace") || c.starts_with("put_") || c.starts_with("back_up")
            })
        }
    }

    impl Console for Fake {
        fn identity(&self) -> Option<String> {
            self.id.map(String::from)
        }
        fn firmware(&self) -> Option<String> {
            self.fw.map(String::from)
        }
        fn put_try(&self, src: &Path, folder: &str) -> Result<(), String> {
            // The first owner's console backup copies never go across.
            assert!(!src.join("sdimg_sce_bu_STARBOARD").exists());
            self.log(format!("try {folder}"));
            match self.fail_try {
                true => Err("upload failed".into()),
                false => Ok(()),
            }
        }
        fn game_of(&self, image: &str) -> Option<SaveGame> {
            self.log(format!("game_of {image}"));
            self.game.and_then(|(id, name)| SaveGame::of(id, name))
        }
        fn openable(&self, zip: &Path, title_id: &str) -> Result<Option<PathBuf>, String> {
            match self.fetch_fails {
                true => Err("connection lost".into()),
                false => Ok(crate::save_openable::beside(zip, title_id)),
            }
        }
        fn drop_try(&self, folder: &str) -> Result<(), String> {
            self.log(format!("drop_try {folder}"));
            Ok(())
        }
        fn saves(&self) -> Result<Vec<SaveEntry>, String> {
            Ok(self.saves.clone())
        }
        fn running(&self, _: &str) -> Result<bool, String> {
            Ok(self.running)
        }
        fn save_open(&self) -> bool {
            self.open
        }
        fn images(&self, folder: &str) -> Result<Vec<String>, String> {
            Ok(self.images.get(folder).cloned().unwrap_or_default())
        }
        fn image_size(&self, image: &str) -> Result<Option<u64>, String> {
            Ok(self.sizes.get(image.rsplit('/').next().unwrap()).copied())
        }
        fn sys_bytes(&self, mount: &str) -> Result<u64, String> {
            assert_eq!(mount, "/mnt/save");
            Ok(self.sys)
        }
        fn can_back_up(&self) -> Result<(), String> {
            if self.no_backup_dir {
                Err("no backup folder".into())
            } else {
                Ok(())
            }
        }
        fn back_up(&self, entry: &SaveEntry, tag: &str) -> Result<PathBuf, String> {
            self.log(format!("back_up {} {tag}", entry.path));
            if tag == COPY_SOURCE_TAG {
                if let Some(zip) = &self.source_zip {
                    return Ok(zip.clone());
                }
            }
            Ok(PathBuf::from(format!(
                "/backups/{T}_user{:08x}_x_{tag}.zip",
                entry.user_id as u32
            )))
        }
        fn open_now(&self) -> Result<Option<String>, String> {
            if self.probe_fails {
                return Err("connection refused".into());
            }
            Ok(self.mounted.borrow().clone())
        }
        fn open_image(&self, image: &str, read_only: bool) -> Result<String, String> {
            self.opens
                .borrow_mut()
                .push((image.rsplit('/').next().unwrap().to_string(), read_only));
            // One at a time, as the helper.
            assert!(
                self.mounted.borrow().is_none(),
                "{image} opened over another"
            );
            if self.fail_open {
                return Err("save_copy_failed: No space left on device".into());
            }
            if self.seals && (self.raw_in.get() || image.contains("/.ps5upload_try_")) {
                return Err("save_key_unseal_failed: step 2".into());
            }
            *self.mounted.borrow_mut() = Some(image.to_string());
            Ok("/mnt/save".into())
        }
        fn copy_out(&self, mount: &str, dest: &Path) -> Result<(), String> {
            assert_eq!(mount, "/mnt/save");
            let image = self.mounted.borrow().clone().unwrap();
            self.log(format!("read {image}"));
            if self.fail_read {
                return Err("the console sent a download this computer will not write".into());
            }
            std::fs::create_dir_all(dest.join(SYS_DIR)).unwrap();
            let sfo = self.sfo.clone().unwrap_or_else(|| b"owner".to_vec());
            std::fs::write(dest.join(SYS_DIR).join("param.sfo"), sfo).unwrap();
            std::fs::write(dest.join("GAME.DAT"), image.as_bytes()).unwrap();
            if let Some(other) = self.swap {
                *self.mounted.borrow_mut() = Some(other.to_string());
            }
            Ok(())
        }
        fn fill(&self, mount: &str, src: &Path) -> Result<(), String> {
            assert_eq!(mount, "/mnt/save");
            let image = self.mounted.borrow().clone().unwrap();
            self.log(format!("replace {image}"));
            // The owner's account details and the manifest never go across.
            assert!(!src.join(SYS_DIR).exists());
            assert!(!src.join(SHARE_MANIFEST).exists());
            self.replaced.borrow_mut().insert(
                image.rsplit('/').next().unwrap().to_string(),
                std::fs::read(src.join("GAME.DAT")).unwrap_or_default(),
            );
            if self.fail_replace.as_deref() == image.rsplit('/').next() {
                Err("upload failed".into())
            } else {
                Ok(())
            }
        }
        fn close_once(&self) -> Result<Closed, String> {
            self.closes.set(self.closes.get() + 1);
            if self.close_stuck {
                return Err("save_unmount_failed: the save is still in use".into());
            }
            let next = {
                let mut q = self.close_errors.borrow_mut();
                (!q.is_empty()).then(|| q.remove(0))
            };
            match next {
                Some("reset") => Err("connection reset by peer".into()),
                Some("gone") => {
                    *self.mounted.borrow_mut() = None;
                    Err("connection reset by peer".into())
                }
                // Something else closed it first (a helper restarted): nothing open now.
                Some("closed") => {
                    *self.mounted.borrow_mut() = None;
                    Ok(Closed { was_open: false })
                }
                Some(e) => Err(e.into()),
                None => Ok(Closed {
                    was_open: self.mounted.borrow_mut().take().is_some(),
                }),
            }
        }
        fn put_raw(&self, _: &str, src: &Path, folder: &str, _: u32) -> Result<(), String> {
            assert!(src.join(STAR).is_file());
            self.log(format!("put_raw {folder}"));
            self.raw_in.set(true);
            Ok(())
        }
        fn can_make_owner(&self) -> bool {
            self.owner
        }
        fn user_has_saves(&self, _: u32) -> Result<bool, String> {
            Ok(!self.no_database)
        }
        fn copy_over(&self, from: &str, names: &[String], folder: &str) -> Result<(), String> {
            self.log(format!("copy_over {from} {folder} {}", names.join(",")));
            Ok(())
        }
        fn add_raw(&self, src: &Path, folder: &str) -> Result<(), String> {
            // The first owner's console backup copies never go across.
            assert!(!src.join("sdimg_sce_bu_STARBOARD").exists());
            self.log(format!("put_added {folder}"));
            Ok(())
        }
        fn folder_filled(&self, _: &str) -> Result<Option<bool>, String> {
            Ok(self.unlisted)
        }
        fn make_owner(&self, image: &str) -> Result<(), String> {
            self.log(format!("owner {image}"));
            if self.fail_owner.as_deref() == image.rsplit('/').next() {
                Err("save_mount_failed".into())
            } else {
                Ok(())
            }
        }
        fn take_away(&self, folder: &str, images: &[String], whole: bool) -> Result<(), String> {
            self.log(format!("take_away {folder} {} {whole}", images.join(",")));
            if self.fail_take {
                Err("still listed".into())
            } else {
                Ok(())
            }
        }
        fn put_back(&self, _: &str, zip: &Path, folder: &str, _: u32) -> Result<(), String> {
            self.raw_in.set(false);
            self.log(format!(
                "put_back {} {folder}",
                zip.file_name().unwrap().to_string_lossy()
            ));
            Ok(())
        }
    }

    fn body(from: u32, to: u32) -> CopyBody {
        CopyBody {
            addr: "1.2.3.4".into(),
            title_id: T.to_lowercase(),
            from_user: from,
            to_user: to,
        }
    }

    #[test]
    fn parts_have_readable_names() {
        assert_eq!(part_label("sdimg_STARBOARD"), "STARBOARD");
        assert_eq!(part_label("sdimg_sce_sdmemory"), "main save");
        assert_eq!(part_label("SAVEDATA00"), "SAVEDATA00");
    }

    #[test]
    fn image_names_leave_out_keys_and_the_consoles_backup_copies() {
        let entries = vec![
            json!({"name": ".", "kind": "dir"}),
            json!({"name": "sce_sys", "kind": "dir"}),
            json!({"name": "sdimg_STARBOARD", "kind": "file"}),
            json!({"name": "sdimg_sce_sdmemory", "kind": "file"}),
            json!({"name": "sdimg_sce_bu_sce_sdmemory", "kind": "file"}),
            json!({"name": "sdimg_sce_bu_STARBOARD", "kind": "file"}),
            json!({"name": "STARBOARD.bin", "kind": "file"}),
            json!({"name": ".hidden", "kind": "file"}),
        ];
        assert_eq!(
            image_names(&entries),
            vec![STAR.to_string(), MAIN.to_string()]
        );
    }

    /// Every image of the game in one file, each its own folder, sce_sys left out; it loads
    /// back as the same parts.
    #[test]
    fn share_puts_every_image_in_one_file() {
        let c = Fake::both(&[MAIN, STAR]);
        let (name, zip) = share(&c, &folder(A)).unwrap();
        assert!(name.starts_with(T) && name.ends_with(".zip"));
        assert_eq!(
            c.calls(),
            vec![
                format!("read {}/{MAIN}", folder(A)),
                format!("read {}/{STAR}", folder(A)),
            ]
        );
        let tmp = make_temp_dir("copytest").unwrap();
        let path = tmp.join("z.zip");
        std::fs::write(&path, &zip).unwrap();
        unzip_strict(&path, &tmp, T).unwrap();
        let parts = shared_parts(&tmp, T).unwrap();
        let names: Vec<_> = parts.iter().map(|p| p.name.clone().unwrap()).collect();
        assert_eq!(names, vec![MAIN.to_string(), STAR.to_string()]);
        assert!(parts
            .iter()
            .all(|p| !p.old && !p.src.join(SYS_DIR).exists()));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn share_is_refused_while_the_game_runs() {
        let c = Fake {
            running: true,
            ..Fake::both(&[MAIN])
        };
        assert!(share(&c, &folder(A)).unwrap_err().contains("is running"));
        assert!(c.calls().is_empty());
    }

    #[test]
    fn parts_go_into_the_images_of_the_same_name() {
        let p = |n: Option<&str>, old: bool| Part {
            name: n.map(String::from),
            src: PathBuf::from(n.unwrap_or("x")),
            old,
        };
        let imgs = vec![MAIN.to_string(), STAR.to_string()];
        let got = match_parts(&[p(Some(STAR), false), p(Some(MAIN), false)], &imgs, None).unwrap();
        assert_eq!(got[0].0, STAR);
        assert_eq!(got[1].0, MAIN);
        // A part the target lacks is named, nothing matched.
        assert_eq!(
            match_parts(&[p(Some(STAR), false)], &[MAIN.to_string()], None).unwrap_err(),
            vec![STAR.to_string()]
        );
        // A new file never falls back to another name, even with one image there.
        assert!(match_parts(&[p(Some("sdimg_X"), false)], &[MAIN.to_string()], None).is_err());
        // An old file (one image) goes into the target's only image, or the one picked.
        let old = p(Some("sdimg_X"), true);
        assert_eq!(
            match_parts(std::slice::from_ref(&old), &[MAIN.to_string()], None).unwrap()[0].0,
            MAIN
        );
        assert_eq!(
            match_parts(std::slice::from_ref(&old), &imgs, Some(STAR)).unwrap()[0].0,
            STAR
        );
        assert!(match_parts(&[old], &imgs, None).is_err());
    }

    /// Copy shares A's whole save and uses it in B's: B backed up once, each image replaced by
    /// A's image of the same name.
    #[test]
    fn copy_moves_every_image_into_the_same_names() {
        let c = Fake::both(&[MAIN, STAR]);
        let d = copy_to_user(&c, &body(A, B)).unwrap();
        assert_eq!(d.to, folder(B));
        assert_eq!(d.parts, vec![MAIN.to_string(), STAR.to_string()]);
        let calls = c.calls();
        assert_eq!(
            calls.iter().filter(|x| x.starts_with("back_up")).count(),
            1,
            "{calls:?}"
        );
        assert!(calls.contains(&format!("back_up {} beforeshare", folder(B))));
        let r = c.replaced.borrow();
        assert_eq!(r[MAIN], format!("{}/{MAIN}", folder(A)).into_bytes());
        assert_eq!(r[STAR], format!("{}/{STAR}", folder(A)).into_bytes());
    }

    /// A save only read (shared, or the source of a copy, as the decrypted copy of a backup)
    /// opens read-only, so its close writes nothing over the console's save; a save files are
    /// put in opens to be written back (#1186).
    #[test]
    fn reads_open_read_only_and_writes_do_not() {
        let c = Fake::both(&[MAIN, STAR]);
        share(&c, &folder(A)).unwrap();
        assert_eq!(
            *c.opens.borrow(),
            vec![(MAIN.to_string(), true), (STAR.to_string(), true)]
        );
        let c = Fake::both(&[MAIN, STAR]);
        copy_to_user(&c, &body(A, B)).unwrap();
        let opens = c.opens.borrow();
        // Each part read from A (read-only), then put into B (written back).
        assert_eq!(opens.len(), 4, "{opens:?}");
        assert!(opens[..2].iter().all(|(_, ro)| *ro), "{opens:?}");
        assert!(opens[2..].iter().all(|(_, ro)| !*ro), "{opens:?}");
    }

    /// With a helper that can't change a save's owner, a part the target lacks refuses the copy
    /// before anything is read or written, and says what would let it go ahead (not "save in
    /// the same slot": a game that names every save its own way never makes that slot).
    #[test]
    fn copy_refuses_a_missing_part_before_changing_anything() {
        let c = Fake::two_users(&[MAIN, STAR], &[MAIN]);
        let e = copy_to_user(&c, &body(A, B)).unwrap_err();
        assert_eq!(e.missing, vec![STAR.to_string()]);
        assert!(
            e.msg
                .starts_with("The other user doesn't have PPSA01650's save slot STARBOARD yet")
                && e.msg.contains("too old to add a save slot")
                && !e.msg.contains("save in that slot"),
            "{}",
            e.msg
        );
        assert!(c.calls().is_empty());
        // The target having more parts is fine: theirs that the source lacks stay.
        let c = Fake::two_users(&[MAIN], &[MAIN, STAR]);
        assert_eq!(
            copy_to_user(&c, &body(A, B)).unwrap().parts,
            vec![MAIN.to_string()]
        );
    }

    #[test]
    fn copy_refuses_the_same_user_a_missing_save_and_other_kinds() {
        let c = Fake::both(&[MAIN]);
        assert!(copy_to_user(&c, &body(A, A))
            .unwrap_err()
            .msg
            .contains("already theirs"));
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            ..Fake::both(&[MAIN])
        };
        let e = copy_to_user(&c, &body(A, B)).unwrap_err().msg;
        assert!(e.contains("Start the game once as that user"), "{e}");
        let c = Fake {
            saves: vec![entry(B, "ps5")],
            ..Fake::both(&[MAIN])
        };
        assert!(copy_to_user(&c, &body(A, B))
            .unwrap_err()
            .msg
            .contains("has no save"));
        let c = Fake {
            saves: vec![entry(A, "ps5"), entry(B, "ps4")],
            ..Fake::both(&[MAIN])
        };
        assert!(copy_to_user(&c, &body(A, B))
            .unwrap_err()
            .msg
            .contains("only PS5 saves"));
        let mut other = entry(B, "ps5");
        other.title_id = "PPSA09999".into();
        let c = Fake {
            saves: vec![entry(A, "ps5"), other],
            ..Fake::both(&[MAIN])
        };
        assert!(copy_to_user(&c, &body(A, B))
            .unwrap_err()
            .msg
            .contains("Start the game once"));
        let mut bad = body(A, B);
        bad.title_id = "../x".into();
        assert!(copy_to_user(&Fake::both(&[MAIN]), &bad).is_err());
    }

    #[test]
    fn copy_is_refused_while_the_game_runs_or_a_save_is_open() {
        let c = Fake {
            running: true,
            ..Fake::both(&[MAIN])
        };
        assert!(copy_to_user(&c, &body(A, B))
            .unwrap_err()
            .msg
            .contains("is running"));
        assert!(c.calls().is_empty());
        let c = Fake {
            open: true,
            ..Fake::both(&[MAIN])
        };
        assert!(copy_to_user(&c, &body(A, B))
            .unwrap_err()
            .msg
            .contains("open in Save Data"));
        assert!(c.calls().is_empty());
        let c = Fake {
            no_backup_dir: true,
            ..Fake::both(&[MAIN])
        };
        assert!(copy_to_user(&c, &body(A, B)).is_err());
        assert!(c.calls().is_empty());
    }

    // ── convert ──

    const DISC: &str = "CUSA01234";
    const DIGITAL: &str = "CUSA05678";
    const SLOT: &str = "sdimg_SAVEDATA00";

    fn ps4_entry(title: &str) -> SaveEntry {
        SaveEntry {
            title_id: title.into(),
            path: format!("/user/home/{A:08x}/savedata/{title}"),
            ..entry(A, "ps4")
        }
    }

    /// User A's PS4 saves of both versions, one slot each, with its key.
    fn versions() -> Fake {
        let slot = vec![SLOT.to_string()];
        Fake {
            saves: vec![ps4_entry(DISC), ps4_entry(DIGITAL)],
            images: BTreeMap::from([
                (ps4_entry(DISC).path, slot.clone()),
                (ps4_entry(DIGITAL).path, slot),
            ]),
            sizes: BTreeMap::from([("SAVEDATA00.bin".to_string(), 96)]),
            ..Fake::both(&[])
        }
    }

    fn convert_body(from: &str, to: &str) -> ConvertBody {
        ConvertBody {
            addr: "1.2.3.4".into(),
            user: A,
            from_title: from.to_lowercase(),
            to_title: to.into(),
        }
    }

    #[test]
    fn convert_copies_a_ps4_save_as_it_is() {
        let c = versions();
        let d = convert_title(&c, &convert_body(DISC, DIGITAL)).unwrap();
        let (from, to) = (ps4_entry(DISC).path, ps4_entry(DIGITAL).path);
        assert_eq!(
            (d.to.as_str(), d.parts),
            (to.as_str(), vec![SLOT.to_string()])
        );
        assert_eq!(
            c.calls(),
            vec![
                format!("back_up {to} beforeconvert"),
                format!("copy_over {from} {to} {SLOT},SAVEDATA00.bin"),
            ]
        );
        assert!(c.opens.borrow().is_empty());
        // An image without its key is refused before anything changes.
        let c = Fake {
            sizes: BTreeMap::new(),
            ..versions()
        };
        let e = convert_title(&c, &convert_body(DISC, DIGITAL))
            .unwrap_err()
            .msg;
        assert!(e.contains("has no SAVEDATA00.bin"), "{e}");
        assert!(c.calls().is_empty());
    }

    #[test]
    fn convert_refuses_before_changing_anything() {
        let msg = |c: Fake, from: &str, to: &str| {
            let e = convert_title(&c, &convert_body(from, to)).unwrap_err();
            assert!(c.calls().is_empty(), "{:?}", c.calls());
            e
        };
        let only = |s: SaveEntry| Fake {
            saves: vec![s],
            ..versions()
        };
        assert!(msg(versions(), DISC, DISC).msg.contains("another version"));
        assert!(msg(versions(), DISC, "../x")
            .msg
            .contains("unexpected title ID"));
        assert!(msg(only(ps4_entry(DISC)), DISC, DIGITAL)
            .msg
            .contains("Start CUSA05678 once"));
        assert!(msg(only(ps4_entry(DIGITAL)), DISC, DIGITAL)
            .msg
            .contains("no PS4 save of CUSA01234"));
        let mut c = versions();
        c.images.insert(ps4_entry(DIGITAL).path, Vec::new());
        assert_eq!(msg(c, DISC, DIGITAL).missing, vec![SLOT.to_string()]);
        let running = Fake {
            running: true,
            ..versions()
        };
        assert!(msg(running, DISC, DIGITAL).msg.contains("is running"));
    }

    /// The second image failing puts back the folder backup: every image, the first one too.
    #[test]
    fn a_failed_part_puts_the_whole_save_back() {
        let c = Fake {
            fail_replace: Some(STAR.into()),
            ..Fake::both(&[MAIN, STAR])
        };
        let e = copy_to_user(&c, &body(A, B)).unwrap_err().msg;
        assert!(
            e.contains("STARBOARD: upload failed") && e.contains("put back"),
            "{e}"
        );
        let calls = c.calls();
        assert!(calls.contains(&format!("replace {}/{MAIN}", folder(B))));
        assert_eq!(
            calls.last().unwrap(),
            &format!("put_back {T}_user{B:08x}_x_beforeshare.zip {}", folder(B))
        );
    }

    /// A shared save of `T` from A's save (every image in `images`).
    fn shared_zip(images: &[&str]) -> Vec<u8> {
        share(&Fake::both(images), &folder(A)).unwrap().1
    }

    /// A save file on disk (Share's received save) is still there after it was used, and after
    /// a refusal: it is the user's only copy. It used to be moved into the scratch folder and
    /// deleted with it.
    #[test]
    fn a_save_file_on_disk_is_kept_used_or_refused() {
        let dir = make_temp_dir("keepfile").unwrap();
        let file = dir.join("received.zip");
        std::fs::write(&file, shared_zip(&[MAIN, STAR])).unwrap();
        let c = Fake::both(&[MAIN, STAR]);
        let used = import_as(
            &c,
            &folder(B),
            B,
            "this user",
            ZipIn::File(&file),
            None,
            None,
        );
        assert!(used.is_ok(), "{:?}", used.err().map(|f| f.msg));
        assert!(file.is_file(), "the received save was deleted by using it");
        let other = dir.join("other.zip");
        std::fs::write(&other, zip_of(&[("Pictures/a.png", b"x")])).unwrap();
        let c = Fake::both(&[MAIN, STAR]);
        assert!(import_as(
            &c,
            &folder(B),
            B,
            "this user",
            ZipIn::File(&other),
            None,
            None
        )
        .is_err());
        assert!(other.is_file(), "a refused save file was deleted");
        let _ = cleanup_temp_dir(&dir.to_string_lossy());
    }

    /// A save backup picked as a save file (#633) is called that, noted (10.6.0 on) or not, and
    /// nothing on the console changes.
    #[test]
    fn a_backup_picked_as_a_save_file_is_called_a_backup() {
        let dir = make_temp_dir("copytest").unwrap();
        for console in [Some("ABCDEF0123"), None] {
            let zip = std::fs::read(backup_zip_from(&dir, &[MAIN, STAR], console)).unwrap();
            let c = Fake::both(&[MAIN, STAR]);
            let e = import(&c, &folder(B), B, &zip, None, None).unwrap_err().msg;
            assert!(
                e.starts_with("this file is a save backup, not a save file"),
                "{e}"
            );
            assert!(c.calls().is_empty(), "{:?}", c.calls());
        }
        let _ = cleanup_temp_dir(&dir.to_string_lossy());
    }

    /// A shared save that lost its manifest (unpacked and zipped again) still goes in by its
    /// parts' folder names; folders that aren't the save's parts are refused as before.
    #[test]
    fn a_save_file_without_its_manifest_goes_in_by_part_names() {
        let c = Fake::both(&[MAIN, STAR]);
        let zip = zip_of(&[
            (&format!("{STAR}/GAME.DAT"), b"x"),
            (&format!("{STAR}/sce_sys/param.json"), b"{}"),
        ]);
        let parts = import(&c, &folder(B), B, &zip, None, None).unwrap();
        assert_eq!(parts, vec![STAR.to_string()]);
        let c = Fake::both(&[MAIN, STAR]);
        let other = zip_of(&[("Pictures/a.png", b"x")]);
        let e = import(&c, &folder(B), B, &other, None, None)
            .unwrap_err()
            .msg;
        assert_eq!(e, NO_MANIFEST);
        assert!(c.calls().is_empty(), "{:?}", c.calls());
    }

    /// A shared save zipped again with the folder it was unpacked into around it is taken.
    #[test]
    fn a_save_file_inside_one_more_folder_is_found() {
        let shared = shared_zip(&[MAIN, STAR]);
        let tmp = make_temp_dir("copytest").unwrap();
        let zip = tmp.join("in.zip");
        std::fs::write(&zip, &shared).unwrap();
        let out = tmp.join("u");
        std::fs::create_dir_all(&out).unwrap();
        unzip_strict(&zip, &out, T).unwrap();
        let wrapped = tmp.join("w");
        std::fs::create_dir_all(wrapped.join("my save")).unwrap();
        std::fs::rename(out.join(T), wrapped.join("my save").join(T)).unwrap();
        let rezipped = tmp.join("again.zip");
        zip_folder(&wrapped, "my save", &rezipped).unwrap();
        let bytes = std::fs::read(&rezipped).unwrap();
        let c = Fake::both(&[MAIN, STAR]);
        let parts = import(&c, &folder(B), B, &bytes, None, None).unwrap();
        assert_eq!(parts, vec![MAIN.to_string(), STAR.to_string()]);
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A close the helper refuses once (the write-back failed, "the next Close tries again")
    /// is tried again: the save is used, nothing put back.
    #[test]
    fn a_close_that_fails_once_is_tried_again() {
        let c = Fake::both(&[MAIN, STAR]);
        c.close_errors.borrow_mut().push(
            "save_writeback_failed: the edited copy could not be written over the save; it is kept and the next Close tries again",
        );
        let parts = import(&c, &folder(B), B, &shared_zip(&[MAIN, STAR]), None, None).unwrap();
        assert_eq!(parts, vec![MAIN.to_string(), STAR.to_string()]);
        assert_eq!(c.closes.get(), 3);
        assert!(c.mounted.borrow().is_none());
        assert!(!c.calls().iter().any(|x| x.starts_with("put_back")));
    }

    /// The connection dropping in the middle of a close: tried again on a new one.
    #[test]
    fn a_connection_drop_during_close_is_tried_again() {
        let c = Fake::both(&[MAIN]);
        c.close_errors.borrow_mut().extend(["reset", "reset"]);
        assert!(import(&c, &folder(B), B, &shared_zip(&[MAIN]), None, None).is_ok());
        assert_eq!(c.closes.get(), 3);
        assert!(!c.calls().iter().any(|x| x.starts_with("put_back")));
        // Dropped after the console closed it: the retry finds nothing open and can't say the
        // files were kept, so the folder is put back (safe: nothing is open).
        let c = Fake::both(&[MAIN]);
        c.close_errors.borrow_mut().push("gone");
        let e = import(&c, &folder(B), B, &shared_zip(&[MAIN]), None, None)
            .unwrap_err()
            .msg;
        assert!(
            e.contains("may not have been kept") && e.contains("put back"),
            "{e}"
        );
        assert!(c.calls().last().unwrap().starts_with("put_back"));
    }

    /// The save closed by something else while its files went in (a helper restarted): the
    /// first close finds nothing open, so the copy is not reported done and the folder is put
    /// back. A read-only open closed that way is fine.
    #[test]
    fn a_save_closed_under_a_copy_is_not_reported_kept() {
        let c = Fake::both(&[MAIN]);
        c.close_errors.borrow_mut().push("closed");
        let e = import(&c, &folder(B), B, &shared_zip(&[MAIN]), None, None)
            .unwrap_err()
            .msg;
        assert!(
            e.contains("may not have been kept") && e.contains("put back"),
            "{e}"
        );
        assert_eq!(c.closes.get(), 1);
        assert!(c.calls().last().unwrap().starts_with("put_back"));

        let c = Fake::both(&[MAIN]);
        c.close_errors.borrow_mut().push("closed");
        assert!(close_save(&c, false).is_ok());
    }

    /// A save still open after every try: the folder is not put back (the helper would write its
    /// copy over it at the next open or close), and the error names the backup to restore.
    #[test]
    fn a_save_left_open_is_never_put_back_over() {
        let c = Fake {
            close_stuck: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let e = import(&c, &folder(B), B, &shared_zip(&[MAIN, STAR]), None, None)
            .unwrap_err()
            .msg;
        let kept = format!("{T}_user{B:08x}_x_beforeshare.zip");
        assert!(
            e.contains("could not be closed")
                && e.contains("not put back")
                && e.contains(&kept)
                && e.contains("Save Data › Restore"),
            "{e}"
        );
        assert_eq!(c.closes.get(), CLOSE_TRIES);
        assert!(!c.calls().iter().any(|x| x.starts_with("put_back")));
        // Nor when the console can't be asked whether one is open.
        let c = Fake {
            fail_replace: Some(MAIN.into()),
            probe_fails: true,
            ..Fake::both(&[MAIN])
        };
        let e = import(&c, &folder(B), B, &shared_zip(&[MAIN]), None, None)
            .unwrap_err()
            .msg;
        assert!(
            e.contains("not put back") && e.contains("beforeshare"),
            "{e}"
        );
        assert!(!c.calls().iter().any(|x| x.starts_with("put_back")));
    }

    /// Restore to another user: the backup opened from the target's folder and left open is
    /// not covered by the target's own save either.
    #[test]
    fn restore_to_user_never_puts_back_under_an_open_save() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake {
            close_stuck: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(
            e.contains("not put back") && e.contains("beforecopy"),
            "{e}"
        );
        assert!(!c.calls().iter().any(|x| x.starts_with("put_back")));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The user a shared save goes in as is the folder's own; another one named is refused.
    #[test]
    fn the_user_comes_from_the_folder() {
        assert_eq!(user_of_folder(&folder(B), None), Ok(B));
        assert_eq!(user_of_folder(&format!("{}/", folder(B)), Some(B)), Ok(B));
        assert!(user_of_folder(&folder(B), Some(A))
            .unwrap_err()
            .contains("not user 11111111's"));
        assert!(user_of_folder("/user/home/zzzzzzzz/savedata_prospero/PPSA01650", None).is_err());
        assert!(user_of_folder("/data/x", None).is_err());
    }

    /// A save bigger than the target's image is refused before anything changes: by the image's
    /// whole size without opening it, and once open by what is left besides its sce_sys, closed
    /// again with nothing deleted.
    #[test]
    fn a_save_too_big_for_the_image_is_refused_before_anything_changes() {
        // shared_zip's GAME.DAT is the source image's path (63 bytes for STARBOARD).
        let zip = shared_zip(&[MAIN, STAR]);
        let c = Fake {
            sizes: BTreeMap::from([(MAIN.to_string(), 1 << 20), (STAR.to_string(), 10)]),
            ..Fake::both(&[MAIN, STAR])
        };
        let e = import(&c, &folder(B), B, &zip, None, None).unwrap_err().msg;
        assert!(
            e.contains(
                "PPSA01650's save on this user is too small for this save (needs 63 B, has 10 B)"
            ) && e.contains("Start the game as this user"),
            "{e}"
        );
        assert!(c.calls().is_empty(), "{:?}", c.calls());
        assert_eq!(c.closes.get(), 0);
        // Fits the image, but not beside its sce_sys: refused once open, nothing filled, closed.
        let c = Fake {
            sizes: BTreeMap::from([(MAIN.to_string(), 70)]),
            sys: 40,
            ..Fake::both(&[MAIN])
        };
        let e = import(&c, &folder(B), B, &shared_zip(&[MAIN]), None, None)
            .unwrap_err()
            .msg;
        assert!(e.contains("too small") && e.contains("has 30 B"), "{e}");
        assert!(!c.calls().iter().any(|x| x.starts_with("replace")));
        assert!(c.mounted.borrow().is_none());
        // Copy names the other user; sizes that fit go ahead.
        let c = Fake {
            sizes: BTreeMap::from([(MAIN.to_string(), 10)]),
            ..Fake::both(&[MAIN])
        };
        let e = copy_to_user(&c, &body(A, B)).unwrap_err().msg;
        assert!(e.contains("save on the other user is too small"), "{e}");
        let c = Fake {
            sizes: BTreeMap::from([(MAIN.to_string(), 1 << 20)]),
            sys: 1000,
            ..Fake::both(&[MAIN])
        };
        assert!(copy_to_user(&c, &body(A, B)).is_ok());
    }

    /// A part with nothing but its sce_sys next to one with files (Minecraft keeps one): the
    /// copy goes through, that part going across as an empty image. It used to refuse the whole
    /// copy ("the shared save's ... has no files").
    #[test]
    fn an_empty_part_next_to_one_with_files_goes_across_empty() {
        let manifest = json!({"kind": SHARE_KIND, "title_id": T, "images": [MAIN, STAR]});
        let m = manifest.to_string();
        // With sce_sys only, and with no folder at all (a zip keeps no empty folder).
        let star_sys = format!("{STAR}/{SYS_DIR}/param.sfo");
        let main_dat = format!("{MAIN}/GAME.DAT");
        for zip in [
            zip_of(&[
                (&main_dat, b"x"),
                (&star_sys, b"x"),
                (SHARE_MANIFEST, m.as_bytes()),
            ]),
            zip_of(&[(&main_dat, b"x"), (SHARE_MANIFEST, m.as_bytes())]),
        ] {
            let c = Fake::both(&[MAIN, STAR]);
            let parts = import(&c, &folder(B), B, &zip, None, None).unwrap();
            assert_eq!(parts, vec![MAIN.to_string(), STAR.to_string()]);
            assert_eq!(c.replaced.borrow()[MAIN], b"x".to_vec());
            assert_eq!(c.replaced.borrow()[STAR], Vec::<u8>::new());
        }
    }

    /// A file shared before 10.6.0 (one image, files at the top) still loads.
    #[test]
    fn an_old_one_image_file_still_loads() {
        let c = Fake::both(&[MAIN]);
        let parts = import(
            &c,
            &folder(B),
            B,
            &old_zip(Some("sdimg_SAVEDATA00")),
            None,
            None,
        )
        .unwrap();
        assert_eq!(parts, vec![MAIN.to_string()]);
        assert_eq!(c.replaced.borrow()[MAIN], b"old".to_vec());
        // Into the image an old app named, when there are several.
        let c = Fake::both(&[MAIN, STAR]);
        let parts = import(&c, &folder(B), B, &old_zip(None), None, Some(STAR)).unwrap();
        assert_eq!(parts, vec![STAR.to_string()]);
        // Several and none named: refused, nothing changed.
        let c = Fake::both(&[MAIN, STAR]);
        assert!(import(&c, &folder(B), B, &old_zip(None), None, None).is_err());
        assert!(!c.wrote());
    }

    #[test]
    fn a_shared_file_must_be_for_this_game_and_well_formed() {
        let c = Fake::both(&[MAIN]);
        let m = |v: Value| v.to_string();
        let bad = [
            zip_of(&[("GAME.DAT", b"x")]),
            zip_of(&[(
                SHARE_MANIFEST,
                m(json!({"kind": SHARE_KIND, "title_id": "PPSA09999", "images": [MAIN]}))
                    .as_bytes(),
            )]),
            zip_of(&[(
                SHARE_MANIFEST,
                m(json!({"kind": "ps4", "title_id": T})).as_bytes(),
            )]),
            // A part that is the console's backup copy, or steps out.
            zip_of(&[
                ("sdimg_sce_bu_X/GAME.DAT", b"x"),
                (
                    SHARE_MANIFEST,
                    m(json!({"kind": SHARE_KIND, "title_id": T, "images": ["sdimg_sce_bu_X"]}))
                        .as_bytes(),
                ),
            ]),
            zip_of(&[(
                SHARE_MANIFEST,
                m(json!({"kind": SHARE_KIND, "title_id": T, "images": ["../x"]})).as_bytes(),
            )]),
            // A part with no files.
            zip_of(&[
                (&format!("{MAIN}/{SYS_DIR}/param.sfo"), b"x"),
                (
                    SHARE_MANIFEST,
                    m(json!({"kind": SHARE_KIND, "title_id": T, "images": [MAIN]})).as_bytes(),
                ),
            ]),
        ];
        for z in bad {
            assert!(import(&c, &folder(B), B, &z, None, None).is_err());
        }
        assert!(!c.wrote());
    }

    /// Restore to another user: B kept, the backup put in B's folder and shared from there (every
    /// image, never the console's backup copies), B put back, then the shared files used in B
    /// with that same backup.
    #[test]
    fn restore_to_user_round_trips_through_the_targets_folder() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake::both(&[MAIN, STAR]);
        let d = restore_to_user(&c, T, &file, &zip, B).unwrap();
        assert_eq!(d.parts, vec![MAIN.to_string(), STAR.to_string()]);
        let kept = format!("{T}_user{B:08x}_x_beforecopy.zip");
        assert_eq!(
            c.calls(),
            vec![
                format!("back_up {} beforecopy", folder(B)),
                format!("put_raw {}", folder(B)),
                format!("read {}/{MAIN}", folder(B)),
                format!("read {}/{STAR}", folder(B)),
                format!("put_back {kept} {}", folder(B)),
                format!("replace {}/{MAIN}", folder(B)),
                format!("replace {}/{STAR}", folder(B)),
            ]
        );
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn restore_to_user_puts_the_save_back_on_any_failure() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        // Neither a save that won't open nor one that opened and could not be copied (#729)
        // is blamed on another PS5: a save made elsewhere opens here.
        for (fail_open, guess) in [(true, false), (false, false)] {
            let c = Fake {
                fail_open,
                fail_read: !fail_open,
                ..Fake::both(&[MAIN, STAR])
            };
            let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
            assert_eq!(e.contains("another console"), guess, "{e}");
            assert!(e.contains("put back"), "{e}");
            assert!(c.calls().last().unwrap().starts_with("put_back"));
            assert!(!c.calls().iter().any(|x| x.starts_with("replace")));
        }
        let c = Fake {
            fail_replace: Some(STAR.into()),
            ..Fake::both(&[MAIN, STAR])
        };
        assert!(restore_to_user(&c, T, &file, &zip, B).is_err());
        assert!(c.calls().last().unwrap().starts_with("put_back"));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A backup made on another PS5 goes ahead like one made here: an image made on one PS5
    /// opened on another (both on FW 13.60, #809).
    #[test]
    fn a_backup_from_another_ps5_goes_ahead() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip_from(&tmp, &[MAIN, STAR], Some("A0B1C2D3E4F5"));
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake::both(&[MAIN, STAR]);
        assert!(restore_to_user(&c, T, &file, &zip, B).is_ok());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    const PS5_1: &str = "A0B1C2D3E4F5";
    const PS5_2: &str = "F5E4D3C2B1A0";

    /// A backup made on `console` and its name.
    fn from_ps5(tmp: &Path, console: Option<&str>) -> (PathBuf, String) {
        let zip = backup_zip_from(tmp, &[MAIN, STAR], console);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        (zip, file)
    }

    /// Restore to another PS5 (#1101): the backup is opened from a folder of its own first, and
    /// only then is the save there backed up and filled. The same for a backup that does not say
    /// where it was made, and for a user with the same ID on both PS5s.
    #[test]
    fn a_backup_from_another_ps5_is_opened_before_the_save_is_touched() {
        let tmp = make_temp_dir("elsewhere").unwrap();
        for (made, to) in [(Some(PS5_1), B), (None, B), (Some(PS5_1), A)] {
            let dir = tmp.join(format!("{made:?}{to}").replace('"', ""));
            std::fs::create_dir_all(&dir).unwrap();
            let (zip, file) = from_ps5(&dir, made);
            let c = Fake {
                id: Some(PS5_2),
                ..Fake::both(&[MAIN, STAR])
            };
            let d = restore_to_console(&c, T, &file, &zip, to).unwrap();
            assert_eq!((d.from, d.to), (file, folder(to)));
            let t = try_folder(to, T);
            assert_eq!(
                c.calls(),
                vec![
                    format!("try {t}"),
                    format!("read {t}/{STAR}"),
                    format!("read {t}/{MAIN}"),
                    format!("drop_try {t}"),
                    format!("back_up {} beforeshare", folder(to)),
                    format!("replace {}/{STAR}", folder(to)),
                    format!("replace {}/{MAIN}", folder(to)),
                ]
            );
            // What went in is the backup's, opened without writing anything back to it.
            assert_eq!(
                c.replaced.borrow()[MAIN],
                format!("{t}/{MAIN}").into_bytes()
            );
            assert_eq!(c.opens.borrow()[0], (STAR.to_string(), true));
        }
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A backup the other PS5 can't open (another firmware, perhaps) or read: the save there is
    /// not touched, not even backed up, and the folder it was tried in goes.
    ///
    /// Only the PS5 refusing the image (the helper's unseal and mount errors) is "this PS5
    /// can't open the backup", with the firmwares and "try to restore it on another PS5". Until
    /// 14.0.21 every failed open got that sentence, and this test asked for it of a plain "mount
    /// failed": a full drive on the PS5, a helper being stopped or a connection that broke sent
    /// people to another PS5 for something a second try here mends. Those now say what failed.
    #[test]
    fn a_backup_the_ps5_cannot_open_stops_before_the_save() {
        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Fails {
            /// The PS5 would not unseal the image.
            Refused,
            /// Its drive is full, so the image could not be opened.
            DriveFull,
            /// It opened, and could not be copied.
            Read,
        }
        let tmp = make_temp_dir("elsewhere").unwrap();
        let (zip, file) = from_ps5(&tmp, Some(PS5_1));
        for fails in [Fails::Refused, Fails::DriveFull, Fails::Read] {
            for has_save in [true, false] {
                let mut c = Fake {
                    seals: fails == Fails::Refused,
                    fail_open: fails == Fails::DriveFull,
                    fail_read: fails == Fails::Read,
                    owner: true,
                    id: Some(PS5_2),
                    fw: Some("12.40"),
                    ..Fake::both(&[MAIN, STAR])
                };
                if !has_save {
                    c.saves = vec![];
                }
                let e = restore_to_console(&c, T, &file, &zip, B).unwrap_err().msg;
                assert!(e.contains("The saves on this PS5 were not touched."), "{e}");
                let refused = fails == Fails::Refused;
                assert_eq!(e.contains("firmware"), refused, "{fails:?}: {e}");
                assert_eq!(e.contains("Try to restore it on"), refused, "{e}");
                assert_eq!(e.contains("could not be read on this PS5"), !refused, "{e}");
                assert_eq!(
                    e.contains("No space left"),
                    fails == Fails::DriveFull,
                    "{e}"
                );
                assert!(!c.wrote(), "{:?}", c.calls());
                assert_eq!(
                    c.calls().last(),
                    Some(&format!("drop_try {}", try_folder(B, T)))
                );
            }
        }
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The same for a backup of this PS5's own, opened from the user's folder: a full drive is
    /// not "this PS5 (firmware …) can't open the backup", and their save is put back.
    #[test]
    fn a_full_drive_on_the_ps5_is_not_blamed_on_the_firmware() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake {
            fail_open: true,
            fw: Some("12.40"),
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("save_copy_failed: No space left"), "{e}");
        assert!(e.contains("could not be read on this PS5"), "{e}");
        assert!(!e.contains("firmware") && !e.contains("12.40"), "{e}");
        assert!(!e.contains("Try to restore it on"), "{e}");
        assert!(e.ends_with("The save there before was put back."), "{e}");
        // The PS5 refusing it is still said as that.
        let c = Fake {
            seals: true,
            fw: Some("12.40"),
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("this PS5 (firmware 12.40) can't open"), "{e}");
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A copy for other PS5s that is there and did not come over is not "this backup has no
    /// copy": that sent people to another PS5 for a connection that broke.
    #[test]
    fn a_copy_that_could_not_be_fetched_is_not_called_missing() {
        let tmp = make_temp_dir("openable").unwrap();
        let (zip, file) = from_ps5(&tmp, Some(PS5_1));
        let there = |fetch_fails| Fake {
            id: Some(PS5_2),
            seals: true,
            fetch_fails,
            ..Fake::both(&[MAIN, STAR])
        };
        let c = there(true);
        let e = restore_to_console(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("could not be fetched (connection lost)"), "{e}");
        assert!(
            !e.contains("has no copy") && !e.contains("Try to restore it on"),
            "{e}"
        );
        assert!(!c.wrote(), "{:?}", c.calls());
        let c = there(false);
        let e = restore_to_console(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("This backup has no copy for other PS5s."), "{e}");
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A user there with no save of the game, or without one of its parts, gets the images whole,
    /// as a copy to another console gives them; a step that fails puts everything back.
    #[test]
    fn a_backup_from_another_ps5_becomes_the_save_of_a_user_without_one() {
        let tmp = make_temp_dir("elsewhere").unwrap();
        let (zip, file) = from_ps5(&tmp, Some(PS5_1));
        let c = Fake {
            saves: vec![],
            owner: true,
            id: Some(PS5_2),
            ..Fake::both(&[MAIN, STAR])
        };
        restore_to_console(&c, T, &file, &zip, B).unwrap();
        assert_eq!(
            c.calls()[4..],
            [
                format!("put_added {}", folder(B)),
                format!("owner {}/{STAR}", folder(B)),
                format!("owner {}/{MAIN}", folder(B)),
            ]
        );
        let c = Fake {
            owner: true,
            fail_owner: Some(STAR.into()),
            id: Some(PS5_2),
            ..Fake::two_users(&[MAIN], &[MAIN])
        };
        let e = restore_to_console(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.ends_with("The save there before was put back."), "{e}");
        assert_eq!(c.calls()[4], format!("back_up {} beforecopy", folder(B)));
        assert!(c.calls().last().unwrap().starts_with("put_back"));
        // The files' way: the same.
        let c = Fake {
            fail_replace: Some(MAIN.into()),
            id: Some(PS5_2),
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_console(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.ends_with("The save there before was put back."), "{e}");
        assert!(c.calls().last().unwrap().starts_with("put_back"));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The openable copy of `zip`, holding `images`, beside it.
    fn openable_beside(zip: &Path, images: &[&str]) -> PathBuf {
        let dir = make_temp_dir("openable-made").unwrap();
        for i in images {
            std::fs::create_dir_all(dir.join(T).join(i)).unwrap();
            std::fs::write(dir.join(T).join(i).join("GAME.DAT"), format!("open {i}")).unwrap();
        }
        let names: Vec<String> = images.iter().map(|i| i.to_string()).collect();
        let made = zip_shared(&dir, T, &names).unwrap();
        let name = crate::save_openable::name_for(zip.file_name().unwrap().to_str().unwrap());
        let to = zip.with_file_name(name.unwrap());
        std::fs::copy(made, &to).unwrap();
        let _ = cleanup_temp_dir(&dir.to_string_lossy());
        to
    }

    /// A backup this PS5 can't open (another firmware) goes in from its openable copy by itself:
    /// the save there is backed up before anything of it changes, on both ways a backup goes in.
    #[test]
    fn a_backup_the_ps5_cannot_open_goes_in_from_its_openable_copy() {
        let tmp = make_temp_dir("openable").unwrap();
        let (zip, file) = from_ps5(&tmp, Some(PS5_1));
        openable_beside(&zip, &[STAR, MAIN]);
        let there = |id| Fake {
            id,
            seals: true,
            ..Fake::both(&[MAIN, STAR])
        };
        // Tried away from the saves first: known to be from another PS5.
        let c = there(Some(PS5_2));
        restore_to_console(&c, T, &file, &zip, B).unwrap();
        let t = try_folder(B, T);
        assert_eq!(
            c.calls(),
            vec![
                format!("try {t}"),
                format!("drop_try {t}"),
                format!("back_up {} beforeshare", folder(B)),
                format!("replace {}/{STAR}", folder(B)),
                format!("replace {}/{MAIN}", folder(B)),
            ]
        );
        assert_eq!(
            c.replaced.borrow()[MAIN],
            format!("open {MAIN}").into_bytes()
        );
        // Put into the save folder to be opened there: their own save is back before the copy's
        // files go in, and the backup taken of it is the one a failure would put back.
        let c = there(None);
        restore_to_user(&c, T, &file, &zip, B).unwrap();
        let back = format!("put_back {T}_user{B:08x}_x_beforecopy.zip {}", folder(B));
        assert_eq!(
            c.calls(),
            vec![
                format!("back_up {} beforecopy", folder(B)),
                format!("put_raw {}", folder(B)),
                back.clone(),
                format!("replace {}/{STAR}", folder(B)),
                format!("replace {}/{MAIN}", folder(B)),
            ]
        );
        let c = Fake {
            fail_replace: Some(MAIN.into()),
            ..there(None)
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.ends_with("The save there before was put back."), "{e}");
        assert_eq!(c.calls().last(), Some(&back));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// What the restores on this thread told the engine log, taken.
    fn told() -> Vec<String> {
        TOLD.with(|t| std::mem::take(&mut *t.borrow_mut()))
    }

    /// What the last restore on this thread left for the bug report.
    fn last_told() -> Value {
        LAST_TOLD.with(|l| l.borrow().clone())
    }

    /// Nobody here can try a save between two firmwares, or a copy for other PS5s on a second
    /// PS5: when it fails for someone, their bug report has to say what happened. A restore that
    /// went in from the copy says which way it started on and why, that the PS5 refused the
    /// image, that the copy went in instead, with both firmwares, and how it ended. One line a
    /// decision, and no name of a person.
    #[test]
    fn a_restore_that_goes_in_from_the_copy_says_so_with_both_firmwares() {
        let tmp = make_temp_dir("told").unwrap();
        let (zip, file) = from_firmware(&tmp.join("own"), Some("12.40"));
        openable_beside(&zip, &[STAR, MAIN]);
        let c = Fake {
            fw: Some("13.60"),
            seals: true,
            ..Fake::both(&[MAIN, STAR])
        };
        told();
        restore_to_user(&c, T, &file, &zip, B).unwrap();
        let lines = told();
        let both = "firmware here 13.60, the backup's 12.40";
        assert_eq!(
            lines[0],
            format!(
                "save restore: {T}: {file} for user {B:08x}, from this PS5, as far as known: opened first in a folder of its own (its note names another firmware); {both}; 2 image(s), 0 of them not in the user's save"
            )
        );
        let refused = &lines[1];
        assert!(
            refused.starts_with(&format!(
                "save restore: {T}: it did not open in a folder of its own (the PS5 refused the image: counted as \"this PS5 can't open it\"): "
            )),
            "{refused}"
        );
        assert!(
            refused.contains("save_key_unseal_failed") && refused.ends_with(both),
            "{refused}"
        );
        assert_eq!(
            lines[2],
            format!(
                "save restore: {T}: this PS5 can't open the backup, so its copy for other PS5s goes in instead; {both}"
            )
        );
        assert_eq!(
            lines[3],
            format!("save restore: {T}: done, from its copy for other PS5s (2 part(s))")
        );
        assert_eq!(lines.len(), 4, "{lines:#?}");
        // The bug report keeps the same of the last restore.
        let last = last_told();
        assert_eq!(last["route"], "openable");
        assert_eq!((&last["ok"], &last["error"]), (&json!(true), &Value::Null));
        assert_eq!(
            (&last["firmware_here"], &last["firmware_backup"]),
            (&json!("13.60"), &json!("12.40"))
        );
        // A backup without a copy: the line says that, and the firmwares again.
        std::fs::remove_file(zip.with_file_name(crate::save_openable::name_for(&file).unwrap()))
            .unwrap();
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        let lines = told();
        assert_eq!(
            lines[2],
            format!(
                "save restore: {T}: this PS5 can't open the backup, and it has no copy for other PS5s; {both}"
            )
        );
        // It ends on the way it was on, with what the person was told.
        let end = lines.last().unwrap();
        assert!(
            end.starts_with(&format!(
                "save restore: {T}: not restored, opened first in a folder of its own: "
            )) && end.contains(&e[..60]),
            "{end}"
        );
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A failed open that is no matter of firmware names its real error, and says that it was
    /// not counted as "this PS5 can't open it": a full drive on the PS5 once read as a firmware
    /// problem. The fallback to the measured way, what was put back and the end are there too.
    #[test]
    fn a_failed_open_that_is_no_firmware_matter_is_logged_with_its_real_error() {
        let tmp = make_temp_dir("told").unwrap();
        let (zip, file) = from_firmware(&tmp.join("own"), Some("12.40"));
        let c = Fake {
            fw: Some("13.60"),
            fail_open: true,
            ..Fake::both(&[MAIN, STAR])
        };
        told();
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        let lines = told();
        let real = "save_copy_failed: No space left on device";
        let not_counted = "not a refusal of the image: not counted as \"this PS5 can't open it\"";
        // Tried first because of the note, and the try failed by itself.
        let tried = &lines[1];
        assert!(
            tried.contains("did not open in a folder of its own")
                && tried.contains(not_counted)
                && tried.contains(real),
            "{tried}"
        );
        assert!(
            lines[2].contains("the try failed by itself: going on sealed"),
            "{}",
            lines[2]
        );
        // The measured way, which the full drive stops too.
        let sealed = &lines[3];
        assert!(
            sealed.contains("did not open in the user's own folder")
                && sealed.contains(not_counted)
                && sealed.contains(real),
            "{sealed}"
        );
        // What was put back, and that it worked.
        assert!(
            lines[4].starts_with(&format!("save copy: {T}: after a failed step, "))
                && lines[4].contains(&format!("was put back into {}", folder(B))),
            "{}",
            lines[4]
        );
        let end = &lines[5];
        assert!(
            end.starts_with(&format!(
                "save restore: {T}: not restored, sealed, the way a backup of this PS5 goes in: "
            )) && end.contains(real),
            "{end}"
        );
        assert_eq!(lines.len(), 6, "{lines:#?}");
        // No line calls it a refusal by the PS5.
        assert!(
            lines.iter().all(|l| !l.contains("the PS5 refused")),
            "{lines:#?}"
        );
        // The bug report: the way, both firmwares, and the error as the person was told.
        let last = last_told();
        assert_eq!(
            (&last["ok"], &last["route"]),
            (&json!(false), &json!("sealed"))
        );
        assert_eq!(last["from"], "this PS5, as far as known");
        assert_eq!(
            (&last["title_id"], &last["firmware_here"]),
            (&json!(T), &json!("13.60"))
        );
        let error = last["error"].as_str().unwrap();
        assert!(error.contains(real) && e.contains(real), "{error}");
        // And the engine's summary for the bug report has a restore in it, whoever's.
        assert!(diag_summary()["route"].is_string());
        // A folder on someone's computer in an error does not get into the bug report, which
        // people post in public.
        let stopped: Result<Done, Failed> = Err(Failed::from(
            "could not back up the save there first: write /home/alex/PS5 saves/x.zip: denied",
        ));
        Told::default().end(T, Trust::Here, &stopped);
        let error = last_told()["error"].as_str().unwrap().to_string();
        assert!(
            error.starts_with("could not back up") && !error.contains("alex"),
            "{error}"
        );
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A save read out for a copy is logged with how many files and bytes it was: counts only.
    #[test]
    fn a_save_read_out_is_counted_not_listed() {
        let tmp = make_temp_dir("tally").unwrap();
        std::fs::create_dir_all(tmp.join(MAIN).join("deep")).unwrap();
        std::fs::write(tmp.join(MAIN).join("GAME.DAT"), b"12345").unwrap();
        std::fs::write(tmp.join(MAIN).join("deep").join("more"), b"678").unwrap();
        std::fs::create_dir_all(tmp.join(STAR)).unwrap();
        assert_eq!(tally(&tmp), (2, 8));
        assert_eq!(tally(&tmp.join("not there")), (0, 0));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A line of the log is one line and has an end, whatever a helper or a file sent.
    #[test]
    fn a_log_line_is_bounded() {
        assert_eq!(brief("a\nb\tc"), "a b c");
        let long = "x".repeat(LOG_CHARS + 50);
        let cut = brief(&long);
        assert_eq!(cut.chars().count(), LOG_CHARS + 1);
        assert!(cut.ends_with('…'));
        assert_eq!(brief(&"x".repeat(LOG_CHARS)).chars().count(), LOG_CHARS);
    }

    /// The sealed images are always the first choice.
    #[test]
    fn the_openable_copy_is_not_used_while_the_backup_opens() {
        let tmp = make_temp_dir("openable").unwrap();
        let (zip, file) = from_ps5(&tmp, Some(PS5_1));
        openable_beside(&zip, &[STAR, MAIN]);
        for id in [Some(PS5_2), None] {
            let c = Fake {
                id,
                ..Fake::both(&[MAIN, STAR])
            };
            restore_to_user(&c, T, &file, &zip, B).unwrap();
            let put = c.replaced.borrow()[MAIN].clone();
            assert!(!put.starts_with(b"open "), "{:?}", c.calls());
        }
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// What the openable copy can't do either stops with the saves there as they were: a game
    /// that runs, a user without the save (or a part of it) its files need, a save too small, a
    /// copy that is damaged or another backup's.
    #[test]
    fn an_openable_copy_that_cannot_go_in_changes_nothing() {
        let tmp = make_temp_dir("openable").unwrap();
        let (zip, file) = from_ps5(&tmp, Some(PS5_1));
        let copy = openable_beside(&zip, &[STAR, MAIN]);
        let there = || Fake {
            id: Some(PS5_2),
            seals: true,
            owner: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let run = |c: &Fake, why: &str| {
            let e = restore_to_console(c, T, &file, &zip, B).unwrap_err().msg;
            assert!(e.contains(why), "{why}: {e}");
            assert!(!c.wrote(), "{:?}", c.calls());
        };
        let none = Fake {
            saves: vec![],
            ..there()
        };
        run(&none, "has no save of PPSA01650 yet. Start the game once");
        let part = Fake {
            images: BTreeMap::from([(folder(B), vec![MAIN.to_string()])]),
            ..there()
        };
        run(&part, "doesn't have STARBOARD yet");
        let small = Fake {
            sizes: BTreeMap::from([(MAIN.to_string(), 3)]),
            ..there()
        };
        run(&small, "too small");
        std::fs::write(&copy, b"cut short").unwrap();
        run(&there(), "damaged, or not of this backup");
        openable_beside(&zip, &[MAIN]);
        run(&there(), "damaged, or not of this backup");
        std::fs::remove_file(&copy).unwrap();
        run(&there(), "The saves on this PS5 were not touched.");
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn the_helpers_own_answer_stays_out_of_the_message() {
        let raw =
            r#"payload rejected SAVE_MOUNT: {"ok":false,"error":"save_mount_failed","code":5}"#;
        let why = || "this PS5 can't open the backup".to_string();
        assert_eq!(with_rest(why(), raw), "this PS5 can't open the backup.");
        assert_eq!(
            with_rest(
                why(),
                &format!("{raw}. The saves on this PS5 were not touched.")
            ),
            "this PS5 can't open the backup. The saves on this PS5 were not touched."
        );
        assert_eq!(
            for_person(&format!("this PS5 can't open the backup (sdimg_a: {raw})")),
            "this PS5 can't open the backup (sdimg_a)"
        );
        assert_eq!(
            with_rest(why(), "save_mount_failed"),
            "this PS5 can't open the backup. save_mount_failed."
        );
    }

    /// A backup neither way opens names both firmwares when they are known, guesses none, and
    /// says what to do next.
    #[test]
    fn a_backup_that_cannot_be_opened_names_both_firmwares_and_the_next_step() {
        let f = |made: Option<&str>, here: Option<&str>| {
            let f = Firmwares {
                made: made.map(String::from),
                here: here.map(String::from),
            };
            format!("{}. {}", f.cannot_open(), f.next_step())
        };
        let both = f(Some("14.42"), Some("12.40"));
        assert!(
            both.starts_with(
                "this PS5 (firmware 12.40) can't open the backup, made on firmware 14.42."
            ),
            "{both}"
        );
        assert!(both.contains("Try to restore it on a PS5 with firmware 14.42"));
        let old = f(None, Some("12.40"));
        assert!(old.contains("doesn't say what firmware") && old.contains("the PS5 it is from"));
        let same = f(Some("13.60"), Some("13.60"));
        assert!(same.contains("the same firmware, 13.60"), "{same}");
        assert!(same.ends_with("Try another backup of this game."), "{same}");
        assert!(f(None, None).starts_with("this PS5 can't open"));
        // On the way through a restore, whichever way the backup goes in.
        let tmp = make_temp_dir("openable").unwrap();
        for id in [Some(PS5_2), None] {
            let (zip, file) = from_ps5(&tmp, Some(PS5_1));
            let c = Fake {
                id,
                fw: Some("12.40"),
                seals: true,
                ..Fake::both(&[MAIN, STAR])
            };
            let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
            assert!(e.contains("firmware 12.40"), "{e}");
            assert!(
                e.contains("Save as a file for a friend or another PS5"),
                "{e}"
            );
        }
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A backup that says it is from another firmware is opened away from the saves first, also
    /// one of a PS5 that does not say which it is; a PS4 save goes as it always did.
    #[test]
    fn a_backup_from_another_firmware_is_tried_first() {
        let tmp = make_temp_dir("openable").unwrap();
        for (i, (made, here, tried)) in [
            (Some("14.42"), Some("12.40"), true),
            (Some("12.40"), Some("12.40"), false),
            (None, Some("12.40"), false),
            (Some("14.42"), None, false),
        ]
        .into_iter()
        .enumerate()
        {
            let (zip, file) = from_firmware(&tmp.join(i.to_string()), made);
            let c = Fake {
                fw: here,
                ..Fake::both(&[MAIN, STAR])
            };
            restore_to_user(&c, T, &file, &zip, B).unwrap();
            assert_eq!(c.calls()[0].starts_with("try "), tried, "{:?}", c.calls());
        }
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A backup of user A's save in `dir` that notes the firmware `made`, and its name.
    fn from_firmware(dir: &Path, made: Option<&str>) -> (PathBuf, String) {
        std::fs::create_dir_all(dir.join(T)).unwrap();
        for image in [MAIN, STAR] {
            std::fs::write(dir.join(T).join(image), b"sealed").unwrap();
        }
        let file = format!("{T}_user{A:08x}_2026-12-01_101500.zip");
        let zip = dir.join(&file);
        let about = crate::save_about::About {
            user: Some(A),
            firmware: made.map(String::from),
            ..Default::default()
        };
        ps5upload_core::save_archive::zip_folder_noted(dir, T, &zip, &about.note()).unwrap();
        (zip, file)
    }

    /// A backup of this PS5's own that notes another firmware (made before an update, or a reset)
    /// is tried first only because of that note. Trying one has never run on a real PS5, and such
    /// a backup went in the measured way until 14.0.21. So when the try fails by itself (the
    /// upload broke; the PS5 did not refuse the image), the restore goes that way instead of
    /// ending there. A PS5 that refuses the image, and a backup from another PS5, stop as before.
    #[test]
    fn a_try_that_fails_by_itself_does_not_stop_a_backup_of_this_ps5() {
        let tmp = make_temp_dir("openable").unwrap();
        let (zip, file) = from_firmware(&tmp.join("own"), Some("14.42"));
        let c = Fake {
            fw: Some("12.40"),
            fail_try: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let d = restore_to_user(&c, T, &file, &zip, B).unwrap();
        assert_eq!(d.parts, [MAIN, STAR]);
        let t = try_folder(B, T);
        assert_eq!(
            c.calls(),
            vec![
                format!("try {t}"),
                format!("drop_try {t}"),
                // The way a backup of this PS5 goes in: theirs kept, opened in their folder,
                // theirs put back, the files in.
                format!("back_up {} beforecopy", folder(B)),
                format!("put_raw {}", folder(B)),
                format!("read {}/{MAIN}", folder(B)),
                format!("read {}/{STAR}", folder(B)),
                format!("put_back {T}_user{B:08x}_x_beforecopy.zip {}", folder(B)),
                format!("replace {}/{MAIN}", folder(B)),
                format!("replace {}/{STAR}", folder(B)),
            ]
        );
        // The PS5 refusing the image is no failed try: nothing of the save is touched.
        let c = Fake {
            fw: Some("12.40"),
            seals: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("made on firmware 14.42"), "{e}");
        assert!(!c.wrote(), "{:?}", c.calls());
        // From another PS5 nobody knows that it opens here: a try that fails stops.
        std::fs::create_dir_all(tmp.join("other")).unwrap();
        let (zip, file) = from_ps5(&tmp.join("other"), Some(PS5_1));
        let c = Fake {
            id: Some(PS5_2),
            fail_try: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_console(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("could not be sent to the PS5 to try it"), "{e}");
        assert!(!c.wrote(), "{:?}", c.calls());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A param.sfo with these string entries.
    fn sfo(entries: &[(&str, &str)]) -> Vec<u8> {
        let (mut index, mut keys, mut data) = (Vec::new(), Vec::new(), Vec::new());
        for (key, value) in entries {
            let len = value.len() as u32 + 1;
            index.extend((keys.len() as u16).to_le_bytes());
            index.extend(0x0204u16.to_le_bytes());
            index.extend(len.to_le_bytes());
            index.extend(len.to_le_bytes());
            index.extend((data.len() as u32).to_le_bytes());
            keys.extend(key.as_bytes());
            keys.push(0);
            data.extend(value.as_bytes());
            data.push(0);
        }
        let key_table = 20 + index.len() as u32;
        let mut out = b"\0PSF".to_vec();
        out.extend(0x0101u32.to_le_bytes());
        out.extend(key_table.to_le_bytes());
        out.extend((key_table + keys.len() as u32).to_le_bytes());
        out.extend((entries.len() as u32).to_le_bytes());
        out.extend(index);
        out.extend(keys);
        out.extend(data);
        out
    }

    /// Save files that are in no backup are of the game a folder's name or the person says, and
    /// most games call their main image the same: another game's opens fine and would replace
    /// this game's save. The save is asked on the PS5 which game it is of, in the folder it is
    /// tried in, and one of another game is refused there with both games named.
    #[test]
    fn save_files_of_another_game_are_refused_before_anything_changes() {
        let tmp = make_temp_dir("loose").unwrap();
        // As `save_loose` makes them: no note says what they are.
        let (zip, file) = from_ps5(&tmp, None);
        let there = || Fake {
            id: Some(PS5_2),
            ..Fake::both(&[MAIN, STAR])
        };
        let refused = |c: &Fake| {
            let e = restore_files_to_console(c, T, &file, &zip, B)
                .unwrap_err()
                .msg;
            assert!(
                e.contains("these save files are of Another Game (PPSA09999), not of PPSA01650"),
                "{e}"
            );
            assert!(e.contains("The saves on this PS5 were not touched."), "{e}");
            assert!(!c.wrote(), "{:?}", c.calls());
            assert_eq!(
                c.calls().last(),
                Some(&format!("drop_try {}", try_folder(B, T)))
            );
        };
        // The image says it without being opened.
        let c = Fake {
            game: Some(("ppsa09999", "Another\u{7} Game")),
            ..there()
        };
        refused(&c);
        assert!(c.opens.borrow().is_empty(), "{:?}", c.opens.borrow());
        // One that says it only inside: read in the try folder, then refused.
        let c = Fake {
            sfo: Some(sfo(&[
                ("MAINTITLE", "Another Game"),
                ("TITLE_ID", "PPSA09999"),
            ])),
            ..there()
        };
        refused(&c);
        // The game asked for: it goes in, and the answer says which game the save names.
        let c = Fake {
            game: Some((T, "This Game")),
            ..there()
        };
        let d = restore_files_to_console(&c, T, &file, &zip, B).unwrap();
        assert_eq!(d.game, SaveGame::of(T, "This Game"));
        assert!(c.replaced.borrow().contains_key(MAIN));
        // One that names no game goes in as it did.
        let d = restore_files_to_console(&there(), T, &file, &zip, B).unwrap();
        assert_eq!(d.game, None);
        // A backup is not asked: its name and note say what it is.
        let c = Fake {
            game: Some(("PPSA09999", "Another Game")),
            ..there()
        };
        assert_eq!(
            restore_to_console(&c, T, &file, &zip, B).unwrap().game,
            None
        );
        assert!(!c.calls().iter().any(|x| x.starts_with("game_of")));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// When a backup's images could not be made the user's and their own save could not be put
    /// back either, the message ends there. "Start the game as them and save there" after it
    /// would have the game write over what is in the save's place, when the one thing to do is
    /// to restore their own save.
    #[test]
    fn no_advice_to_start_the_game_when_the_save_was_not_put_back() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        openable_beside(&zip, &[STAR, MAIN]);
        let with = |probe_fails| Fake {
            owner: true,
            fail_owner: Some(STAR.into()),
            probe_fails,
            ..Fake::two_users(&[MAIN, STAR], &[MAIN])
        };
        // Their save is back: what can be done about the slot they lack is said.
        let e = restore_to_user(&with(false), T, &file, &zip, B)
            .unwrap_err()
            .msg;
        assert!(e.contains("The save there before was put back."), "{e}");
        assert!(e.contains("Start the game as them and save there"), "{e}");
        assert!(e.contains("gives every save a name of its own"), "{e}");
        // It is not: nothing but that.
        let c = with(true);
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("was not put back"), "{e}");
        assert!(e.contains("beforecopy"), "{e}");
        assert!(!e.contains("Start the game"), "{e}");
        assert!(!e.contains("restore again"), "{e}");
        assert!(!c.calls().iter().any(|x| x.starts_with("put_back")));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// Every save opens at the same place on the PS5, and another program using it (the app on a
    /// phone, the engine in Docker) does not wait for this engine's turn. When one opened a save
    /// while this one was read, the files read may be that save's: they are not kept as this
    /// save's copy, and the save open now, which is the other program's, is not closed under it.
    #[test]
    fn files_read_while_another_save_was_opened_are_not_kept() {
        let other = "/user/home/33333333/savedata_prospero/PPSA09999/sdimg_sce_sdmemory";
        let c = Fake {
            swap: Some(other),
            ..Fake::both(&[MAIN])
        };
        let e = share(&c, &folder(A)).unwrap_err();
        assert!(e.contains("another program opened or closed a save"), "{e}");
        assert_eq!(c.closes.get(), 0);
        assert_eq!(c.mounted.borrow().as_deref(), Some(other));
        // A PS5 that can't say which save is open: closed as ever, and not kept either.
        let c = Fake {
            probe_fails: true,
            ..Fake::both(&[MAIN])
        };
        let e = share(&c, &folder(A)).unwrap_err();
        assert!(e.contains("did not say which save is open"), "{e}");
        assert_eq!(c.closes.get(), 1);
        // Read with nothing in between: kept.
        assert!(share(&Fake::both(&[MAIN]), &folder(A)).is_ok());
    }

    /// What Restore to another PS5 refuses, with nothing sent to the console at all.
    #[test]
    fn restore_to_another_ps5_refusals_change_nothing() {
        let tmp = make_temp_dir("elsewhere").unwrap();
        let (zip, file) = from_ps5(&tmp, Some(PS5_1));
        let there = || Fake {
            id: Some(PS5_2),
            owner: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let ps4 = Fake {
            saves: vec![entry(B, "ps4")],
            ..there()
        };
        let cases = [
            (
                Fake {
                    running: true,
                    ..there()
                },
                "is running",
            ),
            (
                Fake {
                    open: true,
                    ..there()
                },
                "A save is open",
            ),
            (
                Fake {
                    no_backup_dir: true,
                    ..there()
                },
                "no backup folder",
            ),
            (ps4, "not a PS5 save"),
            (
                Fake {
                    saves: vec![],
                    no_database: true,
                    ..there()
                },
                "no saved data on this PS5 yet",
            ),
            (
                Fake {
                    saves: vec![],
                    owner: false,
                    ..there()
                },
                "Start the game once",
            ),
            (
                Fake {
                    owner: false,
                    images: BTreeMap::from([(folder(B), vec![MAIN.to_string()])]),
                    ..there()
                },
                "too old",
            ),
        ];
        for (c, why) in cases {
            let e = restore_to_console(&c, T, &file, &zip, B).unwrap_err().msg;
            assert!(e.contains(why), "{why}: {e}");
            assert!(c.calls().is_empty(), "{why}: {:?}", c.calls());
        }
        // A PS4 save: by the game's ID, and by what the image is.
        let c = there();
        let cusa = format!("CUSA01650_user{A:08x}_2026-11-01_101500.zip");
        let e = restore_to_console(&c, "CUSA01650", &cusa, &zip, B).unwrap_err();
        assert_eq!(e.msg, PS4_OTHER_PS5);
        let dir = tmp.join("ps4");
        std::fs::create_dir_all(dir.join(T)).unwrap();
        std::fs::write(dir.join(T).join(MAIN), [1u8, 0, 0, 0]).unwrap();
        let zip4 = dir.join("4.zip");
        zip_folder(&dir, T, &zip4).unwrap();
        let e = restore_to_console(&c, T, &file, &zip4, B).unwrap_err();
        assert_eq!(e.msg, PS4_OTHER_PS5);
        // Another game's backup.
        assert!(restore_to_console(&c, "PPSA09999", &file, &zip, B).is_err());
        assert!(c.calls().is_empty());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The other ways a backup goes in try one known to be from another PS5 first too; one of
    /// this PS5's own, or one that does not say, goes as it always did.
    #[test]
    fn only_a_backup_known_to_be_from_elsewhere_is_tried_first() {
        let tmp = make_temp_dir("elsewhere").unwrap();
        for (i, (made, tried)) in [(Some(PS5_1), true), (Some(PS5_2), false), (None, false)]
            .into_iter()
            .enumerate()
        {
            let dir = tmp.join(i.to_string());
            std::fs::create_dir_all(&dir).unwrap();
            let (zip, file) = from_ps5(&dir, made);
            for restore in [restore_to_user, restore_backup_into] {
                let c = Fake {
                    id: Some(PS5_2),
                    ..Fake::both(&[MAIN, STAR])
                };
                restore(&c, T, &file, &zip, B).unwrap();
                assert_eq!(c.calls()[0].starts_with("try "), tried, "{:?}", c.calls());
            }
            // This PS5's own, asked for as another one's: as Restore to another user.
            let c = Fake {
                id: Some(PS5_2),
                ..Fake::both(&[MAIN, STAR])
            };
            let r = restore_to_console(&c, T, &file, &zip, A);
            assert_eq!(r.is_err(), made == Some(PS5_2), "{r:?}");
        }
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A user with no save of the game gets the backup's images whole, each made theirs; nothing
    /// of theirs is there to back up, and the first owner's console backup copies stay behind.
    #[test]
    fn a_user_with_no_save_of_the_game_gets_the_backup_as_theirs() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            owner: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let done = restore_to_user(&c, T, &file, &zip, B).unwrap();
        assert_eq!(done.to, folder(B));
        assert_eq!(done.parts, vec![STAR.to_string(), MAIN.to_string()]);
        assert_eq!(
            c.calls(),
            vec![
                format!("put_added {}", folder(B)),
                format!("owner {}/{STAR}", folder(B)),
                format!("owner {}/{MAIN}", folder(B)),
            ]
        );
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The console's list can leave a save out. One that is there anyway is never written over
    /// without a backup, and a folder that was there before never goes when a restore fails.
    #[test]
    fn a_folder_the_list_left_out_is_not_written_over_nor_deleted() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let with = |holds| Fake {
            saves: vec![entry(A, "ps5")],
            owner: true,
            fail_owner: Some(MAIN.into()),
            unlisted: Some(holds),
            ..Fake::both(&[MAIN, STAR])
        };
        let c = with(true);
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("Nothing was changed"), "{e}");
        assert!(c.calls().is_empty(), "{:?}", c.calls());
        let c = with(false);
        assert!(restore_to_user(&c, T, &file, &zip, B).is_err());
        assert_eq!(
            c.calls().last().unwrap(),
            &format!("take_away {} {STAR},{MAIN} false", folder(B))
        );
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// After a factory reset: the backup is of a user the console no longer has (A), the only user
    /// now (B) has no save of the game. Its images go into B's folder whole and are made B's.
    /// The same backup restored to the user it came from, with no save of the game there, is
    /// made theirs too (Restore to another user refuses that one).
    #[test]
    fn a_backup_from_before_a_reset_becomes_the_new_users_save() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        // A USB backup's name, built from its folder's user.
        let file = format!("{T}_user{A:08x}_restored.zip");
        let c = Fake {
            saves: vec![],
            owner: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let done = restore_backup_into(&c, T, &file, &zip, B).unwrap();
        assert_eq!(done.to, folder(B));
        assert_eq!(
            c.calls(),
            vec![
                format!("put_added {}", folder(B)),
                format!("owner {}/{STAR}", folder(B)),
                format!("owner {}/{MAIN}", folder(B)),
            ]
        );
        let c = Fake {
            saves: vec![],
            owner: true,
            ..Fake::both(&[MAIN, STAR])
        };
        assert!(restore_to_user(&c, T, &file, &zip, A).is_err());
        assert!(restore_backup_into(&c, T, &file, &zip, A).is_ok());
        assert!(c.calls().contains(&format!("owner {}/{MAIN}", folder(A))));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A user who lacks one of the images: their save is backed up, the backup's images go in
    /// and are made theirs.
    #[test]
    fn a_user_missing_an_image_gets_the_backup_as_theirs() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake {
            owner: true,
            ..Fake::two_users(&[MAIN, STAR], &[MAIN])
        };
        let done = restore_to_user(&c, T, &file, &zip, B).unwrap();
        assert_eq!(done.to, folder(B));
        let calls = c.calls();
        assert!(
            calls[0].starts_with(&format!("back_up {}", folder(B))),
            "{calls:?}"
        );
        assert_eq!(calls[1], format!("put_added {}", folder(B)));
        assert_eq!(calls.iter().filter(|c| c.starts_with("owner ")).count(), 2);
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// When an image can't be made theirs, a user who had no save is left with none (the folder
    /// and the console's record of it taken away), and one who had a save gets it back.
    #[test]
    fn a_failed_change_of_owner_leaves_things_as_they_were() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            owner: true,
            fail_owner: Some(MAIN.into()),
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("save_mount_failed. Nothing was left"), "{e}");
        assert!(e.starts_with("this PS5 can't open the backup, "), "{e}");
        assert_eq!(
            c.calls().last().unwrap(),
            &format!("take_away {} {STAR},{MAIN} true", folder(B))
        );
        let c = Fake {
            owner: true,
            fail_owner: Some(STAR.into()),
            ..Fake::two_users(&[MAIN, STAR], &[MAIN])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("The save there before was put back."), "{e}");
        let calls = c.calls();
        let n = calls.len();
        assert_eq!(
            calls[n - 2],
            format!("take_away {} {STAR} false", folder(B))
        );
        assert!(calls[n - 1].starts_with("put_back"), "{calls:?}");
        // Their save goes back even when the added image could not be taken away.
        let c = Fake {
            owner: true,
            fail_owner: Some(STAR.into()),
            fail_take: true,
            ..Fake::two_users(&[MAIN, STAR], &[MAIN])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("still listed"), "{e}");
        assert!(
            c.calls().last().unwrap().starts_with("put_back"),
            "{:?}",
            c.calls()
        );
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// Refusals of the whole-image way change nothing: a user with no save database yet, a PS4
    /// save, and a console that can't change an owner (the answers from before it could).
    #[test]
    fn making_a_backup_theirs_is_refused_before_anything_changes() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            owner: true,
            no_database: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert!(e.contains("no saved data on this PS5 yet"), "{e}");
        assert!(c.calls().is_empty());
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err().msg;
        assert_eq!(e, no_target_save(T));
        assert!(c.calls().is_empty());
        // A PS4 image starts with 0x01.
        let ps4 = tmp.join("ps4");
        std::fs::create_dir_all(ps4.join(T)).unwrap();
        std::fs::write(ps4.join(T).join(MAIN), [1u8, 0, 0, 0]).unwrap();
        std::fs::write(ps4.join(T).join(STAR), b"sealed").unwrap();
        let zip4 = ps4.join(format!("{T}_user{A:08x}_2026-11-01_101500.zip"));
        ps5upload_core::save_archive::zip_folder(&ps4, T, &zip4).unwrap();
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            owner: true,
            ..Fake::both(&[MAIN, STAR])
        };
        let e = restore_to_user(&c, T, &file, &zip4, B).unwrap_err().msg;
        assert!(e.contains("PS4 save"), "{e}");
        assert!(c.calls().is_empty());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn restore_to_user_refusals_change_nothing() {
        let tmp = make_temp_dir("restoretest").unwrap();
        let zip = backup_zip(&tmp, &[MAIN, STAR]);
        let file = zip.file_name().unwrap().to_string_lossy().into_owned();
        let c = Fake::both(&[MAIN, STAR]);
        assert!(restore_to_user(&c, T, &file, &zip, A)
            .unwrap_err()
            .msg
            .contains("use Restore"));
        let c = Fake {
            running: true,
            ..Fake::both(&[MAIN, STAR])
        };
        assert!(restore_to_user(&c, T, &file, &zip, B)
            .unwrap_err()
            .msg
            .contains("is running"));
        assert!(!c.wrote());
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            ..Fake::both(&[MAIN, STAR])
        };
        assert!(restore_to_user(&c, T, &file, &zip, B)
            .unwrap_err()
            .msg
            .contains("Start the game once"));
        assert!(!c.wrote());
        // The target lacks a part the backup has.
        let c = Fake::two_users(&[MAIN, STAR], &[MAIN]);
        let e = restore_to_user(&c, T, &file, &zip, B).unwrap_err();
        assert_eq!(e.missing, vec![STAR.to_string()]);
        assert!(!c.wrote());
        assert!(restore_to_user(&Fake::both(&[MAIN]), T, "x.zip", &zip, B).is_err());
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    #[test]
    fn a_copy_to_another_console_stops_before_anything_changes_when_it_must() {
        let from = Fake::two_users(&["sdimg_a"], &["sdimg_a"]);
        // A game running on the console it goes to.
        let mut to = Fake::two_users(&["sdimg_a"], &["sdimg_a"]);
        to.running = true;
        let e = copy_to_console(&from, &to, "PPSA01650", A, B).unwrap_err();
        assert!(
            e.msg.contains("running") || e.msg.contains("close"),
            "{}",
            e.msg
        );
        // A part of the save the user there hasn't got yet.
        let to = Fake::two_users(&["sdimg_a"], &[]);
        let e = copy_to_console(
            &Fake::two_users(&["sdimg_a"], &["sdimg_a"]),
            &to,
            "PPSA01650",
            A,
            B,
        )
        .unwrap_err();
        assert_eq!(e.missing, vec!["sdimg_a".to_string()]);
        // Nobody there has a save of the game.
        let mut to = Fake::two_users(&["sdimg_a"], &["sdimg_a"]);
        to.saves.clear();
        let e = copy_to_console(
            &Fake::two_users(&["sdimg_a"], &["sdimg_a"]),
            &to,
            "PPSA01650",
            A,
            B,
        )
        .unwrap_err();
        assert!(e.msg.contains("Start the game once"), "{}", e.msg);
    }

    /// Save sync asks first what a copy to another console would refuse, changing nothing: a
    /// target with no save of the game, images the user there lacks with a helper that can't
    /// make them theirs (#809), no backup place. With the images there, or a helper that can, it
    /// may go.
    #[test]
    fn the_copy_check_says_what_a_copy_would_refuse_and_writes_nothing() {
        let from = Fake::two_users(&["sdimg_a"], &["sdimg_a"]);
        let to = Fake::two_users(&["sdimg_a"], &["sdimg_a"]);
        copy_check(&from, &to, "PPSA01650", A, B).unwrap();
        assert!(!to.wrote() && to.calls().is_empty());
        let to = Fake::two_users(&["sdimg_a"], &[]);
        assert_eq!(
            copy_check(&from, &to, "PPSA01650", A, B)
                .unwrap_err()
                .missing,
            vec!["sdimg_a".to_string()]
        );
        let to = Fake {
            owner: true,
            ..Fake::two_users(&["sdimg_a"], &[])
        };
        copy_check(&from, &to, "PPSA01650", A, B).unwrap();
        let mut to = Fake::two_users(&["sdimg_a"], &["sdimg_a"]);
        to.saves.clear();
        assert!(copy_check(&from, &to, "PPSA01650", A, B)
            .unwrap_err()
            .msg
            .contains("Start the game once"));
        let to = Fake {
            no_backup_dir: true,
            ..Fake::two_users(&["sdimg_a"], &["sdimg_a"])
        };
        assert!(copy_check(&from, &to, "PPSA01650", A, B).is_err());
        assert!(!to.wrote());
    }

    // The Witcher 3 names every save of its own: another user never has a slot of the same name.
    const W_AUTO: &str = "sdimg_Auto.8559a.7ea54c00.4dd04c1";
    const W_MANUAL: &str = "sdimg_Manual.53db9.7ea54c00.4f3261a";
    const W_THEIRS: &str = "sdimg_Manual.11aa2.7ea54c00.5000001";

    /// A copy into a user whose save has none of the source's slot names (The Witcher 3): the
    /// source is backed up, and its images go into the target's folder whole and are made
    /// theirs, the target's own save backed up first. Their slot of another name stays.
    #[test]
    fn a_copy_adds_the_slots_the_other_user_lacks_as_theirs() {
        let tmp = make_temp_dir("copywhole").unwrap();
        let c = Fake {
            owner: true,
            source_zip: Some(backup_zip(&tmp, &[W_AUTO, W_MANUAL])),
            ..Fake::two_users(&[W_AUTO, W_MANUAL], &[W_THEIRS])
        };
        let d = copy_to_user(&c, &body(A, B)).unwrap();
        assert_eq!(d.from, folder(A));
        assert_eq!(d.to, folder(B));
        assert_eq!(d.parts, vec![W_AUTO.to_string(), W_MANUAL.to_string()]);
        assert_eq!(
            c.calls(),
            vec![
                format!("back_up {} copysource", folder(A)),
                format!("back_up {} beforecopy", folder(B)),
                format!("put_added {}", folder(B)),
                format!("owner {}/{W_AUTO}", folder(B)),
                format!("owner {}/{W_MANUAL}", folder(B)),
            ]
        );
        // Nothing was opened or filled: whole images, never the target's own slot.
        assert!(c.replaced.borrow().is_empty());
        assert!(!c.calls().iter().any(|x| x.contains(W_THEIRS)));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// Some slots in common and some not: the whole save goes across (a game's slots go
    /// together), the same names replaced, the rest added.
    #[test]
    fn a_copy_with_some_slots_in_common_sends_the_whole_save() {
        let tmp = make_temp_dir("copywhole").unwrap();
        let c = Fake {
            owner: true,
            source_zip: Some(backup_zip(&tmp, &[MAIN, STAR])),
            ..Fake::two_users(&[MAIN, STAR], &[MAIN])
        };
        let d = copy_to_user(&c, &body(A, B)).unwrap();
        assert_eq!(d.parts, vec![STAR.to_string(), MAIN.to_string()]);
        let calls = c.calls();
        assert_eq!(calls.iter().filter(|x| x.starts_with("owner ")).count(), 2);
        assert!(calls.contains(&format!("back_up {} beforecopy", folder(B))));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A user with no save of the game gets the copy as theirs too; nothing of theirs to back up.
    #[test]
    fn a_copy_to_a_user_with_no_save_of_the_game_makes_it_theirs() {
        let tmp = make_temp_dir("copywhole").unwrap();
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            owner: true,
            source_zip: Some(backup_zip(&tmp, &[W_AUTO])),
            ..Fake::two_users(&[W_AUTO], &[])
        };
        let d = copy_to_user(&c, &body(A, B)).unwrap();
        assert_eq!(d.to, folder(B));
        assert_eq!(
            c.calls(),
            vec![
                format!("back_up {} copysource", folder(A)),
                format!("put_added {}", folder(B)),
                format!("owner {}/{W_AUTO}", folder(B)),
            ]
        );
        // With no save database for them yet, refused before anything is put there.
        let c = Fake {
            saves: vec![entry(A, "ps5")],
            owner: true,
            no_database: true,
            source_zip: Some(backup_zip(&tmp, &[W_AUTO])),
            ..Fake::two_users(&[W_AUTO], &[])
        };
        let e = copy_to_user(&c, &body(A, B)).unwrap_err().msg;
        assert!(e.contains("no saved data on this PS5 yet"), "{e}");
        assert!(!c.calls().iter().any(|x| x.starts_with("put_")));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A failed change of owner during such a copy puts the target's save back.
    #[test]
    fn a_failed_whole_copy_puts_the_targets_save_back() {
        let tmp = make_temp_dir("copywhole").unwrap();
        // Under the name such a copy has: a failure is not told as a backup that won't open.
        let made = backup_zip(&tmp, &[W_AUTO, W_MANUAL]);
        let sent = tmp.join(format!(
            "{T}_user{A:08x}_2026-11-01_101500_{COPY_SOURCE_TAG}.zip"
        ));
        std::fs::rename(made, &sent).unwrap();
        let c = Fake {
            owner: true,
            fail_owner: Some(W_MANUAL.into()),
            source_zip: Some(sent),
            ..Fake::two_users(&[W_AUTO, W_MANUAL], &[W_THEIRS])
        };
        let e = copy_to_user(&c, &body(A, B)).unwrap_err().msg;
        assert!(e.ends_with("The save there before was put back."), "{e}");
        assert!(c.calls().last().unwrap().starts_with("put_back"));
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// The same names copy the old way: files into the target's images, no whole images.
    #[test]
    fn a_copy_with_every_slot_there_never_adds_images() {
        let c = Fake {
            owner: true,
            ..Fake::both(&[W_AUTO, W_MANUAL])
        };
        copy_to_user(&c, &body(A, B)).unwrap();
        let calls = c.calls();
        assert!(!calls
            .iter()
            .any(|x| x.contains("copysource") || x.starts_with("owner ")));
        assert_eq!(c.replaced.borrow().len(), 2);
    }

    /// Another console: the source backed up there, its images added and made theirs here.
    #[test]
    fn a_copy_to_another_console_adds_the_slots_the_user_there_lacks() {
        let tmp = make_temp_dir("copywhole").unwrap();
        let from = Fake {
            source_zip: Some(backup_zip(&tmp, &[W_AUTO])),
            ..Fake::two_users(&[W_AUTO], &[])
        };
        let to = Fake {
            owner: true,
            ..Fake::two_users(&[], &[W_THEIRS])
        };
        let d = copy_to_console(&from, &to, T, A, B).unwrap();
        assert_eq!(d.from, folder(A));
        assert_eq!(
            from.calls(),
            vec![format!("back_up {} copysource", folder(A))]
        );
        assert_eq!(
            to.calls(),
            vec![
                format!("back_up {} beforecopy", folder(B)),
                format!("put_added {}", folder(B)),
                format!("owner {}/{W_AUTO}", folder(B)),
            ]
        );
        let _ = cleanup_temp_dir(&tmp.to_string_lossy());
    }

    /// A save file holds decrypted files, which only go into a slot the user has: the refusal
    /// says so, and what to use for a game that names every save its own way.
    #[test]
    fn a_save_file_missing_a_slot_says_what_to_use_instead() {
        let zip = shared_zip(&[W_MANUAL]);
        let c = Fake {
            owner: true,
            ..Fake::two_users(&[W_MANUAL], &[W_THEIRS])
        };
        let e = import(&c, &folder(B), B, &zip, None, None).unwrap_err();
        assert_eq!(e.missing, vec![W_MANUAL.to_string()]);
        assert!(
            e.msg.contains("a save file can only go into save slots")
                && e.msg.contains("use Copy to another user"),
            "{}",
            e.msg
        );
        assert!(!c.wrote());
    }
}
