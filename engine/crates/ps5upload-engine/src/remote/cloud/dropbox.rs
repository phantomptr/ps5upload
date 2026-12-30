//! Dropbox: <https://www.dropbox.com/developers/documentation/http/documentation> (`/files/list_folder`,
//! `/files/list_folder/continue`, `/files/download`), its specification
//! <https://github.com/dropbox/dropbox-api-spec>, and
//! <https://developers.dropbox.com/error-handling-guide>.
//!
//! Not offered until PS5Upload has an app of its own there: see `DROPBOX_APP_KEY`.

use std::sync::atomic::AtomicU64;
use std::sync::Arc;

use serde_json::{json, Value};

use super::super::RemoteError;
use super::account::{cloud, ranged, Account, Reply, Request, Verdict};
use super::{rfc3339, Drive, Item, OpenItem, Service};

pub(crate) struct Dropbox;

fn item(f: &Value) -> Option<Item> {
    let is_dir = match f[".tag"].as_str()? {
        "folder" => true,
        "file" if f["is_downloadable"] != false => false,
        _ => return None,
    };
    Some(Item {
        id: f["id"].as_str()?.to_string(),
        name: f["name"].as_str()?.to_string(),
        is_dir,
        size: f["size"].as_u64().unwrap_or(0),
        mtime: rfc3339(f["server_modified"].as_str()),
    })
}

/// JSON for a header, where only ASCII may stand.
fn header_json(v: &Value) -> String {
    let mut out = String::new();
    for c in v.to_string().chars() {
        if c.is_ascii() && c != '\u{7f}' {
            out.push(c);
        } else {
            let mut units = [0u16; 2];
            for u in c.encode_utf16(&mut units) {
                out.push_str(&format!("\\u{u:04x}"));
            }
        }
    }
    out
}

#[async_trait::async_trait]
impl Drive for Dropbox {
    async fn children(
        &self,
        a: &Account,
        path: &str,
        _folder: &Item,
    ) -> Result<Vec<Item>, RemoteError> {
        let ask = |to: &str, body: Value| {
            Request::post(
                format!("{}/files/{to}", a.ends.api),
                "application/json",
                body.to_string().into_bytes(),
            )
        };
        // The root is spelt as nothing.
        let dir = if path == "/" { "" } else { path };
        let mut req = ask(
            "list_folder",
            json!({ "path": dir, "limit": 2000, "include_non_downloadable_files": false }),
        );
        let mut out = Vec::new();
        loop {
            let body = a.api(req).await?.list(Service::Dropbox, "entries")?;
            out.extend(
                body["entries"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(item),
            );
            match body["cursor"].as_str() {
                Some(c) if body["has_more"] == true => {
                    req = ask("list_folder/continue", json!({ "cursor": c }));
                }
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
        let arg = header_json(&json!({ "path": file.item.id }));
        let req = Request {
            method: "POST",
            ..Request::get(format!("{}/files/download", a.ends.content))
        }
        .header("Dropbox-API-Arg", arg)
        .bytes(offset, len, arrived);
        let reply = a.api(req).await?;
        ranged(
            Service::Dropbox,
            &file.item.name,
            file.item.size,
            offset,
            len,
            reply,
        )
    }

    async fn whose(&self, a: &Account) -> Result<Option<String>, RemoteError> {
        // A request without arguments has no body and no type.
        let req = Request {
            method: "POST",
            ..Request::get(format!("{}/users/get_current_account", a.ends.api))
        };
        let body = a.api(req).await?.json();
        Ok(body["email"].as_str().map(str::to_string))
    }

    fn judge(&self, _req: &Request, reply: &Reply) -> Verdict {
        let body = reply.json();
        // "Prefix matching on error_summary is acceptable."
        let summary = body["error_summary"].as_str().unwrap_or("");
        let said = |code, m: &str| Verdict::Failed(cloud(code, format!("Dropbox: {m}")));
        match reply.status {
            0..=399 => Verdict::Fine,
            401 if summary.starts_with("missing_scope") => said(
                "permission_missing",
                "the sign-in does not include reading files. Sign out and in again",
            ),
            401 => Verdict::Stale,
            409 if summary.starts_with("path/not_found") => Verdict::Failed(RemoteError::NotFound(
                "Dropbox: the file or folder is no longer there".into(),
            )),
            409 if summary.starts_with("path/restricted_content") => said(
                "no_download",
                "the file may not be downloaded because of its content",
            ),
            429 => reply.limited(),
            500..=599 => reply.trouble(),
            s => said("refused", &format!("the request was refused (HTTP {s})")),
        }
    }
}
