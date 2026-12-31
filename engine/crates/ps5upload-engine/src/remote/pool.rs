//! Signed-in sessions, one per saved connection, reused while browsing and streaming.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use super::store::{Connection, Protocol, Secret, Store};
use super::{RemoteError, RemoteFile, RemoteFs};

/// A session unused this long is closed; the next use signs in again.
const IDLE: Duration = Duration::from_secs(120);

/// The store and pool the engine serves from, created on first use in the data folder.
pub struct Remote {
    pub store: Arc<Store>,
    pub pool: Arc<Pool>,
}

static GLOBAL: OnceLock<Arc<Remote>> = OnceLock::new();

/// The engine's store and pool. A failure is not kept: a key that could not be read for a moment,
/// or one the user has since restored, works on the next call without a restart.
pub fn global() -> Result<Arc<Remote>, RemoteError> {
    if let Some(r) = GLOBAL.get() {
        return Ok(Arc::clone(r));
    }
    // A test never opens the saved connections of whoever runs it: it gets the stand-in all tests
    // of the binary share, whichever of them asks first.
    #[cfg(test)]
    return Ok(testing::install_global(&[]));
    #[cfg(not(test))]
    open()
}

/// Opens the store in the data folder, for [`global`].
#[cfg(not(test))]
fn open() -> Result<Arc<Remote>, RemoteError> {
    static OPENING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    // One at a time: two first calls must not both make a key.
    let _opening = OPENING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(r) = GLOBAL.get() {
        return Ok(Arc::clone(r));
    }
    let dir = ps5upload_core::state_dir::state_dir().ok_or_else(|| {
        RemoteError::Io(
            "no home folder to keep saved connections in; set PS5UPLOAD_DATA_DIR".to_string(),
        )
    })?;
    let store = Arc::new(Store::open(&dir).map_err(|e| RemoteError::Io(e.to_string()))?);
    let r = Arc::new(Remote {
        store: Arc::clone(&store),
        pool: Arc::new(Pool::new(Box::new(EngineConnector { store }))),
    });
    Ok(Arc::clone(GLOBAL.get_or_init(|| r)))
}

#[allow(clippy::double_must_use)] // async_trait expands to a must_use future
#[async_trait::async_trait]
pub trait Connector: Send + Sync {
    async fn connect(
        &self,
        conn: &Connection,
        secret: &Secret,
    ) -> Result<Arc<dyn RemoteFs>, RemoteError>;
}

/// Signs in with the protocol the connection names.
pub struct RealConnector;

#[async_trait::async_trait]
impl Connector for RealConnector {
    async fn connect(
        &self,
        conn: &Connection,
        secret: &Secret,
    ) -> Result<Arc<dyn RemoteFs>, RemoteError> {
        match conn.protocol {
            Protocol::Smb => Ok(Arc::new(super::smb_fs::SmbFs::connect(conn, secret).await?)),
            Protocol::Ftp => Ok(Arc::new(
                super::ftp_fs::FtpFs::connect(conn, secret, false).await?,
            )),
            Protocol::Ftps => Ok(Arc::new(
                super::ftp_fs::FtpFs::connect(conn, secret, true).await?,
            )),
            Protocol::Sftp => Ok(Arc::new(
                super::sftp_fs::SftpFs::connect(conn, secret).await?,
            )),
            Protocol::Webdav | Protocol::Webdavs => Ok(Arc::new(
                super::webdav_fs::WebdavFs::connect(conn, secret).await?,
            )),
            Protocol::Nfs => Ok(Arc::new(super::nfs_fs::NfsFs::connect(conn).await?)),
            Protocol::Gdrive | Protocol::Onedrive | Protocol::Baidu | Protocol::Dropbox => {
                Err(RemoteError::Cloud {
                    code: "not_signed_in",
                    text: "Save the cloud drive and sign in first.".to_string(),
                })
            }
        }
    }
}

/// [`RealConnector`], and the cloud drives: a sign-in there is renewed as it is used, and the
/// renewed one has to go back into the store.
pub struct EngineConnector {
    pub store: Arc<Store>,
}

#[async_trait::async_trait]
impl Connector for EngineConnector {
    async fn connect(
        &self,
        conn: &Connection,
        secret: &Secret,
    ) -> Result<Arc<dyn RemoteFs>, RemoteError> {
        if conn.protocol.cloud().is_some() {
            return Ok(Arc::new(super::cloud::CloudFs::connect(&self.store, conn)?));
        }
        RealConnector.connect(conn, secret).await
    }
}

