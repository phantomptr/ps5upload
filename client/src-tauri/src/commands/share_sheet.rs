//! A PS5 screenshot or clip handed to the phone's own share sheet (Captures › Share;
//! `client/src/lib/captureView.ts`).
//!
//! The copy that is shared sits in a folder of its own under the app's cache, `share/<unique>/`,
//! never among the phone's files. `share_sheet_put` writes a picture the page decoded there; a
//! clip is downloaded there by the engine (`share_sheet_dir`). Only a picture or video in such a
//! folder can be shared.
//!
//! * Android: `ACTION_SEND` through the system's chooser. The other app reads the file through the
//!   FileProvider the Tauri project template declares (android-postinit-patch.sh checks that it is
//!   there), and Android never says when it is done, so the copy goes after an hour, at the next
//!   start of the app, or with Android's own clean-up of the cache.
//! * iOS: `UIActivityViewController`, which says when it is done: the copy goes then.
//! * Computers: refused (`unsupported`); Captures has Download there.

use super::save_text_file::{body_bytes, percent_decode};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager};

const FOLDER: &str = "share";

/// How long another app may still be reading a copy.
const KEEP: Duration = Duration::from_secs(60 * 60);

fn share_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map(|d| d.join(FOLDER))
        .map_err(|e| format!("no cache dir: {e}"))
}

/// Removes the copies older than `keep`.
fn sweep(root: &Path, keep: Duration) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .map(|t| t.elapsed().unwrap_or_default() >= keep)
            .unwrap_or(true);
        if old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// The copies an earlier run left. Once per process: Android can set the app up again while it
/// runs, and a copy of this run may still be read.
#[cfg_attr(desktop, allow(dead_code))]
pub fn sweep_at_start(app: &AppHandle) {
    static DONE: AtomicBool = AtomicBool::new(false);
    if DONE.swap(true, Ordering::Relaxed) {
        return;
    }
    if let Ok(root) = share_root(app) {
        std::thread::spawn(move || sweep(&root, Duration::ZERO));
    }
}

/// A new empty folder under `root`.
fn new_folder(root: &Path) -> Result<PathBuf, String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    sweep(root, KEEP);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir = root.join(format!(
        "{nanos:x}-{}",
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).map_err(|e| format!("share folder: {e}"))?;
    Ok(dir)
}

/// `path` under `root`, `depth` plain names down: what the page names is checked, not believed.
fn under(root: &Path, path: &Path, depth: usize) -> Result<(), String> {
    let plain = path.strip_prefix(root).is_ok_and(|rest| {
        rest.components().count() == depth
            && rest.components().all(|c| matches!(c, Component::Normal(_)))
    });
    if plain {
        Ok(())
    } else {
        Err(format!("not a shared copy: {}", path.display()))
    }
}

/// The type of a picture or clip, by its name.
fn media_type(name: &str) -> Option<&'static str> {
    let (_, ext) = name.rsplit_once('.')?;
    Some(match ext.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webm" => "video/webm",
        "mp4" => "video/mp4",
        _ => return None,
    })
}

/// Writes `bytes` as `name` into a new folder under `root`.
fn put(root: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    if media_type(name).is_none() || name.contains(['/', '\\', '\0']) {
        return Err(format!("not a picture or clip: {name:?}"));
    }
    let path = new_folder(root)?.join(name);
    std::fs::write(&path, bytes).map_err(|e| format!("shared copy: {e}"))?;
    Ok(path)
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| format!("share: {e}"))?
}

/// A new folder for a clip to be downloaded into. The page opens the sheet or discards it.
#[tauri::command]
pub async fn share_sheet_dir(app: AppHandle) -> Result<String, String> {
    let root = share_root(&app)?;
    blocking(move || new_folder(&root).map(|d| d.to_string_lossy().into_owned())).await
}

/// Writes a picture (the raw IPC body, its name in `x-name`) to a new folder. Answers its path.
#[tauri::command]
pub async fn share_sheet_put(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let root = share_root(&app)?;
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .unwrap_or_default();
    let bytes = body_bytes(request.body())?;
    blocking(move || put(&root, &name, &bytes).map(|p| p.to_string_lossy().into_owned())).await
}

