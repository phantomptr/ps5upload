//! Local filesystem browsing + Android all-files-access permission.
//!
//! Desktop picks files/folders with native dialogs (plugin-dialog), which
//! return real filesystem paths. Android's scoped storage doesn't: the
//! dialog returns `content://` URIs (or nothing for a directory), which
//! the engine — it walks real `std::fs` paths — can't use, and copying a
//! multi-GB game into app cache is impractical.
//!
//! So on Android we instead (1) request all-files access
//! (`MANAGE_EXTERNAL_STORAGE`) so the app can read arbitrary paths under
//! `/storage/emulated/0`, then (2) browse the real filesystem in-app
//! (`local_list_dir`) so the user picks a real path the engine reads
//! directly — folders and big `.zip`s included, no copying. These
//! commands back that flow; on desktop they are harmless helpers.

use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

#[derive(Serialize, Clone)]
pub struct LocalEntry {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
    /// Last modified, seconds since 1970 (0 when unknown).
    mtime: i64,
}

/// List a real local directory: directories first, then files, each
/// alphabetical (case-insensitive). Unreadable entries are skipped rather
/// than failing the whole listing. With `limit`, one page of that order from `offset`: the in-app
/// browser asks for pages, since a folder of 100k entries (a phone's camera backup, say) as one
/// IPC reply is many MB of JSON. Off the async workers: a read and a stat per entry.
/// A page past the first reuses the sorted listing the first page read (see [`ListingCache`]).
#[tauri::command]
pub async fn local_list_dir(
    path: String,
    offset: Option<usize>,
    limit: Option<usize>,
    sort: Option<String>,
) -> Result<Vec<LocalEntry>, String> {
    let newest = sort.as_deref() == Some("newest");
    tokio::task::spawn_blocking(move || read_sorted(&path, offset, limit, newest))
        .await
        .map_err(|e| format!("local_list_dir: {e}"))?
}

/// A sorted listing kept for the pages after the first. Each page used to read, stat and sort the
/// whole folder again, so the 50 pages of a 100k-entry folder did 50 × 100k stats. A first page
/// (offset 0, which is also what opening or refreshing a folder asks for) always reads the folder
/// afresh and replaces what is kept for it; later pages reuse it while the folder's modified time
/// is unchanged and it is younger than [`LISTING_TTL`]. Only paged listings longer than their
/// first page are kept, for at most [`LISTING_CACHE_MAX`] folders.
struct ListingCache {
    path: String,
    newest: bool,
    mtime: Option<SystemTime>,
    at: Instant,
    entries: Arc<Vec<LocalEntry>>,
}

const LISTING_CACHE_MAX: usize = 4;
const LISTING_TTL: Duration = Duration::from_secs(5 * 60);

static LISTINGS: Mutex<Vec<ListingCache>> = Mutex::new(Vec::new());

fn dir_mtime(path: &str) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

fn cached_listing(path: &str, newest: bool) -> Option<Arc<Vec<LocalEntry>>> {
    let cache = LISTINGS.lock().ok()?;
    let hit = cache
        .iter()
        .find(|c| c.path == path && c.newest == newest)?;
    let fresh =
        hit.at.elapsed() < LISTING_TTL && hit.mtime.is_some() && hit.mtime == dir_mtime(path);
    fresh.then(|| hit.entries.clone())
}

fn keep_listing(
    path: &str,
    newest: bool,
    mtime: Option<SystemTime>,
    entries: Option<Arc<Vec<LocalEntry>>>,
) {
    let Ok(mut cache) = LISTINGS.lock() else {
        return;
    };
    cache.retain(|c| c.path != path || c.newest != newest);
    let Some(entries) = entries else { return };
    if cache.len() >= LISTING_CACHE_MAX {
        cache.remove(0);
    }
    cache.push(ListingCache {
        path: path.to_string(),
        newest,
        mtime,
        at: Instant::now(),
        entries,
    });
}

fn read_sorted(
    path: &str,
    offset: Option<usize>,
    limit: Option<usize>,
    newest: bool,
) -> Result<Vec<LocalEntry>, String> {
    let start = offset.unwrap_or(0);
    let cached = match limit {
        Some(_) if start > 0 => cached_listing(path, newest),
        _ => None,
    };
    let all = match cached {
        Some(all) => all,
        None => {
            // Taken before the read: a change during it leaves the kept copy stale, never current.
            let mtime = dir_mtime(path);
            let all = Arc::new(read_all_sorted(path, newest)?);
            // Kept only when there are pages after this one.
            let more = limit.is_some_and(|n| all.len() > start.saturating_add(n));
            keep_listing(path, newest, mtime, more.then(|| all.clone()));
            all
        }
    };
    let start = start.min(all.len());
    let end = limit.map_or(all.len(), |n| start.saturating_add(n).min(all.len()));
    Ok(all[start..end].to_vec())
}

