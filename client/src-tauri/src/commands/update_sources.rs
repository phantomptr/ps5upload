//! Where an update comes from: GitHub at its usual address, and the same release at GitHub's
//! other one.
//!
//! Some networks don't let github.com through while api.github.com and GitHub's file host answer
//! (measured from China: 12 of 20 places against 20 and 18). So when github.com gives no answer,
//! the release's `latest.json` and its files are asked for at `api.github.com` instead: the same
//! bytes, and the file is checked against the same SHA-256. "No answer" is a connection that
//! fails, breaks or stays silent. A 404 or a rate limit is an answer, and is reported as before.
//!
//! With github.com answering nobody else is asked. The API allows 60 requests an hour per
//! address: a check spends at most two, a download at most two more.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use super::update_fetch::Route;

/// How long github.com alone gets before the other address is asked as well. It keeps its own
/// longer limit: whichever answers first counts, so a slow github.com still does.
const PATIENCE: Duration = Duration::from_secs(8);

/// How long the address that worked is asked first. Not for the whole run: an app stays open for
/// days, and github.com is the one to ask once it answers again.
const REMEMBER_FOR: Duration = Duration::from_secs(60 * 60);

/// The API refuses a request that doesn't say who asks.
const USER_AGENT: &str = "ps5upload-updater";

/// The name of a release's update manifest among its files.
const MANIFEST: &str = "latest.json";

/// A release list or one release, with notes and file list: tens of KiB each.
const RELEASE_MAX_BYTES: usize = 4 * 1024 * 1024;

/// Why a place gave no manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Miss {
    /// It never answered, or the connection ended on the way: another place may.
    Silent(String),
    /// It answered, with something that is no manifest: a 404, a rate limit, broken JSON.
    Answer(String),
}

impl Miss {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::Silent(m) | Self::Answer(m) => m,
        }
    }
}

/// The two addresses of this project on GitHub, and what is known about them. Tests make their own
/// with a local server's addresses; the app has one ([`github`]).
#[derive(Debug, Clone)]
pub(crate) struct GitHub {
    web: String,
    api: String,
    pub(crate) patience: Duration,
    known: Arc<Mutex<Known>>,
}

#[derive(Debug, Default)]
struct Known {
    /// When the other address was the one that worked, if it was the last to.
    other_worked: Option<Instant>,
    /// The tag of the release last read from the API and the ids of its files: a download after a
    /// check then needs one request, not two.
    release: Option<(String, HashMap<String, u64>)>,
}

pub(crate) fn github() -> &'static GitHub {
    static GITHUB: OnceLock<GitHub> = OnceLock::new();
    GITHUB.get_or_init(|| {
        GitHub::at(
            "https://github.com/phantomptr/ps5upload",
            "https://api.github.com/repos/phantomptr/ps5upload",
        )
    })
}

impl GitHub {
    pub(crate) fn at(web: &str, api: &str) -> Self {
        Self {
            web: web.into(),
            api: api.into(),
            patience: PATIENCE,
            known: Arc::default(),
        }
    }

    fn known(&self) -> MutexGuard<'_, Known> {
        self.known.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Remember which address gave the last answer.
    pub(crate) fn worked(&self, other_address: bool) {
        self.known().other_worked = other_address.then(Instant::now);
    }

    fn other_first(&self) -> bool {
        self.known()
            .other_worked
            .is_some_and(|at| at.elapsed() < REMEMBER_FOR)
    }

    fn keep_release(&self, release: &Release) {
        let ids = release.assets.iter().map(|a| (a.name.clone(), a.id));
        self.known().release = Some((release.tag_name.clone(), ids.collect()));
    }

    /// Read the release again next time: a file of it was gone (published anew under another id).
    pub(crate) fn forget_release(&self) {
        self.known().release = None;
    }

    fn kept_id(&self, tag: &str, name: &str) -> Option<u64> {
        let known = self.known();
        let (kept_tag, ids) = known.release.as_ref()?;
        (kept_tag == tag).then(|| ids.get(name).copied())?
    }

    /// GitHub redirects this to the newest full release's file.
    pub(crate) fn manifest_url(&self) -> String {
        format!("{}/releases/latest/download/{MANIFEST}", self.web)
    }

