//! Where PS5Upload keeps its own files: the one rule every crate uses.
//!
//! The engine's data folder is `PS5UPLOAD_DATA_DIR` when set (Docker images set it to `/data`, a
//! phone build sets it to the app's private folder, a test engine sets its own), else
//! `<home>/.ps5upload` with the home folder taken from `HOME`, then `USERPROFILE` (Windows, where
//! `HOME` is normally unset). Blank values count as unset. With none of them there is no data
//! folder (`None`), and nothing is written to the current directory.
//!
//! The desktop app's own files (settings mirror, crash reports, logs, window place) sit in the same
//! `.ps5upload` folder under the home folder the OS reports ([`in_home`]); they do not follow
//! `PS5UPLOAD_DATA_DIR`.

use std::path::{Path, PathBuf};

/// Overrides the data folder.
pub const DATA_DIR_ENV: &str = "PS5UPLOAD_DATA_DIR";

/// The data folder's name under the home folder.
pub const DIR_NAME: &str = ".ps5upload";

/// The data folder for this process's environment (see the module docs).
pub fn state_dir() -> Option<PathBuf> {
    let get = |k: &str| std::env::var(k).ok();
    state_dir_from(
        get(DATA_DIR_ENV).as_deref(),
        get("HOME").as_deref(),
        get("USERPROFILE").as_deref(),
    )
}

/// [`state_dir`] from the values of `PS5UPLOAD_DATA_DIR`, `HOME` and `USERPROFILE`.
pub fn state_dir_from(
    data: Option<&str>,
    home: Option<&str>,
    profile: Option<&str>,
) -> Option<PathBuf> {
    set(data).map(PathBuf::from).or_else(|| {
        set(home)
            .or_else(|| set(profile))
            .map(|h| in_home(Path::new(h)))
    })
}

/// `v` unless it is unset or blank.
fn set(v: Option<&str>) -> Option<&str> {
    v.filter(|v| !v.trim().is_empty())
}

/// `<home>/.ps5upload`, for a home folder found some other way (the desktop app asks the OS).
pub fn in_home(home: &Path) -> PathBuf {
    home.join(DIR_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> Option<PathBuf> {
        Some(PathBuf::from(s))
    }

    // The paths every build resolved before this module existed; they must not move, or people's
    // saved consoles, pairings and AVA1 identity would seem to vanish.

    #[test]
    fn the_override_wins_over_any_home() {
        assert_eq!(
            state_dir_from(Some("/data"), Some("/home/u"), Some(r"C:\Users\u")),
            p("/data")
        );
        // Docker images: only the override.
        assert_eq!(state_dir_from(Some("/data"), None, None), p("/data"));
        // Kept as given, not trimmed or joined with anything.
        assert_eq!(state_dir_from(Some(" /x "), None, None), p(" /x "));
    }

    #[test]
    fn macos_and_linux_use_home() {
        assert_eq!(
            state_dir_from(None, Some("/Users/u"), None),
            p("/Users/u/.ps5upload")
        );
        assert_eq!(
            state_dir_from(None, Some("/home/u"), None),
            p("/home/u/.ps5upload")
        );
    }

    #[test]
    fn windows_uses_userprofile_when_home_is_unset() {
        assert_eq!(
            state_dir_from(None, None, Some(r"C:\Users\u")),
            Some(PathBuf::from(r"C:\Users\u").join(".ps5upload"))
        );
        // A HOME set on Windows (Git Bash, MSYS) wins, as it always did.
        assert_eq!(
            state_dir_from(None, Some("/c/Users/u"), Some(r"C:\Users\u")),
            p("/c/Users/u/.ps5upload")
        );
    }

    #[test]
    fn blank_values_count_as_unset() {
        assert_eq!(
            state_dir_from(Some(""), Some("/home/u"), None),
            p("/home/u/.ps5upload")
        );
        assert_eq!(
            state_dir_from(Some("  "), Some("/home/u"), None),
            p("/home/u/.ps5upload")
        );
        assert_eq!(state_dir_from(None, Some(" "), Some(" ")), None);
        // A blank HOME falls through to USERPROFILE (the AVA1 identity always did this).
        assert_eq!(
            state_dir_from(None, Some(""), Some(r"C:\Users\u")),
            Some(PathBuf::from(r"C:\Users\u").join(".ps5upload"))
        );
    }

    #[test]
    fn nothing_set_is_no_folder_not_the_current_directory() {
        assert_eq!(state_dir_from(None, None, None), None);
    }

    /// The engine's own copy before this module (`remote::store::data_dir`, also used by the
    /// elfldr guard): HOME, else USERPROFILE when HOME is unset, then refused when blank.
    fn legacy_engine(d: Option<&str>, h: Option<&str>, u: Option<&str>) -> Option<PathBuf> {
        if let Some(v) = d {
            if !v.trim().is_empty() {
                return Some(PathBuf::from(v));
            }
        }
        let home = h.or(u)?;
        (!home.trim().is_empty()).then(|| PathBuf::from(home).join(".ps5upload"))
    }

    /// The AVA1 pool's copy before this module (`ps5upload_ava1::pool::data_dir`).
    fn legacy_ava1(d: Option<&str>, h: Option<&str>, u: Option<&str>) -> Option<PathBuf> {
        d.filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                h.filter(|v| !v.trim().is_empty())
                    .or_else(|| u.filter(|v| !v.trim().is_empty()))
                    .map(|v| PathBuf::from(v).join(".ps5upload"))
            })
    }

    #[test]
    fn every_environment_resolves_where_it_did_before() {
        let values = [None, Some(""), Some("  "), Some("/a"), Some(r"C:\Users\b")];
        for d in values {
            for h in values {
                for u in values {
                    let now = state_dir_from(d, h, u);
                    assert_eq!(now, legacy_ava1(d, h, u), "ava1 {d:?} {h:?} {u:?}");
                    let engine = legacy_engine(d, h, u);
                    // The one difference: a blank HOME with a USERPROFILE gave the engine no
                    // folder at all (while AVA1 used USERPROFILE); now both use USERPROFILE.
                    let blank_home = h.is_some_and(|h| h.trim().is_empty());
                    if engine.is_some() || !blank_home {
                        assert_eq!(now, engine, "engine {d:?} {h:?} {u:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn in_home_is_the_dot_folder() {
        assert_eq!(
            in_home(Path::new("/home/u")),
            PathBuf::from("/home/u/.ps5upload")
        );
    }
}
