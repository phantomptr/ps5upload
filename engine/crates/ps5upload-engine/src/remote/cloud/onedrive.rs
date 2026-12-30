//! OneDrive through Microsoft Graph:
//! <https://learn.microsoft.com/en-us/graph/api/driveitem-list-children>,
//! <https://learn.microsoft.com/en-us/graph/api/driveitem-get-content> (ranges go to the address in
//! `@microsoft.graph.downloadUrl`, which needs no token),
//! <https://learn.microsoft.com/en-us/graph/throttling>.
//!
//! OneNote notebooks (packages) have no bytes. Folders other people shared need a wider permission
//! than one's own files; both are left out.

use std::sync::atomic::AtomicU64;
use std::sync::Arc;

use serde_json::Value;

use super::super::webdav_fs::encode_path;
use super::super::RemoteError;
use super::account::{cloud, ranged, Account, Reply, Request, Verdict};
use super::{lock, rfc3339, Drive, Item, OpenItem, Service};

pub(crate) struct OneDrive;

fn item(f: &Value) -> Option<Item> {
    if f["remoteItem"].is_object() || f["package"].is_object() {
        return None;
    }
    let is_dir = f["folder"].is_object();
    if !is_dir && !f["file"].is_object() {
        return None;
    }
    Some(Item {
        id: f["id"].as_str()?.to_string(),
        name: f["name"].as_str()?.to_string(),
        is_dir,
        size: f["size"].as_u64().unwrap_or(0),
        mtime: rfc3339(f["lastModifiedDateTime"].as_str()),
    })
}

#[async_trait::async_trait]
impl Drive for OneDrive {
    async fn children(
        &self,
        a: &Account,
        path: &str,
        _folder: &Item,
    ) -> Result<Vec<Item>, RemoteError> {
        let mut url = if path == "/" {
            format!("{}/me/drive/root/children?$top=200", a.ends.api)
        } else {
            format!(
                "{}/me/drive/root:{}:/children?$top=200",
                a.ends.api,
                encode_path(path)
            )
        };
        let mut out = Vec::new();
        loop {
            let body = a
                .api(Request::get(url.clone()))
                .await?
                .list(Service::OneDrive, "value")?;
            out.extend(
                body["value"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(item),
            );
            // `api` looks at it: the token goes to Graph only.
            match body["@odata.nextLink"].as_str() {
                Some(next) if next != url => url = next.to_string(),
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
        let mut renewed = false;
        loop {
            let kept = lock(&file.direct).clone();
            let url = match kept {
                Some(u) => u,
                None => {
                    renewed = true;
                    let u = address(a, file).await?;
                    *lock(&file.direct) = Some(u.clone());
                    u
                }
            };
            let req = Request::get(String::new()).bytes(offset, len, arrived);
            let reply = a.direct(url.clone(), req).await;
            // The address is good for an hour at most, and says so in several ways.
            let old = matches!(&reply, Ok(r) if matches!(r.status, 401 | 403 | 404 | 410));
            if old {
                let mut kept = lock(&file.direct);
                if kept.as_deref() == Some(url.as_str()) {
                    *kept = None;
                }
                drop(kept);
                if !renewed {
                    continue;
                }
            }
            return ranged(
                Service::OneDrive,
                &file.item.name,
                file.item.size,
                offset,
                len,
                reply?,
            );
        }
    }

    async fn whose(&self, a: &Account) -> Result<Option<String>, RemoteError> {
        // https://learn.microsoft.com/en-us/graph/api/drive-get: also with Files.Read alone.
        let body = a
            .api(Request::get(format!("{}/me/drive", a.ends.api)))
            .await?
            .json();
        let owner = &body["owner"]["user"];
        Ok(["email", "displayName"]
            .iter()
            .find_map(|k| owner[*k].as_str().map(str::to_string)))
    }

    fn judge(&self, _req: &Request, reply: &Reply) -> Verdict {
        match reply.status {
            0..=399 => Verdict::Fine,
            401 => Verdict::Stale,
            404 => Verdict::Failed(RemoteError::NotFound(
                "OneDrive: the file or folder is no longer there".into(),
            )),
            429 => reply.limited(),
            // Graph also says 503 when it is asked too much, and for how long to wait.
            503 if reply.header("retry-after").is_some() => reply.limited(),
            500..=599 => reply.trouble(),
            403 => Verdict::Failed(cloud(
                "refused",
                "OneDrive does not allow this for your account",
            )),
            s => Verdict::Failed(cloud(
                "refused",
                format!("OneDrive refused the request (HTTP {s})"),
            )),
        }
    }
}

async fn address(a: &Account, file: &OpenItem) -> Result<String, RemoteError> {
    let url = format!(
        "{}/me/drive/items/{}",
        a.ends.api,
        encode_path(&file.item.id).trim_start_matches('/')
    );
    let body = a.api(Request::get(url)).await?.json();
    let name = &file.item.name;
    if let Some(now) = body["size"].as_u64().filter(|n| *n != file.item.size) {
        return Err(super::super::not_as_listed(name, now, file.item.size));
    }
    match body["@microsoft.graph.downloadUrl"].as_str() {
        Some(u) => Ok(u.to_string()),
        None if body["malware"].is_object() => Err(cloud(
            "harmful",
            format!("OneDrive marked {name} as harmful and does not give it out"),
        )),
        None => Err(cloud(
            "no_download",
            format!("OneDrive gives no download for {name}"),
        )),
    }
}