    /// The newest releases, pre-releases included, newest first.
    pub(crate) fn list_url(&self) -> String {
        format!("{}/releases?per_page=10", self.api)
    }

    fn asset_url(&self, id: u64) -> String {
        format!("{}/releases/assets/{id}", self.api)
    }

    /// The tag and file name in the address of one of this project's release files.
    fn release_file<'a>(&self, url: &'a str) -> Option<(&'a str, &'a str)> {
        let (tag, name) = url
            .strip_prefix(&self.web)?
            .strip_prefix("/releases/download/")?
            .split_once('/')?;
        let plain = |s: &str| {
            !s.is_empty()
                && s != ".."
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-+".contains(&b))
        };
        (plain(tag) && plain(name)).then_some((tag, name))
    }
}

#[derive(serde::Deserialize)]
pub(crate) struct Asset {
    id: u64,
    name: String,
    browser_download_url: String,
}

#[derive(serde::Deserialize)]
pub(crate) struct Release {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    assets: Vec<Asset>,
}

/// A request to the API for one of its JSON answers.
pub(crate) fn api_json(client: &reqwest::Client, url: &str) -> reqwest::RequestBuilder {
    client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
}

/// A request to the API for a release file's bytes: it redirects to GitHub's file host.
pub(crate) fn api_file(client: &reqwest::Client, url: &str) -> reqwest::RequestBuilder {
    client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/octet-stream")
}

/// The whole body of a success answer, at most `max` bytes.
pub(crate) async fn body_of(request: reqwest::RequestBuilder, max: usize) -> Result<Vec<u8>, Miss> {
    let resp = request
        .send()
        .await
        .map_err(|e| Miss::Silent(super::updates::network_error(&e)))?;
    if !resp.status().is_success() {
        return Err(Miss::Answer(super::updates::http_error(&resp)));
    }
    super::updates::read_capped(resp, max).await
}

fn read_json<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, Miss> {
    serde_json::from_slice(body).map_err(|e| Miss::Answer(super::updates::bad_manifest(&e)))
}

fn no_manifest() -> Miss {
    Miss::Answer(super::shell_error::code_only("update_no_manifest"))
}

/// Ask `first`; when it stays silent, ask `second` as well. `first` is not given up when its
/// `patience` runs out, only when it ends: the first of the two to succeed counts. Returns
/// whether that was `second`. When neither does, `first`'s reason is the one returned. With
/// `an_answer_ends_it`, a [`Miss::Answer`] from `first` is final and `second` isn't asked.
async fn first_or_second<T>(
    first: impl Future<Output = Result<T, Miss>>,
    second: impl Future<Output = Result<T, Miss>>,
    patience: Duration,
    an_answer_ends_it: bool,
) -> Result<(T, bool), Miss> {
    let ends = |miss: &Miss| an_answer_ends_it && matches!(miss, Miss::Answer(_));
    tokio::pin!(first);
    tokio::pin!(second);
    let why = match tokio::time::timeout(patience, &mut first).await {
        Ok(Ok(v)) => return Ok((v, false)),
        Ok(Err(miss)) if ends(&miss) => return Err(miss),
        Ok(Err(miss)) => miss,
        Err(_) => tokio::select! {
            out = &mut first => match out {
                Ok(v) => return Ok((v, false)),
                Err(miss) if ends(&miss) => return Err(miss),
                Err(miss) => miss,
            },
            out = &mut second => return match out {
                Ok(v) => Ok((v, true)),
                Err(_) => first.await.map(|v| (v, false)),
            },
        },
    };
    second.await.map(|v| (v, true)).map_err(|_| why)
}

/// `usual` (github.com) and `other` (the API) in the order that worked last.
async fn either_address<T>(
    github: &GitHub,
    usual: impl Future<Output = Result<T, Miss>>,
    other: impl Future<Output = Result<T, Miss>>,
) -> Result<T, Miss> {
    let (value, was_other) = if github.other_first() {
        // An answer of the API's that is no manifest (its rate limit) says nothing about
        // github.com, so that one is asked after any failure.
        match first_or_second(other, usual, github.patience, false).await {
            Ok((v, was_usual)) => (v, !was_usual),
            Err(miss) => {
                github.worked(false);
                return Err(miss);
            }
        }
    } else {
        first_or_second(usual, other, github.patience, true).await?
    };
    github.worked(was_other);
    Ok(value)
}

