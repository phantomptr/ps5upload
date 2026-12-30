//! Downloading a catalogue payload from its project's releases, when the user asks for it: the
//! newest release, or any other one the project lists (pre-releases included).
//!
//! The file goes through the same checks as a payload source's (`user_sources.rs`
//! `fetch_release_file`): https only, from the project's host, no larger than a payload may be, the
//! size the release gives, the release's checksum file when it has one, and an `.elf` must be one.
//! It is kept under one name per payload (the name Payload Manager files it under), so a newer
//! release replaces the older. The copy it replaces is kept for a rollback.

use serde::Serialize;

use super::cache::cached_elf_name;
use super::releases::GithubRelease;
use super::releases::ReleaseFile;
use super::updates::{keep_asset_name, read_asset_name, update_lock};
use super::user_sources::{
    names_match, now_secs, remove_other_payload_files, FetchedFile, SourceError,
};
use super::{
    atomic_write, replace_file, AppliedUpdate, Library, LocalInventoryEntry, ResolvedEntry,
};

/// What a download says when the file is not the one the release list describes.
const STALE_LIST: [&str; 4] = [
    "download_cut_short",
    "checksum_mismatch",
    "fetch_failed",
    "asset_too_large",
];

/// The file to take when none was named: the one the copy here came from (`had`), by its name or the
/// same name with another version, else the catalogue's own pick (the first). An update of the
/// firmware 14 build of a payload must not bring the build for another firmware.
fn usual_file<'a>(files: &'a [ReleaseFile], had: &str) -> Option<&'a ReleaseFile> {
    let same = files.iter().find(|f| f.name.eq_ignore_ascii_case(had));
    let mut alike = files.iter().filter(|f| names_match(had, &f.name));
    // Two that match (`x-13xx.elf`, `x-14xx.elf`) say nothing about which one it was.
    let only = alike.next().filter(|_| alike.next().is_none());
    same.or(only).or_else(|| files.first())
}

/// A finished download.
#[derive(Debug, Clone, Serialize)]
pub struct DownloadedPayload {
    #[serde(flatten)]
    pub local: LocalInventoryEntry,
    pub sha256: String,
    /// "matched" against the release's checksum file, or "none" when it has none for it.
    pub checksum: String,
    /// The version it replaced on this computer; empty for a first download.
    pub replaced: String,
}

impl Library {
    /// Download payload `id`. `tag`: that release (absent: the newest stable one, or the newest of
    /// a project with none). `file`: that file of the release (absent: the one the
    /// copy here came from, else the one the catalogue picks). The copy here stays as it is if anything fails.
    pub fn download_payload(
        &self,
        id: &str,
        tag: Option<&str>,
        file: Option<&str>,
    ) -> Result<DownloadedPayload, SourceError> {
        let entry = self.resolve_entry(id)?;
        if entry.is_custom || entry.list_payload.is_some() {
            return Err(SourceError::new(
                "not_in_catalogue",
                "Only a payload of the catalogue is downloaded here.",
            ));
        }
        crate::internet::ask_again();
        match self.download_from(&entry, tag, file, false) {
            // The release list is kept an hour, and a project can replace a release's file under
            // the same tag: ask for the list again, once.
            Err(e) if STALE_LIST.contains(&e.code.as_str()) => {
                self.download_from(&entry, tag, file, true)
            }
            done => done,
        }
    }

