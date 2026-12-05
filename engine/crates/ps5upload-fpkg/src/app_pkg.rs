//! A homebrew app folder (PS5Upload Play's `dist/FAKE99261/`) as a PS5 package, and the check
//! that reads one back: what `cargo run -p ps5upload-fpkg --bin app-pkg` does for the release.
//!
//! The package is built the one way a package of ours is known to launch: the block layout with
//! every block stored (no compression), stored metadata, plaintext image. Every setting the
//! `PS5UPLOAD_FPKG_*` variables could change is set here, so a variable left in a shell cannot
//! change a release file. The content id and title id are the folder's own `param.json`'s.

use std::path::{Path, PathBuf};

use crate::build::{self, BuildReport, BuildRequest};
use crate::crypto::DEFAULT_PASSCODE;
use crate::source::SourceTree;
use crate::{Error, Result};

/// What a package says about the app in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppInfo {
    pub title_id: String,
    pub content_id: String,
    /// `param.json`'s `contentVersion`, in the console's form (`13.000.017`).
    pub content_version: String,
    /// Every file, sorted.
    pub files: Vec<String>,
}

/// A version in the console's `NN.NNN.NNN` form: `13.0.17` and `13.000.017` both give
/// `13.000.017` (anything after the third number, `-rc.1`, is ignored). `None` when it has no
/// such form.
pub fn console_version(v: &str) -> Option<String> {
    let mut parts = v.trim().splitn(3, '.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    let rest = parts.next()?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    let patch: u32 = digits.parse().ok()?;
    (major <= 99 && minor <= 999 && patch <= 999)
        .then(|| format!("{major:02}.{minor:03}.{patch:03}"))
}

fn fail<T>(message: String) -> Result<T> {
    Err(Error::Format(message))
}

/// `titleId`, `contentId` and `contentVersion` of a `param.json`.
fn param_fields(bytes: &[u8], where_: &str) -> Result<(String, String, String)> {
    let json: serde_json::Value = serde_json::from_slice(bytes)
        .map_err(|e| Error::Format(format!("{where_}: param.json is not JSON ({e})")))?;
    let field = |name: &str| -> Result<String> {
        match json.get(name).and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() => Ok(s.to_string()),
            _ => fail(format!("{where_}: param.json has no {name}")),
        }
    };
    Ok((
        field("titleId")?,
        field("contentId")?,
        field("contentVersion")?,
    ))
}

/// Fails unless `have` (a `contentVersion`) is `want` (any form [`console_version`] reads).
fn check_version(have: &str, want: &str, where_: &str) -> Result<()> {
    let Some(want_form) = console_version(want) else {
        return fail(format!(
            "version {want:?} has no NN.NNN.NNN form for the console"
        ));
    };
    if have != want_form {
        return fail(format!(
            "{where_}: contentVersion is {have:?} but the version asked for is {want} ({want_form})"
        ));
    }
    Ok(())
}

/// Builds `out` (a `.pkg` path that must not exist yet) from the app folder `folder`. With
/// `version`, the folder's `param.json` must say that version. The finished package is read
/// back with [`check`] before this returns.
pub fn build(folder: &Path, out: &Path, version: Option<&str>) -> Result<(BuildReport, AppInfo)> {
    let param_path = folder.join("sce_sys").join("param.json");
    let param = std::fs::read(&param_path)
        .map_err(|e| Error::Format(format!("{}: {e}", param_path.display())))?;
    let where_ = folder.display().to_string();
    let (title_id, content_id, content_version) = param_fields(&param, &where_)?;
    if let Some(want) = version {
        check_version(&content_version, want, &where_)?;
    }
    if !folder.join("eboot.bin").is_file() {
        return fail(format!("{where_}: no eboot.bin"));
    }
    let Some(stem) = out
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_suffix(".pkg"))
        .filter(|s| !s.is_empty())
    else {
        return fail(format!("{}: the output must be a .pkg file", out.display()));
    };
    let output_dir = match out.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };

    let mut request = BuildRequest::new(folder, output_dir);
    request.file_name = Some(stem.to_string());
    request.content_id = Some(content_id.clone());
    request.passcode = DEFAULT_PASSCODE.to_string();
    request.metadata_codec = crate::inner::MetaCodec::Stored;
    request.image_mode = crate::ImageMode::PlaintextNoAuth;
    request.firmware = None;
    request.playgo_chunks = crate::playgo::DEFAULT_CHUNKS;
    request.kraken = true;
    request.level = crate::kraken::Level::Stored;
    request.language = None;
    request.reader = None;

    let report = build::build(&request, &mut |_| {})?;
    if !report.verify.ok() {
        return fail(format!(
            "{}: the package failed its own checks:\n{}",
            report.path.display(),
            report.verify
        ));
    }
    let info = check(&report.path, Some(&title_id), version)?;
    if info.content_id != content_id {
        return fail(format!(
            "{}: content id is {} but the folder's is {content_id}",
            report.path.display(),
            info.content_id
        ));
    }
    Ok((report, info))
}

