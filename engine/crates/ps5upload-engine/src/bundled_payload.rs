//! The PS5 ELF images this engine can hand to the console's loader.
//!
//! The desktop client embeds `ps5upload.elf` and `ps5upload-installer.elf`
//! and streams them to :9021 itself. A browser talking to a self-hosted
//! engine can do neither — no raw socket, no copy of the bytes — so before
//! this module the web UI could not bring up the installer daemon, and the
//! install cascade's DPI fallback was dead. That fallback is the only path
//! that lands a game *patch*, which is why base games installed from the
//! web UI and updates did not (the web UI half of #152).
//!
//! Two sources, in this order:
//!
//!   1. `PS5UPLOAD_PAYLOAD_DIR` — a directory of ELF images. An operator
//!      setting this has made an explicit choice (a locally built payload,
//!      a pinned older one), so it wins over whatever was compiled in.
//!   2. The build-time embed (`build.rs`), present in release builds and
//!      the published Docker images.
//!
//! Neither is guaranteed: `make payload` needs the PS5 payload SDK, so a
//! plain `cargo build` produces an engine with no images. That is not an
//! error — callers surface it as an unavailable capability with an
//! actionable message, exactly as the desktop client does when its own
//! optional DPI embed is missing.

use std::borrow::Cow;
use std::path::PathBuf;

#[cfg(have_bundled_payload)]
const EMBEDDED_PAYLOAD: Option<&[u8]> =
    Some(include_bytes!(env!("PS5UPLOAD_BUNDLED_PAYLOAD_ELF")) as &[u8]);
#[cfg(not(have_bundled_payload))]
const EMBEDDED_PAYLOAD: Option<&[u8]> = None;

#[cfg(have_bundled_installer)]
const EMBEDDED_INSTALLER: Option<&[u8]> =
    Some(include_bytes!(env!("PS5UPLOAD_BUNDLED_INSTALLER_ELF")) as &[u8]);
#[cfg(not(have_bundled_installer))]
const EMBEDDED_INSTALLER: Option<&[u8]> = None;

#[cfg(have_bundled_elfldr)]
const EMBEDDED_ELFLDR: Option<&[u8]> =
    Some(include_bytes!(env!("PS5UPLOAD_BUNDLED_ELFLDR_ELF")) as &[u8]);
#[cfg(not(have_bundled_elfldr))]
const EMBEDDED_ELFLDR: Option<&[u8]> = None;

/// Which ELF image a caller wants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Image {
    /// The ps5upload helper itself — what "restore the payload" re-sends
    /// after the installer daemon has displaced it on a single-payload loader.
    Payload,
    /// The PS5Upload installer daemon (`payload/installer/`).
    Installer,
    /// The patched elfldr (`third_party/elfldr/`), sent to replace a console's
    /// stock one so its loader port cannot get stuck.
    Elfldr,
}

impl Image {
    /// File name to look for under `PS5UPLOAD_PAYLOAD_DIR`. Deliberately
    /// the same basename `make payload` produces, so an operator can point
    /// the variable straight at a build tree's `payload/` directory (the
    /// installer image is looked up by basename in that directory too, not
    /// under its `installer/` subdirectory — see `dir_candidates`).
    fn file_name(self) -> &'static str {
        match self {
            Image::Payload => "ps5upload.elf",
            Image::Installer => "ps5upload-installer.elf",
            Image::Elfldr => "elfldr-ps5.elf",
        }
    }

    fn embedded(self) -> Option<&'static [u8]> {
        match self {
            Image::Payload => EMBEDDED_PAYLOAD,
            Image::Installer => EMBEDDED_INSTALLER,
            Image::Elfldr => EMBEDDED_ELFLDR,
        }
    }

    /// Human name used in the "we don't have this image" error, which is
    /// shown to the person trying to install something.
    fn label(self) -> &'static str {
        match self {
            Image::Payload => "ps5upload payload",
            Image::Installer => "PS5Upload installer",
            Image::Elfldr => "patched elfldr",
        }
    }
}

/// Paths to try inside the override directory. `make payload` writes the
/// installer image to `payload/installer/`, so accept both that layout and a
/// flat directory of ELFs.
fn dir_candidates(dir: &str, image: Image) -> Vec<PathBuf> {
    let root = PathBuf::from(dir);
    let mut out = vec![root.join(image.file_name())];
    if image == Image::Installer {
        out.push(root.join("installer").join(image.file_name()));
    }
    out
}

/// The operator's override directory, if set and non-empty.
fn override_dir() -> Option<String> {
    std::env::var("PS5UPLOAD_PAYLOAD_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
}

/// Resolve the bytes for `image`, or an actionable message saying why we
/// have none. Reads are done per call rather than cached: an override
/// directory exists so someone can swap the file, and these calls happen
/// once per install, not per frame.
pub fn image_bytes(image: Image) -> Result<Cow<'static, [u8]>, String> {
    if let Some(dir) = override_dir() {
        let candidates = dir_candidates(&dir, image);
        for path in &candidates {
            match std::fs::read(path) {
                Ok(bytes) if !bytes.is_empty() => return Ok(Cow::Owned(bytes)),
                Ok(_) => return Err(format!("{} at {} is empty", image.label(), path.display())),
                Err(_) => continue,
            }
        }
        // An explicitly configured directory that doesn't hold the image is
        // a misconfiguration worth naming, not a silent fall-through to a
        // build-time embed the operator was trying to override.
        return Err(format!(
            "PS5UPLOAD_PAYLOAD_DIR is set to {dir} but has no {} ({})",
            image.file_name(),
            image.label()
        ));
    }
    match image.embedded() {
        Some(bytes) if !bytes.is_empty() => Ok(Cow::Borrowed(bytes)),
        _ => Err(missing_image_message(image)),
    }
}

