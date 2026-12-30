//! Saved connections, kept in `<data>/connections.json`, with each secret (password or SSH key)
//! encrypted by a per-install key in `<data>/connections.key`. Nothing outside this module ever
//! sees a secret except the connector that signs in with it; the API reports `has_secret` only.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Smb,
    Ftp,
    Ftps,
    Sftp,
    /// WebDAV over plain HTTP.
    Webdav,
    /// WebDAV over HTTPS.
    Webdavs,
    /// NFSv3. `share` is the export; `user` a user and group ID, `1000:1000`.
    Nfs,
    /// Google Drive, read only. `user` is the person's own client ID (here and for the three
    /// below); the client secret and the sign-in's tokens are a [`Secret::Cloud`].
    Gdrive,
    /// OneDrive, read only.
    Onedrive,
    /// Baidu Pan, read only. `share` is the app's name: its folder is all the app may open.
    Baidu,
    /// Dropbox, read only.
    Dropbox,
}

impl Protocol {
    /// The cloud drive this is, if it is one.
    pub fn cloud(&self) -> Option<super::cloud::Service> {
        use super::cloud::Service;
        Some(match self {
            Protocol::Gdrive => Service::Google,
            Protocol::Onedrive => Service::OneDrive,
            Protocol::Baidu => Service::Baidu,
            Protocol::Dropbox => Service::Dropbox,
            _ => return None,
        })
    }
}

pub fn default_port(p: &Protocol) -> u16 {
    match p {
        Protocol::Smb => 445,
        Protocol::Ftp | Protocol::Ftps => 21,
        Protocol::Sftp => 22,
        Protocol::Webdav => 80,
        Protocol::Webdavs => 443,
        Protocol::Nfs => 2049,
        Protocol::Gdrive | Protocol::Onedrive | Protocol::Baidu | Protocol::Dropbox => 443,
    }
}

/// The WebDAV User-Agent used when a connection leaves its optional value blank.
pub const DEFAULT_USER_AGENT: &str = "ps5upload";
/// Longest custom WebDAV User-Agent accepted by the engine, in bytes/characters.
pub const MAX_USER_AGENT_LEN: usize = 256;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Connection {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub protocol: Protocol,
    pub host: String,
    pub port: u16,
    /// SMB only: the share the paths live in.
    #[serde(default)]
    pub share: String,
    /// Empty = guest (SMB) or anonymous (FTP).
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub start_path: String,
    /// SFTP and FTP: paths are the server's own, from its `/` (as an SSH or FTP client shows
    /// them), so the start folder and browsing can be anywhere the account may read. Off (every
    /// connection saved before 9.11, which the missing field reads as): paths are under the
    /// folder the server signs in to, so `/` is that folder and nothing above it is reachable.
    /// Links saved under those paths stay valid only while it is off.
    #[serde(default)]
    pub from_root: bool,
    /// SFTP: the host-key fingerprint the user accepted ("SHA256:…").
    #[serde(default)]
    pub host_key: Option<String>,
    /// WebDAV over HTTPS: accept the server's certificate without verifying it (a NAS with a
    /// self-signed certificate). Never a default.
    #[serde(default)]
    pub insecure_tls: bool,
    /// WebDAV only: an optional custom User-Agent. Missing, `null` or omitted from the file means
    /// the built-in default (`ps5upload`), so connections saved by older versions need no rewrite.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_agent: Option<String>,
}

impl Connection {
    /// The effective User-Agent for a WebDAV request. Other protocols never read this field.
    pub fn webdav_user_agent(&self) -> &str {
        self.user_agent.as_deref().unwrap_or(DEFAULT_USER_AGENT)
    }
}

