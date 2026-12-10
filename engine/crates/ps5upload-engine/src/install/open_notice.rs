//! "Installed — Open": when a PS5 game or its update finishes installing, a notice on the console's
//! screen whose Open button starts the game (the helper's `app.link`, payload/src/launch_link.c). The
//! helper shows a plain notice when the console refuses the button; an older helper shows nothing.
//! Only a verified install of a PS5 game or update: a PS4 title, an add-on, a failed, unverified or
//! cancelled install gets none. NOT TESTED ON A PS5 YET.

use super::status::{InstallStatus, Phase, Verdict};

/// The notice for `st`: (title id, text), or `None` when it gets none.
pub(crate) fn notice_for(st: &InstallStatus) -> Option<(String, String)> {
    if st.phase != Phase::Done || st.verdict != Some(Verdict::Installed) {
        return None;
    }
    let tid = st.title_id.as_deref()?;
    if !ps5upload_core::app_lifecycle::link_title_id_ok(tid) {
        return None;
    }
    let text = match st.package_type.as_deref()? {
        "PS5GD" => format!("Installed: {tid}"),
        "PS5DP" => format!("Update installed: {tid}"),
        _ => return None,
    };
    Some((tid.to_string(), text))
}

/// Sends `st`'s notice, if it has one, on its own thread (the install's end never waits on it).
pub(crate) fn install_ended(st: &InstallStatus) {
    let Some((tid, text)) = notice_for(st) else {
        return;
    };
    if cfg!(test) {
        return;
    }
    let addr = crate::pkg_install::normalize_mgmt_addr(&st.ps5_addr);
    let _ = std::thread::Builder::new()
        .name("install-open-notice".into())
        .spawn(move || {
            use ps5upload_core::app_lifecycle::{app_link_notice, LinkTarget};
            match app_link_notice(&addr, &tid, LinkTarget::Play, &text, Some("Open")) {
                Ok(Some(button)) => crate::log_at!(
                    Info,
                    "install",
                    "open notice for {tid} on {addr}: {}",
                    if button {
                        "with its Open button"
                    } else {
                        "plain"
                    }
                ),
                Ok(None) => {}
                Err(e) => crate::log_at!(Warn, "install", "open notice for {tid} on {addr}: {e:#}"),
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn done(tid: &str, ptype: &str) -> InstallStatus {
        let mut st = InstallStatus::new("j", "192.0.2.1", "UP0000-PPSA01234_00-X");
        st.phase = Phase::Done;
        st.verdict = Some(Verdict::Installed);
        st.title_id = Some(tid.into());
        st.package_type = Some(ptype.into());
        st
    }

    #[test]
    fn a_verified_ps5_game_or_update_gets_the_notice() {
        assert_eq!(
            notice_for(&done("PPSA01234", "PS5GD")),
            Some(("PPSA01234".into(), "Installed: PPSA01234".into()))
        );
        assert_eq!(
            notice_for(&done("PPSA01234", "PS5DP")).unwrap().1,
            "Update installed: PPSA01234"
        );
    }

    #[test]
    fn nothing_else_does() {
        // PS4 titles (their Open would start a PS4 package) and add-ons.
        assert_eq!(notice_for(&done("CUSA00900", "PS4GD")), None);
        assert_eq!(notice_for(&done("PPSA01234", "PS5AC")), None);
        // A bad title id, or none.
        assert_eq!(notice_for(&done("PPSA0123&", "PS5GD")), None);
        let mut st = done("PPSA01234", "PS5GD");
        st.title_id = None;
        assert_eq!(notice_for(&st), None);
        // Not known as installed.
        for v in [Verdict::Unverified, Verdict::MayNotLaunch, Verdict::Failed] {
            let mut st = done("PPSA01234", "PS5GD");
            st.verdict = Some(v);
            assert_eq!(notice_for(&st), None, "{v:?}");
        }
        let mut st = done("PPSA01234", "PS5GD");
        st.phase = Phase::Failed;
        assert_eq!(notice_for(&st), None);
        let mut st = done("PPSA01234", "PS5GD");
        st.package_type = None;
        assert_eq!(notice_for(&st), None);
    }
}