/// Reads the package at `pkg` back as files and returns what it says about the app. With
/// `title_id` or `version`, its `param.json` must say those, and it must hold an `eboot.bin`.
pub fn check(pkg: &Path, title_id: Option<&str>, version: Option<&str>) -> Result<AppInfo> {
    let where_ = pkg.display().to_string();
    let mut source = crate::pkg_source::open(pkg, DEFAULT_PASSCODE)?;
    let mut files: Vec<String> = source.files().iter().map(|f| f.path.clone()).collect();
    files.sort();
    if !files.iter().any(|f| f == "eboot.bin") {
        return fail(format!("{where_}: no eboot.bin in the package"));
    }
    let param = source.read("sce_sys/param.json")?;
    let (have_title, content_id, content_version) = param_fields(&param, &where_)?;
    if let Some(want) = title_id {
        if have_title != want {
            return fail(format!("{where_}: titleId is {have_title}, not {want}"));
        }
    }
    if let Some(want) = version {
        check_version(&content_version, want, &where_)?;
    }
    if !content_id.contains(&have_title) {
        return fail(format!(
            "{where_}: content id {content_id} does not carry title id {have_title}"
        ));
    }
    Ok(AppInfo {
        title_id: have_title,
        content_id,
        content_version,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn console_version_forms() {
        assert_eq!(console_version("13.0.17").as_deref(), Some("13.000.017"));
        assert_eq!(console_version("13.000.017").as_deref(), Some("13.000.017"));
        assert_eq!(console_version("9.10.3").as_deref(), Some("09.010.003"));
        assert_eq!(
            console_version("13.0.0-rc.1").as_deref(),
            Some("13.000.000")
        );
        assert_eq!(console_version("100.0.0"), None);
        assert_eq!(console_version("1.1000.0"), None);
        assert_eq!(console_version("1.2"), None);
        assert_eq!(console_version("nope"), None);
    }

    #[test]
    fn version_mismatch_is_refused() {
        assert!(check_version("13.000.017", "13.0.17", "p").is_ok());
        let err = check_version("13.000.016", "13.0.17", "p").unwrap_err();
        assert!(err.to_string().contains("13.000.016"), "{err}");
        assert!(check_version("13.000.017", "x", "p").is_err());
    }

    #[test]
    fn param_needs_ids_and_version() {
        let ok = br#"{"titleId":"FAKE99261","contentId":"UP9000-FAKE99261_00-PS5UPLOADPLAY000","contentVersion":"13.000.017"}"#;
        let (t, c, v) = param_fields(ok, "p").unwrap();
        assert_eq!(
            (t.as_str(), c.as_str(), v.as_str()),
            (
                "FAKE99261",
                "UP9000-FAKE99261_00-PS5UPLOADPLAY000",
                "13.000.017"
            )
        );
        assert!(param_fields(br#"{"titleId":"FAKE99261"}"#, "p").is_err());
        assert!(param_fields(b"not json", "p").is_err());
    }
}
