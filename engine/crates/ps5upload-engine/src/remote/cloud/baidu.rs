//! Baidu Pan, the open platform (<https://pan.baidu.com/union/doc/>):
//! 基础网盘服务/获取文件信息/获取文件列表 (a folder), 基础网盘服务/获取文件信息/查询文件信息 (addresses),
//! 基础网盘服务/下载 (bytes), 平台简介/错误码 (errors), 使用入门/权限与配额 (limits).
//!
//! An app sees its own folder, `/apps/<app name>`; that folder is this drive's root here, so nothing
//! outside it is ever asked for. An app without a review gets 10 requests an hour: folders are kept
//! for some minutes, addresses are asked for 100 files at a time and used for the 8 hours they are
//! good, and no request is made again by itself.

use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::RemoteError;
use super::account::{cloud, query, ranged, Account, Reply, Request, Verdict, Want};
use super::diag::Failed;
use super::{lock, Drive, Item, OpenItem};

pub(crate) struct Baidu;

/// The name Baidu wants a program to use.
pub(crate) const USER_AGENT: &str = "pan.baidu.com";

/// "通常 8 小时有效", less a margin for a long read.
const LINK_GOOD: Duration = Duration::from_secs(7 * 3600 + 1800);
/// Files one request gives addresses for.
const LINKS_AT_ONCE: usize = 100;
const PAGE: usize = 1000;

/// `path` in the drive.
fn full(a: &Account, path: &str) -> String {
    format!("/apps/{}{}", a.app, path.trim_end_matches('/'))
}

/// The error number in an answer; 0 for none.
fn errno(reply: &Reply) -> i64 {
    let b = reply.json();
    ["errno", "error_code"]
        .iter()
        .find_map(|k| b[*k].as_i64())
        .unwrap_or(0)
}

/// An address that has run out.
const LINK_OVER: i64 = 31360;