/// Connection id → (its session, when it was last used).
type Sessions = HashMap<String, (Arc<dyn RemoteFs>, Instant)>;
/// One connection's turn to sign in, with when it last failed and why.
type SignIn = Arc<tokio::sync::Mutex<Option<(Instant, u64, RemoteError)>>>;

pub struct Pool {
    connector: Box<dyn Connector>,
    entries: Mutex<Sessions>,
    connects: AtomicUsize,
    /// One sign-in at a time per connection: readers that lost it together share the new one.
    signing_in: Mutex<HashMap<String, SignIn>>,
    /// Bumped by every `invalidate`: a sign-in that started before an edit or delete must not
    /// keep its session (made with the old settings) after it.
    generation: AtomicU64,
}

impl Pool {
    pub fn new(connector: Box<dyn Connector>) -> Self {
        Self {
            connector,
            entries: Mutex::new(HashMap::new()),
            connects: AtomicUsize::new(0),
            signing_in: Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
        }
    }

    pub fn connector(&self) -> &dyn Connector {
        self.connector.as_ref()
    }

    /// Sign-ins so far (tests use it to see a session reused or dropped).
    #[cfg(test)]
    pub fn connects(&self) -> usize {
        self.connects.load(Ordering::SeqCst)
    }

    /// Makes the session of `id` one that was last used too long ago.
    #[cfg(test)]
    pub fn age(&self, id: &str) {
        if let Some((_, used)) = self.lock().get_mut(id) {
            *used = Instant::now().checked_sub(IDLE).unwrap();
        }
    }

    /// The session for connection `id`, signing in if there is none (or it went idle).
    pub async fn fs(&self, store: &Store, id: &str) -> Result<Arc<dyn RemoteFs>, RemoteError> {
        if store.get(id).is_none() {
            self.invalidate(id);
            return Err(RemoteError::UnknownConnection(id.to_string()));
        }
        if let Some(fs) = self.signed_in(id) {
            return Ok(fs);
        }
        let turn = {
            let mut all = self.signing_in.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(all.entry(id.to_string()).or_default())
        };
        let asked = Instant::now();
        let mut failed = turn.lock().await;
        if let Some(fs) = self.signed_in(id) {
            return Ok(fs);
        }
        // It failed while this one waited: the same answer for all, or eight readers would each
        // wait for a server that is off, one after another.
        if let Some((at, of, e)) = failed.as_ref() {
            if *at >= asked && *of == self.generation.load(Ordering::SeqCst) {
                return Err(e.clone());
            }
        }
        // Read after the wait: the connection may have been edited or deleted meanwhile.
        let started = self.generation.load(Ordering::SeqCst);
        // One that went idle: a file of its own kept it busy, or the server closed it.
        let idle = self.lock().remove(id).map(|(fs, _)| fs);
        if let Some(old) = idle {
            if old.works().await {
                let mut entries = self.lock();
                if self.generation.load(Ordering::SeqCst) == started {
                    entries.insert(id.to_string(), (Arc::clone(&old), Instant::now()));
                    return Ok(old);
                }
            }
            old.let_go().await;
        }
        let Some((conn, secret)) = store.get(id) else {
            return Err(RemoteError::UnknownConnection(id.to_string()));
        };
        let fs = match self.connector.connect(&conn, &secret).await {
            Ok(fs) => fs,
            Err(e) => {
                let e = scrub(e, &secret);
                *failed = Some((Instant::now(), started, e.clone()));
                return Err(e);
            }
        };
        *failed = None;
        self.connects.fetch_add(1, Ordering::SeqCst);
        let mut entries = self.lock();
        // Checked under the lock `invalidate` takes, so an edit can't slip in between.
        if self.generation.load(Ordering::SeqCst) == started {
            entries.insert(id.to_string(), (Arc::clone(&fs), Instant::now()));
        }
        Ok(fs)
    }

