//! Resolve a user-picked save destination to a real, writable filesystem path.
//!
//! Desktop save dialogs return real filesystem paths, so `std::fs::File::create`
//! works on them directly. Android's save dialog (Storage Access Framework)
//! returns a `content://` URI instead — `std::fs` can't create one, so the
//! write fails with `No such file or directory (os error 2)`. That surfaced to
//! users as "Couldn't build the report" on the Bug Report page (and would hit
//! every other "save to a dialog-picked path" command the same way).
//!
//! We already hold all-files access on Android (`MANAGE_EXTERNAL_STORAGE` — see
//! `local_fs.rs`, which browses `/storage/emulated/0` directly). So rather than
//! plumb a SAF `ContentResolver.openOutputStream` through JNI (and deal with the
//! resulting non-seekable stream, which the `zip` writer can't use), we sidestep
//! SAF entirely: when the requested destination is a `content://` URI (or empty)
//! we redirect the write to the public Downloads directory under a real path the
//! user can find in any file manager, and hand that real path back to the caller
//! so the success UI reports where the file actually landed.

use std::path::PathBuf;

/// Resolve `requested` to a real path the caller can `File::create`.
///
/// On desktop this is `requested` unchanged. On Android, a `content://` URI (or
/// an empty string) is redirected into the public Downloads dir under
/// `fallback_name` — which must be a complete filename including extension
/// (e.g. `ps5upload-bugreport-2026-06-11_0930.zip`). Callers should surface the
/// returned path so the user knows where a redirected file went.
pub fn resolve_save_dest(requested: &str, fallback_name: &str) -> Result<PathBuf, String> {
    #[cfg(target_os = "android")]
    {
        // A `content://…` string is a Storage Access Framework URI, not a real
        // path; redirect it (along with an empty dest) into Downloads.
        if requested.is_empty() || requested.starts_with("content://") {
            let dir = PathBuf::from(super::local_fs::android_downloads_dir());
            std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
            return Ok(dir.join(sanitize_leaf(fallback_name)));
        }
        Ok(PathBuf::from(requested))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = fallback_name;
        if requested.is_empty() {
            return Err("empty destination path".into());
        }
        Ok(PathBuf::from(requested))
    }
}

/// Where the app itself may put a file without a dialog (pickSaveDest.ts): Downloads on the
/// desktop and Android, the app's Documents folder on iPhone.
fn own_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    use tauri::Manager;
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(d) = app.path().download_dir() {
        dirs.push(d);
    }
    if let Ok(d) = app.path().document_dir() {
        dirs.push(d);
    }
    #[cfg(target_os = "android")]
    dirs.push(PathBuf::from(super::local_fs::android_downloads_dir()));
    #[cfg(target_os = "ios")]
    if let Ok(home) = std::env::var("HOME") {
        dirs.push(PathBuf::from(home).join("Documents"));
    }
    dirs
}

/// Whether `path` sits in one of `dirs` (compared after resolving links, so `..` and a link
/// pointing elsewhere don't pass).
pub(crate) fn inside_any(path: &std::path::Path, dirs: &[PathBuf]) -> bool {
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    let Some(parent) = path.parent().and_then(|p| std::fs::canonicalize(p).ok()) else {
        return false;
    };
    dirs.iter()
        .filter_map(|d| std::fs::canonicalize(d).ok())
        .any(|d| parent.starts_with(&d))
}

/// [`resolve_save_dest`], and only for a place the person chose: a path they picked in a save
/// dialog of this run (the dialog records it), or one of the folders the app itself saves to
/// without asking. The page hands the path over, and the page shows names that come from PS5s,
/// shares and other players: a page tricked into asking must not be able to write anywhere.
pub fn resolve_save_dest_for(
    app: &tauri::AppHandle,
    requested: &str,
    fallback_name: &str,
) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dest = resolve_save_dest(requested, fallback_name)?;
    if app.asset_protocol_scope().is_allowed(&dest) || inside_any(&dest, &own_dirs(app)) {
        return Ok(dest);
    }
    Err(format!(
        "{} was not chosen in a save dialog: pick where to save again",
        dest.display()
    ))
}

/// A file to read into the page: one the person picked in an open dialog of this run. Phones
/// pick in the app's own browser (no dialog to record it), so there the check is the caller's
/// (a size limit and the kind of file).
pub fn check_picked_to_read(app: &tauri::AppHandle, path: &std::path::Path) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        if !app.asset_protocol_scope().is_allowed(path) {
            return Err(format!(
                "{} was not chosen in an open dialog: pick the file again",
                path.display()
            ));
        }
    }
    #[cfg(not(desktop))]
    let _ = (app, path);
    Ok(())
}

/// Reduce an arbitrary name to a safe single filename leaf (no path components,
/// no traversal) for joining under the Downloads dir.
#[cfg(target_os = "android")]
fn sanitize_leaf(name: &str) -> String {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if leaf.is_empty() || leaf == "." || leaf == ".." {
        "ps5upload-export".to_string()
    } else {
        leaf.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(target_os = "android"))]
    #[test]
    fn desktop_passes_real_paths_through() {
        assert_eq!(
            resolve_save_dest("/tmp/x.zip", "fallback.zip").unwrap(),
            PathBuf::from("/tmp/x.zip")
        );
        // An empty dest is the one thing we reject on desktop (no path to
        // redirect to, unlike Android's Downloads fallback).
        assert!(resolve_save_dest("", "fallback.zip").is_err());
    }

    #[test]
    fn only_inside_the_named_folders() {
        let base = std::env::temp_dir().join(format!("ps5u-save-dest-{}", std::process::id()));
        let ok = base.join("downloads");
        let other = base.join("other");
        std::fs::create_dir_all(&ok).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let dirs = vec![ok.clone()];
        assert!(inside_any(&ok.join("a.json"), &dirs));
        assert!(!inside_any(&other.join("a.json"), &dirs));
        assert!(!inside_any(
            &ok.join("..").join("other").join("a.json"),
            &dirs
        ));
        assert!(!inside_any(&base.join("missing").join("a.json"), &dirs));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&other, ok.join("link")).unwrap();
            assert!(!inside_any(&ok.join("link").join("a.json"), &dirs));
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "android")]
    #[test]
    fn android_redirects_content_uris_to_downloads() {
        let p = resolve_save_dest(
            "content://com.android.providers.downloads.documents/document/577",
            "ps5upload-bugreport.zip",
        )
        .unwrap();
        assert!(p.starts_with(super::super::local_fs::android_downloads_dir()));
        assert_eq!(p.file_name().unwrap(), "ps5upload-bugreport.zip");
    }
}
