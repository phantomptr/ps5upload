//! Save data + screenshot listing over AVA1 management.
//!
//! Both ops walk a known PS5 path tree on the payload side and return
//! per-entry metadata. The actual download/upload of save data uses
//! the existing FS_READ + transfer paths — these RPCs only do the
//! enumeration.

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::mgmt::{self, m};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveEntry {
    pub title_id: String,
    pub user_id: i32,
    pub path: String,
    pub size: i64,
    pub mtime: i64,
    /// "ps5" for native, "ps4" for legacy savedata. Lets the UI
    /// group by platform without re-parsing path strings.
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveList {
    pub saves: Vec<SaveEntry>,
    /// True when the payload's list buffer filled and later saves were not listed.
    #[serde(default)]
    pub truncated: bool,
}

/// List save data folders. Pass `user_id == 0` to list every user's
/// saves; non-zero filters to one user.
pub fn list_saves(addr: &str, user_id: i32) -> Result<SaveList> {
    let body = serde_json::json!({ "user_id": user_id });
    let body = serde_json::to_vec(&body)?;
    let resp = mgmt::call(addr, m::SAVES_LIST, &body)?;
    let parsed: SaveList = serde_json::from_slice(&resp)?;
    Ok(parsed)
}

/// What the helper has open (`save.mount` / `save.unmount`).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OpenSave {
    pub mounted: bool,
    /// The real image under /user/home ("" when nothing is open).
    pub image: String,
    pub mount_point: String,
    pub kind: String,
    #[serde(default)]
    pub was_open: Option<bool>,
    #[serde(default)]
    pub written_back: Option<bool>,
    /// Opened only to be read: closing it writes nothing back (#1186). None: a helper from
    /// before read-only opens, which writes back on close whatever was asked.
    #[serde(default)]
    pub read_only: Option<bool>,
    /// The close deleted a read-only save's copy instead of writing it back.
    #[serde(default)]
    pub discarded: Option<bool>,
}

fn open_save_reply(resp: &[u8]) -> Result<OpenSave> {
    let v: serde_json::Value = serde_json::from_slice(resp)?;
    if v.get("ok").and_then(|b| b.as_bool()) != Some(true) {
        anyhow::bail!(
            "{}",
            v.get("err")
                .and_then(|e| e.as_str())
                .unwrap_or("save_failed")
        );
    }
    Ok(serde_json::from_value(v)?)
}

/// Opens `image` (a save image under /user/home) decrypted at the helper's mount point; an
/// empty `image` only reports what is open.
pub fn save_open(addr: &str, image: &str) -> Result<OpenSave> {
    open_save_reply(&mgmt::call(
        addr,
        m::SAVE_MOUNT,
        &save_open_body(image, false),
    )?)
}

/// [`save_open`] for a save that is only read (#1186): the helper closes it by deleting its
/// copy, so nothing is ever written back over the console's save. An older helper ignores the
/// ask (the reply has no `read_only`) and writes back on close as before.
pub fn save_open_read_only(addr: &str, image: &str) -> Result<OpenSave> {
    open_save_reply(&mgmt::call(
        addr,
        m::SAVE_MOUNT,
        &save_open_body(image, true),
    )?)
}

/// The body of a `save.mount`; `read_only` only sent when asked, so an open to edit is the same
/// request as ever.
fn save_open_body(image: &str, read_only: bool) -> Vec<u8> {
    let mut body = serde_json::json!({ "image": image });
    if read_only {
        body["read_only"] = "1".into();
    }
    serde_json::to_vec(&body).unwrap_or_default()
}

/// Closes the open save and writes its image back.
pub fn save_close(addr: &str) -> Result<OpenSave> {
    open_save_reply(&mgmt::call(addr, m::SAVE_UNMOUNT, b"{}")?)
}