    /// The session for `id` when there is one that did not go idle. An idle one stays for
    /// [`Pool::fs`], which asks it first; those of other connections are closed.
    fn signed_in(&self, id: &str) -> Option<Arc<dyn RemoteFs>> {
        let mut entries = self.lock();
        let now = Instant::now();
        entries.retain(|k, (_, used)| k == id || now.duration_since(*used) < IDLE);
        let (fs, used) = entries.get_mut(id)?;
        if now.duration_since(*used) >= IDLE {
            return None;
        }
        *used = now;
        Some(Arc::clone(fs))
    }

    /// The session `id` has now, to name it in [`Pool::broke`].
    fn held(&self, id: &str) -> Option<Weak<dyn RemoteFs>> {
        self.lock().get(id).map(|(fs, _)| Arc::downgrade(fs))
    }

    /// The session `which` of `id` broke: closed and forgotten, unless a new one has taken its
    /// place already (another reader saw it break first).
    async fn broke(&self, id: &str, which: Option<&Weak<dyn RemoteFs>>) {
        let replaced = match (self.held(id), which) {
            (Some(now), Some(was)) => !Weak::ptr_eq(&now, was),
            // Forgotten already, and perhaps being signed in to again right now: that one stays.
            (None, Some(_)) => true,
            _ => false,
        };
        if !replaced {
            self.invalidate(id);
        }
        // Also when somebody else forgot it: a file or an upload that still holds it keeps its
        // connections open.
        if let Some(old) = which.and_then(Weak::upgrade) {
            old.let_go().await;
        }
    }

    /// The session that took the place of `which`, when there is one.
    fn newer(&self, id: &str, which: Option<&Weak<dyn RemoteFs>>) -> Option<Arc<dyn RemoteFs>> {
        let now = self.lock().get(id).map(|(fs, _)| Arc::clone(fs))?;
        let other = which.is_some_and(|was| !Weak::ptr_eq(&Arc::downgrade(&now), was));
        other.then_some(now)
    }

    /// The session `which` when it is still the one `id` has, and answers.
    async fn still_works(
        &self,
        id: &str,
        which: Option<&Weak<dyn RemoteFs>>,
    ) -> Option<Arc<dyn RemoteFs>> {
        let now = self.lock().get(id).map(|(fs, _)| Arc::clone(fs))?;
        let same = which.is_some_and(|was| Weak::ptr_eq(&Arc::downgrade(&now), was));
        (same && now.works().await).then_some(now)
    }

    /// Run `f` on the session for `id`. If it fails the way a dropped connection does, the
    /// session is thrown away and `f` runs once more on a fresh sign-in — a NAS that rebooted
    /// under a pooled session otherwise fails every browse until the app restarts.
    pub async fn with_fs<T, F, Fut>(&self, store: &Store, id: &str, f: F) -> Result<T, RemoteError>
    where
        F: Fn(Arc<dyn RemoteFs>) -> Fut,
        Fut: std::future::Future<Output = Result<T, RemoteError>>,
    {
        let fs = self.fs(store, id).await?;
        let which = Arc::downgrade(&fs);
        match f(fs).await {
            // A stop the user asked for reads like a lost connection; it is neither.
            Err(e) if is_transient(&e) && e.to_string() != "cancelled" => {
                self.broke(id, Some(&which)).await;
                let fs = self.fs(store, id).await?;
                f(fs).await
            }
            other => other,
        }
    }

