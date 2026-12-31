//! Where an update comes from: GitHub at its usual address, the same release at GitHub's other
//! one, and mirrors.
//!
//! Some networks don't let github.com through while api.github.com and GitHub's file host answer
//! (measured from China: 12 of 20 places against 20 and 18). So when github.com gives no answer,
//! the release's `latest.json` and its files are asked for at `api.github.com` instead: the same
//! bytes, and the file is checked against the same SHA-256. "No answer" is a connection that
//! fails, breaks or stays silent. A 404 or a rate limit is an answer, and is reported as before.
//!
//! GitHub's `latest.json` counts only with that signature too (#1442): whoever can change a release's
//! files could otherwise change the manifest and its SHA-256 along with them.
//!
//! With github.com answering nobody else is asked. The API allows 60 requests an hour per
//! address: a check spends at most two, a download at most two more.
//!
//! A mirror ([`MIRRORS`]) holds copies of the release files. It is asked when neither of GitHub's
//! addresses answers, or first when the person chose it in Settings. What a mirror says is
//! believed only when we signed it, like GitHub's: its `latest.json` counts only with an Ed25519 signature over
//! its exact bytes (`latest.json.sig`, made by publish.yml) by one of [`PUBLIC_KEYS`]. Without a
//! key in that list there are no mirrors at all. The files' SHA-256 come from that manifest, and
//! its URLs stay GitHub's: they are what a check offers and `update_download` accepts, so nothing
//! a page or a mirror says can add an address.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use super::update_fetch::Route;

/// How long github.com alone gets before the other address is asked as well. It keeps its own
/// longer limit: whichever answers first counts, so a slow github.com still does.
const PATIENCE: Duration = Duration::from_secs(8);

/// The keys that sign `latest.json` for the mirrors: Ed25519 public keys, 32 bytes as base64
/// (`scripts/release/sign-manifest.mjs public-key`). A list, so that the next key can be in the
/// installed apps before publish.yml starts to sign with it.
const PUBLIC_KEYS: &[&str] = &["FKVfG+5KHpTXzFR4ggFOOotS8pY1j46ORP0NV0WkBic="];

/// The mirrors, in the order they are asked. A new one is one entry here and its name in the
/// page's list (client/src/lib/updateSource.ts).
const MIRRORS: &[Mirror] = &[Mirror {
    id: "sourceforge",
    manifest: "https://downloads.sourceforge.net/project/phantomptr/PS5Upload/latest.json",
    file: "https://downloads.sourceforge.net/project/phantomptr/PS5Upload/{version}/{file}",
    hosts: &["downloads.sourceforge.net", ".dl.sourceforge.net"],
}];

/// What the page and the log call GitHub, at either address.
pub(crate) const GITHUB: &str = "github";

/// A transfer slower than this is given to the next place, when that is another host.
const PACE: Pace = Pace {
    bytes: 20 * 1024 * 60,
    every: Duration::from_secs(60),
};

/// How long the address that worked is asked first. Not for the whole run: an app stays open for
/// days, and github.com is the one to ask once it answers again.
const REMEMBER_FOR: Duration = Duration::from_secs(60 * 60);

/// The API refuses a request that doesn't say who asks.
const USER_AGENT: &str = "ps5upload-updater";

/// The name of a release's update manifest among its files.
const MANIFEST: &str = "latest.json";
/// Its signature, beside it in the same release.
const SIGNATURE: &str = "latest.json.sig";

/// A release list or one release, with notes and file list: tens of KiB each.
const RELEASE_MAX_BYTES: usize = 4 * 1024 * 1024;

/// At least `bytes` in each `every`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Pace {
    pub(crate) bytes: u64,
    pub(crate) every: Duration,
}

/// A place with copies of the release files.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Mirror {
    /// The setting's value for it, and its name in the log.
    id: &'static str,
    /// The address of `latest.json`; its signature is beside it as `latest.json.sig`.
    manifest: &'static str,
    /// The address of a release file, with `{version}` and `{file}` to fill in.
    file: &'static str,
    /// The hosts it may redirect to; one that starts with a dot is any name under it.
    hosts: &'static [&'static str],
}

impl Mirror {
    fn file_url(&self, version: &str, name: &str) -> String {
        self.file
            .replace("{version}", version)
            .replace("{file}", name)
    }

    /// Whether a request to this mirror may go to `url`: one of its hosts, and never from HTTPS
    /// down to anything else.
    fn allows(&self, url: &reqwest::Url) -> bool {
        let host = url.host_str().unwrap_or("");
        self.manifest.split(':').next() == Some(url.scheme())
            && self
                .hosts
                .iter()
                .any(|h| *h == host || (h.starts_with('.') && host.ends_with(*h)))
    }

    /// Redirects only to the mirror's own hosts. (GitHub's are not limited: it has changed the
    /// host of its files before, and the apps in use then had to follow.)
    fn redirects(&self) -> reqwest::redirect::Policy {
        let mirror = *self;
        reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() > 5 {
                attempt.error("too many redirects")
            } else if mirror.allows(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("redirected to a host that is not the mirror's")
            }
        })
    }
}