/// Folders first, then files; each by name (case-insensitive), or newest first with `newest`
/// (#1159: a phone's Download folder, to find what just came in).
fn read_all_sorted(path: &str, newest: bool) -> Result<Vec<LocalEntry>, String> {
    let rd = std::fs::read_dir(path).map_err(|e| format!("read_dir {path}: {e}"))?;
    let mut out: Vec<LocalEntry> = Vec::new();
    for ent in rd.flatten() {
        let md = match ent.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        out.push(LocalEntry {
            name: ent.file_name().to_string_lossy().into_owned(),
            path: ent.path().to_string_lossy().into_owned(),
            is_dir: md.is_dir(),
            size: if md.is_file() { md.len() } else { 0 },
            mtime: md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs() as i64),
        });
    }
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| {
                if newest {
                    b.mtime.cmp(&a.mtime)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

/// Roots to seed the in-app browser. Android: primary shared storage plus
/// any mounted removable volumes under `/storage`. Desktop: the home dir.
#[tauri::command]
pub async fn local_storage_roots() -> Result<Vec<String>, String> {
    #[cfg(target_os = "android")]
    {
        let mut roots: Vec<String> = Vec::new();
        fn push_unique(roots: &mut Vec<String>, p: String) {
            if !p.is_empty() && !roots.contains(&p) {
                roots.push(p);
            }
        }

        // Primary shared storage first — the common case.
        let primary = "/storage/emulated/0";
        if std::path::Path::new(primary).exists() {
            push_unique(&mut roots, primary.to_string());
        }

        // Authoritative removable-volume enumeration via
        // StorageManager.getStorageVolumes() → getDirectory(). This is
        // what surfaces SD cards and auto-mounted USB-OTG drives with
        // their real, app-readable paths — a blind /storage scan misses
        // them because stat() is denied on a removable mount until the
        // framework has surfaced the volume. All-files access
        // (MANAGE_EXTERNAL_STORAGE) covers reading them; there is no
        // separate SD/OTG permission to request.
        for dir in android::storage_volume_dirs() {
            push_unique(&mut roots, dir);
        }

        // Fallback scan of /storage for anything the framework list
        // didn't return. Lenient on purpose: include every non-pseudo
        // entry rather than gating on is_dir(), since a removable mount
        // can exist as a /storage entry while its stat() still EACCES's
        // until first real access. A genuinely unreadable root simply
        // errors when the user opens it, which beats hiding it.
        if let Ok(rd) = std::fs::read_dir("/storage") {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if name == "emulated" || name == "self" {
                    continue;
                }
                push_unique(&mut roots, e.path().to_string_lossy().into_owned());
            }
        }

        if roots.is_empty() {
            roots.push("/sdcard".to_string());
        }
        Ok(roots)
    }
    // iOS: the app's own Documents folder, the one the Files app shows (Info.ios.plist turns on
    // file sharing). Games are copied there with Files, then picked in the app's browser.
    #[cfg(target_os = "ios")]
    {
        let home = std::env::var("HOME").map_err(|e| e.to_string())?;
        let documents = std::path::Path::new(&home).join("Documents");
        std::fs::create_dir_all(&documents).map_err(|e| e.to_string())?;
        Ok(vec![documents.to_string_lossy().into_owned()])
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_else(|_| "/".to_string());
        // Windows: home plus every drive letter that can be read (D:, a USB drive, a mapped
        // share), so the browser is not stuck on C:. Probing a drive can block for a moment, so
        // it runs off the async runtime. macOS and Linux keep the home folder alone.
        #[cfg(windows)]
        {
            let drives = tokio::task::spawn_blocking(readable_windows_drives)
                .await
                .unwrap_or_default();
            Ok(home_then_drives(home, drives))
        }
        #[cfg(not(windows))]
        {
            Ok(vec![home])
        }
    }
}

/// Every drive letter C: to Z: whose root can be listed. Each is tried on its own thread and
/// one that does not answer within 2 s (a mapped drive that is offline) is left out.
#[cfg(windows)]
fn readable_windows_drives() -> Vec<String> {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    let (tx, rx) = mpsc::channel();
    let all: Vec<String> = (b'C'..=b'Z').map(|c| format!("{}:\\", c as char)).collect();
    for d in &all {
        let (tx, d) = (tx.clone(), d.clone());
        std::thread::spawn(move || {
            if std::fs::read_dir(&d).is_ok() {
                let _ = tx.send(d);
            }
        });
    }
    drop(tx);
    let until = Instant::now() + Duration::from_secs(2);
    let mut ok = Vec::new();
    while let Some(left) = until.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(d) => ok.push(d),
            Err(_) => break,
        }
    }
    all.into_iter().filter(|d| ok.contains(d)).collect()
}