    /// Forget the session: the connection was edited or deleted, or the session broke.
    pub fn invalidate(&self, id: &str) {
        let mut entries = self.lock();
        self.generation.fetch_add(1, Ordering::SeqCst);
        entries.remove(id);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Sessions> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Delays between read attempts.
#[derive(Clone, Debug)]
pub struct Backoff(pub Vec<Duration>);

impl Backoff {
    /// Three retries within 30 s.
    pub fn standard() -> Self {
        Self(vec![
            Duration::from_secs(1),
            Duration::from_secs(4),
            Duration::from_secs(10),
        ])
    }
    #[cfg(test)]
    pub fn instant() -> Self {
        Self(vec![Duration::ZERO; 3])
    }
}

/// A file whose reads survive a dropped connection: on a network error it waits, signs in
/// again through the pool, reopens the file and retries. A sign-in failure is never retried.
pub fn retrying(
    pool: Arc<Pool>,
    store: Arc<Store>,
    id: String,
    path: String,
    file: Arc<dyn RemoteFile>,
    backoff: Backoff,
) -> Arc<dyn RemoteFile> {
    Arc::new(Retrying {
        size: file.size(),
        inner: Mutex::new((file, pool.held(&id))),
        pool,
        store,
        id,
        path,
        backoff,
    })
}

/// An open file, and the session it was opened on.
type Opened = (Arc<dyn RemoteFile>, Option<Weak<dyn RemoteFs>>);

struct Retrying {
    size: u64,
    /// The file, and the session it was opened on.
    inner: Mutex<Opened>,
    pool: Arc<Pool>,
    store: Arc<Store>,
    id: String,
    path: String,
    backoff: Backoff,
}

impl Retrying {
    fn current(&self) -> Opened {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Opens the file again, on `fs`, for this read and those after it.
    async fn reopen(&self, fs: Arc<dyn RemoteFs>) -> Result<Arc<dyn RemoteFile>, RemoteError> {
        let f = fs.open(&self.path).await?;
        *self.inner.lock().unwrap_or_else(|e| e.into_inner()) =
            (Arc::clone(&f), Some(Arc::downgrade(&fs)));
        Ok(f)
    }

    /// The file is read as the one that was opened: a different size after a reconnect is a
    /// different file, and its bytes do not belong after the first's.
    fn changed(&self, f: &Arc<dyn RemoteFile>) -> Result<(), RemoteError> {
        if f.size() == self.size {
            return Ok(());
        }
        Err(RemoteError::Io(format!(
            "{} changed on the server while it was being read ({} bytes, now {})",
            self.path,
            self.size,
            f.size()
        )))
    }
}

#[async_trait::async_trait]
impl RemoteFile for Retrying {
    fn size(&self) -> u64 {
        self.size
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
        // `which` is the session last tried, also when the file did not open on it: that is the
        // one to give up next.
        let (mut file, mut which) = self.current();
        // Another file saw this one's session break: this one moves to the new session too,
        // rather than open connections of the old one next to it.
        if let Some(newer) = self.pool.newer(&self.id, which.as_ref()) {
            which = Some(Arc::downgrade(&newer));
            if let Ok(f) = self.reopen(newer).await {
                self.changed(&f)?;
                file = f;
            }
        }
        let mut last = match file.read_counted(offset, len, arrived).await {
            Ok(b) => return Ok(b),
            Err(e) => e,
        };
        for (n, delay) in self.backoff.0.iter().enumerate() {
            if !is_transient(&last) {
                return Err(last);
            }
            tokio::time::sleep(*delay).await;
            // First on the same session when that still answers: only this file's transfer broke,
            // and a server that allows few connections has none to spare for a new sign-in.
            let same = if n == 0 {
                self.pool.still_works(&self.id, which.as_ref()).await
            } else {
                None
            };
            let session = match same {
                Some(fs) => Ok(fs),
                None => {
                    self.pool.broke(&self.id, which.as_ref()).await;
                    self.pool.fs(&self.store, &self.id).await
                }
            };
            let reopened = match session {
                Ok(fs) => {
                    which = Some(Arc::downgrade(&fs));
                    self.reopen(fs).await
                }
                Err(e) => Err(e),
            };
            match reopened {
                Ok(f) => {
                    self.changed(&f)?;
                    match f.read_counted(offset, len, arrived).await {
                        Ok(b) => return Ok(b),
                        Err(e) => last = e,
                    }
                }
                Err(e) => last = e,
            }
        }
        Err(last)
    }
}

/// A dropped connection or a server that went away for a moment — worth another try.
pub(crate) fn is_transient(e: &RemoteError) -> bool {
    matches!(e, RemoteError::Io(_) | RemoteError::Unreachable(_))
}

/// `m` with `secret` replaced by "***", as typed and as it appears percent-encoded in a URL.
/// A secret of four characters or more goes wherever it appears. A shorter one only where it
/// stands as a whole token (`user:pw@`, `password=pw`, quoted, or right after a `%XX` escape
/// such as `password%3Dpw`): replacing every "t" of a one-letter password turned "Connection"
/// into "Connec***ion".
pub(crate) fn redact(m: &str, secret: &str) -> String {
    if secret.is_empty() {
        return m.to_string();
    }
    let encoded = url_encode(secret);
    let once = redact_form(m, secret);
    if encoded == secret {
        once
    } else {
        redact_form(&once, &encoded)
    }
}

pub(crate) fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn redact_form(m: &str, secret: &str) -> String {
    if secret.chars().count() >= 4 {
        return m.replace(secret, "***");
    }
    let word = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
    // `%3D` right before: the escape ends there, so the secret starts a token.
    let after_escape = |i: usize| {
        let b = m.as_bytes();
        i >= 3 && b[i - 3] == b'%' && b[i - 2].is_ascii_hexdigit() && b[i - 1].is_ascii_hexdigit()
    };
    let mut out = String::with_capacity(m.len());
    let mut last = 0;
    for (i, _) in m.match_indices(secret) {
        if i < last {
            continue;
        }
        let before = m[..i].chars().next_back();
        let after = m[i + secret.len()..].chars().next();
        if (!word(before) || after_escape(i)) && !word(after) {
            out.push_str(&m[last..i]);
            out.push_str("***");
            last = i + secret.len();
        }
    }
    out.push_str(&m[last..]);
    out
}

/// Replace any secret the server echoed back in an error with "***".
pub fn scrub(e: RemoteError, secret: &Secret) -> RemoteError {
    let clean = |mut m: String| {
        for s in secret.sensitive() {
            m = redact(&m, s);
        }
        m
    };
    match e {
        RemoteError::BadPath(m) => RemoteError::BadPath(clean(m)),
        RemoteError::UnknownConnection(m) => RemoteError::UnknownConnection(m),
        RemoteError::Auth(m) => RemoteError::Auth(clean(m)),
        RemoteError::Unreachable(m) => RemoteError::Unreachable(clean(m)),
        RemoteError::NotFound(m) => RemoteError::NotFound(clean(m)),
        RemoteError::Io(m) => RemoteError::Io(clean(m)),
        RemoteError::Exists(m) => RemoteError::Exists(clean(m)),
        RemoteError::Unsupported(m) => RemoteError::Unsupported(clean(m)),
        RemoteError::Cloud { code, text } => RemoteError::Cloud {
            code,
            text: clean(text),
        },
        e @ RemoteError::HostKey { .. } => e,
    }
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// Make `global()` serve an in-memory server, and add `files` to it. Tests in one binary
    /// share the server, so each caller's files are merged in rather than the first caller's
    /// set winning. For tests that drive the engine's HTTP handlers.
    pub fn install_global(files: &[(&str, &[u8])]) -> Arc<Remote> {
        install_global_fs(files).0
    }

    /// [`install_global`], with a handle on the server itself.
    pub fn install_global_fs(files: &[(&str, &[u8])]) -> (Arc<Remote>, &'static MemFs) {
        static SHARED: std::sync::OnceLock<crate::remote::MemFs> = std::sync::OnceLock::new();
        let mem = SHARED.get_or_init(|| {
            let fs = crate::remote::MemFs::new(&[]);
            let handle = fs.share();
            let r = remote_with(fs, None);
            let _ = GLOBAL.set(r);
            handle
        });
        mem.add(files);
        (global().unwrap(), mem)
    }
    use crate::remote::MemFs;

    /// Hands out one shared MemFs, or fails as told.
    pub struct FakeConnector {
        pub fs: Arc<MemFs>,
        pub fail: Option<fn(&Secret) -> RemoteError>,
    }

    #[async_trait::async_trait]
    impl Connector for FakeConnector {
        async fn connect(
            &self,
            _conn: &Connection,
            secret: &Secret,
        ) -> Result<Arc<dyn RemoteFs>, RemoteError> {
            if let Some(f) = self.fail {
                return Err(f(secret));
            }
            Ok(Arc::new(SharedMem(Arc::clone(&self.fs))))
        }
    }

    struct SharedMem(Arc<MemFs>);

    #[async_trait::async_trait]
    impl RemoteFs for SharedMem {
        fn login_dir(&self) -> Option<String> {
            self.0.login_dir()
        }
        async fn list(
            &self,
            p: &str,
            c: Option<String>,
        ) -> Result<crate::remote::Page, RemoteError> {
            self.0.list(p, c).await
        }
        async fn stat(&self, p: &str) -> Result<crate::remote::Entry, RemoteError> {
            self.0.stat(p).await
        }
        async fn open(&self, p: &str) -> Result<Arc<dyn RemoteFile>, RemoteError> {
            self.0.open(p).await
        }
        async fn walk_until(
            &self,
            p: &str,
            l: usize,
            cancel: &std::sync::atomic::AtomicBool,
        ) -> Result<Vec<(String, crate::remote::Entry)>, RemoteError> {
            self.0.walk_until(p, l, cancel).await
        }
        async fn create_dir(&self, p: &str) -> Result<(), RemoteError> {
            self.0.create_dir(p).await
        }
        async fn rename(&self, from: &str, to: &str) -> Result<(), RemoteError> {
            self.0.rename(from, to).await
        }
        async fn remove_dir(&self, p: &str) -> Result<(), RemoteError> {
            self.0.remove_dir(p).await
        }
        async fn remove_emptied_dir(&self, p: &str) -> Result<(), RemoteError> {
            self.0.remove_emptied_dir(p).await
        }
        async fn folder_links(
            &self,
            p: &str,
            names: &[String],
        ) -> Result<Vec<String>, RemoteError> {
            self.0.folder_links(p, names).await
        }
        async fn create_writer<'a>(
            &'a self,
            p: &str,
            size: u64,
            from: u64,
        ) -> Result<Box<dyn crate::remote::RemoteWriter + 'a>, RemoteError> {
            self.0.create_writer(p, size, from).await
        }
        fn writes_from(&self) -> bool {
            self.0.writes_from()
        }
        async fn free_space(&self, p: &str) -> Result<Option<u64>, RemoteError> {
            self.0.free_space(p).await
        }
        async fn remove_file(&self, p: &str) -> Result<(), RemoteError> {
            self.0.remove_file(p).await
        }
    }

    /// A Remote over a fresh temp store and `fs`.
    pub fn remote_with(fs: MemFs, fail: Option<fn(&Secret) -> RemoteError>) -> Arc<Remote> {
        remote_with_shared(Arc::new(fs), fail)
    }

    /// Same, keeping a handle on the MemFs (to make its reads fail).
    pub fn remote_with_shared(
        fs: Arc<MemFs>,
        fail: Option<fn(&Secret) -> RemoteError>,
    ) -> Arc<Remote> {
        let store = Store::open(&crate::remote::store::test_dir()).unwrap();
        Arc::new(Remote {
            store: Arc::new(store),
            pool: Arc::new(Pool::new(Box::new(FakeConnector { fs, fail }))),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::testing::remote_with;
    use super::*;
    use crate::remote::store::conn;
    use crate::remote::MemFs;

    /// A test that asks for the engine's own store before another has set up the stand-in must
    /// not get the saved connections of whoever runs the tests. It did: it read them, and every
    /// test after it that saved a server wrote it into that person's own file, and then failed
    /// to reach it.
    #[test]
    fn a_test_never_gets_the_saved_connections_of_the_data_folder() {
        let r = global().unwrap();
        let own = ps5upload_core::state_dir::state_dir();
        assert_ne!(Some(r.store.dir()), own.as_deref());
        // It is the stand-in all tests of the binary share, whichever of them asked first.
        assert!(Arc::ptr_eq(&r, &testing::install_global(&[])));
    }

    #[test]
    fn short_secrets_are_redacted_as_whole_tokens_only() {
        let pw = |p: &str| Secret::Password { password: p.into() };
        let e = scrub(
            RemoteError::Io("Connection error: ftp://t:t@nas/ password=t 't'".into()),
            &pw("t"),
        );
        assert_eq!(
            e.to_string(),
            "Connection error: ftp://***:***@nas/ password=*** '***'"
        );
        let e = scrub(
            RemoteError::Auth("login hunter2x refused, bad pw hunter2x".into()),
            &pw("hunter2x"),
        );
        assert_eq!(
            e.to_string(),
            "Sign-in failed: login *** refused, bad pw ***"
        );
        assert_eq!(redact("abcabc", "abc"), "abcabc");
        assert_eq!(redact("x abc y", "abc"), "x *** y");
        assert_eq!(redact("nothing here", ""), "nothing here");
        // URL-encoded: after an escape, and the secret's own encoded form.
        assert_eq!(redact("?password%3Dt&x=1", "t"), "?password%3D***&x=1");
        assert_eq!(redact("ftp://me:a%40b@nas", "a@b"), "ftp://me:***@nas");
        assert_eq!(redact("user=me&pass=p%26", "p&"), "user=me&pass=***");
        assert_eq!(redact("Connection to host", "t"), "Connection to host");
    }

    #[tokio::test]
    async fn reuses_a_session_and_drops_it_on_invalidate() {
        let r = remote_with(MemFs::new(&[("/a", b"x")]), None);
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        r.pool.fs(&r.store, &id).await.unwrap();
        r.pool.fs(&r.store, &id).await.unwrap();
        assert_eq!(r.pool.connects(), 1);
        r.pool.invalidate(&id);
        r.pool.fs(&r.store, &id).await.unwrap();
        assert_eq!(r.pool.connects(), 2);
        assert!(matches!(
            r.pool.fs(&r.store, "gone-0000").await,
            Err(RemoteError::UnknownConnection(_))
        ));
    }

    /// Signs in only when told to, so a test can edit the connection mid sign-in.
    struct GatedConnector {
        fs: Arc<MemFs>,
        entered: Arc<tokio::sync::Notify>,
        go: Arc<tokio::sync::Notify>,
    }

    #[async_trait::async_trait]
    impl Connector for GatedConnector {
        async fn connect(
            &self,
            _conn: &Connection,
            _secret: &Secret,
        ) -> Result<Arc<dyn RemoteFs>, RemoteError> {
            self.entered.notify_one();
            self.go.notified().await;
            let fake = testing::FakeConnector {
                fs: Arc::clone(&self.fs),
                fail: None,
            };
            fake.connect(_conn, _secret).await
        }
    }

    /// A sign-in that read the old settings and finishes after the connection was edited does
    /// not leave its session to be reused with the new ones.
    #[tokio::test]
    async fn a_sign_in_overtaken_by_an_edit_is_not_kept() {
        let entered = Arc::new(tokio::sync::Notify::new());
        let go = Arc::new(tokio::sync::Notify::new());
        let store = Arc::new(Store::open(&crate::remote::store::test_dir()).unwrap());
        let pool = Arc::new(Pool::new(Box::new(GatedConnector {
            fs: Arc::new(MemFs::new(&[("/a", b"x")])),
            entered: Arc::clone(&entered),
            go: Arc::clone(&go),
        })));
        let id = store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        let (p, s, i) = (Arc::clone(&pool), Arc::clone(&store), id.clone());
        let first = tokio::spawn(async move { p.fs(&s, &i).await.map(|_| ()) });
        entered.notified().await;
        pool.invalidate(&id); // the edit
        go.notify_one();
        first.await.unwrap().unwrap();
        assert_eq!(pool.connects(), 1);
        let (p, s, i) = (Arc::clone(&pool), Arc::clone(&store), id.clone());
        let mut second = tokio::spawn(async move { p.fs(&s, &i).await.map(|_| ()) });
        // Reusing the overtaken session signs in to nothing, so wait for whichever comes first:
        // a regression then fails the count below instead of waiting forever.
        tokio::select! {
            _ = entered.notified() => {
                go.notify_one();
                second.await.unwrap().unwrap();
            }
            r = &mut second => r.unwrap().unwrap(),
        }
        assert_eq!(pool.connects(), 2, "the overtaken session was reused");
        // With nothing in between, the new session is kept as before.
        pool.fs(&store, &id).await.unwrap();
        assert_eq!(pool.connects(), 2);
    }

    /// A walk the user stopped is not a dropped connection: the session stays, and the server
    /// is not signed in to again after the cancel.
    #[tokio::test]
    async fn a_cancelled_walk_does_not_sign_in_again() {
        let r = remote_with(MemFs::new(&[("/g/a", b"x")]), None);
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        let stop = std::sync::atomic::AtomicBool::new(true);
        let e = r
            .pool
            .with_fs(&r.store, &id, |fs| {
                let stop = &stop;
                async move { fs.walk_until("/g", 10, stop).await }
            })
            .await
            .unwrap_err();
        assert_eq!(e.to_string(), "cancelled");
        assert_eq!(r.pool.connects(), 1);
        r.pool.fs(&r.store, &id).await.unwrap();
        assert_eq!(r.pool.connects(), 1, "the session was thrown away");
    }

    #[tokio::test]
    async fn a_retrying_file_survives_dropped_reads_but_not_a_lost_server() {
        let mem = Arc::new(MemFs::new(&[("/a", b"hello")]));
        let r = testing::remote_with_shared(Arc::clone(&mem), None);
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        let raw = r
            .pool
            .fs(&r.store, &id)
            .await
            .unwrap()
            .open("/a")
            .await
            .unwrap();
        let f = retrying(
            Arc::clone(&r.pool),
            Arc::clone(&r.store),
            id.clone(),
            "/a".into(),
            raw,
            Backoff::instant(),
        );
        mem.fail_next_reads(3);
        assert_eq!(f.read_at(0, 5).await.unwrap(), b"hello");
        mem.fail_next_reads(4);
        assert!(f.read_at(0, 5).await.is_err());
    }

    /// Files read side by side that lose the connection together share one new sign-in; each used to
    /// throw the others' away, one sign-in per file and try.
    #[tokio::test]
    async fn files_that_lose_the_connection_together_sign_in_once() {
        let mem = Arc::new(MemFs::new(&[("/a", b"hello")]));
        let r = testing::remote_with_shared(Arc::clone(&mem), None);
        let id = r
            .store
            .add(conn("NAS", Protocol::Ftp), Secret::None)
            .unwrap()
            .conn
            .id;
        let fs = r.pool.fs(&r.store, &id).await.unwrap();
        let mut files = Vec::new();
        for _ in 0..8 {
            files.push(retrying(
                Arc::clone(&r.pool),
                Arc::clone(&r.store),
                id.clone(),
                "/a".into(),
                fs.open("/a").await.unwrap(),
                Backoff::instant(),
            ));
        }
        assert_eq!(r.pool.connects(), 1);
        mem.fail_next_reads(8);
        let all = futures_util::future::join_all(files.iter().map(|f| f.read_at(0, 5))).await;
        assert!(all.iter().all(|b| b.as_deref().unwrap() == b"hello"));
        assert_eq!(r.pool.connects(), 2, "one new sign-in for all of them");
    }

    /// A server that says no, slowly, and counts how often it was asked.
    struct SlowNo(Arc<AtomicUsize>);

    #[async_trait::async_trait]
    impl Connector for SlowNo {
        async fn connect(
            &self,
            _: &Connection,
            _: &Secret,
        ) -> Result<Arc<dyn RemoteFs>, RemoteError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(100)).await;
            Err(RemoteError::Unreachable("off".into()))
        }
    }

    #[tokio::test]
    async fn readers_that_wait_for_a_failed_sign_in_share_its_answer() {
        let asked = Arc::new(AtomicUsize::new(0));
        let store = Store::open(&crate::remote::store::test_dir()).unwrap();
        let pool = Pool::new(Box::new(SlowNo(Arc::clone(&asked))));
        let id = store
            .add(conn("NAS", Protocol::Ftp), Secret::None)
            .unwrap()
            .conn
            .id;
        let all = futures_util::future::join_all((0..8).map(|_| pool.fs(&store, &id))).await;
        assert!(all
            .iter()
            .all(|r| matches!(r, Err(RemoteError::Unreachable(_)))));
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        // Someone who asks afterwards gets a fresh try.
        assert!(pool.fs(&store, &id).await.is_err());
        assert_eq!(asked.load(Ordering::SeqCst), 2);
    }

    /// A file replaced while the connection was away is not carried on with.
    #[tokio::test]
    async fn a_file_that_changed_size_across_a_reconnect_fails_the_read() {
        let mem = Arc::new(MemFs::new(&[("/a", b"hello")]));
        let r = testing::remote_with_shared(Arc::clone(&mem), None);
        let id = r
            .store
            .add(conn("NAS", Protocol::Smb), Secret::None)
            .unwrap()
            .conn
            .id;
        let fs = r.pool.fs(&r.store, &id).await.unwrap();
        let raw = fs.open("/a").await.unwrap();
        let f = retrying(
            Arc::clone(&r.pool),
            Arc::clone(&r.store),
            id.clone(),
            "/a".into(),
            raw,
            Backoff::instant(),
        );
        mem.add(&[("/a", b"hello, world")]);
        mem.fail_next_reads(1);
        let e = f.read_at(0, 5).await.unwrap_err();
        assert!(e.to_string().contains("changed on the server"), "{e}");
        // The same size again: the read goes on.
        mem.add(&[("/a", b"HELLO")]);
        mem.fail_next_reads(1);
        assert_eq!(f.read_at(0, 5).await.unwrap(), b"HELLO");
    }
}
