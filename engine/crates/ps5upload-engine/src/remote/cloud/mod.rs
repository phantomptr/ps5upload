//! Cloud drives (Google Drive, OneDrive, Baidu Pan, Dropbox) as read-only sources, through each
//! service's official interface.
//!
//! One [`RemoteFs`] ([`CloudFs`]) serves all four; what differs per service (its addresses, its
//! listing, its error words) is a [`Drive`], one file each. [`account`] sends the requests: it adds
//! the access token, and only to the service's own hosts, renews a sign-in once for everyone
//! that waits for it, and keeps to the waits the service asks for. [`sign_in`] is how a person signs
//! in. Addresses and answers hold tokens and names: what the log and the bug report are told
//! instead is in [`diag`].

pub(crate) mod account;
mod baidu;
mod diag;
mod dropbox;
mod gdrive;
mod onedrive;
pub(crate) mod sign_in;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use self::account::{Account, Reply, Request, Verdict};
use super::store::{Connection, Store};
use super::{Entry, Page, RemoteError, RemoteFile, RemoteFs, PAGE};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Service {
    Google,
    OneDrive,
    Baidu,
    Dropbox,
}

/// PS5Upload's own public app keys. A key of this kind is an identifier, not a secret.
///
/// Dropbox wants one app for all users of a program ("Do not instruct your users to register their
/// own Dropbox application", <https://developers.dropbox.com/oauth-guide>): while this is empty,
/// Dropbox is not offered.
const DROPBOX_APP_KEY: &str = "";
/// Microsoft's public clients work the same way. While this is empty, the person enters the ID of
/// an app of their own.
const ONEDRIVE_CLIENT_ID: &str = "";

impl Service {
    pub const ALL: [Service; 4] = [
        Service::Google,
        Service::OneDrive,
        Service::Baidu,
        Service::Dropbox,
    ];

    /// As the API spells it (the connection's `protocol`).
    pub fn id(self) -> &'static str {
        match self {
            Service::Google => "gdrive",
            Service::OneDrive => "onedrive",
            Service::Baidu => "baidu",
            Service::Dropbox => "dropbox",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Service::Google => "Google Drive",
            Service::OneDrive => "OneDrive",
            Service::Baidu => "Baidu Pan",
            Service::Dropbox => "Dropbox",
        }
    }

    /// The app key built in for everybody; empty where the person uses their own.
    fn built_in_key(self) -> &'static str {
        match self {
            Service::Dropbox => DROPBOX_APP_KEY,
            Service::OneDrive => ONEDRIVE_CLIENT_ID,
            Service::Google | Service::Baidu => "",
        }
    }

    /// How a person signs in, as the API says it.
    fn sign_in_kind(self) -> &'static str {
        match self {
            Service::Google => "browser",
            Service::OneDrive => "code",
            Service::Baidu => "qr",
            Service::Dropbox => "paste",
        }
    }

    /// The service as the app's list of them shows it.
    pub fn view(self) -> serde_json::Value {
        serde_json::json!({
            "id": self.id(),
            "name": self.name(),
            "available": self.available(),
            "key": match (self.own_key(), self.has_client_secret()) {
                // Dropbox: a key of the person's own is never asked for.
                _ if self == Service::Dropbox => "none",
                (false, _) => "none",
                (true, false) => "id",
                (true, true) => "id_and_secret",
            },
            "sign_in": self.sign_in_kind(),
            "app_folder": self == Service::Baidu,
        })
    }

    /// Whether this version offers it at all.
    pub fn available(self) -> bool {
        self != Service::Dropbox || !self.built_in_key().is_empty()
    }

    /// Whether the person enters a client ID of their own.
    pub fn own_key(self) -> bool {
        self.built_in_key().is_empty()
    }

    /// Whether the person's app has a secret too.
    pub fn has_client_secret(self) -> bool {
        matches!(self, Service::Google | Service::Baidu)
    }

    fn drive(self) -> &'static dyn Drive {
        match self {
            Service::Google => &gdrive::Google,
            Service::OneDrive => &onedrive::OneDrive,
            Service::Baidu => &baidu::Baidu,
            Service::Dropbox => &dropbox::Dropbox,
        }
    }

    /// How long a listing is used again for finding a file by its path. Baidu gives an app without
    /// a review ten requests an hour.
    fn keep_listing(self) -> Duration {
        match self {
            Service::Baidu => Duration::from_secs(10 * 60),
            _ => Duration::from_secs(60),
        }
    }

    /// Whether opening a folder again also uses the kept listing, until the person asks for a new
    /// one.
    fn saves_requests(self) -> bool {
        self == Service::Baidu
    }
}