#[async_trait::async_trait]
impl Drive for Baidu {
    async fn children(
        &self,
        a: &Account,
        path: &str,
        _folder: &Item,
    ) -> Result<Vec<Item>, RemoteError> {
        let dir = full(a, path);
        let mut out = Vec::new();
        loop {
            let start = out.len().to_string();
            let limit = PAGE.to_string();
            let url = format!(
                "{}/file?{}",
                a.ends.api,
                query(&[
                    ("method", "list"),
                    ("dir", &dir),
                    ("order", "name"),
                    ("start", &start),
                    ("limit", &limit),
                ])
            );
            let body = match a
                .api(
                    Request::get(url)
                        .header("User-Agent", USER_AGENT)
                        .doing("list"),
                )
                .await
            {
                Err(RemoteError::NotFound(_)) if path == "/" => {
                    return Err(cloud(
                        "app_folder_missing",
                        format!(
                        "Baidu Pan has no folder 我的应用数据/{0} yet. Check the app's name, and \
                             put your files into that folder in Baidu Pan",
                        a.app
                    ),
                    ))
                }
                r => r?.list(a, "list")?,
            };
            let list = body["list"].as_array().cloned().unwrap_or_default();
            for f in &list {
                let is_dir = f["isdir"].as_i64() == Some(1);
                out.push(Item {
                    id: f["fs_id"].as_u64().unwrap_or(0).to_string(),
                    name: f["server_filename"].as_str().unwrap_or("").to_string(),
                    is_dir,
                    size: f["size"].as_u64().unwrap_or(0),
                    mtime: f["server_mtime"].as_i64(),
                });
            }
            if list.len() < PAGE {
                return Ok(out);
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
        let name = &file.item.name;
        let done = |r| ranged(a, name, file.item.size, offset, len, r);
        let req = |url| {
            Request::get(url)
                .header("User-Agent", USER_AGENT)
                .bytes(offset, len, arrived)
        };
        // The address the last read ended at first: it saves the way there.
        let kept = lock(&file.direct).clone();
        if let Some(url) = kept {
            let reply = a.direct(url, req(String::new())).await;
            if let Ok(r) = reply {
                if matches!(r.status, 200 | 206) && errno_if_json(&r) == 0 {
                    return done(r);
                }
            }
            *lock(&file.direct) = None;
        }
        for new in [false, true] {
            let (link, fresh) = link(a, file, new).await?;
            let mut reply = a.api(req(link)).await?;
            if let Some(to) = reply.redirect().map(str::to_string) {
                reply = a.direct(to.clone(), req(String::new())).await?;
                if reply.status == 206 {
                    *lock(&file.direct) = Some(to);
                }
            }
            let code = errno_if_json(&reply);
            if (code == LINK_OVER || matches!(reply.status, 403 | 404 | 410)) && !fresh {
                // An address that ran out before its time costs one of the hour's requests: with
                // Baidu's number, where it gave one (a refusal by its status was said already).
                if reply.status < 400 {
                    let said = a.said(&reply, &[]);
                    let f = Failed::new("read", "address_over");
                    let f = f.answered(reply.status, said.as_deref());
                    a.failed(false, "read failed", &f, "; asking for a new address", true);
                }
                continue;
            }
            if code != 0 {
                // Said by a file server, where no answer is judged: Baidu's number for the log.
                let e = words(code, true);
                let said = a.said(&reply, &[]);
                let f = Failed::new("read", e.code()).answered(reply.status, said.as_deref());
                a.failed(true, "read failed", &f, "", true);
                return Err(e);
            }
            return done(reply);
        }
        Err(words(LINK_OVER, true))
    }

    async fn whose(&self, a: &Account) -> Result<Option<String>, RemoteError> {
        // 基础网盘服务/获取用户信息/获取用户信息
        let url = format!("{}/nas?method=uinfo", a.ends.api);
        let body = a
            .api(
                Request::get(url)
                    .header("User-Agent", USER_AGENT)
                    .doing("account"),
            )
            .await?
            .json();
        Ok(["netdisk_name", "baidu_name"]
            .iter()
            .filter_map(|k| body[*k].as_str())
            .find(|n| !n.is_empty())
            .map(str::to_string))
    }

    /// Baidu takes the token only in the address.
    fn sign(&self, req: &mut Request, token: &str) {
        let more = if req.url.contains('?') { '&' } else { '?' };
        req.url = format!("{}{more}{}", req.url, query(&[("access_token", token)]));
    }

    fn judge(&self, req: &Request, reply: &Reply) -> Verdict {
        let bytes = req.want != Want::Json;
        let code = if bytes {
            errno_if_json(reply)
        } else {
            errno(reply)
        };
        match code {
            // The reader asks for a new address.
            LINK_OVER if bytes => Verdict::Fine,
            0 => match reply.status {
                0..=399 => Verdict::Fine,
                403 | 404 | 410 if bytes => Verdict::Fine,
                401 => Verdict::Stale,
                429 => reply.limited(),
                500..=599 => reply.trouble(),
                s => Verdict::Failed(cloud(
                    "refused",
                    format!("Baidu Pan refused the request (HTTP {s})"),
                )),
            },
            -6 | 20016 | 20040 | 31045 => Verdict::Stale,
            20017 => Verdict::Withdrawn,
            20003 | 20012 | 31034 => reply.limited(),
            c => Verdict::Failed(words(c, bytes)),
        }
    }
}

/// The error number of an answer to a read, which is otherwise the file. A part of a file (206) is
/// never an error, whatever it holds.
fn errno_if_json(reply: &Reply) -> i64 {
    let json = reply
        .header("content-type")
        .is_some_and(|t| t.contains("json"));
    if reply.status == 206 || reply.status == 200 && !json {
        0
    } else {
        errno(reply)
    }
}

/// Baidu's numbers in plain words. One number can mean two things: the page of the request decides.
fn words(code: i64, bytes: bool) -> RemoteError {
    let say = |word, m: &str| cloud(word, format!("Baidu Pan: {m} (error {code})"));
    match code {
        -3 | -9 | 31066 | 31190 => {
            RemoteError::NotFound(format!("Baidu Pan: not found (error {code})"))
        }
        20011 if !bytes => say(
            "app_users",
            "your app may only be used by 10 people until Baidu has reviewed it",
        ),
        -7 | 20011 | 20020 | 31024 => say(
            "outside_app_folder",
            "only the folder of your own app can be opened",
        ),
        20013 => say(
            "refused",
            "your app may not use this yet. Look at its state in Baidu's console",
        ),
        20015 => say("bad_key", "your app no longer exists at Baidu"),
        6 => say(
            "service_trouble",
            "Baidu does not let the app in just now. Try again in 10 minutes",
        ),
        9013 => say(
            "no_download",
            "Baidu has blocked downloads for this account. Ask Baidu's customer service",
        ),
        31326 => say(
            "refused",
            "Baidu refused the download as a link used by somebody else",
        ),
        LINK_OVER | 31362 => say("refused", "the download address no longer works"),
        _ => say("refused", "the request was refused"),
    }
}

/// The file's address, and whether it was asked for just now. `new` leaves a kept one aside.
async fn link(a: &Account, file: &OpenItem, new: bool) -> Result<(String, bool), RemoteError> {
    let asked = Instant::now();
    let kept = || {
        lock(&a.shared.links)
            .get(&file.item.id)
            .filter(|(at, _)| at.elapsed() < LINK_GOOD && (!new || *at >= asked))
            .map(|(_, l)| l.clone())
    };
    if let Some(l) = kept() {
        return Ok((l, false));
    }
    // Two files of one folder opened together: one request has the addresses of both.
    let _turn = a.shared.listing.lock().await;
    if let Some(l) = kept() {
        return Ok((l, false));
    }
    let ids: Vec<&str> = {
        let links = lock(&a.shared.links);
        let here = file
            .folder
            .iter()
            .position(|i| i.id == file.item.id)
            .unwrap_or(0);
        // The files after this one first: they are the next to be read.
        let others = file
            .folder
            .iter()
            .cycle()
            .skip(here)
            .take(file.folder.len());
        std::iter::once(file.item.id.as_str())
            .chain(
                others
                    .filter(|i| !i.is_dir && i.id != file.item.id)
                    .filter(|i| {
                        links
                            .get(&i.id)
                            .is_none_or(|(at, _)| at.elapsed() >= LINK_GOOD)
                    })
                    .map(|i| i.id.as_str()),
            )
            .take(LINKS_AT_ONCE)
            .collect()
    };
    let url = format!(
        "{}/multimedia?{}",
        a.ends.api,
        query(&[
            ("method", "filemetas"),
            ("dlink", "1"),
            ("fsids", &format!("[{}]", ids.join(","))),
        ])
    );
    let body = a
        .api(
            Request::get(url)
                .header("User-Agent", USER_AGENT)
                .doing("address"),
        )
        .await?
        .json();
    let mut links = lock(&a.shared.links);
    links.retain(|_, (at, _)| at.elapsed() < LINK_GOOD);
    for f in body["list"].as_array().into_iter().flatten() {
        if let (Some(id), Some(l)) = (f["fs_id"].as_u64(), f["dlink"].as_str()) {
            links.insert(id.to_string(), (Instant::now(), l.to_string()));
        }
    }
    links
        .get(&file.item.id)
        .filter(|(at, _)| *at >= asked)
        .map(|(_, l)| (l.clone(), true))
        .ok_or_else(|| {
            cloud(
                "no_download",
                format!("Baidu Pan gives no download for {}", file.item.name),
            )
        })
}