/// Whose save it is (the helper's `save.owner`, #809). `op` is "info" (what the image, the
/// folder's user and that user's save database say; `deep` also opens the save for the
/// param.sfo inside it and its usage) or "set" (makes the save belong to the user whose folder
/// it is in; `account`, 16 hex digits, names another account than that user's own) or "forget"
/// (removes the save's row from that user's save database). The helper's answer as it is; a
/// refusal is an error carrying its text.
pub fn save_owner(
    addr: &str,
    op: &str,
    image: &str,
    deep: bool,
    account: Option<&str>,
) -> Result<serde_json::Value> {
    let mut body = serde_json::json!({
        "op": op,
        "image": image,
        "deep": if deep { "1" } else { "0" },
    });
    if let Some(a) = account {
        body["account"] = a.into();
    }
    let body = serde_json::to_vec(&body)?;
    let v: serde_json::Value = serde_json::from_slice(&mgmt::call(addr, m::SAVE_OWNER, &body)?)?;
    if v.get("ok").and_then(|o| o.as_bool()) != Some(true) {
        anyhow::bail!(
            "{}",
            v.get("err")
                .and_then(|e| e.as_str())
                .unwrap_or("save_owner_failed")
        );
    }
    Ok(v)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScreenshotEntry {
    pub path: String,
    pub size: i64,
    pub mtime: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScreenshotList {
    pub items: Vec<ScreenshotEntry>,
    /// True when the payload's list buffer filled and later files were not listed.
    #[serde(default)]
    pub truncated: bool,
}

pub fn list_screenshots(addr: &str) -> Result<ScreenshotList> {
    let resp = mgmt::call(addr, m::SHOTS_LIST, &[])?;
    let parsed: ScreenshotList = serde_json::from_slice(&resp)?;
    Ok(parsed)
}

/// List gameplay video clips on the console. Same wire/JSON shape as
/// `list_screenshots` (path/size/mtime) so the client reuses the row
/// renderer and the generic transfer-download path — the only difference
/// is the payload walks `/user/av_contents/video` for `.webm`/`.mp4`.
pub fn list_videos(addr: &str) -> Result<ScreenshotList> {
    let resp = mgmt::call(addr, m::VIDEOS_LIST, &[])?;
    let parsed: ScreenshotList = serde_json::from_slice(&resp)?;
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every field here is required, so a payload-side rename is a parse
    /// error rather than a silent zero — which is the behaviour we want
    /// for a list the user chooses files from. These pin the shape.
    #[test]
    fn parses_a_save_list_with_both_platforms() {
        let l: SaveList = serde_json::from_str(
            r#"{"saves":[
                {"title_id":"CUSA00900","user_id":1,"path":"/user/home/1/savedata/CUSA00900",
                 "size":4096,"mtime":1786320000,"kind":"ps4"},
                {"title_id":"PPSA01325","user_id":1,"path":"/user/home/1/savedata/PPSA01325",
                 "size":8192,"mtime":1786320001,"kind":"ps5"}
            ]}"#,
        )
        .unwrap();
        assert_eq!(l.saves.len(), 2);
        assert_eq!(l.saves[0].kind, "ps4");
        assert_eq!(l.saves[1].title_id, "PPSA01325");
    }

    #[test]
    fn parses_an_empty_save_list() {
        let l: SaveList = serde_json::from_str(r#"{"saves":[]}"#).unwrap();
        assert!(l.saves.is_empty());
    }

    /// A camelCase key is the mistake this codebase has actually made —
    /// the payload must emit snake_case. Here it fails loudly, which is
    /// the desired outcome for required fields.
    #[test]
    fn a_camel_case_key_is_a_parse_error_not_a_silent_zero() {
        let r = serde_json::from_str::<SaveList>(
            r#"{"saves":[{"titleId":"CUSA00900","user_id":1,"path":"/p",
                          "size":1,"mtime":1,"kind":"ps4"}]}"#,
        );
        assert!(r.is_err(), "titleId should not deserialize as title_id");
    }

    /// Screenshots and video clips share this shape; `items` is the
    /// field the payload emits for both.
    #[test]
    fn parses_a_capture_listing() {
        let s: ScreenshotList = serde_json::from_str(
            r#"{"items":[{"path":"/data/av_contents/x.jpg","size":204800,"mtime":1786320000}]}"#,
        )
        .unwrap();
        assert_eq!(s.items.len(), 1);
        assert_eq!(s.items[0].path, "/data/av_contents/x.jpg");
        assert_eq!(s.items[0].size, 204800);

        let empty: ScreenshotList = serde_json::from_str(r#"{"items":[]}"#).unwrap();
        assert!(empty.items.is_empty());
    }

    /// A read only open asks for it; an open to edit sends the same body as ever (an older
    /// helper sees no difference), #1186.
    #[test]
    fn only_a_read_open_asks_for_read_only() {
        let ro: serde_json::Value =
            serde_json::from_slice(&save_open_body("/user/home/x", true)).unwrap();
        assert_eq!(ro["image"], "/user/home/x");
        assert_eq!(ro["read_only"], "1");
        let rw: serde_json::Value =
            serde_json::from_slice(&save_open_body("/user/home/x", false)).unwrap();
        assert_eq!(rw, serde_json::json!({ "image": "/user/home/x" }));
    }

    /// A new helper says how the save was opened and whether a close discarded it; an older
    /// one says neither (None, so the caller can tell).
    #[test]
    fn read_only_and_discarded_are_read_when_there() {
        let new = open_save_reply(
            br#"{"ok":true,"err":null,"mounted":true,"image":"/i","mount_point":"/m","kind":"ps5","read_only":true}"#,
        )
        .unwrap();
        assert_eq!(new.read_only, Some(true));
        let closed = open_save_reply(
            br#"{"ok":true,"err":null,"mounted":false,"image":"","mount_point":"","kind":"","read_only":false,"was_open":true,"written_back":false,"discarded":true}"#,
        )
        .unwrap();
        assert_eq!(closed.discarded, Some(true));
        let old = open_save_reply(
            br#"{"ok":true,"err":null,"mounted":true,"image":"/i","mount_point":"/m","kind":"ps5"}"#,
        )
        .unwrap();
        assert_eq!(old.read_only, None);
        assert_eq!(old.discarded, None);
    }
}