/// One file or folder as the service lists it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Item {
    pub id: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: Option<i64>,
}

impl Item {
    fn folder(id: &str) -> Self {
        Self {
            id: id.to_string(),
            name: String::new(),
            is_dir: true,
            size: 0,
            mtime: None,
        }
    }

    fn entry(&self) -> Entry {
        Entry {
            name: self.name.clone(),
            is_dir: self.is_dir,
            size: if self.is_dir { 0 } else { self.size },
            mtime: self.mtime,
        }
    }
}

/// An open file: what a read needs besides its range.
pub(crate) struct OpenItem {
    pub item: Item,
    /// The folder it is in, whole: Baidu gives the addresses of up to 100 files in one request.
    pub folder: Arc<Vec<Item>>,
    /// An address that needs no token, for as long as it works. It is as good as the file: never in
    /// an error, never handed out.
    pub direct: Mutex<Option<String>>,
}

/// What one service does its own way.
#[async_trait::async_trait]
pub(crate) trait Drive: Send + Sync {
    /// Whether a folder is asked for by its path. Google Drive only knows IDs.
    fn by_path(&self) -> bool {
        true
    }
    /// Everything in `folder` (every page of it).
    async fn children(
        &self,
        a: &Account,
        path: &str,
        folder: &Item,
    ) -> Result<Vec<Item>, RemoteError>;
    /// `len` bytes from `offset` (inside the file).
    async fn read(
        &self,
        a: &Account,
        file: &OpenItem,
        offset: u64,
        len: u64,
        arrived: &Arc<AtomicU64>,
    ) -> Result<Vec<u8>, RemoteError>;
    /// Adds the access token to a request for the service's own host.
    fn sign(&self, req: &mut Request, token: &str) {
        req.headers
            .push(("Authorization", format!("Bearer {token}")));
    }
    /// Whom this sign-in belongs to, in one request.
    async fn whose(&self, a: &Account) -> Result<Option<String>, RemoteError>;
    /// What an answer means.
    fn judge(&self, req: &Request, reply: &Reply) -> Verdict;
}

/// What all sessions of one saved cloud drive share.
#[derive(Default)]
pub struct Shared {
    /// Held while the sign-in is renewed: Baidu's refresh token works once.
    pub(crate) renewing: tokio::sync::Mutex<()>,
    /// Held while a folder is listed, so ten files opened together ask for it once.
    listing: tokio::sync::Mutex<()>,
    /// Until when nothing may be asked, and whether that is the service's limit.
    pub(crate) hold: Mutex<Option<Instant>>,
    lists: Mutex<HashMap<String, Listed>>,
    /// Baidu: a file's address by its ID, and when it was given.
    pub(crate) links: Mutex<HashMap<String, (Instant, String)>>,
    /// Bumped by [`Shared::clear`]: a listing asked for before belongs to the old sign-in.
    epoch: AtomicU64,
    pub(crate) attempt: Mutex<Option<Arc<sign_in::Attempt>>>,
    /// The last of what happened, for the bug report.
    pub(crate) seen: diag::Seen,
}

type Listed = (Instant, Arc<Vec<Item>>);

/// Most folders whose listing is kept.
const KEPT_FOLDERS: usize = 256;

impl Shared {
    /// Forgets what was learnt with the sign-in there was.
    pub(crate) fn clear(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        lock(&self.lists).clear();
        lock(&self.links).clear();
        *lock(&self.hold) = None;
        self.seen.again();
    }