/// Removes a folder of `share_sheet_dir` whose download stopped or failed.
#[tauri::command]
pub async fn share_sheet_discard(app: AppHandle, dir: String) -> Result<(), String> {
    let root = share_root(&app)?;
    let dir = PathBuf::from(dir);
    under(&root, &dir, 1)?;
    blocking(move || std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())).await
}

/// Opens the share sheet for a file of this module's folders. `x`, `y`: where on the page it was
/// asked for (an iPad's sheet points there).
#[tauri::command]
pub async fn share_sheet_open(
    window: tauri::WebviewWindow,
    path: String,
    x: f64,
    y: f64,
) -> Result<(), String> {
    let root = share_root(window.app_handle())?;
    let path = PathBuf::from(path);
    under(&root, &path, 2)?;
    let mime = path
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(media_type)
        .ok_or_else(|| format!("not a picture or clip: {}", path.display()))?;
    open(window, root, path, mime, (x, y)).await
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn open(
    _window: tauri::WebviewWindow,
    _root: PathBuf,
    _path: PathBuf,
    _mime: &'static str,
    _at: (f64, f64),
) -> Result<(), String> {
    Err("unsupported".into())
}

#[cfg(target_os = "android")]
async fn open(
    _window: tauri::WebviewWindow,
    root: PathBuf,
    path: PathBuf,
    mime: &'static str,
    _at: (f64, f64),
) -> Result<(), String> {
    let file = path.clone();
    blocking(move || android::send(&root, &file, mime)).await?;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(KEEP).await;
        if let Some(dir) = path.parent() {
            let _ = std::fs::remove_dir_all(dir);
        }
    });
    Ok(())
}

#[cfg(target_os = "ios")]
async fn open(
    window: tauri::WebviewWindow,
    _root: PathBuf,
    path: PathBuf,
    _mime: &'static str,
    at: (f64, f64),
) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    window
        .with_webview(move |wv| {
            let _ = tx.send(ios::present(wv.view_controller(), wv.inner(), &path, at));
        })
        .map_err(|e| e.to_string())?;
    blocking(move || {
        rx.recv_timeout(Duration::from_secs(10))
            .map_err(|_| "the window did not answer".to_string())?
    })
    .await
}

/// `path` as the address the FileProvider gives it. The provider is the Tauri template's: its
/// authority is the application id with `.fileprovider`, and `my_cache_images` is the whole cache
/// folder (res/xml/file_paths.xml). `cache` is the folder `path` is under.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn provider_uri(package: &str, cache: &Path, path: &Path) -> Result<String, String> {
    use std::fmt::Write;
    let rest = path
        .strip_prefix(cache)
        .map_err(|_| format!("not in the cache: {}", path.display()))?;
    let mut uri = format!("content://{package}.fileprovider/my_cache_images");
    for part in rest.components() {
        uri.push('/');
        for b in part.as_os_str().as_encoded_bytes() {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(b) {
                uri.push(*b as char);
            } else {
                let _ = write!(uri, "%{b:02X}");
            }
        }
    }
    Ok(uri)
}

#[cfg(target_os = "android")]
mod android {
    use crate::android_jni::{app_context, vm};
    use jni::objects::{JObject, JString, JValue};
    use jni::JNIEnv;
    use std::path::Path;

    const FLAG_GRANT_READ_URI_PERMISSION: i32 = 1;
    const FLAG_ACTIVITY_NEW_TASK: i32 = 0x1000_0000;

