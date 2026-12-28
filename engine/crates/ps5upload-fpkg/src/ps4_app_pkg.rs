//! A PS4 homebrew app folder (PS5Upload Play's PS4 test build, `apps/play/docs/PS4_SPIKE.md`) as a
//! PS4 fake package, its `param.sfo`, and the check that reads one back: what
//! `cargo run -p ps5upload-fpkg --bin ps4-app-pkg` does for `make -C apps/play ps4-pkg`.
//!
//! The folder holds `eboot.bin` already fake-signed (a PS4 SELF), `sce_sys/param.sfo` (made by
//! [`param_sfo`]), `sce_sys/icon0.png` and whatever else the app reads. The package is written by
//! [`crate::ps4_pkg_write`] (a game, CATEGORY `gd`), read back file for file, and only then given
//! its name.

use std::path::Path;
use std::sync::atomic::AtomicBool;

use crate::crypto::DEFAULT_PASSCODE;
use crate::ps4_pkg::{Ps4Kind, Ps4Package};
use crate::ps4_pkg_write::{self, SfoField, Written};
use crate::source::{magic, SourceTree};
use crate::{Error, Result};

/// What the app's `param.sfo` says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ps4App<'a> {
    /// 36 characters, `IV0000-FAKE99262_00-PS5UPLOADPLAYPS4`; the title id is characters 7-15.
    pub content_id: &'a str,
    pub title: &'a str,
    /// `APP_VER` and `VERSION`, `NN.NN`.
    pub version: &'a str,
}

/// What a package says about the app in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ps4AppInfo {
    pub content_id: String,
    pub title_id: String,
    pub title: String,
    pub category: String,
    pub app_ver: String,
    pub version: String,
    /// Every file (path, size), sorted.
    pub files: Vec<(String, u64)>,
}

fn fail<T>(message: String) -> Result<T> {
    Err(Error::Format(message))
}

/// The title id a content id carries (`IV0000-FAKE99262_00-...` -> `FAKE99262`), when it has the
/// form `XX0000-AAAA00000_00-` followed by 16 characters.
pub fn title_id_of(content_id: &str) -> Option<&str> {
    let b = content_id.as_bytes();
    let ok = b.len() == 36
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        && b[6] == b'-'
        && b[16] == b'_'
        && b[19] == b'-'
        && b[7..11].iter().all(u8::is_ascii_uppercase)
        && b[11..16].iter().all(u8::is_ascii_digit);
    ok.then(|| &content_id[7..16])
}

fn version_ok(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() == 5 && b[2] == b'.' && [0, 1, 3, 4].iter().all(|i| b[*i].is_ascii_digit())
}

/// The app's `param.sfo`: a game (`CATEGORY gd`, `APP_TYPE 1`), the fields the OpenOrbis samples
/// set, in the slots they give them.
pub fn param_sfo(app: &Ps4App) -> Result<Vec<u8>> {
    let Some(title_id) = title_id_of(app.content_id) else {
        return fail(format!(
            "content id {:?} is not of the form IV0000-FAKE99262_00-PS5UPLOADPLAYPS4",
            app.content_id
        ));
    };
    if !version_ok(app.version) {
        return fail(format!(
            "version {:?} is not of the form 01.00",
            app.version
        ));
    }
    if app.title.trim().is_empty() {
        return fail("the title is empty".into());
    }
    ps4_pkg_write::param_sfo(&[
        ("APP_TYPE", SfoField::Number(1)),
        ("APP_VER", SfoField::Text(app.version, 8)),
        ("ATTRIBUTE", SfoField::Number(0)),
        ("CATEGORY", SfoField::Text("gd", 4)),
        ("CONTENT_ID", SfoField::Text(app.content_id, 48)),
        ("DOWNLOAD_DATA_SIZE", SfoField::Number(0)),
        ("SYSTEM_VER", SfoField::Number(0)),
        ("TITLE", SfoField::Text(app.title, 128)),
        ("TITLE_ID", SfoField::Text(title_id, 12)),
        ("VERSION", SfoField::Text(app.version, 8)),
    ])
}

/// Whether the first bytes are a PS4 SELF's (the console refuses a plain ELF).
fn is_ps4_self(head: &[u8]) -> bool {
    head.get(..4) == Some(&magic::SELF_PS4[..])
}