/// Everything an update can come from. Tests make their own; the app has one ([`sources`]).
#[derive(Debug, Clone)]
pub(crate) struct Sources {
    pub(crate) github: GitHub,
    mirrors: &'static [Mirror],
    keys: &'static [&'static str],
}

pub(crate) fn sources() -> &'static Sources {
    static SOURCES: OnceLock<Sources> = OnceLock::new();
    SOURCES.get_or_init(|| Sources {
        github: GitHub::at(
            "https://github.com/phantomptr/ps5upload",
            "https://api.github.com/repos/phantomptr/ps5upload",
        ),
        mirrors: MIRRORS,
        keys: PUBLIC_KEYS,
    })
}

impl Sources {
    /// The mirrors in use: none without a key to check them by.
    fn mirrors(&self) -> &'static [Mirror] {
        if self.keys.is_empty() {
            &[]
        } else {
            self.mirrors
        }
    }

    /// The mirror the person chose. Anything that isn't one of ours is Automatic, whoever says it.
    fn chosen(&self, choice: Option<&str>) -> Option<&'static Mirror> {
        self.mirrors().iter().find(|m| Some(m.id) == choice)
    }
}

/// The mirrors the person can choose from ("Update from" in Settings): empty hides the setting.
#[tauri::command]
pub fn update_mirrors() -> Vec<&'static str> {
    sources().mirrors().iter().map(|m| m.id).collect()
}

/// Where the log lines of a check or a download go.
pub(crate) type Log<'a> = &'a (dyn Fn(&str) + Send + Sync);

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

/// The two addresses of this project on GitHub, and what is known about the places so far.
#[derive(Debug, Clone)]
pub(crate) struct GitHub {
    web: String,
    api: String,
    pub(crate) patience: Duration,
    pub(crate) pace: Pace,
    known: Arc<Mutex<Known>>,
}

#[derive(Debug, Default)]
struct Known {
    /// The place that worked last, when that was not github.com, and when.
    worked: Option<(Via, Instant)>,
    /// The tag of the release last read from the API and the ids of its files: a download after a
    /// check then needs one request, not two.
    release: Option<(String, HashMap<String, u64>)>,
}

/// A place that is not github.com itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Via {
    OtherAddress,
    Mirror(&'static str),
}

impl GitHub {
    pub(crate) fn at(web: &str, api: &str) -> Self {
        Self {
            web: web.into(),
            api: api.into(),
            patience: PATIENCE,
            pace: PACE,
            known: Arc::default(),
        }
    }

    fn known(&self) -> MutexGuard<'_, Known> {
        self.known.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Remember what worked last; `None` is github.com.
    pub(crate) fn worked(&self, via: Option<Via>) {
        self.known().worked = via.map(|v| (v, Instant::now()));
    }