/// The version the helper this engine would send says it is (its version marker), `None` when it
/// has no helper or the helper carries no marker (one built before 12.6.15, or a test stand-in).
/// The built-in one is read once.
pub fn helper_version() -> Option<String> {
    use std::sync::OnceLock;
    static EMBEDDED: OnceLock<Option<String>> = OnceLock::new();
    if override_dir().is_some() {
        let bytes = image_bytes(Image::Payload).ok()?;
        return ps5upload_core::payload_lifecycle::helper_image_version(&bytes);
    }
    EMBEDDED
        .get_or_init(|| {
            EMBEDDED_PAYLOAD.and_then(ps5upload_core::payload_lifecycle::helper_image_version)
        })
        .clone()
}

/// How the helper this engine sends stands against the engine's own version (they ship
/// together): `Some(true)` the same, `Some(false)` another version (a stale build: nothing is sent
/// unasked then), `None` not known (no helper, or one without a version marker).
pub fn helper_matches_app() -> Option<bool> {
    helper_version().map(|v| v == env!("CARGO_PKG_VERSION"))
}

/// What to tell someone whose engine has no copy of `image`. Kept separate
/// from the lookup so it can be asserted on regardless of whether the build
/// running the tests happens to have the image embedded.
fn missing_image_message(image: Image) -> String {
    format!(
        "this engine build has no {} bundled — install the released engine \
         (or the ps5upload-engine Docker image), or point PS5UPLOAD_PAYLOAD_DIR \
         at a directory containing {}",
        image.label(),
        image.file_name()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_build_carries_the_patched_elfldr() {
        // Checked in under third_party/, so no SDK is needed to have it.
        let bytes = Image::Elfldr.embedded().expect("elfldr embedded");
        assert_eq!(&bytes[..4], b"\x7fELF");
        assert_eq!(Image::Elfldr.file_name(), "elfldr-ps5.elf");
    }

    /// Only the real helper replaces the running one: the loader and the installer daemon are
    /// never taken for it, under our names or any other.
    #[test]
    fn only_the_real_helper_counts_as_the_helper() {
        use ps5upload_core::payload_lifecycle::{image_is_helper, is_ps5upload_payload};
        let elfldr = Image::Elfldr.embedded().expect("elfldr embedded");
        assert!(!image_is_helper("upload", &elfldr));
        assert!(!is_ps5upload_payload("/x/ps5upload-elfldr.elf", &elfldr));
        if let Some(installer) = EMBEDDED_INSTALLER {
            assert!(!image_is_helper("upload", installer));
            assert!(!is_ps5upload_payload("/x/daemon.elf", installer));
        }
        // The built helper (embedded when `make payload` ran first), under any name.
        if let Some(helper) = EMBEDDED_PAYLOAD {
            assert!(image_is_helper("upload", helper));
            assert!(is_ps5upload_payload("/x/renamed.elf", helper));
            assert!(is_ps5upload_payload("/x/ps5upload.elf", helper));
        }
    }

    #[test]
    fn installer_is_found_in_a_flat_dir_or_a_make_payload_tree() {
        let flat = dir_candidates("/opt/elf", Image::Installer);
        assert_eq!(flat[0], PathBuf::from("/opt/elf/ps5upload-installer.elf"));
        // `make payload` writes it one level down; pointing the variable at
        // a build tree must work without the operator reshuffling files.
        assert_eq!(
            flat[1],
            PathBuf::from("/opt/elf/installer/ps5upload-installer.elf")
        );
    }

    #[test]
    fn the_payload_image_is_only_looked_for_at_the_top_level() {
        let c = dir_candidates("/opt/elf", Image::Payload);
        assert_eq!(c, vec![PathBuf::from("/opt/elf/ps5upload.elf")]);
    }

    /// The message a user sees when the engine has no image must say what
    /// to do about it. A bare "not found" sent people to the wrong place in
    /// every previous install-path report on this cascade — and this one is
    /// reached by anyone who built the engine from source without the PS5
    /// payload SDK, which is a normal thing to have done.
    #[test]
    fn missing_image_error_names_the_remedy() {
        let msg = missing_image_message(Image::Installer);
        assert!(msg.contains("PS5Upload installer"), "unhelpful: {msg}");
        assert!(msg.contains("Docker image"), "unhelpful: {msg}");
        assert!(msg.contains("PS5UPLOAD_PAYLOAD_DIR"), "unhelpful: {msg}");
        assert!(msg.contains("ps5upload-installer.elf"), "unhelpful: {msg}");

        let msg = missing_image_message(Image::Payload);
        assert!(msg.contains("ps5upload.elf"), "unhelpful: {msg}");
    }
}
