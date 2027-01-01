//! Google Drive: <https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list>,
//! <https://developers.google.com/workspace/drive/api/guides/manage-downloads>,
//! <https://developers.google.com/workspace/drive/api/guides/shortcuts>,
//! <https://developers.google.com/workspace/drive/api/guides/handle-errors>.
//!
//! Google's own documents (Docs, Sheets, Slides and the like) have no bytes to download and are left
//! out. A shortcut is shown as what it leads to.

use std::sync::atomic::AtomicU64;
use std::sync::Arc;

use futures_util::StreamExt;
use serde_json::Value;

use super::super::RemoteError;
use super::account::{cloud, query, ranged, Account, Reply, Request, Verdict};
use super::{rfc3339, Drive, Item, OpenItem};

pub(crate) struct Google;

const FOLDER: &str = "application/vnd.google-apps.folder";
const SHORTCUT: &str = "application/vnd.google-apps.shortcut";
/// What every kind of Google's own begins with.
const GOOGLES_OWN: &str = "application/vnd.google-apps.";
const FILE_FIELDS: &str = "id,name,mimeType,size,modifiedTime";

/// Google's IDs, before one goes into an address or a search.
fn good_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `None` for what has no bytes. Not told by the size: Google gives its own documents one too
/// ("Size in bytes of blobs and Google Workspace editor files"), and then refuses to send them.
fn item(f: &Value, name: &str) -> Option<Item> {
    let kind = f["mimeType"].as_str().unwrap_or("");
    let is_dir = kind == FOLDER;
    if !is_dir && kind.starts_with(GOOGLES_OWN) {
        return None;
    }
    let id = f["id"].as_str().filter(|i| good_id(i))?;
    let size = f["size"].as_str().and_then(|s| s.parse().ok());
    Some(Item {
        id: id.to_string(),
        name: name.to_string(),
        is_dir,
        size: if is_dir { 0 } else { size? },
        mtime: rfc3339(f["modifiedTime"].as_str()),
    })
}

#[async_trait::async_trait]
impl Drive for Google {
    fn by_path(&self) -> bool {
        false
    }

    async fn children(
        &self,
        a: &Account,
        _path: &str,
        folder: &Item,
    ) -> Result<Vec<Item>, RemoteError> {
        let mut out = Vec::new();
        let mut page = String::new();
        let q = format!("'{}' in parents and trashed = false", folder.id);
        let fields = format!("nextPageToken,files({FILE_FIELDS},shortcutDetails)");
        loop {
            let mut ask = vec![
                ("q", q.as_str()),
                ("fields", &fields),
                ("pageSize", "1000"),
                // Also what lies in a shared drive, reached through a shortcut.
                ("supportsAllDrives", "true"),
                ("includeItemsFromAllDrives", "true"),
            ];
            if !page.is_empty() {
                ask.push(("pageToken", &page));
            }
            let url = format!("{}/files?{}", a.ends.api, query(&ask));
            let body = a
                .api(Request::get(url).doing("list"))
                .await?
                .list(a, "files")?;
            // A shortcut to a file is a request of its own: several at once, in the list's order.
            let files = body["files"].as_array().cloned().unwrap_or_default();
            let mut found = futures_util::stream::iter(files)
                .map(|f| async move {
                    let name = f["name"].as_str().unwrap_or("");
                    if f["mimeType"] == SHORTCUT {
                        follow(a, &f, name).await
                    } else {
                        Ok(item(&f, name))
                    }
                })
                .buffered(SHORTCUTS_AT_ONCE);
            while let Some(one) = found.next().await {
                out.extend(one?);
            }
            match body["nextPageToken"].as_str().filter(|t| !t.is_empty()) {
                Some(next) if next != page => page = next.to_string(),
                _ => return Ok(out),
            }
        }
    }