    pub(crate) fn stop_sign_in(&self) {
        if let Some(a) = lock(&self.attempt).take() {
            // One that is over has said how it ended.
            if a.waiting() {
                self.seen.say(false, format!("{}: sign-in stopped", a.tag));
            }
            a.stop();
        }
    }
}

/// The last of what happened with the saved cloud drive `id`, for a bug report: the last error
/// and when a request last went well, with the mark its lines in the log carry. In memory only,
/// and with no name, no address and nothing of the sign-in ([`diag`]).
pub(crate) fn last_state(store: &Store, id: &str, service: Service) -> serde_json::Value {
    let mut state = store.cloud(id).seen.view(service == Service::Baidu);
    state["mark"] = serde_json::json!(diag::mark(id));
    state
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct CloudFs {
    a: Account,
}

impl CloudFs {
    /// Asks the service nothing: a connection without a sign-in is refused right here.
    pub(crate) fn connect(store: &Arc<Store>, conn: &Connection) -> Result<Self, RemoteError> {
        let a = Account::new(store, conn)?;
        a.signed_in()?;
        Ok(Self { a })
    }

    /// The listing of the folder `path`: one from the last `max_age`, or a new one.
    async fn listed(
        &self,
        path: &str,
        folder: &Item,
        max_age: Duration,
    ) -> Result<Arc<Vec<Item>>, RemoteError> {
        let shared = &self.a.shared;
        let asked = Instant::now();
        let kept = || {
            lock(&shared.lists)
                .get(path)
                // One made while this call waited is new enough for everyone.
                .filter(|(at, _)| *at >= asked || at.elapsed() < max_age)
                .map(|(_, l)| Arc::clone(l))
        };
        if let Some(l) = kept() {
            return Ok(l);
        }
        let _turn = shared.listing.lock().await;
        if let Some(l) = kept() {
            return Ok(l);
        }
        let epoch = shared.epoch.load(Ordering::SeqCst);
        let told = shared.seen.failures();
        let listed = self.a.service.drive().children(&self.a, path, folder);
        let mut items = listed
            .await
            .inspect_err(|e| self.a.untold(told, "list", e))?;
        tidy_names(&mut items);
        // How many, never which: once in the log for a sign-in, after that when debug is on.
        let listed = format!("a folder listed, {} entries", items.len());
        if shared.seen.first("a listing") {
            self.a.say(false, &listed);
        } else {
            crate::log_debug!("{}: {listed}", self.a.tag());
        }
        let items = Arc::new(items);
        let mut lists = lock(&shared.lists);
        if shared.epoch.load(Ordering::SeqCst) == epoch {
            if lists.len() >= KEPT_FOLDERS {
                let oldest = lists
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(k, _)| k.clone());
                if let Some(k) = oldest {
                    lists.remove(&k);
                }
            }
            lists.insert(path.to_string(), (Instant::now(), Arc::clone(&items)));
        }
        Ok(items)
    }

    /// The file or folder at `path` (as [`clean`] writes it), and the listing it is in.
    async fn find(&self, path: &str) -> Result<(Item, Arc<Vec<Item>>), RemoteError> {
        let keep = self.a.service.keep_listing();
        let not_found =
            || RemoteError::NotFound(format!("{}: {path} not found", self.a.service.name()));
        if path == "/" {
            return Ok((Item::folder("root"), Arc::default()));
        }
        let pick = |list: Arc<Vec<Item>>, name: &str| {
            let item = list.iter().find(|i| i.name == name).cloned();
            item.map(|i| (i, list)).ok_or_else(not_found)
        };
        if self.a.service.drive().by_path() {
            let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
            let parent = if parent.is_empty() { "/" } else { parent };
            let list = self.listed(parent, &Item::folder(""), keep).await?;
            return pick(list, name);
        }
        let mut at = Item::folder("root");
        let mut dir = String::from("/");
        let mut list = Arc::default();
        for name in path.trim_start_matches('/').split('/') {
            if !at.is_dir {
                return Err(not_found());
            }
            (at, list) = pick(self.listed(&dir, &at, keep).await?, name)?;
            dir = format!("{}/{name}", dir.trim_end_matches('/'));
        }
        Ok((at, list))
    }

    async fn folder(&self, path: &str) -> Result<Item, RemoteError> {
        if self.a.service.drive().by_path() {
            return Ok(Item::folder(""));
        }
        let (item, _) = self.find(path).await?;
        if !item.is_dir {
            return Err(RemoteError::NotFound(format!("{path} is not a folder")));
        }
        Ok(item)
    }

    fn read_only_error(&self) -> RemoteError {
        read_only(self.a.service)
    }
}