/// Validate and canonicalize a submitted WebDAV User-Agent. Only printable ASCII is accepted:
/// this rejects CR, LF, NUL and every other control character (including tabs), as well as
/// non-ASCII text that could not be sent verbatim in an HTTP header. Surrounding whitespace is
/// removed; a blank value means "use the default".
pub(crate) fn normalize_webdav_user_agent(raw: &str) -> Result<Option<String>, String> {
    if raw.chars().any(char::is_control) {
        return Err("User-Agent must not contain control characters.".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_USER_AGENT_LEN {
        return Err(format!(
            "User-Agent must be at most {MAX_USER_AGENT_LEN} characters."
        ));
    }
    if !trimmed.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
        return Err("User-Agent may contain only printable ASCII characters.".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

/// Keep the field WebDAV-only and safe regardless of which code path saves the connection.
fn canonicalize_user_agent(conn: &mut Connection) {
    conn.user_agent = if matches!(conn.protocol, Protocol::Webdav | Protocol::Webdavs) {
        conn.user_agent
            .as_deref()
            .and_then(|raw| normalize_webdav_user_agent(raw).ok().flatten())
    } else {
        None
    };
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Secret {
    None,
    Password {
        password: String,
    },
    Key {
        pem: String,
        passphrase: Option<String>,
    },
    /// A cloud drive: the secret of the person's own app there (empty where there is none), and
    /// the sign-in, once there is one.
    Cloud {
        #[serde(default)]
        client_secret: String,
        #[serde(default)]
        tokens: Option<Tokens>,
        /// There was a sign-in, and the service no longer takes it.
        #[serde(default)]
        ended: bool,
    },
}

/// A sign-in at a cloud drive.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Tokens {
    pub access: String,
    pub refresh: String,
    /// When `access` ends, in Unix seconds.
    pub expires_at: i64,
    /// Whom it is, when the service told.
    #[serde(default)]
    pub account: Option<String>,
}

/// Never the tokens themselves, wherever a value is printed.
impl std::fmt::Debug for Tokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Tokens(until {})", self.expires_at)
    }
}

impl Secret {
    /// The sign-in at a cloud drive, when there is one.
    pub fn tokens(&self) -> Option<&Tokens> {
        match self {
            Secret::Cloud { tokens, .. } => tokens.as_ref(),
            _ => None,
        }
    }

    /// The strings that must never appear in anything shown or logged.
    pub fn sensitive(&self) -> Vec<&str> {
        match self {
            Secret::None => vec![],
            Secret::Password { password } => vec![password.as_str()],
            Secret::Key { pem, passphrase } => {
                let mut v = vec![pem.as_str()];
                if let Some(p) = passphrase {
                    v.push(p.as_str());
                }
                v
            }
            Secret::Cloud {
                client_secret,
                tokens,
                ..
            } => {
                let mut v = vec![client_secret.as_str()];
                if let Some(t) = tokens {
                    v.extend([t.access.as_str(), t.refresh.as_str()]);
                }
                v
            }
        }
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect()
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct ConnectionView {
    #[serde(flatten)]
    pub conn: Connection,
    pub has_secret: bool,
    /// Cloud drives only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cloud: Option<CloudView>,
}

/// A cloud drive's sign-in as the app shows it.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct CloudView {
    /// `none`, `ok`, or `again` when it expired or was withdrawn.
    pub sign_in: &'static str,
    pub account: Option<String>,
}

pub struct Store {
    dir: PathBuf,
    key: [u8; 32],
    state: Mutex<Vec<(Connection, Secret)>>,
    /// What the sessions of one cloud drive share (one refresh at a time, listings, waits).
    clouds: Mutex<std::collections::HashMap<String, std::sync::Arc<super::cloud::Shared>>>,
}

/// Where the engine keeps large temporary copies: a package uploaded from a browser, a folder copied
/// from a saved server for Convert. `PS5UPLOAD_STAGING_DIR`, else the data folder. Not the OS temp
/// folder: in the Docker image that is the container's own layer (no volume, it survives restarts
/// and fills the Docker Desktop VM's disk), and on Fedora and Arch desktops it is RAM. Neither is a
/// place for tens of gigabytes.
pub fn staging_root() -> PathBuf {
    let pinned = std::env::var_os("PS5UPLOAD_STAGING_DIR");
    // A test's copies stay in a temp folder of the test process's own (removed when it exits),
    // not in the user's data folder.
    if cfg!(test) && pinned.as_ref().is_none_or(|v| v.is_empty()) {
        return crate::test_scratch(
            std::env::temp_dir().join(format!("ps5upload-staging-{}", std::process::id())),
        );
    }
    staging_root_from(pinned, ps5upload_core::state_dir::state_dir())
}

fn staging_root_from(pinned: Option<std::ffi::OsString>, data: Option<PathBuf>) -> PathBuf {
    match pinned.filter(|v| !v.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => data
            .map(|d| d.join("staging"))
            .unwrap_or_else(std::env::temp_dir),
    }
}

/// On disk: each secret is `base64(nonce || ciphertext)` of the JSON-encoded [`Secret`].
#[derive(Serialize, Deserialize)]
struct Stored {
    #[serde(flatten)]
    conn: Connection,
    #[serde(default)]
    secret: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct FileShape {
    version: u32,
    connections: Vec<Stored>,
}

impl Store {
    /// Load `<dir>/connections.json` (missing = empty) with the key in `<dir>/connections.key`
    /// (created on first use, readable by this user only).
    pub fn open(dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(dir).map_err(|e| {
            anyhow::anyhow!(crate::state_io::describe("saved connections", dir, &e))
        })?;
        let key = load_or_create_key(&dir.join("connections.key"))?;
        let path = dir.join("connections.json");
        let mut state = Vec::new();
        if path.exists() {
            let bytes = std::fs::read(&path).map_err(|e| {
                anyhow::anyhow!(crate::state_io::describe("saved connections", &path, &e))
            })?;
            for st in parse_or_set_aside(&path, &bytes)?.connections {
                // A secret that no longer decrypts (key replaced) is dropped, not guessed at:
                // the user re-enters it, and the connection itself survives.
                let secret = st
                    .secret
                    .as_deref()
                    .and_then(|blob| decrypt(&key, blob))
                    .unwrap_or(Secret::None);
                let mut conn = st.conn;
                // Saved before 10.7.3 with folders in Share: fixed the way the form now does.
                if conn.protocol == Protocol::Smb {
                    (conn.share, conn.start_path) =
                        super::api::split_share(&conn.share, &conn.start_path);
                }
                // User-Agent belongs only to WebDAV. Ignore a stale or hand-edited value on
                // another protocol, and fall back to the default if an older file holds one
                // that cannot safely be sent as an HTTP header.
                canonicalize_user_agent(&mut conn);
                state.push((conn, secret));
            }
        }
        Ok(Self {
            dir: dir.to_path_buf(),
            key,
            state: Mutex::new(state),
            clouds: Mutex::default(),
        })
    }

    pub fn list(&self) -> Vec<ConnectionView> {
        self.lock().iter().map(|(c, s)| view(c, s)).collect()
    }

    pub fn get(&self, id: &str) -> Option<(Connection, Secret)> {
        self.lock().iter().find(|(c, _)| c.id == id).cloned()
    }

    pub fn add(&self, mut conn: Connection, secret: Secret) -> anyhow::Result<ConnectionView> {
        canonicalize_user_agent(&mut conn);
        let mut st = self.lock();
        conn.id = new_id(&conn.name, &st);
        let old = st.clone();
        st.push((conn.clone(), secret.clone()));
        self.commit(&mut st, old)?;
        Ok(view(&conn, &secret))
    }

    /// `None` keeps the stored secret.
    pub fn update(
        &self,
        id: &str,
        mut conn: Connection,
        secret: Option<Secret>,
    ) -> anyhow::Result<ConnectionView> {
        canonicalize_user_agent(&mut conn);
        let mut st = self.lock();
        let old = st.clone();
        let slot = st
            .iter_mut()
            .find(|(c, _)| c.id == id)
            .ok_or_else(|| anyhow::anyhow!("no connection {id}"))?;
        conn.id = id.to_string();
        // A changed server or protocol invalidates the accepted host key.
        let moved = slot.0.host != conn.host
            || slot.0.port != conn.port
            || slot.0.protocol != conn.protocol;
        let other_machine = !same_machine(&slot.0, &conn);
        if moved {
            conn.host_key = None;
        } else if conn.host_key.is_none() {
            conn.host_key = slot.0.host_key.clone();
        }
        slot.0 = conn.clone();
        match secret {
            // A new client secret for the same app: its sign-in goes on.
            Some(Secret::Cloud {
                client_secret,
                tokens: None,
                ..
            }) if !other_machine => {
                slot.1 = Secret::Cloud {
                    client_secret,
                    tokens: slot.1.tokens().cloned(),
                    ended: matches!(slot.1, Secret::Cloud { ended: true, .. }),
                }
            }
            Some(s) => slot.1 = s,
            None if other_machine => slot.1 = Secret::None,
            None => {}
        }
        let v = view(&slot.0, &slot.1);
        self.commit(&mut st, old)?;
        self.forget_cloud(id);
        Ok(v)
    }

    pub fn remove(&self, id: &str) -> anyhow::Result<()> {
        let mut st = self.lock();
        let old = st.clone();
        st.retain(|(c, _)| c.id != id);
        if st.len() == old.len() {
            anyhow::bail!("no connection {id}");
        }
        self.commit(&mut st, old)?;
        self.forget_cloud(id);
        Ok(())
    }

    /// Puts `new` (or no sign-in) in the place of a cloud drive's sign-in, on disk first. With
    /// `replacing`, only while the saved refresh token is still that one: a refresh that ends after
    /// the person signed out, or in again, must not bring the old sign-in back. `by_service`: a sign-in taken away was ended
    /// there, not by the person here. Whether anything was changed.
    pub fn set_tokens(
        &self,
        id: &str,
        replacing: Option<&str>,
        new: Option<Tokens>,
        by_service: bool,
    ) -> anyhow::Result<bool> {
        let mut st = self.lock();
        let old = st.clone();
        let Some((_, Secret::Cloud { tokens, ended, .. })) =
            st.iter_mut().find(|(c, _)| c.id == id)
        else {
            return Ok(false);
        };
        if replacing.is_some_and(|r| tokens.as_ref().is_none_or(|t| t.refresh != r)) {
            return Ok(false);
        }
        *ended = new.is_none() && by_service;
        *tokens = new;
        self.commit(&mut st, old)?;
        Ok(true)
    }

    /// What the sessions of the cloud drive `id` share.
    pub(crate) fn cloud(&self, id: &str) -> std::sync::Arc<super::cloud::Shared> {
        let mut all = self.clouds.lock().unwrap_or_else(|e| e.into_inner());
        std::sync::Arc::clone(all.entry(id.to_string()).or_default())
    }

    /// Drops the listings and addresses kept for the cloud drive `id`, and stops its sign-in. The
    /// rest stays: a refresh under way must still keep a second one from starting.
    pub(crate) fn forget_cloud(&self, id: &str) {
        let all = self.clouds.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(shared) = all.get(id) {
            shared.clear();
            shared.stop_sign_in();
        }
    }

    pub fn set_host_key(&self, id: &str, fingerprint: &str) -> anyhow::Result<()> {
        let mut st = self.lock();
        let old = st.clone();
        let slot = st
            .iter_mut()
            .find(|(c, _)| c.id == id)
            .ok_or_else(|| anyhow::anyhow!("no connection {id}"))?;
        slot.0.host_key = Some(fingerprint.to_string());
        self.commit(&mut st, old)
    }

    /// Saves the changed list, and puts `old` back when the file could not be written: a change
    /// that was reported as failed must not work until the next restart and then be gone.
    fn commit(
        &self,
        st: &mut Vec<(Connection, Secret)>,
        old: Vec<(Connection, Secret)>,
    ) -> anyhow::Result<()> {
        if let Err(e) = self.save(st) {
            *st = old;
            return Err(e);
        }
        Ok(())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<(Connection, Secret)>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save(&self, st: &[(Connection, Secret)]) -> anyhow::Result<()> {
        let shape = FileShape {
            version: 1,
            connections: st
                .iter()
                .map(|(c, s)| {
                    Ok(Stored {
                        conn: c.clone(),
                        secret: match s {
                            Secret::None => None,
                            s => Some(encrypt(&self.key, s)?),
                        },
                    })
                })
                .collect::<anyhow::Result<_>>()?,
        };
        let path = self.dir.join("connections.json");
        replace_private(&path, &serde_json::to_vec_pretty(&shape)?)
    }
}

/// Whether a password saved for `saved` may be sent to `conn`. It belongs to that machine and must
/// not go to a different one; a port fix or a host spelt in another case is still the same machine.
pub(crate) fn same_machine(saved: &Connection, conn: &Connection) -> bool {
    saved.host.trim().eq_ignore_ascii_case(conn.host.trim())
        && saved.protocol == conn.protocol
        // A cloud drive's secret and sign-in belong to one app there.
        && (saved.protocol.cloud().is_none() || saved.user == conn.user)
}

fn view(c: &Connection, s: &Secret) -> ConnectionView {
    ConnectionView {
        conn: c.clone(),
        has_secret: match s {
            Secret::None => false,
            Secret::Cloud { client_secret, .. } => !client_secret.is_empty(),
            _ => true,
        },
        cloud: c.protocol.cloud().map(|_| CloudView {
            sign_in: match s {
                _ if s.tokens().is_some() => "ok",
                Secret::Cloud { ended: true, .. } => "again",
                _ => "none",
            },
            account: s.tokens().and_then(|t| t.account.clone()),
        }),
    }
}

/// A readable, stable id: a slug of the name plus four hex digits.
fn new_id(name: &str, taken: &[(Connection, Secret)]) -> String {
    let slug: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug = if slug.is_empty() {
        "server".to_string()
    } else {
        slug.chars().take(40).collect()
    };
    loop {
        let mut r = [0u8; 2];
        let _ = getrandom::fill(&mut r);
        let id = format!("{slug}-{:02x}{:02x}", r[0], r[1]);
        if !taken.iter().any(|(c, _)| c.id == id) {
            return id;
        }
    }
}

/// The file parsed, or an empty store when it is not ours to read: a file that cannot be parsed
/// would otherwise fail every use of saved connections, with no way out in the app. It stays beside
/// the store under another name, so nothing is lost.
fn parse_or_set_aside(path: &Path, bytes: &[u8]) -> anyhow::Result<FileShape> {
    match serde_json::from_slice(bytes) {
        Ok(shape) => Ok(shape),
        Err(e) => {
            let aside = path.with_extension(format!("json.bad-{}", crate::now_ms()));
            std::fs::rename(path, &aside).map_err(|io| {
                anyhow::anyhow!(crate::state_io::describe("saved connections", path, &io))
            })?;
            crate::log_warn!(
                "saved connections: {} could not be read ({e}), kept as {}; starting empty",
                path.display(),
                aside.display()
            );
            Ok(FileShape {
                version: 1,
                connections: Vec::new(),
            })
        }
    }
}

/// The key that encrypts this engine's secrets at rest. Made only when there is none: a file that
/// cannot be read right now, or one that is damaged, is an error and stays untouched, because a
/// new key would silently lose every saved password.
pub(crate) fn load_or_create_key(path: &Path) -> anyhow::Result<[u8; 32]> {
    // Two first callers (the store, the settings backups) must not each make a key.
    static MAKING: Mutex<()> = Mutex::new(());
    let _making = MAKING.lock().unwrap_or_else(|e| e.into_inner());
    match std::fs::read(path) {
        Ok(bytes) => <[u8; 32]>::try_from(bytes.as_slice()).map_err(|_| {
            anyhow::anyhow!(
                "{} is damaged ({} bytes, not 32), so saved passwords cannot be read. Restore the \
                 file, or delete it and type the passwords again.",
                path.display(),
                bytes.len()
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut key = [0u8; 32];
            getrandom::fill(&mut key).map_err(|e| anyhow::anyhow!("reading OS randomness: {e}"))?;
            replace_private(path, &key)?;
            Ok(key)
        }
        Err(e) => Err(anyhow::anyhow!(crate::state_io::describe(
            "saved connections",
            path,
            &e
        ))),
    }
}

/// Writes `path` whole or not at all: a crash leaves the old file (or none), never a part of one.
/// Readable by this user only.
pub(crate) fn replace_private(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    let describe = |p: &Path, e: std::io::Error| {
        anyhow::anyhow!(crate::state_io::describe("saved connections", p, &e))
    };
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    // A leftover keeps its old mode through `open`; the mode below applies only to a new file.
    let _ = std::fs::remove_file(&tmp);
    write_private(&tmp, bytes).map_err(|e| describe(&tmp, e))?;
    std::fs::rename(&tmp, path).map_err(|e| describe(path, e))
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(bytes)?;
    f.sync_all()
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut f = std::fs::File::create(path)?;
    f.write_all(bytes)?;
    f.sync_all()
}

/// `base64(nonce || ciphertext)` of `plain`.
pub(crate) fn seal(key: &[u8; 32], plain: &[u8]) -> anyhow::Result<String> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
    use base64::Engine;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow::anyhow!("{e}"))?;
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|e| anyhow::anyhow!("reading OS randomness: {e}"))?;
    let sealed = cipher
        .encrypt(&Nonce::from(nonce), plain)
        .map_err(|_| anyhow::anyhow!("could not encrypt the secret"))?;
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&sealed);
    Ok(base64::engine::general_purpose::STANDARD.encode(blob))
}

/// What [`seal`] sealed; `None` for anything else, or under another key.
pub(crate) fn open_sealed(key: &[u8; 32], blob: &str) -> Option<Vec<u8>> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(blob)
        .ok()?;
    if bytes.len() < 12 {
        return None;
    }
    let (nonce, sealed) = bytes.split_at(12);
    let nonce: [u8; 12] = nonce.try_into().ok()?;
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    cipher.decrypt(&Nonce::from(nonce), sealed).ok()
}

fn encrypt(key: &[u8; 32], secret: &Secret) -> anyhow::Result<String> {
    seal(key, &serde_json::to_vec(secret)?)
}

fn decrypt(key: &[u8; 32], blob: &str) -> Option<Secret> {
    serde_json::from_slice(&open_sealed(key, blob)?).ok()
}

#[cfg(test)]
pub(crate) fn test_dir() -> PathBuf {
    let d = crate::test_tmp::temp_path(format!("ps5upload-remote-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[cfg(test)]
pub(crate) fn conn(name: &str, protocol: Protocol) -> Connection {
    Connection {
        id: String::new(),
        name: name.into(),
        port: default_port(&protocol),
        protocol,
        host: "10.0.0.5".into(),
        share: "games".into(),
        user: "me".into(),
        start_path: String::new(),
        from_root: false,
        host_key: None,
        insecure_tls: false,
        user_agent: None,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn staging_goes_where_it_is_told_else_beside_the_engines_data() {
        let data = || Some(std::path::PathBuf::from("/data/.ps5upload"));
        assert_eq!(
            super::staging_root_from(Some("/big/disk".into()), data()),
            std::path::PathBuf::from("/big/disk")
        );
        assert_eq!(
            super::staging_root_from(Some("".into()), data()),
            std::path::PathBuf::from("/data/.ps5upload/staging")
        );
        assert_eq!(super::staging_root_from(None, None), std::env::temp_dir());
    }

    use super::*;

    fn pw(p: &str) -> Secret {
        Secret::Password { password: p.into() }
    }

    #[test]
    fn stores_connections_and_keeps_secrets_encrypted() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let v = s.add(conn("NAS", Protocol::Smb), pw("hunter2")).unwrap();
        assert!(v.has_secret);
        assert!(!v.conn.id.is_empty());
        let raw = std::fs::read_to_string(dir.join("connections.json")).unwrap();
        assert!(
            !raw.contains("hunter2"),
            "secret must not be stored in the clear"
        );
        assert!(raw.contains("NAS"));
        let s2 = Store::open(&dir).unwrap();
        assert_eq!(s2.get(&v.conn.id).unwrap().1, pw("hunter2"));
    }

    #[test]
    fn an_edit_without_a_secret_keeps_the_old_one() {
        let s = Store::open(&test_dir()).unwrap();
        let v = s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
        let mut c = v.conn.clone();
        c.name = "Home NAS".into();
        s.update(&c.id, c.clone(), None).unwrap();
        assert_eq!(s.get(&c.id).unwrap().1, pw("pw"));
        assert_eq!(s.list()[0].conn.name, "Home NAS");
        s.update(&c.id, c.clone(), Some(Secret::None)).unwrap();
        assert!(!s.list()[0].has_secret);
    }

    #[test]
    fn webdav_user_agent_normalizes_blank_whitespace_and_enforces_header_safety() {
        assert_eq!(DEFAULT_USER_AGENT, "ps5upload");
        assert_eq!(super::normalize_webdav_user_agent(""), Ok(None));
        assert_eq!(super::normalize_webdav_user_agent("   "), Ok(None));
        assert_eq!(
            super::normalize_webdav_user_agent("  LivingRoom/2.0 (PC)  "),
            Ok(Some("LivingRoom/2.0 (PC)".into()))
        );
        for unsafe_value in [
            "Agent\rInjected",
            "Agent\nInjected",
            "Agent\r\nInjected: yes",
            "Agent\0Injected",
            "Agent\tInjected",
            "Agent\u{7f}Injected",
            "Agent\u{85}Injected",
            "Agent/1.0 家庭",
        ] {
            assert!(
                super::normalize_webdav_user_agent(unsafe_value).is_err(),
                "{unsafe_value:?}"
            );
        }
        let longest = "A".repeat(MAX_USER_AGENT_LEN);
        assert_eq!(
            super::normalize_webdav_user_agent(&longest),
            Ok(Some(longest.clone()))
        );
        assert_eq!(
            super::normalize_webdav_user_agent(longest.trim_end()),
            Ok(Some(longest.clone()))
        );
        assert!(super::normalize_webdav_user_agent(&format!("{longest}A")).is_err());
    }

    #[test]
    fn webdav_user_agent_survives_restart_and_is_local_to_each_connection() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let mut dav = conn("Living room", Protocol::Webdavs);
        dav.user_agent = Some("  MyDav/1.0 (PC)  ".into());
        let first = s.add(dav, pw("hunter2")).unwrap();
        let plain = s
            .add(conn("Plain", Protocol::Webdav), Secret::None)
            .unwrap();
        assert_eq!(first.conn.user_agent.as_deref(), Some("MyDav/1.0 (PC)"));
        assert!(plain.conn.user_agent.is_none());
        assert_eq!(plain.conn.webdav_user_agent(), DEFAULT_USER_AGENT);
        let raw = std::fs::read_to_string(dir.join("connections.json")).unwrap();
        assert!(raw.contains("\"user_agent\": \"MyDav/1.0 (PC)\""), "{raw}");
        assert!(!raw.contains("hunter2"), "{raw}");
        drop(s);

        let s = Store::open(&dir).unwrap();
        let (saved, secret) = s.get(&first.conn.id).unwrap();
        assert_eq!(saved.user_agent.as_deref(), Some("MyDav/1.0 (PC)"));
        assert_eq!(secret, pw("hunter2"));
        assert!(s.get(&plain.conn.id).unwrap().0.user_agent.is_none());

        // Editing only the agent, with no new password, keeps the encrypted secret and changes
        // only this connection.
        let mut edited = saved;
        edited.user_agent = Some("MyDav/2.0".into());
        s.update(&first.conn.id, edited.clone(), None).unwrap();
        let raw = std::fs::read_to_string(dir.join("connections.json")).unwrap();
        assert!(raw.contains("\"user_agent\": \"MyDav/2.0\""), "{raw}");
        assert!(!raw.contains("MyDav/1.0"), "{raw}");
        assert_eq!(s.get(&first.conn.id).unwrap().1, pw("hunter2"));
        assert!(s.get(&plain.conn.id).unwrap().0.user_agent.is_none());

        // An explicitly blank edit restores the default and leaves no custom value on disk.
        edited.user_agent = Some("  ".into());
        s.update(&first.conn.id, edited, None).unwrap();
        let raw = std::fs::read_to_string(dir.join("connections.json")).unwrap();
        assert!(!raw.contains("\"user_agent\""), "{raw}");
        assert_eq!(
            s.get(&first.conn.id).unwrap().0.webdav_user_agent(),
            DEFAULT_USER_AGENT
        );
        assert_eq!(s.get(&first.conn.id).unwrap().1, pw("hunter2"));
    }

    #[test]
    fn webdav_user_agent_ignores_old_and_unsafe_files_and_never_saves_on_other_protocols() {
        let dir = test_dir();
        std::fs::write(
            dir.join("connections.json"),
            r#"{"version":1,"connections":[
                {"name":"Old WebDAV","protocol":"webdavs","host":"nas","port":443},
                {"name":"Old SMB","protocol":"smb","host":"nas","port":445,"user_agent":"stale-agent"},
                {"name":"Unsafe WebDAV","protocol":"webdav","host":"nas","port":80,"user_agent":"bad\r\nX-Evil: 1"}
            ]}"#,
        )
        .unwrap();
        let s = Store::open(&dir).unwrap();
        let saved = s.list();
        assert_eq!(saved.len(), 3);
        assert_eq!(saved[0].conn.webdav_user_agent(), DEFAULT_USER_AGENT);
        assert!(saved[1].conn.user_agent.is_none());
        assert_eq!(saved[2].conn.webdav_user_agent(), DEFAULT_USER_AGENT);

        // Store callers other than the HTTP form cannot persist stale fields or unsafe headers.
        for protocol in [
            Protocol::Smb,
            Protocol::Ftp,
            Protocol::Ftps,
            Protocol::Sftp,
            Protocol::Nfs,
        ] {
            let mut other = conn("Other", protocol.clone());
            other.user_agent = Some("must-not-be-saved".into());
            let added = s.add(other, Secret::None).unwrap();
            assert!(added.conn.user_agent.is_none(), "{protocol:?}");
        }
        let mut unsafe_dav = conn("Unsafe add", Protocol::Webdav);
        unsafe_dav.user_agent = Some("bad\nX-Evil: 1".into());
        let added = s.add(unsafe_dav, pw("still-secret")).unwrap();
        assert!(added.conn.user_agent.is_none());
        let mut stale = added.conn.clone();
        stale.user_agent = Some("stale-direct-update".into());
        stale.protocol = Protocol::Ftp;
        s.update(&stale.id, stale.clone(), None).unwrap();
        assert!(s.get(&stale.id).unwrap().0.user_agent.is_none());
        // Another protocol is another machine (same_machine): the saved secret is dropped.
        assert_eq!(s.get(&stale.id).unwrap().1, Secret::None);
        let raw = std::fs::read_to_string(dir.join("connections.json")).unwrap();
        assert!(!raw.contains("must-not-be-saved"), "{raw}");
        assert!(!raw.contains("stale-direct-update"), "{raw}");
        assert!(!raw.contains("X-Evil"), "{raw}");
        assert!(!raw.contains("still-secret"), "{raw}");
    }

    #[test]
    fn remove_and_host_key() {
        let s = Store::open(&test_dir()).unwrap();
        let a = s.add(conn("A", Protocol::Sftp), Secret::None).unwrap();
        let b = s.add(conn("B", Protocol::Ftp), Secret::None).unwrap();
        assert_ne!(a.conn.id, b.conn.id);
        s.set_host_key(&a.conn.id, "SHA256:abc").unwrap();
        assert_eq!(
            s.get(&a.conn.id).unwrap().0.host_key.as_deref(),
            Some("SHA256:abc")
        );
        s.remove(&a.conn.id).unwrap();
        assert!(s.get(&a.conn.id).is_none());
        assert_eq!(s.list().len(), 1);
        assert!(s.update("nope", conn("x", Protocol::Ftp), None).is_err());
    }

    #[test]
    fn a_wrong_key_cannot_read_the_secrets() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let v = s.add(conn("NAS", Protocol::Smb), pw("hunter2")).unwrap();
        std::fs::write(dir.join("connections.key"), [7u8; 32]).unwrap();
        let s2 = Store::open(&dir).unwrap();
        // The connection survives; its secret is gone rather than garbage.
        assert_eq!(s2.get(&v.conn.id).unwrap().1, Secret::None);
    }

    #[test]
    fn a_damaged_key_is_an_error_and_stays_as_it_is() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        s.add(conn("NAS", Protocol::Smb), pw("hunter2")).unwrap();
        let saved = std::fs::read(dir.join("connections.json")).unwrap();
        std::fs::write(dir.join("connections.key"), b"").unwrap();
        let e = Store::open(&dir)
            .err()
            .expect("a 0-byte key must not be replaced");
        assert!(
            e.to_string().contains("is damaged (0 bytes, not 32)"),
            "{e}"
        );
        assert!(std::fs::read(dir.join("connections.key"))
            .unwrap()
            .is_empty());
        assert_eq!(std::fs::read(dir.join("connections.json")).unwrap(), saved);
    }

    #[test]
    fn a_key_that_cannot_be_read_is_never_replaced() {
        // A read error other than "not there": here a folder in its place, as EIO or EACCES
        // would be. A new key would lose every saved password.
        let dir = test_dir();
        std::fs::create_dir(dir.join("connections.key")).unwrap();
        assert!(Store::open(&dir).is_err());
        assert!(dir.join("connections.key").is_dir());
    }

    #[test]
    fn a_key_is_written_whole_and_read_back_the_same() {
        let dir = test_dir();
        let path = dir.join("connections.key");
        let made = load_or_create_key(&path).unwrap();
        assert_eq!(load_or_create_key(&path).unwrap(), made);
        assert!(!dir.join("connections.key.tmp").exists());
    }

    #[test]
    fn a_damaged_connections_file_is_set_aside_and_the_store_opens_empty() {
        let dir = test_dir();
        std::fs::write(dir.join("connections.json"), b"{ not json").unwrap();
        let s = Store::open(&dir).unwrap();
        assert!(s.list().is_empty());
        assert!(!dir.join("connections.json").exists());
        let aside: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".bad-"))
            .collect();
        assert_eq!(aside.len(), 1);
        assert_eq!(std::fs::read(aside[0].path()).unwrap(), b"{ not json");
        // And it works from there.
        s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
        assert_eq!(Store::open(&dir).unwrap().list().len(), 1);
    }

    #[test]
    fn shares_saved_before_10_7_3_with_folders_in_them_are_fixed_on_load() {
        let dir = test_dir();
        std::fs::write(
            dir.join("connections.json"),
            r#"{"version":1,"connections":[{"id":"nas-1","name":"NAS","protocol":"smb",
                "host":"nas","port":445,"share":"Media/Games/PS5","user":"me",
                "start_path":"/x"}]}"#,
        )
        .unwrap();
        let (c, _) = Store::open(&dir).unwrap().get("nas-1").unwrap();
        assert_eq!(c.share, "Media");
        assert_eq!(c.start_path, "/Games/PS5/x");
    }

    #[test]
    fn a_port_or_the_hosts_capitals_are_still_the_same_machine() {
        let saved = conn("NAS", Protocol::Smb);
        let same = |edit: &dyn Fn(&mut Connection)| {
            let mut c = saved.clone();
            edit(&mut c);
            same_machine(&saved, &c)
        };
        assert!(same(&|_| {}));
        assert!(same(&|c| c.host = format!(" {} ", c.host.to_uppercase())));
        assert!(same(&|c| c.port = 4450));
        assert!(!same(&|c| c.host = "evil.example".into()));
        assert!(!same(&|c| c.protocol = Protocol::Ftp));
    }

    #[cfg(unix)]
    #[test]
    fn the_connections_file_is_private_too() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
        let mode = std::fs::metadata(dir.join("connections.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn the_key_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_dir();
        Store::open(&dir).unwrap();
        let mode = std::fs::metadata(dir.join("connections.key"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}