    fn download_from(
        &self,
        entry: &ResolvedEntry,
        tag: Option<&str>,
        file: Option<&str>,
        fresh: bool,
    ) -> Result<DownloadedPayload, SourceError> {
        let id = entry.id.as_str();
        let release = self.release_to_download(id, tag, fresh)?;
        let files = super::releases::payload_files(&release, &entry.asset_name_hint);
        let wanted = match file {
            Some(f) => files.iter().find(|x| x.name == f),
            None => usual_file(&files, &read_asset_name(&self.dir.join(&entry.id))),
        };
        let asset = wanted
            .and_then(|w| release.assets.iter().find(|a| a.name == w.name))
            .ok_or_else(|| {
                SourceError::new(
                    "no_matching_file",
                    format!(
                        "{} has no payload file{} to download.",
                        release.tag_name,
                        file.map(|f| format!(" named {f}")).unwrap_or_default()
                    ),
                )
            })?;

        let dir = self.dir.join(&entry.id);
        let host = if entry.repo_host == "github.com" {
            "GitHub"
        } else {
            entry.repo_host.as_str()
        };
        let FetchedFile {
            part,
            written,
            sha256,
            checksum,
        } = self.fetch_release_file(entry, host, &dir, &release, asset)?;
        // One at a time: an update, a rollback and a download all replace the same files. Taken
        // only now: a slow download must not hold up a rollback.
        let _g = update_lock();

        let ext = if asset.name.to_ascii_lowercase().ends_with(".bin") {
            "bin"
        } else {
            "elf"
        };
        let stem = cached_elf_name(
            &entry.id,
            &entry.asset_name_hint,
            &asset.browser_download_url,
        );
        let name = format!("{}.{ext}", stem.trim_end_matches(".elf"));
        let before = self.local_entry(id);
        let same_file = before.as_ref().is_some_and(|b| {
            std::fs::read(&b.path)
                .ok()
                .is_some_and(|had| std::fs::read(&part.0).is_ok_and(|new| new == had))
        });
        let staged = match &before {
            Some(_) => Some(self.stage_current(id)?),
            None => None,
        };
        let path = dir.join(&name);
        replace_file(&part.0, &path).map_err(|e| {
            SourceError::new("io_failed", format!("rename into {}: {e}", path.display()))
        })?;
        remove_other_payload_files(&dir, &name);
        atomic_write(&dir.join("VERSION"), release.tag_name.as_bytes())
            .map_err(|e| SourceError::new("io_failed", format!("write VERSION: {e}")))?;
        keep_asset_name(&dir, &asset.name);
        let replaced = before.map(|b| b.version).unwrap_or_default();
        if let Some(staged) = staged {
            // The new file is in place: what follows can't make this a failed download.
            let warn = |what: &str, e: super::LibraryError| {
                crate::log::log(&format!("[payloads] {id}: {what}: {}", e.message));
            };
            // Downloading the very file it has again keeps the older copy already kept.
            if replaced != release.tag_name || !same_file {
                if let Err(e) = self.promote_previous(id, staged) {
                    warn("the copy it replaced could not be kept", e);
                }
            }
            if replaced != release.tag_name {
                let noted = self.note_applied(AppliedUpdate {
                    payload_id: id.to_string(),
                    display_name: self
                        .catalog()
                        .into_iter()
                        .find(|p| p.id == id)
                        .map(|p| p.display_name)
                        .unwrap_or_default(),
                    from: replaced.clone(),
                    to: release.tag_name.clone(),
                    at: now_secs() as i64,
                    rollback: false,
                });
                if let Err(e) = noted {
                    warn("the update could not be noted", e);
                }
            }
        }
        crate::log::log(&format!(
            "[payloads] {id}: downloaded {} {} ({written} bytes, sha256 {sha256}, checksum {checksum})",
            asset.name, release.tag_name
        ));
        let local = self.local_entry(id).ok_or_else(|| {
            SourceError::new("io_failed", "the downloaded file could not be read back")
        })?;
        Ok(DownloadedPayload {
            local,
            sha256,
            checksum: checksum.to_string(),
            replaced,
        })
    }

    /// Deletes payload `id`'s copies on this computer (the one in use and the one kept for a
    /// rollback). True when there was one.
    pub fn remove_local_payload(&self, id: &str) -> Result<bool, SourceError> {
        let entry = self.resolve_entry(id)?;
        let _g = update_lock();
        if self.local_entry(id).is_none() {
            return Ok(false);
        }
        let dir = self.dir.join(&entry.id);
        remove_other_payload_files(&dir, "");
        let _ = std::fs::remove_dir_all(dir.join(super::PREVIOUS_DIR));
        let _ = std::fs::remove_file(dir.join("VERSION"));
        keep_asset_name(&dir, "");
        Ok(true)
    }