/// The refusal of everything that would change the drive.
pub(crate) fn read_only(service: Service) -> RemoteError {
    account::cloud(
        "read_only",
        format!(
            "{} is read only in PS5Upload: nothing there is written, renamed or deleted",
            service.name()
        ),
    )
}

/// `path` with one leading slash and none at the end. A start folder is typed by hand: `..` in one
/// must not lead out of the folder an app may open.
fn clean(path: &str) -> Result<String, RemoteError> {
    let mut out = String::new();
    for seg in path.split('/').filter(|s| !s.is_empty() && *s != ".") {
        if seg == ".." {
            return Err(RemoteError::BadPath(format!("{path} leaves its folder")));
        }
        out.push('/');
        out.push_str(seg);
    }
    Ok(if out.is_empty() { "/".into() } else { out })
}

/// Names as paths can hold them, sorted. A cloud drive may have two files of one name in a folder,
/// and names with a slash. Of the same names, each gets a mark made from its ID: were only the
/// second one marked, deleting the first would silently give its name to the other file.
fn tidy_names(items: &mut [Item]) {
    for i in items.iter_mut() {
        i.name = i.name.replace('/', "\u{ff0f}").replace('\0', "");
        if matches!(i.name.as_str(), "" | "." | "..") {
            i.name = format!("_{}", i.name);
        }
    }
    let mut seen: HashMap<String, usize> = HashMap::new();
    for i in items.iter() {
        *seen.entry(i.name.clone()).or_default() += 1;
    }
    for i in items.iter_mut().filter(|i| seen[&i.name] > 1) {
        use sha2::Digest;
        let hash = sha2::Sha256::digest(i.id.as_bytes());
        let mark: String = hash[..4].iter().map(|b| format!("{b:02x}")).collect();
        i.name = match i.name.rsplit_once('.') {
            Some((stem, ext)) if !i.is_dir && !stem.is_empty() => format!("{stem} [{mark}].{ext}"),
            _ => format!("{} [{mark}]", i.name),
        };
    }
    items.sort_by(|a, b| a.name.cmp(&b.name));
}

#[async_trait::async_trait]
impl RemoteFs for CloudFs {
    /// Every request is its own: a file that failed says nothing about the session.
    async fn works(&self) -> bool {
        self.a.signed_in().is_ok()
    }

    async fn forget_listing(&self, path: &str) {
        if let Ok(p) = clean(path) {
            lock(&self.a.shared.lists).remove(&p);
        }
    }

    async fn list(&self, path: &str, cursor: Option<String>) -> Result<Page, RemoteError> {
        let path = clean(path)?;
        let from = cursor.and_then(|c| c.parse::<usize>().ok()).unwrap_or(0);
        let service = self.a.service;
        let max_age = if from > 0 || service.saves_requests() {
            service.keep_listing()
        } else {
            Duration::ZERO
        };
        let folder = self.folder(&path).await?;
        let all = self.listed(&path, &folder, max_age).await?;
        let from = from.min(all.len());
        let to = (from + PAGE).min(all.len());
        Ok(Page {
            entries: all[from..to].iter().map(Item::entry).collect(),
            next_cursor: (to < all.len()).then(|| to.to_string()),
        })
    }

    async fn stat(&self, path: &str) -> Result<Entry, RemoteError> {
        let (item, _) = self.find(&clean(path)?).await?;
        Ok(item.entry())
    }

    async fn open(&self, path: &str) -> Result<Arc<dyn RemoteFile>, RemoteError> {
        let (item, folder) = self.find(&clean(path)?).await?;
        if item.is_dir {
            return Err(RemoteError::NotFound(format!("{path} is a folder")));
        }
        Ok(Arc::new(CloudFile {
            a: self.a.clone(),
            open: OpenItem {
                item,
                folder,
                direct: Mutex::new(None),
            },
        }))
    }