/// Writes the package of `folder` to `out` (through `out.partial`, renamed once it reads back
/// the same, file for file) and checks it. `time`: every time stamp in the image, Unix seconds
/// (default now).
pub fn build(folder: &Path, out: &Path, time: Option<i64>) -> Result<(Written, Ps4AppInfo)> {
    let where_ = folder.display().to_string();
    let head = std::fs::read(folder.join("eboot.bin"))
        .map_err(|e| Error::Format(format!("{where_}/eboot.bin: {e}")))?;
    if !is_ps4_self(&head) {
        return fail(format!(
            "{where_}/eboot.bin is not a fake-signed PS4 SELF (make it with create-fself)"
        ));
    }
    if out.extension().and_then(|e| e.to_str()) != Some("pkg") {
        return fail(format!("{}: the output must be a .pkg file", out.display()));
    }
    let mut tree = crate::source::open(folder)?;
    if let Some(why) = ps4_pkg_write::refusal(tree.as_mut()) {
        return fail(format!("{where_}: {why}"));
    }
    let partial = out.with_extension("pkg.partial");
    let _ = std::fs::remove_file(&partial);
    let cancel = AtomicBool::new(false);
    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&partial)?;
        let written = ps4_pkg_write::write(
            tree.as_mut(),
            &mut file,
            &ps4_pkg_write::Options { time },
            &mut |_, _, _| {},
            &cancel,
        )?;
        ps5upload_pkg::durable::sync_all(&file)?;
        drop(file);
        ps4_pkg_write::read_back(&partial, &written, &mut |_, _| {}, &cancel)?;
        Ok(written)
    })();
    let written = match result {
        Ok(w) => w,
        Err(e) => {
            let _ = std::fs::remove_file(&partial);
            return Err(e);
        }
    };
    std::fs::rename(&partial, out)?;
    let info = check(out, Some(&written.content_id))?;
    Ok((written, info))
}

/// Reads the PS4 package at `pkg` back and returns what it says about the app. It must be a game
/// whose `param.sfo` says CATEGORY `gd` and the content id's own title id, holding an
/// `eboot.bin` that is a PS4 SELF; with `content_id`, that content id.
pub fn check(pkg: &Path, content_id: Option<&str>) -> Result<Ps4AppInfo> {
    let where_ = pkg.display().to_string();
    let file = std::fs::File::open(pkg)?;
    let len = file.metadata()?.len();
    let mut p = Ps4Package::open(Box::new(file), len, DEFAULT_PASSCODE, where_.clone())?;
    let i = p.info().clone();
    let text = |key: &str| i.text(key).unwrap_or_default();
    if i.kind != Ps4Kind::Game || text("CATEGORY") != "gd" {
        return fail(format!("{where_}: not a PS4 game package (CATEGORY gd)"));
    }
    if let Some(want) = content_id {
        if i.content_id != want {
            return fail(format!(
                "{where_}: content id is {}, not {want}",
                i.content_id
            ));
        }
    }
    if text("CONTENT_ID") != i.content_id {
        return fail(format!(
            "{where_}: param.sfo's CONTENT_ID {:?} is not the package's {}",
            text("CONTENT_ID"),
            i.content_id
        ));
    }
    let title_id = text("TITLE_ID");
    if title_id_of(&i.content_id) != Some(title_id.as_str()) {
        return fail(format!(
            "{where_}: TITLE_ID {title_id:?} is not content id {}'s",
            i.content_id
        ));
    }
    let mut files: Vec<(String, u64)> =
        p.files().iter().map(|f| (f.path.clone(), f.size)).collect();
    files.sort();
    if !files.iter().any(|(f, _)| f == "eboot.bin") {
        return fail(format!("{where_}: no eboot.bin in the package"));
    }
    if !is_ps4_self(&p.read_range("eboot.bin", 0, 4)?) {
        return fail(format!("{where_}: its eboot.bin is not a PS4 SELF"));
    }
    Ok(Ps4AppInfo {
        content_id: i.content_id.clone(),
        title_id,
        title: text("TITLE"),
        category: text("CATEGORY"),
        app_ver: text("APP_VER"),
        version: text("VERSION"),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAY: Ps4App = Ps4App {
        content_id: "IV0000-FAKE99262_00-PS5UPLOADPLAYPS4",
        title: "PS5Upload Play (PS4 test)",
        version: "00.01",
    };

    /// The same fields as `PkgTool.Core sfo_new` + `sfo_setentry` wrote for the spike's package
    /// (OpenOrbis v0.5.4), byte for byte.
    #[test]
    fn param_sfo_matches_pkgtool() {
        let want = include_bytes!("../tests/fixtures/ps4/play-ps4-param.sfo");
        assert_eq!(param_sfo(&PLAY).unwrap(), want.to_vec());
    }

    #[test]
    fn param_sfo_refuses_bad_fields() {
        let bad_id = Ps4App {
            content_id: "IV0000-FAKE9926_00-PS5UPLOADPLAYPS4X",
            ..PLAY
        };
        assert!(param_sfo(&bad_id).is_err());
        let bad_ver = Ps4App {
            version: "1.0",
            ..PLAY
        };
        assert!(param_sfo(&bad_ver).is_err());
        let long = "x".repeat(128);
        let long_title = Ps4App {
            title: &long,
            ..PLAY
        };
        assert!(param_sfo(&long_title).is_err());
    }

    #[test]
    fn title_id_from_content_id() {
        assert_eq!(title_id_of(PLAY.content_id), Some("FAKE99262"));
        assert_eq!(
            title_id_of("UP0000-CUSA00000_00-0000000000000000"),
            Some("CUSA00000")
        );
        assert_eq!(title_id_of("IV0000-fake99262_00-PS5UPLOADPLAYPS4"), None);
        assert_eq!(title_id_of("short"), None);
    }
}
