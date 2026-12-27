//! The health check for PS4 games on the console whose add-on IDs crash the PS5's system software
//! a few minutes after every start (#1382, `ps5upload_pkg::addon_ids`). Read-only: it lists the
//! folder where the PS5 keeps each installed title's `param.sfo` and reads those of PS4 titles.
//! Measured on 13.60 with a PS4 package: the file is below `/system_data/priv/appmeta`, and
//! `/user/appmeta` has only the title's pictures. Others found it in `/user/appmeta`, so both are
//! looked at.
//!
//! What can't be read is never called sound: with a file missing or unreadable the check says how
//! many it could look at.

use ps5upload_core::fs_ops::{self, ListDirOptions};
use ps5upload_core::health::{CheckCategory, CheckStatus, HealthCheck};

/// Where the PS5 keeps an installed title's `param.sfo`.
const APPMETA: [&str; 2] = ["/system_data/priv/appmeta", "/user/appmeta"];
/// A `param.sfo` is a few KiB; the helper answers at most this much in one read.
const MAX_SFO: u64 = 64 * 1024;

/// Whether a title can be a PS4 one: homebrew has IDs of its own, and only the PS5's own games and
/// the system's apps can be told by theirs.
fn may_be_ps4(name: &str) -> bool {
    let b = name.as_bytes();
    b.len() == 9
        && b[..4].iter().all(u8::is_ascii_uppercase)
        && b[4..].iter().all(u8::is_ascii_digit)
        && !name.starts_with("PPSA")
        && !name.starts_with("NPXS")
}

/// What was read of a title: nothing at all is a gap only for a store game's ID. Homebrew without
/// a `param.sfo` is a PS5 app, and not looked at.
fn counts(name: &str, sfo: Option<&Vec<u8>>) -> bool {
    sfo.is_some() || name.starts_with("CUSA")
}

/// The verdict on the installed PS4 titles: each one's ID, and its `param.sfo` when it could be
/// read. `None` without any: then there is nothing to say.
pub(crate) fn verdict(titles: &[(String, Option<Vec<u8>>)]) -> Option<HealthCheck> {
    if titles.is_empty() {
        return None;
    }
    let bad: Vec<&str> = titles
        .iter()
        .filter(|(_, sfo)| {
            sfo.as_deref()
                .is_some_and(|b| !ps5upload_pkg::addon_ids::short_ones(b).is_empty())
        })
        .map(|(id, _)| id.as_str())
        .collect();
    let read = titles.iter().filter(|(_, sfo)| sfo.is_some()).count();
    let check = |status, detail: String| {
        HealthCheck::new(
            "ps4_addon_ids",
            "Installed PS4 games",
            CheckCategory::Storage,
            status,
            detail,
        )
    };
    let (n, all) = (read.to_string(), titles.len().to_string());
    Some(if !bad.is_empty() {
        let games = bad.join(", ");
        check(
            CheckStatus::Fail,
            format!("These PS4 games have damaged add-on IDs: {games}."),
        )
        .said("addon_ids_bad", &[("games", games.clone())])
        .with_remedy(
            "They can make the PS5 crash about 3 minutes after every start, whichever game runs. \
             Delete them on the PS5 and install another copy.",
        )
        .remedy_said("addon_ids_delete")
    } else if read < titles.len() {
        check(
            CheckStatus::Skip,
            format!("Only {n} of {all} PS4 games could be looked at; none of those is damaged."),
        )
        .said("addon_ids_some", &[("n", n.clone()), ("all", all.clone())])
    } else {
        check(
            CheckStatus::Pass,
            format!("PS4 games looked at: {n}. None has damaged add-on IDs."),
        )
        .said("addon_ids_ok", &[("n", n.clone())])
    })
}