/// `home` first, then each of `drives` not already in the list.
#[cfg(any(windows, test))]
fn home_then_drives(home: String, drives: Vec<String>) -> Vec<String> {
    let mut roots = vec![home];
    for d in drives {
        if !roots.contains(&d) {
            roots.push(d);
        }
    }
    roots
}

/// Whether the app may read shared storage. Android 11+: `Environment.isExternalStorageManager()`.
/// Android 7 to 10: the storage runtime permission. Elsewhere: always true (no scoped-storage
/// restriction), so the UI skips the grant step.
#[tauri::command]
pub async fn storage_access_granted() -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        android::is_external_storage_manager()
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(true)
    }
}

/// Android's public Downloads folder for this user. `/storage/emulated/0/Download` for the
/// primary user; a secondary user or work profile has another number there.
#[tauri::command]
pub async fn local_downloads_dir() -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        Ok(android_downloads_dir())
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("only the Android app has a public Downloads folder".to_string())
    }
}

/// See `local_downloads_dir`. The literal only if Android cannot say (JNI failure).
#[cfg(target_os = "android")]
pub fn android_downloads_dir() -> String {
    android::public_downloads_dir().unwrap_or_else(|| "/storage/emulated/0/Download".to_string())
}

/// Open this app's "All files access" settings page so the user can grant
/// `MANAGE_EXTERNAL_STORAGE`; on Android 7 to 10, which have no such page, the app's settings
/// (the page normally shows the prompt instead, through `PS5UploadStorage`). No-op off Android.
#[tauri::command]
pub async fn request_storage_access() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android::request_all_files_access()
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

/// The copies iOS makes for the Files sheet land in `<tmp>/<bundle>-Inbox` and nothing else ever
/// removes them (state/iosInbox.ts decides when). Removes everything there except `keep`.
/// Returns how many went. Does nothing off iOS.
#[tauri::command]
pub async fn ios_inbox_sweep(keep: Vec<String>) -> Result<u32, String> {
    if !cfg!(target_os = "ios") {
        return Ok(0);
    }
    Ok(sweep_inboxes(&std::env::temp_dir(), &keep))
}

/// Remove one copy, only if it really is one (a path directly inside an Inbox folder).
#[tauri::command]
pub async fn ios_inbox_release(path: String) -> Result<bool, String> {
    if !cfg!(target_os = "ios") {
        return Ok(false);
    }
    Ok(release_inbox_file(&std::env::temp_dir(), &path))
}

/// The folders the system put its copies in. `-Inbox` is the plugin's suffix for `asCopy`.
fn inbox_dirs(tmp: &std::path::Path) -> Vec<std::path::PathBuf> {
    let Ok(rd) = std::fs::read_dir(tmp) else {
        return Vec::new();
    };
    rd.flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with("-Inbox"))
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect()
}

fn canonical_or_same(p: &std::path::Path) -> std::path::PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

