//! macOS folder privacy for files on this computer (#1022).
//!
//! macOS guards the Desktop, Documents and Downloads folders, network shares and removable
//! drives: the first time an app reads inside one, macOS shows a dialog asking the user to
//! allow it, and the read waits until it is answered. A dialog hidden behind other windows
//! left a transfer looking stalled with nothing said. Once the user said no (or the grant was
//! lost), the read fails with EPERM and the transfer said "not found" or a bare OS error.
//!
//! Before a transfer starts, [`check_sources`] reads each such source once on a thread of its
//! own and waits a bounded time for it. A read still waiting then is refused with a sentence
//! that says which folder, that a macOS dialog is waiting, and where to allow it; a read macOS
//! refused gets the same with the System Settings steps. The message ends with a stable
//! token (`(mac_folder_access_waiting:Documents)`, `(mac_folder_access_denied:Volumes)`) that
//! the app turns into the same sentence in the user's language.
//!
//! The thread left waiting on a dialog ends by itself once the dialog is answered; it holds
//! nothing but the path.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

/// A place macOS asks about before an app may read inside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Place {
    Desktop,
    Documents,
    Downloads,
    /// Anything under `/Volumes`: a network share or a removable drive. Which of the two
    /// System Settings calls it is not known without reading it, and the read is what waits.
    Volumes,
}

impl Place {
    /// The token's name for the place, read by the app (humanizeError.ts).
    pub(crate) fn token(self) -> &'static str {
        match self {
            Place::Desktop => "Desktop",
            Place::Documents => "Documents",
            Place::Downloads => "Downloads",
            Place::Volumes => "Volumes",
        }
    }

    fn what(self) -> &'static str {
        match self {
            Place::Desktop => "your Desktop folder",
            Place::Documents => "your Documents folder",
            Place::Downloads => "your Downloads folder",
            Place::Volumes => "this drive or network share",
        }
    }

    /// The switch to turn on under PS5Upload in Files and Folders.
    fn switch(self) -> &'static str {
        match self {
            Place::Desktop => "Desktop Folder",
            Place::Documents => "Documents Folder",
            Place::Downloads => "Downloads Folder",
            Place::Volumes => {
                "Network Volumes (for a network share) or Removable Volumes (for a USB drive)"
            }
        }
    }

    /// How long a first read may take before it counts as waiting on the dialog. A folder in
    /// the home folder answers at once; a drive may be spinning up or a share reconnecting.
    fn patience(self) -> Duration {
        match self {
            Place::Volumes => Duration::from_secs(45),
            _ => Duration::from_secs(10),
        }
    }
}

/// The protected place `path` is in, if any. `home` is the user's home folder.
pub(crate) fn protected_place(path: &Path, home: Option<&Path>) -> Option<Place> {
    if let Some(home) = home.filter(|h| !h.as_os_str().is_empty()) {
        if let Ok(rest) = path.strip_prefix(home) {
            let first = rest.components().next()?;
            return match first.as_os_str().to_str()? {
                "Desktop" => Some(Place::Desktop),
                "Documents" => Some(Place::Documents),
                "Downloads" => Some(Place::Downloads),
                _ => None,
            };
        }
    }
    // A volume, not /Volumes itself.
    let rest = path.strip_prefix("/Volumes").ok()?;
    rest.components().next().map(|_| Place::Volumes)
}

/// The sentence for a read still waiting after [`Place::patience`].
pub(crate) fn waiting_message(path: &Path, place: Place) -> String {
    let slow = if place == Place::Volumes {
        " If no dialog is there, the drive or share is not answering: check that it is connected."
    } else {
        ""
    };
    format!(
        "PS5Upload is still waiting to read {} ({}). macOS is probably asking whether PS5Upload \
         may open it: look for the macOS dialog (it can be hidden behind other windows), click \
         Allow, then start again.{slow} ({}:{})",
        place.what(),
        path.display(),
        WAITING_TOKEN,
        place.token()
    )
}

/// The sentence for a read macOS refused.
pub(crate) fn denied_message(path: &Path, place: Place) -> String {
    format!(
        "macOS is not letting PS5Upload read {} ({}). Open System Settings > Privacy & Security \
         > Files and Folders, turn on {} under PS5Upload, then start again. Or move the files to \
         another folder. ({}:{})",
        place.what(),
        path.display(),
        place.switch(),
        DENIED_TOKEN,
        place.token()
    )
}

pub(crate) const WAITING_TOKEN: &str = "mac_folder_access_waiting";
pub(crate) const DENIED_TOKEN: &str = "mac_folder_access_denied";

/// EPERM / EACCES: what macOS answers when it refused folder access.
pub(crate) fn is_access_denied(e: &io::Error) -> bool {
    e.kind() == io::ErrorKind::PermissionDenied || matches!(e.raw_os_error(), Some(1 | 13))
}

/// The first read the transfer would make: the item itself, then inside it (a folder's
/// first entry, a file's first bytes). macOS asks on the read inside.
fn probe(path: &Path) -> io::Result<()> {
    let meta = std::fs::metadata(path)?;
    if meta.is_dir() {
        let mut rd = std::fs::read_dir(path)?;
        if let Some(entry) = rd.next() {
            entry?;
        }
    } else {
        use std::io::Read;
        let mut f = std::fs::File::open(path)?;
        let mut byte = [0u8; 1];
        let _ = f.read(&mut byte)?;
    }
    Ok(())
}