/// Looks at every installed PS4 title. `None` when there is none, or no folder can be listed.
pub(crate) fn look(addr: &str) -> Option<HealthCheck> {
    let mut titles = std::collections::BTreeMap::<String, Option<Vec<u8>>>::new();
    for dir in APPMETA {
        let all = crate::disk_usage::list_all(|offset| {
            let l = fs_ops::list_dir(addr, dir, ListDirOptions { offset, limit: 256 })?;
            Ok((l.entries, l.truncated))
        });
        for e in all.unwrap_or_default() {
            if e.kind != "dir" || !may_be_ps4(&e.name) {
                continue;
            }
            let known = titles.entry(e.name.clone()).or_default();
            if known.is_none() {
                let path = format!("{dir}/{}/param.sfo", e.name);
                // The system's folder is only open to reads that say they mean it.
                let sfo = fs_ops::fs_read_with_timeout(addr, &path, 0, MAX_SFO, None, true);
                // An answer that is no param.sfo is as good as none.
                *known = sfo.ok().filter(|b| b.starts_with(b"\0PSF"));
            }
        }
    }
    titles.retain(|name, sfo| counts(name, sfo.as_ref()));
    verdict(&titles.into_iter().collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inspect::test_fixtures::sfo;

    fn game(id: &str, addon: &str) -> (String, Option<Vec<u8>>) {
        let s = sfo(&[("CATEGORY", "gd"), ("SERVICE_ID_ADDCONT_ADD_1", addon)]);
        (id.into(), Some(s))
    }

    #[test]
    fn a_damaged_installed_game_is_named_and_a_sound_one_is_not() {
        let good = game("CUSA00001", "EP0002-CUSA14876_00");
        let empty = game("CUSA00002", "");
        let bad = game("CUSA03041", "\r\n  ");
        let c = verdict(&[good.clone(), bad, empty.clone()]).unwrap();
        assert_eq!(c.status, CheckStatus::Fail);
        assert_eq!(c.values["games"], "CUSA03041");
        assert!(!c.remedy.is_empty());
        let c = verdict(&[good, empty]).unwrap();
        assert_eq!((c.status, c.values["n"].as_str()), (CheckStatus::Pass, "2"));
    }

    #[test]
    fn what_could_not_be_read_is_not_called_sound() {
        let c = verdict(&[game("CUSA00002", ""), ("CUSA00003".into(), None)]).unwrap();
        assert_eq!(c.status, CheckStatus::Skip);
        assert!(c.detail.contains("1 of 2"), "{}", c.detail);
        // A damaged one is named all the same.
        let c = verdict(&[game("CUSA03041", " "), ("CUSA00003".into(), None)]).unwrap();
        assert_eq!(c.status, CheckStatus::Fail);
        assert!(verdict(&[]).is_none());
    }

    #[test]
    fn homebrew_counts_when_it_has_a_param_sfo() {
        for yes in ["CUSA03041", "FAKE99262", "ITEM00001"] {
            assert!(may_be_ps4(yes), "{yes}");
        }
        for no in [
            "PPSA01547",
            "NPXS40140",
            "CUSA0304",
            "CUSA0304X",
            "addcont",
            "external",
        ] {
            assert!(!may_be_ps4(no), "{no}");
        }
        assert!(counts("FAKE99262", Some(&vec![0])));
        assert!(!counts("FAKE99261", None), "a PS5 app");
        assert!(counts("CUSA03041", None), "a game that could not be read");
    }

    /// The whole look, on a console that keeps the file where a PS5 on 13.60 does and answers a
    /// plain read there with a refusal, as the helper does.
    #[test]
    fn the_file_is_found_in_the_systems_folder() {
        struct Ps5;
        impl ps5upload_core::mgmt::MgmtTransport for Ps5 {
            fn call(
                &self,
                _: &str,
                _: ps5upload_core::mgmt::Method,
                label: &str,
                body: &[u8],
                _: std::time::Duration,
            ) -> anyhow::Result<Option<Vec<u8>>> {
                let q = String::from_utf8_lossy(body).into_owned();
                let system = q.contains("/system_data/priv/appmeta");
                if label.starts_with("FS_LIST_DIR") {
                    let names: &[&str] = if system {
                        &["CUSA03041", "FAKE99261", "PPSA01547"]
                    } else {
                        &["CUSA03041", "external"]
                    };
                    let e: Vec<_> = names
                        .iter()
                        .map(|n| serde_json::json!({"name": n, "kind": "dir", "size": 0}))
                        .collect();
                    let l = serde_json::json!({"path": "", "entries": e, "truncated": false});
                    return Ok(Some(serde_json::to_vec(&l)?));
                }
                let open = q.contains("\"unsafe_read\":true") || q.contains("\"unsafe\":true");
                if system && open && q.contains("CUSA03041/param.sfo") {
                    return Ok(game("CUSA03041", "\r\n  ").1);
                }
                anyhow::bail!("payload rejected {label}: fs_read_path_not_allowed")
            }
        }
        let _g = ps5upload_core::mgmt::scoped_transport(std::sync::Arc::new(Ps5));
        let c = look("10.0.0.9:9120").expect("a PS4 game");
        assert_eq!(
            (c.status, c.values["games"].as_str()),
            (CheckStatus::Fail, "CUSA03041")
        );
    }
}