/// The newest full release's `latest.json`.
pub(crate) async fn stable_manifest(
    client: &reqwest::Client,
    github: &GitHub,
    max: usize,
) -> Result<Vec<u8>, Miss> {
    let usual = body_of(client.get(github.manifest_url()), max);
    let other = async {
        let latest = format!("{}/releases/latest", github.api);
        let body = body_of(api_json(client, &latest), RELEASE_MAX_BYTES).await?;
        let release: Release = read_json(&body)?;
        github.keep_release(&release);
        let id = github
            .kept_id(&release.tag_name, MANIFEST)
            .ok_or_else(no_manifest)?;
        body_of(api_file(client, &github.asset_url(id)), max).await
    };
    either_address(github, usual, other).await
}

/// The newest release's `latest.json`, pre-releases included. The list only comes from the API.
///
/// A failure is reported rather than answered with the stable release: someone who opted into
/// pre-releases and is quietly served a stable manifest has no way to tell.
pub(crate) async fn prerelease_manifest(
    client: &reqwest::Client,
    github: &GitHub,
    max: usize,
) -> Result<Vec<u8>, Miss> {
    let body = body_of(api_json(client, &github.list_url()), RELEASE_MAX_BYTES).await?;
    let releases: Vec<Release> = read_json(&body)?;
    let (release, manifest) = releases
        .iter()
        .filter(|r| !r.draft)
        .find_map(|r| Some((r, r.assets.iter().find(|a| a.name == MANIFEST)?)))
        .ok_or_else(no_manifest)?;
    github.keep_release(release);
    let url = &manifest.browser_download_url;
    if !super::updates::is_safe_update_url(url) {
        return Err(Miss::Answer(super::updates::unsafe_url(url)));
    }
    let usual = body_of(client.get(url), max);
    let other = body_of(api_file(client, &github.asset_url(manifest.id)), max);
    either_address(github, usual, other).await
}

/// The places to download the release file at `url` from, best first. `url` is the one a check
/// offered (GitHub's, whichever place the check itself used).
pub(crate) fn routes_for(url: &str, github: &GitHub) -> Result<Vec<Route>, String> {
    let client = super::update_fetch::client()?;
    let Some((tag, name)) = github.release_file(url) else {
        return Ok(vec![Route::to(&client, url)]);
    };
    let usual = Route::usual_address(&client, github, url);
    let other = Route::other_address(&client, github, tag, name);
    Ok(if github.other_first() {
        vec![other, usual]
    } else {
        vec![usual, other]
    })
}

/// The API address of the file `name` in the release `tag`. A release already read is not asked
/// for again.
pub(crate) async fn asset_address(
    client: &reqwest::Client,
    github: &GitHub,
    tag: &str,
    name: &str,
) -> Result<String, Miss> {
    if let Some(id) = github.kept_id(tag, name) {
        return Ok(github.asset_url(id));
    }
    let url = format!("{}/releases/tags/{tag}", github.api);
    let body = body_of(api_json(client, &url), RELEASE_MAX_BYTES).await?;
    github.keep_release(&read_json::<Release>(&body)?);
    github
        .kept_id(tag, name)
        .map(|id| github.asset_url(id))
        .ok_or_else(no_manifest)
}

#[cfg(test)]
mod tests {
    use super::super::update_fetch::{download_verified, Verified};
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;

    /// What a fake server does with a request: its path, the start of its `Range`, its headers.
    type Answer = Box<dyn Fn(&str, Option<usize>, &str) -> Option<Vec<u8>> + Send + Sync>;