    fn release_to_download(
        &self,
        id: &str,
        tag: Option<&str>,
        fresh: bool,
    ) -> Result<GithubRelease, SourceError> {
        let found = match tag {
            None => self.newest_release(id, fresh)?,
            Some(t) => self
                .release_list(id, fresh)?
                .into_iter()
                .find(|r| r.tag_name == t)
                .ok_or_else(|| {
                    SourceError::new("no_such_release", format!("there is no release {t}"))
                })?,
        };
        if found.draft {
            return Err(SourceError::new(
                "no_such_release",
                "that release is not published",
            ));
        }
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::library;
    use super::{usual_file, ReleaseFile};

    const ID: &str = "nanodns";
    const API: &str = "https://api.github.com/repos/drakmor/nanoDNS";
    const FILES: &str = "https://github.com/drakmor/nanoDNS/releases/download";

    fn release(tag: &str, pre: bool, files: &[(&str, usize)]) -> String {
        let assets: Vec<String> = files
            .iter()
            .map(|(n, size)| {
                format!(
                    r#"{{"name":"{n}","browser_download_url":"{FILES}/{tag}/{n}","size":{size}}}"#
                )
            })
            .collect();
        format!(
            r#"{{"tag_name":"{tag}","prerelease":{pre},"assets":[{}]}}"#,
            assets.join(",")
        )
    }

    fn elf(n: u8) -> Vec<u8> {
        let mut v = b"\x7FELF".to_vec();
        v.extend([n; 60]);
        v
    }

    #[test]
    fn the_newest_release_then_a_chosen_pre_release_and_back() {
        let (_dir, http, lib) = library("dl-catalog");
        let both: &[(&str, usize)] = &[("nanodns-ps4.elf", 64), ("nanodns.elf", 64)];
        http.ok(
            &format!("{API}/releases/latest"),
            release("0.4", false, both).as_bytes(),
        );
        http.ok(
            &format!("{API}/releases?per_page=30"),
            format!(
                "[{},{}]",
                release("0.5-test1", true, both),
                release("0.4", false, both)
            )
            .as_bytes(),
        );
        // As GitHub serves them: from its file host, by a redirect.
        let cdn = "https://release-assets.githubusercontent.com/x/nanodns.elf?sig=s";
        http.redirect(&format!("{FILES}/0.4/nanodns.elf"), cdn);
        http.ok(cdn, &elf(4));
        http.ok(&format!("{FILES}/0.5-test1/nanodns.elf"), &elf(5));

        let d = lib.download_payload(ID, None, None).unwrap();
        assert_eq!(
            (d.local.version.as_str(), d.local.file_name.as_str()),
            ("0.4", "nanodns.elf")
        );
        assert_eq!((d.replaced.as_str(), d.checksum.as_str()), ("", "none"));

        // Versions offer the pre-release, and never the PS4 build.
        let list = lib.releases(ID, false).unwrap();
        assert!(list[0].prerelease);
        assert_eq!(list[0].files.len(), 1);
        assert_eq!(list[0].files[0].name, "nanodns.elf");

        let d = lib.download_payload(ID, Some("0.5-test1"), None).unwrap();
        assert_eq!(
            (d.local.version.as_str(), d.replaced.as_str()),
            ("0.5-test1", "0.4")
        );
        assert_eq!(std::fs::read(&d.local.path).unwrap(), elf(5));
        assert_eq!(lib.previous_version(ID).as_deref(), Some("0.4"));

        lib.rollback_payload(ID).unwrap();
        let back = lib.local_entry(ID).unwrap();
        assert_eq!(
            (back.version.as_str(), std::fs::read(&back.path).unwrap()),
            ("0.4", elf(4))
        );

        assert!(lib.remove_local_payload(ID).unwrap());
        assert!(lib.local_entry(ID).is_none() && lib.previous_version(ID).is_none());
        assert!(!lib.remove_local_payload(ID).unwrap());
    }

    #[test]
    fn a_file_comes_from_githubs_other_address_when_github_com_is_silent() {
        let (_dir, http, lib) = library("dl-other-address");
        let list = |id: &str| {
            format!(
                r#"{{"tag_name":"0.4","assets":[{{"name":"nanodns.elf"{id},"browser_download_url":"{FILES}/0.4/nanodns.elf","size":64}}]}}"#
            )
        };
        let usual = format!("{FILES}/0.4/nanodns.elf");
        http.unreachable(&usual);
        let cdn = "https://release-assets.githubusercontent.com/x/nanodns.elf?sig=s";
        http.redirect(&format!("{API}/releases/assets/77"), cdn);
        http.ok(cdn, &elf(4));
        // A list from before the number was kept: the usual address's own reason.
        http.ok(&format!("{API}/releases/latest"), list("").as_bytes());
        let e = lib.download_payload(ID, None, None).unwrap_err();
        assert!(e.message.contains("github.com/drakmor"), "{}", e.message);

        let (_dir, http, lib) = library("dl-other-address-2");
        http.unreachable(&usual);
        http.redirect(&format!("{API}/releases/assets/77"), cdn);
        http.ok(cdn, &elf(4));
        http.ok(
            &format!("{API}/releases/latest"),
            list(r#","id":77"#).as_bytes(),
        );
        let d = lib.download_payload(ID, None, None).unwrap();
        assert_eq!(d.local.version, "0.4");
        assert_eq!(std::fs::read(&d.local.path).unwrap(), elf(4));
    }

    #[test]
    fn a_bad_download_leaves_the_copy_here() {
        let (_dir, http, lib) = library("dl-catalog-bad");
        http.ok(
            &format!("{API}/releases?per_page=30"),
            format!(
                "[{},{}]",
                release("0.5", false, &[("nanodns.elf", 64)]),
                release("0.4", false, &[("nanodns.elf", 64)])
            )
            .as_bytes(),
        );
        http.ok(&format!("{FILES}/0.4/nanodns.elf"), &elf(4));
        // An error page under the payload's name, of the size the release gives.
        http.ok(&format!("{FILES}/0.5/nanodns.elf"), &[b'<'; 64]);
        // Anywhere else is refused, without its address (it can carry a token).
        http.ok(
            &format!("{API}/releases/latest"),
            release("0.6", false, &[("nanodns.elf", 64)]).as_bytes(),
        );
        http.redirect(
            &format!("{FILES}/0.6/nanodns.elf"),
            "https://elsewhere.example/nanodns.elf?token=secret",
        );
        let e = lib.download_payload(ID, None, None).unwrap_err();
        assert_eq!(e.code, "redirect_refused");
        assert!(!e.message.contains("secret"), "{}", e.message);
        lib.download_payload(ID, Some("0.4"), None).unwrap();

        let e = lib.download_payload(ID, Some("0.5"), None).unwrap_err();
        assert_eq!(e.code, "asset_not_payload");
        for (tag, file, code) in [
            (Some("0.9"), None, "no_such_release"),
            (Some("0.4"), Some("nanodns-ps4.elf"), "no_matching_file"),
            (Some("0.4"), Some("../nanodns.elf"), "no_matching_file"),
        ] {
            assert_eq!(lib.download_payload(ID, tag, file).unwrap_err().code, code);
        }
        assert_eq!(
            lib.download_payload("nope", None, None).unwrap_err().code,
            "unknown_payload"
        );
        let here = lib.local_entry(ID).unwrap();
        assert_eq!(
            (here.version.as_str(), std::fs::read(&here.path).unwrap()),
            ("0.4", elf(4))
        );
    }

    const ETA: &str = "etahen";
    const ETA_API: &str = "https://api.github.com/repos/etaHEN/etaHEN";

    #[test]
    fn a_bin_rolls_back_and_the_other_file_of_a_release_is_no_rebuild() {
        let (_dir, http, lib) = library("dl-bin");
        let rel = |tag: &str| {
            format!(
                r#"{{"tag_name":"{tag}","prerelease":false,"assets":[{{"name":"etaHEN-{tag}.bin","browser_download_url":"https://github.com/etaHEN/etaHEN/releases/download/{tag}/e.bin","size":4}}]}}"#
            )
        };
        http.ok(
            &format!("{ETA_API}/releases?per_page=30"),
            format!("[{},{}]", rel("2.5B"), rel("2.4B")).as_bytes(),
        );
        for (tag, body) in [("2.5B", b"new!"), ("2.4B", b"old!")] {
            http.ok(
                &format!("https://github.com/etaHEN/etaHEN/releases/download/{tag}/e.bin"),
                body,
            );
        }
        lib.download_payload(ETA, Some("2.5B"), None).unwrap();
        lib.download_payload(ETA, Some("2.4B"), None).unwrap();
        lib.rollback_payload(ETA).unwrap();
        let back = lib.local_entry(ETA).unwrap();
        assert_eq!(
            (back.version.as_str(), std::fs::read(&back.path).unwrap()),
            ("2.5B", b"new!".to_vec())
        );

        // The release's second file, of another size: not a rebuild of the first.
        http.ok(
            &format!("{API}/releases/latest"),
            release(
                "0.4",
                false,
                &[("nanodns.elf", 64), ("nanodns-log.elf", 65)],
            )
            .as_bytes(),
        );
        let mut other = elf(1);
        other.push(1);
        http.ok(&format!("{FILES}/0.4/nanodns-log.elf"), &other);
        lib.download_payload(ID, None, Some("nanodns-log.elf"))
            .unwrap();
        let rows = lib.check_updates(false, &[]).unwrap().rows;
        assert!(!rows
            .iter()
            .any(|r| r.payload_id == ID && r.update_available));
    }

    /// #1379: somebody with a payload's build for their firmware updates without naming a file.
    #[test]
    fn an_update_keeps_to_the_file_the_copy_came_from() {
        let file = |name: &str| ReleaseFile {
            name: name.into(),
            size: 64,
        };
        let pick = |names: &[&str], had: &str| {
            let files: Vec<_> = names.iter().map(|n| file(n)).collect();
            usual_file(&files, had).map(|f| f.name.clone()).unwrap()
        };
        let two = ["kstuff.elf", "kstuff-14xx.elf"];
        assert_eq!(pick(&two, "kstuff-14xx.elf"), "kstuff-14xx.elf");
        assert_eq!(pick(&two, "kstuff.elf"), "kstuff.elf");
        assert_eq!(
            pick(&two, ""),
            "kstuff.elf",
            "a first download: the usual one"
        );
        assert_eq!(pick(&two, "gone.elf"), "kstuff.elf");
        assert_eq!(pick(&["a-v2.elf", "b-v2.elf"], "b-v1.elf"), "b-v2.elf");
        assert_eq!(
            pick(&["k.elf", "k-13xx.elf", "k-15xx.elf"], "k-14xx.elf"),
            "k.elf"
        );

        let (_dir, http, lib) = library("dl-same-file");
        let rel = |tag: &str| release(tag, false, &[("nanodns.elf", 64), ("nanodns-14xx.elf", 64)]);
        http.ok(
            &format!("{API}/releases?per_page=30"),
            format!("[{},{}]", rel("0.5"), rel("0.4")).as_bytes(),
        );
        http.ok(&format!("{API}/releases/latest"), rel("0.5").as_bytes());
        for tag in ["0.4", "0.5"] {
            http.ok(&format!("{FILES}/{tag}/nanodns.elf"), &elf(1));
            http.ok(&format!("{FILES}/{tag}/nanodns-14xx.elf"), &elf(14));
        }
        lib.download_payload(ID, Some("0.4"), Some("nanodns-14xx.elf"))
            .unwrap();
        let d = lib.download_payload(ID, None, None).unwrap();
        assert_eq!(
            (d.local.version.as_str(), d.local.file_name.as_str()),
            ("0.5", "nanodns-14xx.elf")
        );
        assert_eq!(std::fs::read(&d.local.path).unwrap(), elf(14));
        assert_eq!(lib.local_entry(ID).unwrap().file_name, "nanodns-14xx.elf");
    }

    #[test]
    fn a_file_replaced_under_its_tag_is_found_by_asking_again() {
        let (_dir, http, lib) = library("dl-rolling");
        let latest = format!("{API}/releases/latest");
        http.ok(
            &latest,
            release("latest", false, &[("nanodns.elf", 64)]).as_bytes(),
        );
        let file = format!("{FILES}/latest/nanodns.elf");
        http.ok(&file, &elf(1));
        lib.download_payload(ID, None, None).unwrap();
        // The project uploads a new build: the list kept here is now wrong about its size.
        let mut rebuilt = elf(2);
        rebuilt.push(2);
        http.ok(
            &latest,
            release("latest", false, &[("nanodns.elf", 65)]).as_bytes(),
        );
        http.ok(&file, &rebuilt);
        let d = lib.download_payload(ID, None, None).unwrap();
        assert_eq!(std::fs::read(&d.local.path).unwrap(), rebuilt);
        assert_eq!(lib.previous_version(ID).as_deref(), Some("latest"));
    }
}