    async fn read(
        &self,
        a: &Account,
        file: &OpenItem,
        offset: u64,
        len: u64,
        arrived: &Arc<AtomicU64>,
    ) -> Result<Vec<u8>, RemoteError> {
        let url = format!(
            "{}/files/{}?alt=media&supportsAllDrives=true",
            a.ends.api, file.item.id
        );
        let mut reply = a.api(Request::get(url).bytes(offset, len, arrived)).await?;
        if let Some(to) = reply.redirect().map(str::to_string) {
            let req = Request::get(String::new()).bytes(offset, len, arrived);
            reply = a.direct(to, req).await?;
        }
        ranged(a, &file.item.name, file.item.size, offset, len, reply)
    }

    async fn whose(&self, a: &Account) -> Result<Option<String>, RemoteError> {
        // https://developers.google.com/workspace/drive/api/reference/rest/v3/about/get
        let url = format!(
            "{}/about?{}",
            a.ends.api,
            query(&[("fields", "user(emailAddress,displayName)")])
        );
        let about = a.api(Request::get(url).doing("account")).await?;
        let user = about.json()["user"].take();
        Ok(["emailAddress", "displayName"]
            .iter()
            .find_map(|k| user[*k].as_str().map(str::to_string)))
    }

    fn judge(&self, _req: &Request, reply: &Reply) -> Verdict {
        let said = |code, m: &str| Verdict::Failed(cloud(code, m));
        match reply.status {
            0..=399 => Verdict::Fine,
            401 => Verdict::Stale,
            404 => Verdict::Failed(RemoteError::NotFound(
                "Google Drive: the file or folder is no longer there".into(),
            )),
            429 => reply.limited(),
            500..=599 => reply.trouble(),
            403 => {
                let body = reply.json();
                let reason = body["error"]["errors"][0]["reason"].as_str();
                let details = body["error"]["details"].as_array();
                let off = details
                    .into_iter()
                    .flatten()
                    .any(|d| d["reason"] == "SERVICE_DISABLED");
                match reason.unwrap_or("") {
                    "rateLimitExceeded" | "userRateLimitExceeded" => reply.limited(),
                    "dailyLimitExceeded" => said(
                        "quota",
                        "Google Drive: today's limit of your project is reached. Try again tomorrow",
                    ),
                    "downloadQuotaExceeded" => said(
                        "quota",
                        "Google Drive: this file was downloaded too often. Google allows it again \
                         later, often after a day",
                    ),
                    "cannotDownloadAbusiveFile" => said(
                        "harmful",
                        "Google Drive marked this file as harmful and does not give it out",
                    ),
                    "cannotDownloadFile" => said(
                        "no_download",
                        "Google Drive: the file's owner does not allow downloads",
                    ),
                    "accessNotConfigured" => said("api_off", API_OFF),
                    _ if off => said("api_off", API_OFF),
                    _ => said("refused", "Google Drive does not allow this"),
                }
            }
            s => said(
                "refused",
                &format!("Google Drive refused the request (HTTP {s})"),
            ),
        }
    }
}

/// Shortcuts looked up at the same time.
const SHORTCUTS_AT_ONCE: usize = 8;

const API_OFF: &str =
    "The Google Drive API is turned off in your Google Cloud project. Turn it on \
                       there, wait a few minutes and try again";

/// What a shortcut leads to, under the shortcut's name; `None` when that is gone, not shared with
/// this account, or a Google document.
async fn follow(a: &Account, f: &Value, name: &str) -> Result<Option<Item>, RemoteError> {
    let to = &f["shortcutDetails"];
    let Some(id) = to["targetId"].as_str().filter(|i| good_id(i)) else {
        return Ok(None);
    };
    match to["targetMimeType"].as_str().unwrap_or("") {
        FOLDER => {
            return Ok(Some(Item {
                name: name.to_string(),
                mtime: rfc3339(f["modifiedTime"].as_str()),
                ..Item::folder(id)
            }))
        }
        k if k.starts_with(GOOGLES_OWN) => return Ok(None),
        _ => {}
    }
    let url = format!(
        "{}/files/{id}?{}",
        a.ends.api,
        query(&[("fields", FILE_FIELDS), ("supportsAllDrives", "true")])
    );
    match a.api(Request::get(url).doing("find")).await {
        Ok(r) => Ok(item(&r.json(), name)),
        Err(RemoteError::NotFound(_)) => Ok(None),
        Err(e) => Err(e),
    }
}