    async fn open_listed(&self, path: &str, size: u64) -> Result<Arc<dyn RemoteFile>, RemoteError> {
        let f = self.open(path).await?;
        if f.size() != size {
            return Err(super::not_as_listed(path, f.size(), size));
        }
        Ok(f)
    }

    async fn walk_until(
        &self,
        path: &str,
        limit: usize,
        cancel: &AtomicBool,
    ) -> Result<Vec<(String, Entry)>, RemoteError> {
        let root = clean(path)?;
        let keep = self.a.service.keep_listing();
        let first = self.folder(&root).await?;
        let mut out = Vec::new();
        // Each folder with the IDs above it: a Google Drive shortcut may lead back to a folder it
        // is in.
        let mut stack = vec![(String::new(), first, HashSet::<String>::new())];
        while let Some((rel, folder, mut above)) = stack.pop() {
            if cancel.load(Ordering::Relaxed) {
                return Err(super::walk_cancelled());
            }
            above.insert(folder.id.clone());
            let dir = clean(&format!("{root}/{rel}"))?;
            for i in self.listed(&dir, &folder, keep).await?.iter() {
                let child = if rel.is_empty() {
                    i.name.clone()
                } else {
                    format!("{rel}/{}", i.name)
                };
                if !i.is_dir {
                    out.push((child, i.entry()));
                    if out.len() >= limit {
                        return Ok(out);
                    }
                } else if !above.contains(&i.id) {
                    stack.push((child, i.clone(), above.clone()));
                }
            }
        }
        Ok(out)
    }

    async fn create_dir(&self, _path: &str) -> Result<(), RemoteError> {
        Err(self.read_only_error())
    }
    async fn rename(&self, _from: &str, _to: &str) -> Result<(), RemoteError> {
        Err(self.read_only_error())
    }
    async fn remove_dir(&self, _path: &str) -> Result<(), RemoteError> {
        Err(self.read_only_error())
    }
    async fn remove_file(&self, _path: &str) -> Result<(), RemoteError> {
        Err(self.read_only_error())
    }
    async fn create_writer<'a>(
        &'a self,
        _path: &str,
        _size: u64,
        _from: u64,
    ) -> Result<Box<dyn super::RemoteWriter + 'a>, RemoteError> {
        Err(self.read_only_error())
    }
}

struct CloudFile {
    a: Account,
    open: OpenItem,
}

#[async_trait::async_trait]
impl RemoteFile for CloudFile {
    fn size(&self) -> u64 {
        self.open.item.size
    }

    async fn read_at(&self, offset: u64, len: u64) -> Result<Vec<u8>, RemoteError> {
        self.read_counted(offset, len, &AtomicU64::new(0)).await
    }

    async fn read_counted(
        &self,
        offset: u64,
        len: u64,
        arrived: &AtomicU64,
    ) -> Result<Vec<u8>, RemoteError> {
        // Also for an address that needs no token: signing out ends the reads.
        self.a.signed_in()?;
        let size = self.size();
        if offset >= size || len == 0 {
            return Ok(Vec::new());
        }
        let len = len.min(size - offset);
        let here = Arc::new(AtomicU64::new(0));
        let mut told = 0;
        let mut tell = || {
            let now = here.load(Ordering::Relaxed);
            arrived.fetch_add(now - told, Ordering::Relaxed);
            told = now;
        };
        let read = self
            .a
            .service
            .drive()
            .read(&self.a, &self.open, offset, len, &here);
        tokio::pin!(read);
        let told = self.a.shared.seen.failures();
        loop {
            tokio::select! {
                r = &mut read => {
                    tell();
                    return r.inspect_err(|e| self.a.untold(told, "read", e));
                }
                () = tokio::time::sleep(Duration::from_millis(250)) => tell(),
            }
        }
    }
}

/// `2026-12-30T09:00:00Z` as Unix seconds.
fn rfc3339(s: Option<&str>) -> Option<i64> {
    Some(s?.parse::<jiff::Timestamp>().ok()?.as_second())
}