    /// A server on this machine; `None` from `answer` keeps the connection open and says nothing.
    /// Returns its address and the paths it was asked for.
    fn serve(answer: Answer) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (log, answer) = (seen.clone(), Arc::new(answer));
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let (log, answer) = (log.clone(), answer.clone());
                std::thread::spawn(move || {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let path = text.split(' ').nth(1).unwrap_or("").to_string();
                    let headers = text.to_ascii_lowercase();
                    let start = headers
                        .lines()
                        .find_map(|l| l.strip_prefix("range: bytes="))
                        .and_then(|v| v.trim().trim_end_matches('-').parse().ok());
                    let shown = match start {
                        Some(s) => format!("{path} from {s}"),
                        None => path.clone(),
                    };
                    log.lock().unwrap().push(shown);
                    match answer(&path, start, &headers) {
                        Some(bytes) => drop(stream.write_all(&bytes)),
                        // Until the other side gives up.
                        None => while stream.read(&mut buf).is_ok_and(|n| n > 0) {},
                    }
                });
            }
        });
        (base, seen)
    }

    fn reply(status: &str, extra: &str, body: &[u8]) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        out.extend_from_slice(body);
        out
    }

    /// `body`, or the rest of it, as a server that honours Range sends it.
    fn file(body: &[u8], start: Option<usize>) -> Vec<u8> {
        match start {
            Some(s) => reply(
                "206 Partial Content",
                &format!(
                    "Content-Range: bytes {s}-{}/{}\r\n",
                    body.len() - 1,
                    body.len()
                ),
                &body[s..],
            ),
            None => reply("200 OK", "", body),
        }
    }

    /// All of `body` promised, then the connection ends after `n` bytes.
    fn cut_off(body: &[u8], n: usize) -> Vec<u8> {
        let mut out = file(body, None);
        out.truncate(out.len() - body.len() + n);
        out
    }

    const FILE: &[u8] = b"0123456789abcdefghij";
    const NAME: &str = "PS5Upload-9.9.9-linux-x64.zip";
    const LATEST: &[u8] = br#"{"version":"9.9.9"}"#;

    /// The API side, as GitHub answers: the release, then its files by id behind a redirect.
    fn api() -> (String, Arc<Mutex<Vec<String>>>) {
        serve(Box::new(|path, start, headers| {
            assert!(
                headers.contains("user-agent: ps5upload-updater"),
                "{headers}"
            );
            let release = format!(
                r#"{{"tag_name":"v9.9.9","draft":false,"assets":[
                    {{"id":1,"name":"latest.json","browser_download_url":"x"}},
                    {{"id":2,"name":"{NAME}","browser_download_url":"x"}}]}}"#
            );
            Some(match path {
                "/releases/latest" | "/releases/tags/v9.9.9" => {
                    reply("200 OK", "", release.as_bytes())
                }
                "/releases/assets/1" | "/releases/assets/2" => {
                    assert!(headers.contains("accept: application/octet-stream"));
                    reply("302 Found", &format!("Location: /files/{path}\r\n"), b"")
                }
                "/files//releases/assets/1" => file(LATEST, start),
                "/files//releases/assets/2" => file(FILE, start),
                _ => reply("404 Not Found", "", b""),
            })
        }))
    }

    /// GitHub with these servers behind its two names, and little patience: for a github.com that
    /// keeps silent. The others have the app's own, so that a busy computer changes nothing.
    fn impatient(web: &str, api: &str) -> GitHub {
        let mut github = GitHub::at(web, api);
        github.patience = Duration::from_millis(500);
        github
    }

    /// Every connection there ends before an answer. (The port stays taken: a free one is soon
    /// another test's server.)
    fn nobody() -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || listener.incoming().for_each(drop));
        base
    }

    async fn check(github: &GitHub) -> Result<Vec<u8>, Miss> {
        stable_manifest(&reqwest::Client::new(), github, 1 << 16).await
    }

    fn scratch(name: &str) -> PathBuf {
        let d = crate::test_tmp::temp_path(format!("ps5u-sources-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d.join("file.part")
    }

    fn sha_of(bytes: &[u8]) -> String {
        use sha2::Digest;
        let sum = sha2::Sha256::digest(bytes);
        sum.iter().map(|b| format!("{b:02x}")).collect()
    }

    async fn download(github: &GitHub, part: &std::path::Path) -> Result<Verified, String> {
        let url = format!("{}/releases/download/v9.9.9/{NAME}", github.web);
        download_verified(
            routes_for(&url, github).unwrap(),
            part,
            1 << 20,
            Some(&sha_of(FILE)),
            &tokio::sync::Notify::new(),
            &mut |_, _| {},
        )
        .await
    }

    fn paths(seen: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
        std::mem::take(&mut *seen.lock().unwrap())
    }

    #[tokio::test]
    async fn with_github_answering_nobody_else_is_asked() {
        let (web, web_seen) = serve(Box::new(|path, start, headers| {
            assert!(!headers.contains("user-agent"), "asked as before");
            Some(file(
                if path.ends_with(".zip") { FILE } else { LATEST },
                start,
            ))
        }));
        let (api, api_seen) = api();
        let github = GitHub::at(&web, &api);
        assert_eq!(check(&github).await.unwrap(), LATEST);
        download(&github, &scratch("usual")).await.unwrap();
        assert_eq!(
            paths(&web_seen),
            [
                "/releases/latest/download/latest.json".to_string(),
                format!("/releases/download/v9.9.9/{NAME}"),
            ]
        );
        assert!(paths(&api_seen).is_empty());
    }

    #[tokio::test]
    async fn a_silent_github_is_answered_by_its_other_address() {
        // One that accepts and says nothing (a filter on the name), and one that hangs up.
        let (silent, silent_seen) = serve(Box::new(|_, _, _| None));
        for web in [silent, nobody()] {
            let (api, api_seen) = api();
            let github = impatient(&web, &api);
            assert_eq!(check(&github).await.unwrap(), LATEST);
            let asked = paths(&api_seen);
            assert_eq!(asked[..2], ["/releases/latest", "/releases/assets/1"]);
            // The file: one more API request, the release is known, and no wait for github.com.
            paths(&silent_seen);
            let part = scratch("other");
            download(&github, &part).await.unwrap();
            assert!(paths(&silent_seen).is_empty());
            assert_eq!(std::fs::read(&part).unwrap(), FILE);
            let asked = paths(&api_seen);
            assert_eq!(asked, ["/releases/assets/2", "/files//releases/assets/2"]);
        }
    }

    #[tokio::test]
    async fn a_download_alone_finds_the_other_address_too() {
        // The check went through, github.com went silent before the download.
        let (api, api_seen) = api();
        let github = impatient(&serve(Box::new(|_, _, _| None)).0, &api);
        download(&github, &scratch("alone")).await.unwrap();
        assert_eq!(
            paths(&api_seen)[..2],
            ["/releases/tags/v9.9.9", "/releases/assets/2"]
        );
    }

    #[tokio::test]
    async fn an_answer_that_is_no_file_is_not_silence() {
        for (status, extra, code) in [
            ("404 Not Found", "", "update_http"),
            (
                "429 Too Many Requests",
                "Retry-After: 60\r\n",
                "update_rate_limited",
            ),
            ("503 Service Unavailable", "", "update_http"),
        ] {
            let (web, _) = serve(Box::new(move |_, _, _| Some(reply(status, extra, b""))));
            let (api, api_seen) = api();
            let github = GitHub::at(&web, &api);
            let miss = check(&github).await.unwrap_err();
            assert!(
                matches!(&miss, Miss::Answer(m) if m.contains(code)),
                "{miss:?}"
            );
            let e = download(&github, &scratch("answer")).await.err().unwrap();
            assert!(e.contains("update_http"), "{e}");
            assert!(paths(&api_seen).is_empty(), "{status}");
        }
    }

    #[tokio::test]
    async fn a_slow_github_still_counts_when_the_other_address_fails() {
        // Slower than the patience, and the API is blocked: worked before, works now.
        let (web, _) = serve(Box::new(|path, start, _| {
            std::thread::sleep(Duration::from_millis(1500));
            Some(file(
                if path.ends_with(".zip") { FILE } else { LATEST },
                start,
            ))
        }));
        let github = impatient(&web, &nobody());
        assert_eq!(check(&github).await.unwrap(), LATEST);
        download(&github, &scratch("slow")).await.unwrap();
    }

    #[tokio::test]
    async fn a_remembered_address_that_stops_working_gives_way_to_github() {
        // It worked, then the API's rate limit: github.com is asked, and is the first from then.
        let (web, web_seen) = serve(Box::new(|path, start, _| {
            Some(file(
                if path.ends_with(".zip") { FILE } else { LATEST },
                start,
            ))
        }));
        let (api, api_seen) = serve(Box::new(|_, _, _| {
            Some(reply("403 Forbidden", "x-ratelimit-remaining: 0\r\n", b""))
        }));
        let github = GitHub::at(&web, &api);
        github.worked(true);
        assert_eq!(check(&github).await.unwrap(), LATEST);
        assert_eq!(paths(&api_seen).len(), 1);
        github.worked(true);
        download(&github, &scratch("gives-way")).await.unwrap();
        assert_eq!(paths(&api_seen).len(), 1);
        assert_eq!(paths(&web_seen).len(), 2);
        download(&github, &scratch("gives-way")).await.unwrap();
        assert!(paths(&api_seen).is_empty());
    }

    #[tokio::test]
    async fn a_transfer_that_breaks_off_goes_on_from_the_other_address() {
        let (web, web_seen) = serve(Box::new(|_, _, _| Some(cut_off(FILE, 8))));
        let (api, api_seen) = api();
        let part = scratch("half");
        download(&GitHub::at(&web, &api), &part).await.unwrap();
        assert_eq!(std::fs::read(&part).unwrap(), FILE);
        assert_eq!(paths(&web_seen).len(), 1);
        // The Range goes through the redirect.
        assert_eq!(
            paths(&api_seen)[1..],
            [
                "/releases/assets/2 from 8",
                "/files//releases/assets/2 from 8"
            ]
        );
    }

    #[tokio::test]
    async fn with_nobody_answering_the_reason_is_githubs_own() {
        let github = GitHub::at(&nobody(), &nobody());
        let miss = check(&github).await.unwrap_err();
        assert!(matches!(&miss, Miss::Silent(m) if m.contains("update_network")));
        let part = scratch("nobody");
        std::fs::write(&part, &FILE[..5]).unwrap();
        let e = download(&github, &part).await.err().unwrap();
        assert!(e.contains("update_interrupted"), "{e}");
        assert_eq!(std::fs::read(&part).unwrap(), &FILE[..5], "kept");
    }

    #[tokio::test]
    async fn the_prerelease_channel_reads_its_manifest_from_either_address() {
        let list = |web: &str| {
            format!(
                r#"[{{"tag_name":"v10","draft":true,"assets":[]}},
                    {{"tag_name":"v9.9.9","assets":[{{"id":1,"name":"latest.json",
                      "browser_download_url":"{web}/releases/download/v9.9.9/latest.json"}}]}}]"#
            )
        };
        let (up, _) = serve(Box::new(|_, _, _| {
            Some(reply("200 OK", "", b"from github.com"))
        }));
        for (web, want) in [(up, &b"from github.com"[..]), (nobody(), LATEST)] {
            let list = list(&web);
            let (api, _) = serve(Box::new(move |path, _, _| {
                Some(match path {
                    "/releases?per_page=10" => reply("200 OK", "", list.as_bytes()),
                    "/releases/assets/1" => reply("200 OK", "", LATEST),
                    _ => reply("404 Not Found", "", b""),
                })
            }));
            let client = reqwest::Client::new();
            let got = prerelease_manifest(&client, &GitHub::at(&web, &api), 1 << 16).await;
            assert_eq!(got.unwrap(), want);
        }
    }

    #[test]
    fn only_this_projects_release_files_have_another_address() {
        let g = github();
        let ours = "https://github.com/phantomptr/ps5upload/releases/download/";
        assert_eq!(
            g.release_file(&format!("{ours}v14.0.17/{NAME}")),
            Some(("v14.0.17", NAME))
        );
        for other in [
            "https://github.com/someone/else/releases/download/v1/a.zip".to_string(),
            "https://github.com/phantomptr/ps5upload.evil/releases/download/v1/a.zip".into(),
            format!("{ours}v1/a/b.zip"),
            format!("{ours}../a.zip"),
            format!("{ours}v1/a.zip?x=1"),
            format!("{ours}v1/"),
        ] {
            assert_eq!(g.release_file(&other), None, "{other}");
        }
    }
}