/// Runs `probe` on a thread of its own and waits `patience` for it. Ok when it answered in
/// time with anything but a refusal (a missing file is the transfer's own error to say).
fn check_with(
    path: &Path,
    place: Place,
    patience: Duration,
    probe: impl FnOnce() -> io::Result<()> + Send + 'static,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("source-access".into())
        .spawn(move || {
            let _ = tx.send(probe());
        });
    if spawned.is_err() {
        // No thread: the transfer's own reads still say what is wrong.
        return Ok(());
    }
    match rx.recv_timeout(patience) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) if is_access_denied(&e) => Err(denied_message(path, place)),
        Ok(Err(_)) => Ok(()),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(waiting_message(path, place)),
        Err(mpsc::RecvTimeoutError::Disconnected) => Ok(()),
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Checks the local sources of a transfer before it starts (macOS only; elsewhere and for
/// `remote://` sources this does nothing). One read per protected place: macOS grants a
/// folder as a whole. Err is the sentence to refuse the transfer with.
pub(crate) fn check_sources<'a>(paths: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    let home = home_dir();
    let mut seen: Vec<Place> = Vec::new();
    for raw in paths {
        if crate::remote::path::is_remote(raw) {
            continue;
        }
        let path = PathBuf::from(raw);
        let Some(place) = protected_place(&path, home.as_deref()) else {
            continue;
        };
        if seen.contains(&place) {
            continue;
        }
        seen.push(place);
        let p = path.clone();
        if let Err(msg) = check_with(&path, place, place.patience(), move || probe(&p)) {
            crate::log_warn!("transfer source access: {msg}");
            return Err(msg);
        }
    }
    Ok(())
}

/// [`check_sources`] off the async workers (it may wait on a dialog).
pub(crate) async fn check_sources_async(paths: Vec<String>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || check_sources(paths.iter().map(String::as_str)))
        .await
        .unwrap_or(Ok(()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> PathBuf {
        PathBuf::from("/Users/someone")
    }

    /// A temp folder removed when dropped.
    struct Tmp(PathBuf);
    impl Tmp {
        fn new(tag: &str) -> Self {
            let mut b = [0u8; 6];
            getrandom::fill(&mut b).unwrap();
            let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
            let d = std::env::temp_dir().join(format!("ps5u-access-{tag}-{hex}"));
            std::fs::create_dir_all(&d).unwrap();
            Tmp(d)
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn home_folders_are_protected_places() {
        let h = home();
        let cases = [
            ("/Users/someone/Documents/game", Some(Place::Documents)),
            ("/Users/someone/Desktop/a.pkg", Some(Place::Desktop)),
            ("/Users/someone/Downloads", Some(Place::Downloads)),
            ("/Users/someone/Games/x", None),
            ("/Users/someone", None),
            ("/Users/someoneelse/Documents/x", None),
            ("/Volumes/NAS/games", Some(Place::Volumes)),
            ("/Volumes", None),
            ("/tmp/x", None),
        ];
        for (p, want) in cases {
            assert_eq!(protected_place(Path::new(p), Some(&h)), want, "{p}");
        }
        // No home known: only volumes.
        assert_eq!(
            protected_place(Path::new("/Users/someone/Documents/x"), None),
            None
        );
        assert_eq!(
            protected_place(Path::new("/Users/someone/Documents/x"), Some(Path::new(""))),
            None
        );
    }

    #[test]
    fn a_read_that_waits_on_the_dialog_times_out_into_the_waiting_message() {
        let path = Path::new("/Users/someone/Documents/game");
        let started = std::time::Instant::now();
        let err = check_with(path, Place::Documents, Duration::from_millis(100), || {
            std::thread::sleep(Duration::from_secs(2));
            Ok(())
        })
        .unwrap_err();
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "must not wait for the read"
        );
        assert!(
            err.contains("(mac_folder_access_waiting:Documents)"),
            "{err}"
        );
        assert!(err.contains("click Allow"), "{err}");
        assert!(err.contains("hidden behind other windows"), "{err}");
    }

    #[test]
    fn a_refused_read_names_the_folder_and_the_settings_switch() {
        let path = Path::new("/Users/someone/Desktop/game");
        for errno in [1, 13] {
            let err = check_with(path, Place::Desktop, Duration::from_secs(5), move || {
                Err(io::Error::from_raw_os_error(errno))
            })
            .unwrap_err();
            assert!(err.contains("(mac_folder_access_denied:Desktop)"), "{err}");
            assert!(
                err.contains("Privacy & Security > Files and Folders"),
                "{err}"
            );
            assert!(
                err.contains("turn on Desktop Folder under PS5Upload"),
                "{err}"
            );
        }
        let err = check_with(
            Path::new("/Volumes/NAS/g"),
            Place::Volumes,
            Duration::from_secs(5),
            || Err(io::Error::from(io::ErrorKind::PermissionDenied)),
        )
        .unwrap_err();
        assert!(err.contains("(mac_folder_access_denied:Volumes)"), "{err}");
        assert!(err.contains("Network Volumes"), "{err}");
    }

    #[test]
    fn other_answers_leave_the_transfer_to_say_what_is_wrong() {
        let path = Path::new("/Users/someone/Downloads/missing");
        assert!(check_with(path, Place::Downloads, Duration::from_secs(5), || Ok(())).is_ok());
        assert!(
            check_with(path, Place::Downloads, Duration::from_secs(5), || {
                Err(io::Error::from(io::ErrorKind::NotFound))
            })
            .is_ok()
        );
    }

    #[test]
    fn the_probe_reads_a_real_file_and_folder() {
        let dir = Tmp::new("probe");
        let file = dir.0.join("a.bin");
        std::fs::write(&file, b"x").unwrap();
        probe(&dir.0).unwrap();
        probe(&file).unwrap();
        assert_eq!(
            probe(&dir.0.join("nope")).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn sources_outside_protected_places_pass_at_once() {
        let dir = Tmp::new("pass");
        let p = dir.0.to_string_lossy().into_owned();
        assert!(check_sources([p.as_str(), "remote://nas/games/x"]).is_ok());
    }
}