fn sweep_inboxes(tmp: &std::path::Path, keep: &[String]) -> u32 {
    // /private/var and /var name the same place: compare the real paths.
    let keep: Vec<std::path::PathBuf> = keep
        .iter()
        .map(|k| canonical_or_same(std::path::Path::new(k)))
        .collect();
    let mut removed = 0;
    for dir in inbox_dirs(tmp) {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let path = entry.path();
            if keep.contains(&canonical_or_same(&path)) {
                continue;
            }
            let gone = if path.is_dir() {
                std::fs::remove_dir_all(&path)
            } else {
                std::fs::remove_file(&path)
            };
            if gone.is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

fn release_inbox_file(tmp: &std::path::Path, path: &str) -> bool {
    let real = canonical_or_same(std::path::Path::new(path));
    let inbox = real.parent().is_some_and(|parent| {
        inbox_dirs(tmp)
            .iter()
            .any(|d| canonical_or_same(d) == parent)
    });
    inbox && std::fs::remove_file(&real).is_ok()
}

/// Acquire a Wi-Fi MulticastLock so mDNS discovery receives multicast
/// frames. Called by discover_ps5 before starting the mDNS browse.
#[cfg(target_os = "android")]
pub async fn acquire_multicast_lock() -> Result<(), String> {
    android::acquire_multicast_lock()
}

/// Release the MulticastLock acquired by `acquire_multicast_lock`.
#[cfg(target_os = "android")]
pub async fn release_multicast_lock() -> Result<(), String> {
    android::release_multicast_lock()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_list_dir_sorts_dirs_first_then_files_case_insensitive() {
        let tmp = crate::test_tmp::temp_path(format!("ps5_lf_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("Zsub")).unwrap();
        std::fs::create_dir_all(tmp.join("alpha")).unwrap();
        std::fs::write(tmp.join("b.txt"), b"hello").unwrap();
        std::fs::write(tmp.join("A.bin"), b"xy").unwrap();

        let out = local_list_dir(tmp.to_string_lossy().into_owned(), None, None, None)
            .await
            .unwrap();
        let names: Vec<&str> = out.iter().map(|e| e.name.as_str()).collect();
        // Directories first (alpha, Zsub — case-insensitive), then files
        // (A.bin, b.txt — case-insensitive).
        assert_eq!(names, vec!["alpha", "Zsub", "A.bin", "b.txt"]);
        assert!(out[0].is_dir);
        assert_eq!(out[0].size, 0);
        let btxt = out.iter().find(|e| e.name == "b.txt").unwrap();
        assert!(!btxt.is_dir);
        assert_eq!(btxt.size, 5);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// #1159: newest first, folders still on top; equal times fall back to the name.
    #[tokio::test]
    async fn local_list_dir_sorts_newest_first_when_asked() {
        let tmp = crate::test_tmp::temp_path(format!("ps5_lf_new_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("old_dir")).unwrap();
        std::fs::create_dir_all(tmp.join("new_dir")).unwrap();
        for n in ["a_old.pkg", "b_new.pkg", "c_mid.pkg"] {
            std::fs::write(tmp.join(n), b"x").unwrap();
        }
        let set = |n: &str, secs: u64| {
            let t = SystemTime::UNIX_EPOCH + Duration::from_secs(secs);
            let mut o = std::fs::File::options();
            o.write(true);
            // Windows opens a folder only with backup semantics.
            #[cfg(windows)]
            std::os::windows::fs::OpenOptionsExt::custom_flags(&mut o, 0x0200_0000);
            o.open(tmp.join(n))
                .or_else(|_| std::fs::File::open(tmp.join(n)))
                .unwrap()
                .set_modified(t)
                .unwrap();
        };
        set("a_old.pkg", 1_000);
        set("b_new.pkg", 3_000);
        set("c_mid.pkg", 2_000);
        set("old_dir", 1_000);
        set("new_dir", 3_000);
        let path = tmp.to_string_lossy().into_owned();
        let names = |v: Vec<LocalEntry>| v.into_iter().map(|e| e.name).collect::<Vec<_>>();
        let newest = local_list_dir(path.clone(), None, None, Some("newest".into()))
            .await
            .unwrap();
        assert_eq!(newest[0].mtime, 3_000);
        assert_eq!(
            names(newest),
            vec!["new_dir", "old_dir", "b_new.pkg", "c_mid.pkg", "a_old.pkg"]
        );
        let by_name = local_list_dir(path, None, None, None).await.unwrap();
        assert_eq!(
            names(by_name),
            vec!["new_dir", "old_dir", "a_old.pkg", "b_new.pkg", "c_mid.pkg"]
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn local_list_dir_errors_on_missing_dir() {
        let r = local_list_dir("/no/such/ps5upload-test-dir-xyz".into(), None, None, None).await;
        assert!(r.is_err());
    }

    fn inbox_fixture(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let tmp = crate::test_tmp::temp_path(format!("ps5u_inbox_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let inbox = tmp.join("com.app-Inbox");
        std::fs::create_dir_all(&inbox).unwrap();
        (tmp, inbox)
    }

    #[test]
    fn inbox_sweep_keeps_only_what_the_queue_needs() {
        let (tmp, inbox) = inbox_fixture("sweep");
        std::fs::write(inbox.join("old.zip"), b"x").unwrap();
        std::fs::write(inbox.join("queued.zip"), b"x").unwrap();
        std::fs::write(tmp.join("not-an-inbox.txt"), b"x").unwrap();
        let keep = [inbox.join("queued.zip").to_string_lossy().into_owned()];
        assert_eq!(sweep_inboxes(&tmp, &keep), 1);
        assert!(!inbox.join("old.zip").exists());
        assert!(inbox.join("queued.zip").exists());
        assert!(tmp.join("not-an-inbox.txt").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn inbox_release_only_touches_inbox_files() {
        let (tmp, inbox) = inbox_fixture("release");
        std::fs::write(inbox.join("done.zip"), b"x").unwrap();
        std::fs::write(tmp.join("elsewhere.zip"), b"x").unwrap();
        assert!(release_inbox_file(
            &tmp,
            &inbox.join("done.zip").to_string_lossy()
        ));
        assert!(!inbox.join("done.zip").exists());
        assert!(!release_inbox_file(
            &tmp,
            &tmp.join("elsewhere.zip").to_string_lossy()
        ));
        assert!(tmp.join("elsewhere.zip").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn desktop_storage_helpers() {
        // Off Android these are plain helpers: roots = home dir,
        // access always granted, request is a no-op.
        let roots = local_storage_roots().await.unwrap();
        assert!(!roots.is_empty(), "expected at least the home dir");
        assert!(storage_access_granted().await.unwrap());
        assert!(request_storage_access().await.is_ok());
    }

    #[test]
    fn home_then_drives_keeps_home_first_and_drops_repeats() {
        let roots = home_then_drives(
            "C:\\Users\\me".into(),
            vec!["C:\\".into(), "D:\\".into(), "C:\\".into(), "E:\\".into()],
        );
        assert_eq!(roots, ["C:\\Users\\me", "C:\\", "D:\\", "E:\\"]);
    }

    /// The real list on Windows: the system drive is always there besides home (#1173).
    #[cfg(windows)]
    #[tokio::test]
    async fn windows_roots_list_the_system_drive() {
        let roots = local_storage_roots().await.unwrap();
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        assert!(
            roots
                .iter()
                .any(|r| r.eq_ignore_ascii_case(&format!("{system}\\"))),
            "{roots:?}"
        );
    }
}

#[cfg(target_os = "android")]
mod android {
    use crate::android_jni::{app_context, vm};
    use jni::objects::{GlobalRef, JObject, JString, JValue};
    use std::sync::Mutex;

    fn sdk_int(env: &mut jni::JNIEnv) -> Result<i32, String> {
        env.get_static_field("android/os/Build$VERSION", "SDK_INT", "I")
            .map_err(|e| format!("SDK_INT: {e}"))?
            .i()
            .map_err(|e| format!("SDK_INT int: {e}"))
    }

    pub fn is_external_storage_manager() -> Result<bool, String> {
        let vm = vm()?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|e| format!("attach: {e}"))?;
        // isExternalStorageManager() is API 30+. On older devices the legacy storage permission
        // applies, and it is a runtime permission: declared is not granted, and nothing else
        // asks for it (the page does, through PS5UploadStorage).
        if sdk_int(&mut env).unwrap_or(30) < 30 {
            let context = app_context(&mut env)?;
            let perm = env
                .new_string("android.permission.READ_EXTERNAL_STORAGE")
                .map_err(|e| format!("perm: {e}"))?;
            let state = env
                .call_method(
                    &context,
                    "checkSelfPermission",
                    "(Ljava/lang/String;)I",
                    &[JValue::Object(&perm)],
                )
                .map_err(|e| format!("checkSelfPermission: {e}"))?
                .i()
                .map_err(|e| format!("int: {e}"))?;
            // PackageManager.PERMISSION_GRANTED
            return Ok(state == 0);
        }
        env.call_static_method(
            "android/os/Environment",
            "isExternalStorageManager",
            "()Z",
            &[],
        )
        .map_err(|e| format!("isExternalStorageManager: {e}"))?
        .z()
        .map_err(|e| format!("bool: {e}"))
    }

    pub fn request_all_files_access() -> Result<(), String> {
        let vm = vm()?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|e| format!("attach: {e}"))?;
        let context = app_context(&mut env)?;

        // pkg = context.getPackageName()
        let pkg_obj = env
            .call_method(&context, "getPackageName", "()Ljava/lang/String;", &[])
            .map_err(|e| format!("getPackageName: {e}"))?
            .l()
            .map_err(|e| format!("pkg obj: {e}"))?;
        let pkg_jstr = JString::from(pkg_obj);
        let pkg_str: String = env
            .get_string(&pkg_jstr)
            .map_err(|e| format!("pkg str: {e}"))?
            .into();

        // uri = Uri.parse("package:<pkg>")
        let uri_arg = env
            .new_string(format!("package:{pkg_str}"))
            .map_err(|e| format!("uri arg: {e}"))?;
        let uri = env
            .call_static_method(
                "android/net/Uri",
                "parse",
                "(Ljava/lang/String;)Landroid/net/Uri;",
                &[JValue::Object(&uri_arg)],
            )
            .map_err(|e| format!("Uri.parse: {e}"))?
            .l()
            .map_err(|e| format!("uri obj: {e}"))?;

        // ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, API 30+; below that
        // ACTION_APPLICATION_DETAILS_SETTINGS, which holds the storage permission. Some devices
        // (Android TV and Google TV boxes) have no all-files page: startActivity throws
        // ActivityNotFoundException, and the app's own settings page is the fallback.
        let details = "android.settings.APPLICATION_DETAILS_SETTINGS";
        let first = if sdk_int(&mut env).unwrap_or(30) < 30 {
            details
        } else {
            "android.settings.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION"
        };
        match open_settings(&mut env, &context, first, &uri) {
            Ok(()) => Ok(()),
            Err(e) if first != details => {
                open_settings(&mut env, &context, details, &uri).map_err(|e2| format!("{e}; {e2}"))
            }
            Err(e) => Err(e),
        }
    }

    /// `context.startActivity(new Intent(action, uri))`. A Java exception (no activity handles
    /// the action) is cleared here: left pending, the next JNI call on this thread aborts the app.
    fn open_settings(
        env: &mut jni::JNIEnv,
        context: &JObject,
        action: &str,
        uri: &JObject,
    ) -> Result<(), String> {
        let r = (|| -> Result<(), String> {
            let action = env.new_string(action).map_err(|e| format!("action: {e}"))?;
            let intent = env
                .new_object(
                    "android/content/Intent",
                    "(Ljava/lang/String;Landroid/net/Uri;)V",
                    &[JValue::Object(&action), JValue::Object(uri)],
                )
                .map_err(|e| format!("new Intent: {e}"))?;
            // The Context here may not be an Activity, so the launch needs
            // FLAG_ACTIVITY_NEW_TASK.
            const FLAG_ACTIVITY_NEW_TASK: i32 = 0x1000_0000;
            env.call_method(
                &intent,
                "addFlags",
                "(I)Landroid/content/Intent;",
                &[JValue::Int(FLAG_ACTIVITY_NEW_TASK)],
            )
            .map_err(|e| format!("addFlags: {e}"))?;
            env.call_method(
                context,
                "startActivity",
                "(Landroid/content/Intent;)V",
                &[JValue::Object(&intent)],
            )
            .map_err(|e| format!("startActivity: {e}"))?;
            Ok(())
        })();
        if r.is_err() {
            let _ = env.exception_clear();
        }
        r
    }

    /// `Environment.getExternalStoragePublicDirectory(DIRECTORY_DOWNLOADS)`: None on any failure.
    pub fn public_downloads_dir() -> Option<String> {
        let vm = vm().ok()?;
        let mut env = vm.attach_current_thread().ok()?;
        let result = (|| -> Result<String, jni::errors::Error> {
            let kind = env.new_string("Download")?;
            let dir = env
                .call_static_method(
                    "android/os/Environment",
                    "getExternalStoragePublicDirectory",
                    "(Ljava/lang/String;)Ljava/io/File;",
                    &[JValue::Object(&kind)],
                )?
                .l()?;
            let path = env
                .call_method(&dir, "getAbsolutePath", "()Ljava/lang/String;", &[])?
                .l()?;
            let path = JString::from(path);
            let out: String = env.get_string(&path)?.into();
            Ok(out)
        })();
        // Never hand the thread back with a pending exception.
        let _ = env.exception_clear();
        result.ok().filter(|p| !p.is_empty())
    }

    /// Real, app-readable directory path for every mounted storage volume
    /// (primary + SD card + auto-mounted USB-OTG), via
    /// `StorageManager.getStorageVolumes()` → `StorageVolume.getDirectory()`.
    ///
    /// Best-effort: returns whatever it can and an empty vec on any failure
    /// (older API where `getDirectory()` doesn't exist, no volumes, JNI
    /// hiccup) — the caller falls back to scanning /storage. CRUCIALLY it
    /// clears any pending Java exception before returning, so a failed call
    /// never leaves this thread faulted for later JNI use.
    ///
    /// `getStorageVolumes()` is API 24+; `getDirectory()` is API 30+ (the
    /// same floor as our all-files-access flow). On API 24–29 the first
    /// `getDirectory()` throws, we early-return [], and the /storage scan
    /// covers those devices.
    pub fn storage_volume_dirs() -> Vec<String> {
        let Ok(vm) = vm() else {
            return Vec::new();
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return Vec::new();
        };
        let Ok(context) = app_context(&mut env) else {
            return Vec::new();
        };
        let result = collect_volume_dirs(&mut env, &context);
        // Never hand the thread back with a pending exception.
        let _ = env.exception_clear();
        result.unwrap_or_default()
    }

    /// Acquire a `WifiManager.MulticastLock` so the Wi-Fi driver delivers
    /// multicast frames (224.0.0.251:5353 for mDNS) to our sockets. Without
    /// it, most handsets silently filter multicast at the Wi-Fi firmware
    /// level to save power, and mDNS-based PS5 discovery finds nothing even
    /// though the PS5 is right there on the same LAN.
    ///
    /// The lock is held until `release_multicast_lock` is called or the
    /// process exits. The permission (`CHANGE_WIFI_MULTICAST_STATE`) is
    /// declared by android-postinit-patch.sh.
    ///
    /// Best-effort: returns Ok(()) on any failure — mDNS may still work via
    /// unicast fallback on some devices, and the LAN-sweep fallback in
    /// discover.rs catches what mDNS misses.
    pub fn acquire_multicast_lock() -> Result<(), String> {
        // If already holding a lock, nothing to do.
        if MULTICAST_LOCK.lock().unwrap().is_some() {
            return Ok(());
        }
        let vm = vm()?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|e| format!("attach: {e}"))?;
        let context = app_context(&mut env)?;
        let result = acquire_lock_inner(&mut env, &context);
        let _ = env.exception_clear();
        result.map_err(|e| format!("multicast lock: {e}"))
    }

    fn acquire_lock_inner(
        env: &mut jni::JNIEnv,
        context: &JObject,
    ) -> Result<(), jni::errors::Error> {
        // wifi = context.getSystemService(Context.WIFI_SERVICE)
        let svc = env.new_string("wifi")?;
        let wifi = env
            .call_method(
                context,
                "getSystemService",
                "(Ljava/lang/String;)Ljava/lang/Object;",
                &[JValue::Object(&svc)],
            )?
            .l()?;

        // lock = wifi.createMulticastLock("ps5upload-mdns")
        let tag = env.new_string("ps5upload-mdns")?;
        let lock = env
            .call_method(
                &wifi,
                "createMulticastLock",
                "(Ljava/lang/String;)Landroid/net/wifi/WifiManager$MulticastLock;",
                &[JValue::Object(&tag)],
            )?
            .l()?;

        // lock.setReferenceCounted(false) — so a single release() tears it
        // down regardless of how many times we re-acquire.
        env.call_method(&lock, "setReferenceCounted", "(Z)V", &[JValue::Bool(0)])?;

        // lock.acquire()
        env.call_method(&lock, "acquire", "()V", &[])?;

        // Promote to a global reference so it survives across JNI calls
        // from different attach/detach cycles.
        let global = env.new_global_ref(lock)?;
        *MULTICAST_LOCK.lock().unwrap() = Some(global);

        Ok(())
    }

    /// Release a previously-acquired MulticastLock. Safe to call when no
    /// lock is held (no-op).
    pub fn release_multicast_lock() -> Result<(), String> {
        // Take out of the Mutex; if it was never set, we're done.
        let lock = match MULTICAST_LOCK.lock().unwrap().take() {
            Some(l) => l,
            None => return Ok(()),
        };
        let vm = vm()?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|e| format!("attach: {e}"))?;
        let result = env.call_method(&lock, "release", "()V", &[]);
        let _ = env.exception_clear();
        drop(lock); // drops the GlobalRef, freeing the JNI global ref
        result.map_err(|e| format!("multicast lock release: {e}"))?;
        Ok(())
    }

    /// Global reference to the acquired MulticastLock (if any).
    /// `GlobalRef` is `Send + Sync` (it wraps a `'static` JObject + JavaVM).
    /// A `Mutex<Option<_>>` (rather than `OnceLock`) lets `release` take
    /// the value out — `OnceLock::take` needs `&mut self`, unavailable for
    /// a `static`.
    static MULTICAST_LOCK: Mutex<Option<GlobalRef>> = Mutex::new(None);

    fn collect_volume_dirs(
        env: &mut jni::JNIEnv,
        context: &JObject,
    ) -> Result<Vec<String>, jni::errors::Error> {
        // sm = context.getSystemService(Context.STORAGE_SERVICE /* "storage" */)
        let svc = env.new_string("storage")?;
        let sm = env
            .call_method(
                context,
                "getSystemService",
                "(Ljava/lang/String;)Ljava/lang/Object;",
                &[JValue::Object(&svc)],
            )?
            .l()?;
        // List<StorageVolume> vols = sm.getStorageVolumes()
        let list = env
            .call_method(&sm, "getStorageVolumes", "()Ljava/util/List;", &[])?
            .l()?;
        let n = env.call_method(&list, "size", "()I", &[])?.i()?;
        let mut out: Vec<String> = Vec::new();
        for i in 0..n {
            let vol = env
                .call_method(&list, "get", "(I)Ljava/lang/Object;", &[JValue::Int(i)])?
                .l()?;
            // File dir = vol.getDirectory()  — null when the volume isn't
            // in a state with a usable path (unmounted, ejecting, …).
            let dir = env
                .call_method(&vol, "getDirectory", "()Ljava/io/File;", &[])?
                .l()?;
            if dir.is_null() {
                continue;
            }
            let path_obj = env
                .call_method(&dir, "getAbsolutePath", "()Ljava/lang/String;", &[])?
                .l()?;
            let s: String = env.get_string(&JString::from(path_obj))?.into();
            if !s.is_empty() {
                out.push(s);
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod paging_tests {
    use super::read_sorted;

    #[test]
    fn pages_follow_the_listing_order_and_end_cleanly() {
        let dir =
            crate::test_tmp::temp_path(format!("ps5upload-local-page-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("folder")).unwrap();
        for name in ["b.txt", "A.txt", "c.txt"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        let path = dir.to_string_lossy().into_owned();
        let names = |offset, limit| -> Vec<String> {
            read_sorted(&path, offset, limit, false)
                .unwrap()
                .into_iter()
                .map(|e| e.name)
                .collect()
        };
        // No limit: everything, as every caller but the browser wants it.
        assert_eq!(names(None, None), ["folder", "A.txt", "b.txt", "c.txt"]);
        assert_eq!(names(Some(0), Some(2)), ["folder", "A.txt"]);
        assert_eq!(names(Some(2), Some(2)), ["b.txt", "c.txt"]);
        assert_eq!(names(Some(3), Some(2)), ["c.txt"]);
        assert!(names(Some(9), Some(2)).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Later pages come from the listing the first page read; a first page (a refresh) reads the
    /// folder again.
    #[test]
    fn later_pages_reuse_the_first_pages_listing_and_a_first_page_reads_again() {
        let dir =
            crate::test_tmp::temp_path(format!("ps5upload-local-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["a", "b", "c"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        let path = dir.to_string_lossy().into_owned();
        let names = |offset, limit| -> Vec<String> {
            read_sorted(&path, Some(offset), Some(limit), false)
                .unwrap()
                .into_iter()
                .map(|e| e.name)
                .collect()
        };
        assert_eq!(names(0, 2), ["a", "b"]);
        assert!(super::cached_listing(&path, false).is_some());
        // Changing a file's contents leaves the folder's modified time alone: the kept listing
        // still answers (sizes are as of the first page, like one listing in pages).
        std::fs::write(dir.join("c"), b"longer").unwrap();
        let rest = read_sorted(&path, Some(2), Some(2), false).unwrap();
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].size, 1);
        // A first page reads again.
        assert_eq!(
            read_sorted(&path, Some(0), Some(5), false).unwrap()[2].size,
            "longer".len() as u64
        );
        // Everything fit in that page: nothing is kept.
        assert!(super::cached_listing(&path, false).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