    fn worked_last(&self) -> Option<Via> {
        let (via, at) = self.known().worked?;
        (at.elapsed() < REMEMBER_FOR).then_some(via)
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

#[derive(serde::Deserialize)]
struct Version {
    version: String,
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

/// Ask `usual` (github.com); when it stays silent, ask `other` (the API) as well. The first is not
/// given up when the patience runs out, only when it ends: the first of the two to succeed
/// counts. An answer from github.com is final, whatever it is. When the API was the one that
/// worked last, the two change places, and github.com is asked after any failure of the API's (its
/// rate limit says nothing about github.com). When neither has it, the reason is github.com's.
async fn either_address<T>(
    github: &GitHub,
    usual: impl Future<Output = Result<T, Miss>>,
    other: impl Future<Output = Result<T, Miss>>,
    log: Log<'_>,
) -> Result<T, Miss> {
    tokio::pin!(usual);
    tokio::pin!(other);
    let patience = tokio::time::sleep(github.patience);
    tokio::pin!(patience);
    let mut ask_other = github.worked_last() == Some(Via::OtherAddress);
    let mut ask_usual = !ask_other;
    // github.com's reason once it ended without the file, and whether the API did.
    let (mut why, mut other_failed) = (None, false);
    loop {
        tokio::select! {
            biased;
            out = &mut usual, if ask_usual && why.is_none() => match out {
                Ok(v) => {
                    github.worked(None);
                    return Ok(v);
                }
                Err(miss @ Miss::Answer(_)) => return Err(miss),
                Err(miss) => {
                    why = Some(miss);
                    ask_other = true;
                }
            },
            out = &mut other, if ask_other && !other_failed => match out {
                Ok(v) => {
                    log("github.com gave no answer: latest.json from api.github.com");
                    github.worked(Some(Via::OtherAddress));
                    return Ok(v);
                }
                Err(_) => {
                    other_failed = true;
                    ask_usual = true;
                }
            },
            _ = &mut patience, if !(ask_usual && ask_other) => {
                ask_usual = true;
                ask_other = true;
            }
        }
        if other_failed {
            if let Some(why) = why {
                github.worked(None);
                return Err(why);
            }
        }
    }
}

/// The newest full release's `latest.json`.
pub(crate) async fn stable_manifest(
    client: &reqwest::Client,
    github: &GitHub,
    max: usize,
    log: Log<'_>,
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
    either_address(github, usual, other, log).await
}

/// The newest release's `latest.json`, pre-releases included. The list only comes from the API.
///
/// A failure is reported rather than answered with the stable release: someone who opted into
/// pre-releases and is quietly served a stable manifest has no way to tell.
pub(crate) async fn prerelease_manifest(
    client: &reqwest::Client,
    github: &GitHub,
    max: usize,
    log: Log<'_>,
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
    either_address(github, usual, other, log).await
}

/// A `latest.json` and where it came from ([`GITHUB`] or a mirror's id).
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Found {
    pub(crate) manifest: Vec<u8>,
    pub(crate) source: &'static str,
}

/// The client for a manifest: 15 seconds for all of it.
pub(crate) fn manifest_client(
    redirects: reqwest::redirect::Policy,
) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(redirects)
        .build()
        .map_err(|e| super::updates::network_error(&e))
}

/// Whether the second `latest.json` is for a newer version than the first.
fn newer_manifest(first: &[u8], second: &[u8]) -> bool {
    let version = |bytes: &[u8]| -> Option<String> {
        let manifest: serde_json::Value = serde_json::from_slice(bytes).ok()?;
        Some(manifest.get("version")?.as_str()?.to_string())
    };
    match (version(first), version(second)) {
        (Some(first), Some(second)) => super::updates::is_newer(&first, &second),
        _ => false,
    }
}

/// The newest `latest.json`: GitHub's; from a mirror when GitHub gives no answer at either address,
/// or when `choice` names one: then both are asked at once and the newer version counts, the
/// mirror's when they are the same. A mirror that is behind must not hide a release for good.
/// When all fail the reason is GitHub's.
///
/// The mirrors hold full releases only. For the pre-release channel that is still the right thing
/// to be offered while GitHub is out of reach, and the page says where it comes from.
pub(crate) async fn newest_manifest(
    sources: &Sources,
    prerelease: bool,
    choice: Option<&str>,
    max: usize,
    log: Log<'_>,
) -> Result<Found, String> {
    let github = &sources.github;
    let chosen = sources.chosen(choice);
    let client = manifest_client(Default::default())?;
    let ask_github = async {
        let manifest = if prerelease {
            prerelease_manifest(&client, github, max, log).await
        } else {
            stable_manifest(&client, github, max, log).await
        }?;
        check_signature(&client, sources, &manifest, log).await?;
        Ok(manifest)
    };
    let ask_chosen = async {
        match chosen {
            Some(mirror) => mirror_manifest(sources, mirror, max, log).await,
            None => None,
        }
    };
    let (got, mirrored) = tokio::join!(ask_github, ask_chosen);
    if let Some(found) = mirrored {
        return Ok(match got {
            Ok(manifest) if newer_manifest(&found.manifest, &manifest) => {
                log(&format!("GitHub has a newer version than {}", found.source));
                Found {
                    manifest,
                    source: GITHUB,
                }
            }
            _ => found,
        });
    }
    let why = match got {
        Ok(manifest) => {
            return Ok(Found {
                manifest,
                source: GITHUB,
            })
        }
        Err(Miss::Answer(why)) => return Err(why),
        Err(Miss::Silent(why)) => why,
    };
    log(&format!("GitHub gave no answer: {why}"));
    for mirror in sources.mirrors() {
        if chosen.is_some_and(|c| c.id == mirror.id) {
            continue;
        }
        if let Some(found) = mirror_manifest(sources, mirror, max, log).await {
            return Ok(found);
        }
    }
    Err(why)
}

/// Whether GitHub's `manifest` is signed, by the signature in the release it is for. That release is
/// named by the manifest's own version, not "latest": a release promoted between the two requests
/// would otherwise give the signature of another manifest. A manifest that names a wrong version
/// finds no signature that fits it.
async fn check_signature(
    client: &reqwest::Client,
    sources: &Sources,
    manifest: &[u8],
    log: Log<'_>,
) -> Result<(), Miss> {
    if sources.keys.is_empty() {
        return Ok(());
    }
    let github = &sources.github;
    let refuse = |why: &str| {
        log(&format!("GitHub's latest.json not used: {why}"));
        Miss::Answer(super::updates::unsigned_manifest(why))
    };
    let version = read_json::<Version>(manifest)?.version;
    let url = format!("{}/releases/download/v{version}/{SIGNATURE}", github.web);
    let Some((tag, name)) = github.release_file(&url) else {
        return Err(refuse("its version is not one"));
    };
    let usual = body_of(client.get(&url), 1024);
    let other = async {
        let url = asset_address(client, github, tag, name).await?;
        body_of(api_file(client, &url), 1024).await
    };
    match either_address(github, usual, other, log).await {
        Ok(signature) if signed(sources.keys, manifest, &signature) => Ok(()),
        Ok(_) => Err(refuse("its signature is not ours")),
        // Unreachable is not unsigned: the mirrors may still answer.
        Err(miss @ Miss::Silent(_)) => Err(miss),
        Err(Miss::Answer(why)) => Err(refuse(&format!("no signature: {why}"))),
    }
}

/// A mirror's `latest.json`, when it has one with a good signature.
async fn mirror_manifest(
    sources: &Sources,
    mirror: &Mirror,
    max: usize,
    log: Log<'_>,
) -> Option<Found> {
    let got = async {
        let client = manifest_client(mirror.redirects())?;
        let manifest = body_of(mirror_file(&client, mirror.manifest), max);
        let manifest = manifest.await.map_err(Miss::into_message)?;
        let signature = format!("{}.sig", mirror.manifest);
        let signature = body_of(mirror_file(&client, &signature), 1024);
        let signature = signature.await.map_err(Miss::into_message)?;
        if signed(sources.keys, &manifest, &signature) {
            Ok(manifest)
        } else {
            Err("its latest.json has no valid signature".to_string())
        }
    };
    match got.await {
        Ok(manifest) => {
            log(&format!("latest.json from {}", mirror.id));
            sources.github.worked(Some(Via::Mirror(mirror.id)));
            Some(Found {
                manifest,
                source: mirror.id,
            })
        }
        Err(why) => {
            log(&format!("{} not used: {why}", mirror.id));
            None
        }
    }
}

/// Whether `signature` (base64, as latest.json.sig has it) is one of `manifest`'s exact bytes by
/// one of `keys`.
fn signed(keys: &[&str], manifest: &[u8], signature: &[u8]) -> bool {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use ring::signature::{UnparsedPublicKey, ED25519};
    let Ok(signature) = STANDARD.decode(signature.trim_ascii()) else {
        return false;
    };
    let mut keys = keys.iter().filter_map(|k| STANDARD.decode(k).ok());
    keys.any(|k| {
        let key = UnparsedPublicKey::new(&ED25519, k);
        key.verify(manifest, &signature).is_ok()
    })
}

/// A request to a mirror. It says what asks: a file host may answer a browser with a page.
pub(crate) fn mirror_file(client: &reqwest::Client, url: &str) -> reqwest::RequestBuilder {
    client
        .get(url)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
}

/// The places to download the release file at `url` from, in the order to try them. `url` is the
/// one a check offered: GitHub's, whichever place the check itself used.
pub(crate) fn routes_for(
    url: &str,
    sources: &Sources,
    choice: Option<&str>,
) -> Result<Vec<Route>, String> {
    let github = &sources.github;
    let client = super::update_fetch::client(Default::default())?;
    let Some((tag, name)) = github.release_file(url) else {
        return Ok(vec![Route::to(&client, url)]);
    };
    let other = Route::other_address(&client, github, tag, name);
    let mut routes = vec![
        (None, Route::usual_address(&client, github, url)),
        (Some(Via::OtherAddress), other),
    ];
    for mirror in sources.mirrors() {
        let client = super::update_fetch::client(mirror.redirects())?;
        let url = mirror.file_url(tag.strip_prefix('v').unwrap_or(tag), name);
        let route = Route::mirror(&client, github, mirror.id, url);
        routes.push((Some(Via::Mirror(mirror.id)), route));
    }
    // What the person chose, else what worked last, goes first; the others keep their order.
    let chosen = sources.chosen(choice).map(|m| Via::Mirror(m.id));
    let first = chosen.or_else(|| github.worked_last());
    routes.sort_by_key(|(via, _)| *via != first);
    Ok(routes.into_iter().map(|(_, route)| route).collect())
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
                    {{"id":2,"name":"{NAME}","browser_download_url":"x"}},
                    {{"id":3,"name":"latest.json.sig","browser_download_url":"x"}}]}}"#
            );
            Some(match path {
                "/releases/latest" | "/releases/tags/v9.9.9" => {
                    reply("200 OK", "", release.as_bytes())
                }
                "/releases/assets/1" | "/releases/assets/2" | "/releases/assets/3" => {
                    assert!(headers.contains("accept: application/octet-stream"));
                    reply("302 Found", &format!("Location: /files/{path}\r\n"), b"")
                }
                "/files//releases/assets/1" => file(LATEST, start),
                "/files//releases/assets/2" => file(FILE, start),
                "/files//releases/assets/3" => file(&signature_of(LATEST), start),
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
        stable_manifest(&reqwest::Client::new(), github, 1 << 16, &|_| {}).await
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
        download_from(&only_github(github), None, part)
            .await
            .map(|(done, _)| done)
    }

    fn only_github(github: &GitHub) -> Sources {
        Sources {
            github: github.clone(),
            mirrors: &[],
            keys: &[],
        }
    }

    /// The file, and the place the last bytes came from.
    async fn download_from(
        sources: &Sources,
        choice: Option<&str>,
        part: &std::path::Path,
    ) -> Result<(Verified, &'static str), String> {
        let url = format!("{}/releases/download/v9.9.9/{NAME}", sources.github.web);
        let mut from = "";
        let done = download_verified(
            routes_for(&url, sources, choice).unwrap(),
            part,
            1 << 20,
            Some(&sha_of(FILE)),
            &tokio::sync::Notify::new(),
            &mut |source, _, _| from = source,
            &|_| {},
        )
        .await?;
        Ok((done, from))
    }

    async fn check_from(
        sources: &Sources,
        choice: Option<&str>,
    ) -> Result<(Vec<u8>, &'static str), String> {
        let found = newest_manifest(sources, false, choice, 1 << 16, &|_| {}).await?;
        Ok((found.manifest, found.source))
    }

    // The mirrors are only ever signed for by this key in the tests: made here, from a seed.
    fn test_key() -> ring::signature::Ed25519KeyPair {
        ring::signature::Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap()
    }

    fn base64(bytes: &[u8]) -> String {
        use base64::{engine::general_purpose::STANDARD, Engine};
        STANDARD.encode(bytes)
    }

    fn signature_of(manifest: &[u8]) -> Vec<u8> {
        format!("{}\n", base64(test_key().sign(manifest).as_ref())).into_bytes()
    }

    const MIRRORED: &str = "/PS5Upload/9.9.9/PS5Upload-9.9.9-linux-x64.zip";

    /// A mirror with everything it should have.
    fn good_mirror() -> (String, Arc<Mutex<Vec<String>>>) {
        serve(Box::new(|path, start, _| {
            Some(match path {
                "/PS5Upload/latest.json" => file(LATEST, start),
                "/PS5Upload/latest.json.sig" => file(&signature_of(LATEST), start),
                MIRRORED => file(FILE, start),
                _ => reply("404 Not Found", "", b""),
            })
        }))
    }

    /// Everything the app has, with a mirror at `mirror` that the test key signs for.
    fn with_mirror(github: GitHub, mirror: &str) -> Sources {
        use ring::signature::KeyPair;
        let text = |t: String| -> &'static str { Box::leak(t.into_boxed_str()) };
        let mirror = Mirror {
            id: "sourceforge",
            manifest: text(format!("{mirror}/PS5Upload/latest.json")),
            file: text(format!("{mirror}/PS5Upload/{{version}}/{{file}}")),
            hosts: &["127.0.0.1"],
        };
        let key = text(base64(test_key().public_key().as_ref()));
        // Another key before it: the list may hold the next one already.
        let other = text(base64(&[9; 32]));
        Sources {
            github,
            mirrors: Box::leak(Box::new([mirror])),
            keys: Box::leak(Box::new([other, key])),
        }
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
        github.worked(Some(Via::OtherAddress));
        assert_eq!(check(&github).await.unwrap(), LATEST);
        assert_eq!(paths(&api_seen).len(), 1);
        github.worked(Some(Via::OtherAddress));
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
            let got = prerelease_manifest(&client, &GitHub::at(&web, &api), 1 << 16, &|_| {}).await;
            assert_eq!(got.unwrap(), want);
        }
    }

    /// A github.com that offers `manifest`, with `signature` in release 9.9.9 (`None`: a 404).
    fn github_with(manifest: &'static [u8], signature: Option<Vec<u8>>) -> String {
        serve(Box::new(move |path, start, _| {
            Some(match path {
                "/releases/latest/download/latest.json" => file(manifest, start),
                "/releases/download/v9.9.9/latest.json.sig" => match &signature {
                    Some(s) => file(s, start),
                    None => reply("404 Not Found", "", b""),
                },
                _ => reply("404 Not Found", "", b""),
            })
        }))
        .0
    }

    #[tokio::test]
    async fn githubs_manifest_counts_only_when_we_signed_it() {
        const FORGED: &[u8] = br#"{"version":"9.9.9","platforms":{}}"#;
        const OLD_SIGNED: &[u8] = br#"{"version":"9.9.8"}"#;
        const NO_VERSION: &[u8] = br#"{"version":"../../../x"}"#;
        let good = || Some(signature_of(LATEST));
        for (manifest, signature, fine) in [
            (LATEST, good(), true),
            // Another manifest under a release's own signature, none, and one that is no signature.
            (FORGED, good(), false),
            (LATEST, None, false),
            (LATEST, Some(b"AAAA".to_vec()), false),
            // It names a release that has no signature, or none that could be one.
            (OLD_SIGNED, good(), false),
            (NO_VERSION, good(), false),
        ] {
            let sources = with_mirror(
                GitHub::at(&github_with(manifest, signature), &nobody()),
                &nobody(),
            );
            let got = check_from(&sources, None).await;
            match got {
                Ok(found) => assert!(fine && found == (LATEST.to_vec(), GITHUB)),
                Err(e) => assert!(!fine && e.contains("update_bad_manifest"), "{e}"),
            }
        }
    }

    #[tokio::test]
    async fn the_signature_comes_from_the_other_address_too() {
        let (api, _) = serve(Box::new(|path, _, _| {
            let release = br#"{"tag_name":"v9.9.9","assets":[
                {"id":1,"name":"latest.json","browser_download_url":"x"},
                {"id":3,"name":"latest.json.sig","browser_download_url":"x"}]}"#;
            Some(match path {
                "/releases/latest" | "/releases/tags/v9.9.9" => reply("200 OK", "", release),
                "/releases/assets/1" => reply("200 OK", "", LATEST),
                "/releases/assets/3" => reply("200 OK", "", &signature_of(LATEST)),
                _ => reply("404 Not Found", "", b""),
            })
        }));
        let sources = with_mirror(impatient(&nobody(), &api), &nobody());
        let found = check_from(&sources, None).await.unwrap();
        assert_eq!(found, (LATEST.to_vec(), GITHUB));
    }

    #[test]
    fn only_this_projects_release_files_have_another_address() {
        let g = &sources().github;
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

    #[tokio::test]
    async fn a_mirror_is_asked_only_when_github_is_silent_at_both_addresses() {
        let (mirror, mirror_seen) = good_mirror();
        let (api, _) = api();
        let sources = with_mirror(GitHub::at(&nobody(), &api), &mirror);
        let part = scratch("mirror-unused");
        assert_eq!(check_from(&sources, None).await.unwrap().1, GITHUB);
        assert_eq!(
            download_from(&sources, None, &part).await.unwrap().1,
            GITHUB
        );
        assert!(paths(&mirror_seen).is_empty());

        let sources = with_mirror(GitHub::at(&nobody(), &nobody()), &mirror);
        let got = check_from(&sources, None).await.unwrap();
        assert_eq!(got, (LATEST.to_vec(), "sourceforge"));
        let part = scratch("mirror-used");
        let from = download_from(&sources, None, &part).await.unwrap().1;
        assert_eq!(from, "sourceforge");
        assert_eq!(std::fs::read(&part).unwrap(), FILE);
        assert_eq!(
            paths(&mirror_seen),
            [
                "/PS5Upload/latest.json",
                "/PS5Upload/latest.json.sig",
                MIRRORED
            ]
        );
    }

    #[tokio::test]
    async fn an_answer_of_githubs_is_not_a_reason_to_ask_a_mirror() {
        let (mirror, mirror_seen) = good_mirror();
        for status in ["404 Not Found", "429 Too Many Requests"] {
            let (web, _) = serve(Box::new(move |_, _, _| Some(reply(status, "", b""))));
            let sources = with_mirror(GitHub::at(&web, &nobody()), &mirror);
            let e = check_from(&sources, None).await.unwrap_err();
            assert!(e.contains("update_http"), "{e}");
            let part = scratch("mirror-answer");
            assert!(download_from(&sources, None, &part).await.is_err());
        }
        assert!(paths(&mirror_seen).is_empty());
    }

    #[tokio::test]
    async fn a_mirror_without_our_signature_over_its_manifest_is_out() {
        let old = signature_of(br#"{"version":"9.9.8"}"#);
        let other_key = ring::signature::Ed25519KeyPair::from_seed_unchecked(&[8; 32]).unwrap();
        let stranger = base64(other_key.sign(LATEST).as_ref()).into_bytes();
        for (what, signature) in [
            ("missing", None),
            ("an older manifest's", Some(old)),
            ("a stranger's", Some(stranger)),
            ("no base64", Some(b"<html>".to_vec())),
            ("empty", Some(Vec::new())),
        ] {
            let (mirror, _) = serve(Box::new(move |path, _, _| {
                Some(match (path, &signature) {
                    ("/PS5Upload/latest.json", _) => reply("200 OK", "", LATEST),
                    ("/PS5Upload/latest.json.sig", Some(s)) => reply("200 OK", "", s),
                    _ => reply("404 Not Found", "", b""),
                })
            }));
            let sources = with_mirror(GitHub::at(&nobody(), &nobody()), &mirror);
            for choice in [None, Some("sourceforge")] {
                let e = check_from(&sources, choice).await.unwrap_err();
                assert!(e.contains("update_network"), "{what}: {e}");
            }
        }
    }

    #[tokio::test]
    async fn without_a_key_no_mirror_is_ever_asked() {
        let (mirror, mirror_seen) = good_mirror();
        let mut sources = with_mirror(GitHub::at(&nobody(), &nobody()), &mirror);
        sources.keys = &[];
        for choice in [None, Some("sourceforge")] {
            assert!(check_from(&sources, choice).await.is_err());
            let part = scratch("no-key");
            assert!(download_from(&sources, choice, &part).await.is_err());
        }
        assert!(paths(&mirror_seen).is_empty());
    }

    #[tokio::test]
    async fn a_chosen_mirror_goes_first_and_anything_else_said_is_automatic() {
        let (web, web_seen) = serve(Box::new(|path, start, _| {
            Some(match path {
                p if p.ends_with(".zip") => file(FILE, start),
                p if p.ends_with(".sig") => file(&signature_of(LATEST), start),
                _ => file(LATEST, start),
            })
        }));
        let (mirror, mirror_seen) = good_mirror();
        let sources = with_mirror(GitHub::at(&web, &nobody()), &mirror);
        let part = scratch("chosen");
        let chosen = Some("sourceforge");
        assert_eq!(check_from(&sources, chosen).await.unwrap().1, "sourceforge");
        let from = download_from(&sources, chosen, &part).await.unwrap().1;
        assert_eq!(from, "sourceforge");
        // GitHub was asked for its version, not for the file.
        assert_eq!(
            paths(&web_seen),
            [
                "/releases/latest/download/latest.json",
                "/releases/download/v9.9.9/latest.json.sig"
            ]
        );
        // A page can only name a mirror of ours, not bring one.
        paths(&mirror_seen);
        for said in [
            "github",
            "",
            "SourceForge",
            "https://evil.example/latest.json",
        ] {
            assert_eq!(check_from(&sources, Some(said)).await.unwrap().1, GITHUB);
            let from = download_from(&sources, Some(said), &part).await.unwrap().1;
            assert_eq!(from, GITHUB);
        }
        assert!(paths(&mirror_seen).is_empty());
        // The chosen one is out: GitHub.
        let sources = with_mirror(GitHub::at(&web, &nobody()), &nobody());
        assert_eq!(check_from(&sources, chosen).await.unwrap().1, GITHUB);
        let from = download_from(&sources, chosen, &part).await.unwrap().1;
        assert_eq!(from, GITHUB);
    }

    #[tokio::test]
    async fn a_chosen_mirror_that_is_behind_does_not_hide_a_release() {
        const NEXT: &[u8] = br#"{"version":"9.10.0"}"#;
        const OLD: &[u8] = br#"{"version":"9.8.0"}"#;
        let (mirror, _) = good_mirror();
        let chosen = Some("sourceforge");
        for (github_has, source, manifest) in [
            (NEXT, GITHUB, NEXT),
            (OLD, "sourceforge", LATEST),
            (b"no manifest at all".as_slice(), "sourceforge", LATEST),
        ] {
            let (web, _) = serve(Box::new(move |path, start, _| {
                let signed = path.ends_with(".sig");
                let signature = signature_of(github_has);
                Some(file(if signed { &signature } else { github_has }, start))
            }));
            let sources = with_mirror(GitHub::at(&web, &nobody()), &mirror);
            let found = check_from(&sources, chosen).await.unwrap();
            assert_eq!(found, (manifest.to_vec(), source));
        }
        // GitHub answers with an error, or not at all: what the mirror has.
        let (gone, _) = serve(Box::new(|_, _, _| Some(reply("404 Not Found", "", b""))));
        for web in [gone, nobody()] {
            let sources = with_mirror(impatient(&web, &nobody()), &mirror);
            let found = check_from(&sources, chosen).await.unwrap();
            assert_eq!(found, (LATEST.to_vec(), "sourceforge"));
        }
    }

    #[tokio::test]
    async fn a_mirrors_wrong_file_is_refused_and_github_asked() {
        let (mirror, mirror_seen) = serve(Box::new(|_, start, _| {
            Some(file(b"not the release's", start))
        }));
        let (web, web_seen) = serve(Box::new(|_, start, _| Some(file(FILE, start))));
        let sources = with_mirror(GitHub::at(&web, &nobody()), &mirror);
        let part = scratch("wrong");
        let from = download_from(&sources, Some("sourceforge"), &part).await;
        assert_eq!(from.unwrap().1, GITHUB);
        assert_eq!(std::fs::read(&part).unwrap(), FILE);
        assert_eq!(paths(&mirror_seen).len(), 1);
        assert_eq!(paths(&web_seen).len(), 1, "from the start, not the rest");
        // Nobody else has it: nothing is kept.
        let sources = with_mirror(GitHub::at(&nobody(), &nobody()), &mirror);
        let part = scratch("wrong-only");
        assert!(download_from(&sources, None, &part).await.is_err());
        assert!(!part.exists());
    }

    #[tokio::test]
    async fn a_transfer_that_breaks_off_goes_on_from_the_mirror() {
        let (web, _) = serve(Box::new(|_, _, _| Some(cut_off(FILE, 8))));
        let (mirror, mirror_seen) = good_mirror();
        let sources = with_mirror(GitHub::at(&web, &nobody()), &mirror);
        let part = scratch("half-mirror");
        let from = download_from(&sources, None, &part).await.unwrap().1;
        assert_eq!(from, "sourceforge");
        assert_eq!(std::fs::read(&part).unwrap(), FILE);
        assert_eq!(paths(&mirror_seen), [format!("{MIRRORED} from 8")]);
    }

    #[tokio::test]
    async fn a_mirror_can_not_send_the_app_to_another_host() {
        // The same server under a name that is not the mirror's.
        let (elsewhere, elsewhere_seen) = good_mirror();
        let elsewhere = elsewhere.replace("127.0.0.1", "localhost");
        let (mirror, _) = serve(Box::new(move |path, _, _| {
            let to = format!("Location: {elsewhere}{path}\r\n");
            Some(reply("302 Found", &to, b""))
        }));
        let sources = with_mirror(GitHub::at(&nobody(), &nobody()), &mirror);
        assert!(check_from(&sources, None).await.is_err());
        let part = scratch("elsewhere");
        assert!(download_from(&sources, None, &part).await.is_err());
        assert!(paths(&elsewhere_seen).is_empty());
    }

    #[test]
    fn a_mirrors_hosts_are_its_own_names_over_https() {
        let sourceforge = &MIRRORS[0];
        let allows = |url: &str| sourceforge.allows(&reqwest::Url::parse(url).unwrap());
        assert!(allows(sourceforge.manifest));
        assert!(allows(&sourceforge.file_url("14.1.0", NAME)));
        assert!(allows("https://zenlayer.dl.sourceforge.net/project/x"));
        for other in [
            "http://zenlayer.dl.sourceforge.net/project/x",
            "https://dl.sourceforge.net.evil.example/x",
            "https://evildl.sourceforge.net/x",
            "https://sourceforge.net/projects/x",
            "https://downloads.sourceforge.net@evil.example/x",
        ] {
            assert!(!allows(other), "{other}");
        }
    }

    #[tokio::test]
    async fn a_page_in_place_of_the_file_costs_nothing_of_what_is_there() {
        let (mirror, _) = serve(Box::new(|_, _, _| {
            Some(reply(
                "200 OK",
                "Content-Type: text/html; charset=utf-8\r\n",
                b"<html>your download starts soon",
            ))
        }));
        let sources = with_mirror(GitHub::at(&nobody(), &nobody()), &mirror);
        let part = scratch("page");
        std::fs::write(&part, &FILE[..5]).unwrap();
        assert!(download_from(&sources, None, &part).await.is_err());
        assert_eq!(std::fs::read(&part).unwrap(), &FILE[..5]);
    }

    /// Sends FILE byte by byte, ten a second, whatever part of it is asked for.
    fn crawling() -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                std::thread::spawn(move || {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf);
                    let head = file(FILE, None);
                    let _ = stream.write_all(&head[..head.len() - FILE.len()]);
                    for byte in FILE {
                        let _ = stream.write_all(&[*byte]);
                        std::thread::sleep(Duration::from_millis(100));
                    }
                });
            }
        });
        base
    }

    #[tokio::test]
    async fn a_crawling_transfer_goes_on_elsewhere_and_finishes_when_it_can_not() {
        let slow = |api: &str| {
            let mut github = GitHub::at(&crawling(), api);
            github.pace = Pace {
                bytes: 1000,
                every: Duration::from_millis(300),
            };
            github
        };
        let (api, api_seen) = api();
        let (mirror, mirror_seen) = good_mirror();
        let sources = with_mirror(slow(&api), &mirror);
        let part = scratch("crawl");
        let from = download_from(&sources, None, &part).await.unwrap().1;
        assert_eq!(from, "sourceforge");
        assert!(paths(&mirror_seen)[0].starts_with(&format!("{MIRRORED} from ")));
        assert!(
            paths(&api_seen).is_empty(),
            "the same file host as github.com"
        );
        // The mirror is out: the slow one may take its time, as it always could.
        let sources = with_mirror(slow(&nobody()), &nobody());
        let part = scratch("crawl-on");
        let from = download_from(&sources, None, &part).await.unwrap().1;
        assert_eq!(from, GITHUB);
        // And without mirrors nobody looks at the speed.
        let github = slow(&api);
        download(&github, &scratch("crawl-alone")).await.unwrap();
        assert!(paths(&api_seen).is_empty());
    }

    /// The two halves agree: scripts/release/sign-manifest.mjs made this signature with the test
    /// key (its own test has the same line).
    #[test]
    fn a_signature_made_by_the_release_script_is_good() {
        // The public half of a made-up key.
        let key = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw="; // gitleaks:allow
        let signature = b"1Awn4QuhItePOVmIqend4AbbCu/anQ+KWSYRHBGdR7JciqwJrORuO+SY6nt5/Tbidm15xutDczx2lZQHc0LqBQ==\n";
        assert!(signed(&[key], LATEST, signature));
        assert!(!signed(&[key], br#"{"version":"9.9.9"} "#, signature));
        assert!(!signed(&[], LATEST, signature));
    }

    /// Whatever is in the app's list has to be a key, or no mirror would ever count.
    #[test]
    fn the_keys_in_the_app_are_keys() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        for key in PUBLIC_KEYS {
            assert_eq!(STANDARD.decode(key).map(|k| k.len()), Ok(32), "{key}");
        }
    }
}