    pub fn send(root: &Path, path: &Path, mime: &str) -> Result<(), String> {
        let cache = root.parent().ok_or("no cache dir")?;
        let mut env = vm()?
            .attach_current_thread()
            .map_err(|e| format!("attach: {e}"))?;
        let context = app_context(&mut env)?;
        open_chooser(&mut env, &context, cache, path, mime).map_err(|e| {
            // Never hand the thread back with a pending exception.
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_describe();
                let _ = env.exception_clear();
            }
            format!("share sheet: {e}")
        })
    }

    fn open_chooser(
        env: &mut JNIEnv,
        context: &JObject,
        cache: &Path,
        path: &Path,
        mime: &str,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let package = env
            .call_method(context, "getPackageName", "()Ljava/lang/String;", &[])?
            .l()?;
        let package: String = env.get_string(&JString::from(package))?.into();
        let uri = env.new_string(super::provider_uri(&package, cache, path)?)?;
        let uri = env
            .call_static_method(
                "android/net/Uri",
                "parse",
                "(Ljava/lang/String;)Landroid/net/Uri;",
                &[JValue::Object(&uri)],
            )?
            .l()?;
        let action = env.new_string("android.intent.action.SEND")?;
        let intent = env.new_object(
            "android/content/Intent",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&action)],
        )?;
        let mime = env.new_string(mime)?;
        env.call_method(
            &intent,
            "setType",
            "(Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::Object(&mime)],
        )?;
        let stream = env.new_string("android.intent.extra.STREAM")?;
        env.call_method(
            &intent,
            "putExtra",
            "(Ljava/lang/String;Landroid/os/Parcelable;)Landroid/content/Intent;",
            &[JValue::Object(&stream), JValue::Object(&uri)],
        )?;
        // As clip data too: the chooser passes the read permission on with it, and shows the
        // picture itself.
        let label = env.new_string("")?;
        let clip = env
            .call_static_method(
                "android/content/ClipData",
                "newRawUri",
                "(Ljava/lang/CharSequence;Landroid/net/Uri;)Landroid/content/ClipData;",
                &[JValue::Object(&label), JValue::Object(&uri)],
            )?
            .l()?;
        env.call_method(
            &intent,
            "setClipData",
            "(Landroid/content/ClipData;)V",
            &[JValue::Object(&clip)],
        )?;
        add_flags(env, &intent, FLAG_GRANT_READ_URI_PERMISSION)?;
        let chooser = env
            .call_static_method(
                "android/content/Intent",
                "createChooser",
                "(Landroid/content/Intent;Ljava/lang/CharSequence;)Landroid/content/Intent;",
                &[JValue::Object(&intent), JValue::Object(&JObject::null())],
            )?
            .l()?;
        add_flags(env, &chooser, FLAG_ACTIVITY_NEW_TASK)?;
        env.call_method(
            context,
            "startActivity",
            "(Landroid/content/Intent;)V",
            &[JValue::Object(&chooser)],
        )?;
        Ok(())
    }

    fn add_flags(env: &mut JNIEnv, intent: &JObject, flags: i32) -> jni::errors::Result<()> {
        env.call_method(
            intent,
            "addFlags",
            "(I)Landroid/content/Intent;",
            &[JValue::Int(flags)],
        )?;
        Ok(())
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use block2::{Block, RcBlock};
    use objc2::encode::{Encode, Encoding};
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use std::ffi::{c_void, CStr, CString};
    use std::path::Path;

    // CoreGraphics' CGRect, as every iPhone and iPad this runs on (64-bit) lays it out.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Point {
        x: f64,
        y: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Size {
        width: f64,
        height: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Rect {
        origin: Point,
        size: Size,
    }
    // SAFETY: the layouts and names of CGPoint, CGSize and CGRect.
    unsafe impl Encode for Point {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }
    unsafe impl Encode for Size {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }
    unsafe impl Encode for Rect {
        const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]);
    }

    fn class(name: &CStr) -> Result<&'static AnyClass, String> {
        AnyClass::get(name).ok_or_else(|| format!("{} unavailable", name.to_string_lossy()))
    }

    /// Runs on the main thread (`with_webview`). Shows the sheet over whatever the window shows.
    pub fn present(
        view_controller: *mut c_void,
        webview: *mut c_void,
        path: &Path,
        (x, y): (f64, f64),
    ) -> Result<(), String> {
        let (mut top, view) = (view_controller as *mut AnyObject, webview as *mut AnyObject);
        if top.is_null() || view.is_null() {
            return Err("no window to share from".into());
        }
        let file = CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| "path has a NUL".to_string())?;
        let dir = path.parent().map(Path::to_path_buf);
        // SAFETY: view_controller() and inner() are the window's live root UIViewController and
        // WKWebView, on the main thread, the only one allowed to touch UIKit. Documented
        // Foundation and UIKit selectors, each object checked for nil before use; the sheet comes
        // back owned (alloc/init), the presentation keeps it, and the reference here is released.
        unsafe {
            let name: *mut AnyObject =
                msg_send![class(c"NSString")?, stringWithUTF8String: file.as_ptr()];
            let url: *mut AnyObject = msg_send![class(c"NSURL")?, fileURLWithPath: name];
            if url.is_null() {
                return Err("no file to share".into());
            }
            let items: *mut AnyObject = msg_send![class(c"NSArray")?, arrayWithObject: url];
            let sheet: *mut AnyObject = msg_send![class(c"UIActivityViewController")?, alloc];
            let none: *mut AnyObject = std::ptr::null_mut();
            let sheet: *mut AnyObject =
                msg_send![sheet, initWithActivityItems: items, applicationActivities: none];
            if sheet.is_null() {
                return Err("no share sheet".into());
            }
            // On an iPad the sheet is a popover, and one that points at nothing ends the app.
            let popover: *mut AnyObject = msg_send![sheet, popoverPresentationController];
            if !popover.is_null() {
                let at = Rect {
                    origin: Point { x, y },
                    size: Size {
                        width: 1.0,
                        height: 1.0,
                    },
                };
                let _: () = msg_send![popover, setSourceView: view];
                let _: () = msg_send![popover, setSourceRect: at];
            }
            // The copy goes once it was shared or the sheet was closed. An app the person backed
            // out of (a kind of sharing, not completed) leaves the sheet open for another.
            let done = RcBlock::new(
                move |kind: *mut AnyObject,
                      completed: Bool,
                      _: *mut AnyObject,
                      _: *mut AnyObject| {
                    if completed.as_bool() || kind.is_null() {
                        if let Some(dir) = &dir {
                            let _ = std::fs::remove_dir_all(dir);
                        }
                    }
                },
            );
            let _: () = msg_send![sheet, setCompletionWithItemsHandler: &*done];
            loop {
                let next: *mut AnyObject = msg_send![top, presentedViewController];
                if next.is_null() {
                    break;
                }
                top = next;
            }
            let shown: Option<&Block<dyn Fn()>> = None;
            let _: () = msg_send![
                top,
                presentViewController: sheet,
                animated: Bool::YES,
                completion: shown
            ];
            let _: () = msg_send![sheet, release];
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        let dir = crate::test_tmp::temp_path(format!("ps5u-share-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_picture_gets_a_folder_of_its_own() {
        let root = root("put");
        let a = put(&root, "shot.jpg", b"one").unwrap();
        let b = put(&root, "shot.jpg", b"two").unwrap();
        assert_ne!(a, b);
        assert_eq!(std::fs::read(&a).unwrap(), b"one");
        assert_eq!(std::fs::read(&b).unwrap(), b"two");
        assert!(under(&root, &a, 2).is_ok());
        assert!(under(&root, a.parent().unwrap(), 1).is_ok());
        for bad in ["../x.jpg", "a/b.jpg", "x.apk", "x", "a\\b.png", ""] {
            assert!(put(&root, bad, b"x").is_err(), "{bad:?}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn only_a_shared_copy_can_be_named() {
        let root = Path::new("/cache/share");
        assert!(under(root, Path::new("/cache/share/1-0/a.webm"), 2).is_ok());
        for bad in [
            "/cache/share/1-0/../../databases/a.jpg",
            "/cache/share/../a.jpg",
            "/cache/share/a.jpg",
            "/cache/share/1-0/x/a.jpg",
            "/cache/other/1-0/a.jpg",
            "share/1-0/a.jpg",
            "/cache/share",
        ] {
            assert!(under(root, Path::new(bad), 2).is_err(), "{bad}");
        }
        assert!(under(root, root, 1).is_err(), "never the whole folder");
        assert!(under(root, Path::new("/cache/share/.."), 1).is_err());
    }

    #[test]
    fn old_copies_go_and_new_ones_stay() {
        let root = root("sweep");
        let kept = put(&root, "a.jpg", b"x").unwrap();
        sweep(&root, KEEP);
        assert!(kept.exists());
        sweep(&root, Duration::ZERO);
        assert!(!kept.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_provider_address_escapes_the_name() {
        let uri = provider_uri(
            "com.example.app",
            Path::new("/data/user/0/com.example.app/cache"),
            Path::new("/data/user/0/com.example.app/cache/share/1f-0/a b#1.jpg"),
        );
        assert_eq!(
            uri.unwrap(),
            "content://com.example.app.fileprovider/my_cache_images/share/1f-0/a%20b%231.jpg"
        );
        assert!(provider_uri("x", Path::new("/a"), Path::new("/b/c")).is_err());
    }
}
