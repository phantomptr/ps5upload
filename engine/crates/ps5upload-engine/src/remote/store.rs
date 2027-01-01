//! Saved connections, kept in `<data>/connections.json`, with each secret (password or SSH key)
//! encrypted by a per-install key in `<data>/connections.key`. Nothing outside this module ever
//! sees a secret except the connector that signs in with it; the API reports `has_secret` only.
//!
//! Cloud drives are kept the same way in a file of their own beside it, `connections-cloud.json`.
//! Versions before 14.0.21 do not know their protocols, and a `connections.json` they cannot read
//! is set aside whole, with every server in it: so that file only ever holds what they read.
//!
//! From 14.0.21 on, an entry this version cannot read (a protocol, or a kind of secret, that a
//! newer one brought) is that newer version's: it is not shown, and stays in its file as it is.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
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

/// The servers' file, which every version reads.
const SERVERS_FILE: &str = "connections.json";
/// The cloud drives' file.
const CLOUD_FILE: &str = "connections-cloud.json";

pub struct Store {
    dir: PathBuf,
    key: [u8; 32],
    /// The servers, then the cloud drives, each in the order they were added: as their two files
    /// are read.
    state: Mutex<Vec<(Connection, Secret)>>,
    /// A connection was read from the file that is not its own (a cloud drive in
    /// `connections.json`, as a build before the two files wrote it): the next save puts it right.
    misplaced: AtomicBool,
    /// The cloud drives' file lacks a renewed sign-in that could not be written.
    unwritten: AtomicBool,
    /// What a newer version wrote into the servers' file and into the cloud drives', and this one
    /// cannot read: as it was read, in its place among that file's other entries, and written back
    /// with every save of the file. Empty for a file that holds nothing of the kind.
    newer: [Vec<Slot>; 2],
    /// The IDs of those entries: no connection made here is given one of them.
    newer_ids: std::collections::HashSet<String>,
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

#[derive(Serialize)]
struct FileShape<'a> {
    version: u32,
    connections: Vec<Entry<'a>>,
}

/// One entry of a file as it is written: a connection of this version, or what a newer version
/// wrote there, untouched.
#[derive(Serialize)]
#[serde(untagged)]
enum Entry<'a> {
    Ours(Box<Stored>),
    Newer(&'a serde_json::Value),
}

/// One entry of a file as it was read: a connection of this version by its ID, or an entry of a
/// newer version, whole.
enum Slot {
    Ours(String),
    Newer(serde_json::Value),
}

impl Store {
    /// Load `<dir>/connections.json` and `<dir>/connections-cloud.json` (missing = empty) with the
    /// key in `<dir>/connections.key` (created on first use, readable by this user only). Each
    /// file stands for itself: one that is damaged is set aside and costs only what was in it.
    pub fn open(dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(dir).map_err(|e| {
            anyhow::anyhow!(crate::state_io::describe("saved connections", dir, &e))
        })?;
        let key = load_or_create_key(&dir.join("connections.key"))?;
        let mut state: Vec<(Connection, Secret)> = Vec::new();
        // Cloud drives found in `connections.json`: they come last, after their own file's.
        let mut strays = Vec::new();
        let mut misplaced = false;
        let mut newer: [Vec<Slot>; 2] = Default::default();
        let mut newer_ids = std::collections::HashSet::new();
        for (file, clouds) in [(SERVERS_FILE, false), (CLOUD_FILE, true)] {
            let slots = &mut newer[usize::from(clouds)];
            for raw in read_file(&dir.join(file))? {
                let Some((mut conn, secret)) = understood(&key, &raw) else {
                    newer_ids.extend(raw["id"].as_str().map(str::to_string));
                    slots.push(Slot::Newer(raw));
                    continue;
                };
                // Saved before 10.7.3 with folders in Share: fixed the way the form now does.
                if conn.protocol == Protocol::Smb {
                    (conn.share, conn.start_path) =
                        super::api::split_share(&conn.share, &conn.start_path);
                }
                // User-Agent belongs only to WebDAV. Ignore a stale or hand-edited value on
                // another protocol, and fall back to the default if an older file holds one
                // that cannot safely be sent as an HTTP header.
                canonicalize_user_agent(&mut conn);
                let cloud = conn.protocol.cloud().is_some();
                misplaced |= cloud != clouds;
                if cloud && !clouds {
                    strays.push((conn, secret));
                    continue;
                }
                // An older version, which does not look into this file, gave a new server the
                // same ID: IDs are one of a kind over both files.
                if clouds && state.iter().any(|(c, _)| c.id == conn.id) {
                    conn.id = new_id(&conn.name, |id| {
                        state.iter().any(|(c, _)| c.id == id) || newer_ids.contains(id)
                    });
                    misplaced = true;
                }
                slots.push(Slot::Ours(conn.id.clone()));
                state.push((conn, secret));
            }
            // A file with nothing of a newer version in it is written as ever.
            if !slots.iter().any(|slot| matches!(slot, Slot::Newer(_))) {
                slots.clear();
            }
        }
        let kept = newer.each_ref().map(|slots| {
            let theirs = slots.iter().filter(|slot| matches!(slot, Slot::Newer(_)));
            theirs.count()
        });
        if kept != [0, 0] {
            // How many, never what: an entry holds an address and a name.
            crate::log_warn!(
                "saved connections in {}: {} in {SERVERS_FILE} and {} in {CLOUD_FILE} were made \
                 by a newer version of PS5Upload. They are kept as they are, and not shown by \
                 this one",
                dir.display(),
                kept[0],
                kept[1]
            );
        }
        for (conn, secret) in strays {
            // In its own file already: that one is the newer.
            if conn.id.is_empty() || !state.iter().any(|(c, _)| c.id == conn.id) {
                state.push((conn, secret));
            }
        }
        state.sort_by_key(|(c, _)| c.protocol.cloud().is_some());
        Ok(Self {
            dir: dir.to_path_buf(),
            key,
            state: Mutex::new(state),
            misplaced: AtomicBool::new(misplaced),
            unwritten: AtomicBool::new(false),
            newer,
            newer_ids,
            clouds: Mutex::default(),
        })
    }

    /// The folder the two files are in.
    #[cfg(test)]
    pub(crate) fn dir(&self) -> &Path {
        &self.dir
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
        conn.id = new_id(&conn.name, |id| {
            st.iter().any(|(c, _)| c.id == id) || self.newer_ids.contains(id)
        });
        let old = st.clone();
        // A server goes after the servers, in front of the cloud drives.
        let at = match conn.protocol.cloud() {
            Some(_) => st.len(),
            None => st
                .iter()
                .position(|(c, _)| c.protocol.cloud().is_some())
                .unwrap_or(st.len()),
        };
        st.insert(at, (conn.clone(), secret.clone()));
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
        // The two are kept in a file each, and a change is written to one file.
        if slot.0.protocol.cloud().is_some() != conn.protocol.cloud().is_some() {
            anyhow::bail!("{OTHER_KIND}");
        }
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
            // Another app at a cloud drive: its secret and sign-in go, the place for the new
            // app's sign-in stays.
            None if other_machine => slot.1 = no_secret(&slot.0.protocol),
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
    ///
    /// A renewed sign-in that can't be written (a full disk) is an error too, but goes on working
    /// and is written with the next change: where a refresh token works once, the old one is used up.
    pub fn set_tokens(
        &self,
        id: &str,
        replacing: Option<&str>,
        new: Option<Tokens>,
        by_service: bool,
    ) -> anyhow::Result<bool> {
        let mut st = self.lock();
        let old = st.clone();
        let Some((conn, secret)) = st.iter_mut().find(|(c, _)| c.id == id) else {
            return Ok(false);
        };
        // Saved without a secret, a cloud drive has a place for its sign-in all the same.
        if *secret == Secret::None {
            *secret = no_secret(&conn.protocol);
        }
        let Secret::Cloud { tokens, ended, .. } = secret else {
            return Ok(false);
        };
        if replacing.is_some_and(|r| tokens.as_ref().is_none_or(|t| t.refresh != r)) {
            return Ok(false);
        }
        *ended = new.is_none() && by_service;
        let renewed = replacing.is_some() && new.is_some();
        *tokens = new;
        if renewed {
            self.save(&st, &old)
                .inspect_err(|_| self.unwritten.store(true, Ordering::SeqCst))?;
        } else {
            self.commit(&mut st, old)?;
        }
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
        if let Err(e) = self.save(st, &old) {
            *st = old;
            return Err(e);
        }
        Ok(())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<(Connection, Secret)>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Writes the file whose connections are not as they were `before`. A change is to a server
    /// or to a cloud drive, so to one file, which is written whole or not at all. Both are written
    /// only to move connections out of the file that is not theirs: the cloud drives' file
    /// first, so that they are in it before they leave `connections.json`.
    fn save(
        &self,
        now: &[(Connection, Secret)],
        before: &[(Connection, Secret)],
    ) -> anyhow::Result<()> {
        let misplaced = self.misplaced.load(Ordering::SeqCst);
        let unwritten = self.unwritten.load(Ordering::SeqCst);
        for (file, cloud) in [(CLOUD_FILE, true), (SERVERS_FILE, false)] {
            if misplaced || (cloud && unwritten) || !kept_in(now, cloud).eq(kept_in(before, cloud))
            {
                let newer = &self.newer[usize::from(cloud)];
                self.write(file, newer, kept_in(now, cloud))?;
                if cloud {
                    self.unwritten.store(false, Ordering::SeqCst);
                }
            }
        }
        self.misplaced.store(false, Ordering::SeqCst);
        Ok(())
    }

    /// Writes `file` with the connections in `list`, and with what a newer version had in it
    /// (`newer`, the file as it was read) where it was: each such entry after the entries that
    /// were in front of it and are still there. A connection made since goes to the end.
    fn write<'a>(
        &self,
        file: &str,
        newer: &[Slot],
        list: impl Iterator<Item = &'a (Connection, Secret)>,
    ) -> anyhow::Result<()> {
        let ours = |(c, s): &(Connection, Secret)| -> anyhow::Result<Entry<'a>> {
            Ok(Entry::Ours(Box::new(Stored {
                conn: c.clone(),
                secret: match s {
                    Secret::None => None,
                    s => Some(encrypt(&self.key, s)?),
                },
            })))
        };
        let mut list: Vec<_> = list.map(Some).collect();
        let mut connections = Vec::with_capacity(list.len() + newer.len());
        for slot in newer {
            match slot {
                Slot::Newer(raw) => connections.push(Entry::Newer(raw)),
                // Removed since, or in the other file now: nothing in its place.
                Slot::Ours(id) => {
                    let still = list
                        .iter_mut()
                        .find(|e| e.is_some_and(|(c, _)| c.id == *id));
                    if let Some(entry) = still.and_then(Option::take) {
                        connections.push(ours(entry)?);
                    }
                }
            }
        }
        for entry in list.into_iter().flatten() {
            connections.push(ours(entry)?);
        }
        let shape = FileShape {
            version: 1,
            connections,
        };
        replace_private(&self.dir.join(file), &serde_json::to_vec_pretty(&shape)?)
    }
}

/// What a file holds: the cloud drives, or the servers.
fn kept_in(
    list: &[(Connection, Secret)],
    cloud: bool,
) -> impl Iterator<Item = &(Connection, Secret)> {
    list.iter()
        .filter(move |(c, _)| c.protocol.cloud().is_some() == cloud)
}

/// Why [`Store::update`] refuses to make a cloud drive of a server, or a server of a cloud drive.
pub(crate) const OTHER_KIND: &str =
    "A server can't be changed into a cloud drive, or a cloud drive into a server. Remove it and \
     add the other.";

/// What a connection holds when no secret was given for it, or the saved one can no longer be
/// read. A cloud drive always has a place for its sign-in.
pub(crate) fn no_secret(protocol: &Protocol) -> Secret {
    match protocol.cloud() {
        Some(_) => Secret::Cloud {
            client_secret: String::new(),
            tokens: None,
            ended: false,
        },
        None => Secret::None,
    }
}

/// The entries of the file at `path`: none when there is no such file, or when it is not ours to
/// read ([`parse_or_set_aside`]).
fn read_file(path: &Path) -> anyhow::Result<Vec<serde_json::Value>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = std::fs::read(path)
        .map_err(|e| anyhow::anyhow!(crate::state_io::describe("saved connections", path, &e)))?;
    parse_or_set_aside(path, &bytes)
}

/// The connection in one entry of a file, and its secret. `None` for an entry this version cannot
/// read: a newer one wrote it, with a protocol or a kind of secret that came later.
fn understood(key: &[u8; 32], raw: &serde_json::Value) -> Option<(Connection, Secret)> {
    let stored: Stored = serde_json::from_value(raw.clone()).ok()?;
    let secret = match stored.secret.as_deref().map(|blob| open_sealed(key, blob)) {
        // A secret that no longer decrypts (key replaced) is dropped, not guessed at: the user
        // re-enters it, and the connection itself survives.
        None | Some(None) => no_secret(&stored.conn.protocol),
        // One that does, and is nothing this version knows, was sealed by a newer one.
        Some(Some(plain)) => serde_json::from_slice(&plain).ok()?,
    };
    Some((stored.conn, secret))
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

/// A readable, stable id: a slug of the name plus four hex digits, and none that is `taken`.
fn new_id(name: &str, taken: impl Fn(&str) -> bool) -> String {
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
        if !taken(&id) {
            return id;
        }
    }
}

/// The file's entries, or none when it is not ours to read: a file that cannot be parsed would
/// otherwise fail every use of saved connections, with no way out in the app. It stays beside the
/// store under another name, so nothing is lost.
///
/// Only the list is asked for here. Its entries are read one by one ([`understood`]): one that a
/// newer version wrote must not cost the others.
fn parse_or_set_aside(path: &Path, bytes: &[u8]) -> anyhow::Result<Vec<serde_json::Value>> {
    #[derive(Deserialize)]
    struct Read {
        #[serde(rename = "version")]
        _version: u32,
        connections: Vec<serde_json::Value>,
    }
    match serde_json::from_slice::<Read>(bytes) {
        Ok(read) => Ok(read.connections),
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
            Ok(Vec::new())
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

    fn no_sign_in() -> Secret {
        Secret::Cloud {
            client_secret: String::new(),
            tokens: None,
            ended: false,
        }
    }

    fn sign_in() -> Tokens {
        Tokens {
            access: "access".into(),
            refresh: "refresh".into(),
            expires_at: 1,
            account: None,
        }
    }

    /// The wrong client ID first (Azure shows three IDs side by side), then the right one:
    /// OneDrive sends no secret, and the sign-in that follows must have a place to go.
    #[test]
    fn a_cloud_drive_can_be_signed_in_after_its_client_id_was_changed() {
        let s = Store::open(&test_dir()).unwrap();
        let v = s
            .add(conn("OneDrive", Protocol::Onedrive), no_sign_in())
            .unwrap();
        let mut c = v.conn.clone();
        c.user = "the-right-id".into();
        s.update(&c.id, c.clone(), None).unwrap();
        assert!(s.set_tokens(&c.id, None, Some(sign_in()), false).unwrap());
        assert_eq!(s.list()[0].cloud.as_ref().unwrap().sign_in, "ok");
        // The sign-in of the app before is not the new app's.
        c.user = "another-id".into();
        let v = s.update(&c.id, c.clone(), None).unwrap();
        assert_eq!(v.cloud.unwrap().sign_in, "none");
        assert!(s.get(&c.id).unwrap().1.tokens().is_none());
        // A server has no sign-in to keep.
        let nas = s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
        assert!(!s
            .set_tokens(&nas.conn.id, None, Some(sign_in()), false)
            .unwrap());
        assert_eq!(s.get(&nas.conn.id).unwrap().1, pw("pw"));
    }

    #[test]
    fn a_cloud_drive_whose_secret_can_no_longer_be_read_can_be_signed_in_again() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let v = s
            .add(conn("Drive", Protocol::Gdrive), no_sign_in())
            .unwrap();
        s.set_tokens(&v.conn.id, None, Some(sign_in()), false)
            .unwrap();
        std::fs::write(dir.join("connections.key"), [7u8; 32]).unwrap();
        let s = Store::open(&dir).unwrap();
        assert_eq!(s.list()[0].cloud.as_ref().unwrap().sign_in, "none");
        assert!(s
            .set_tokens(&v.conn.id, None, Some(sign_in()), false)
            .unwrap());
        assert_eq!(s.list()[0].cloud.as_ref().unwrap().sign_in, "ok");
    }

    fn drive(name: &str) -> Connection {
        Connection {
            host: String::new(),
            share: String::new(),
            user: "client-id".into(),
            ..conn(name, Protocol::Gdrive)
        }
    }

    fn signed_in() -> Secret {
        Secret::Cloud {
            client_secret: "s3cret-of-the-app".into(),
            tokens: Some(sign_in()),
            ended: false,
        }
    }

    /// `connections.json` as 14.0.20 and older read it: they know these protocols and no other,
    /// and a file they cannot read is set aside whole, with every server in it. The names in it.
    fn as_an_older_version_reads_it(dir: &Path) -> Vec<String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "lowercase")]
        enum Known {
            Smb,
            Ftp,
            Ftps,
            Sftp,
            Webdav,
            Webdavs,
            Nfs,
        }
        #[derive(Deserialize)]
        struct Saved {
            name: String,
            #[allow(dead_code)]
            protocol: Known,
        }
        #[derive(Deserialize)]
        struct File {
            connections: Vec<Saved>,
        }
        let raw = std::fs::read_to_string(dir.join("connections.json")).unwrap();
        for cloud in ["gdrive", "onedrive", "baidu", "dropbox"] {
            assert!(!raw.contains(cloud), "{raw}");
        }
        let file: File = serde_json::from_str(&raw).expect("an older version reads it");
        file.connections.into_iter().map(|c| c.name).collect()
    }

    fn names(s: &Store) -> Vec<String> {
        s.list().into_iter().map(|v| v.conn.name).collect()
    }

    #[test]
    fn cloud_drives_are_kept_in_a_file_of_their_own_that_older_versions_never_read() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let nas = s.add(conn("NAS", Protocol::Smb), pw("hunter2")).unwrap();
        // Before any cloud drive there is no second file.
        assert!(!dir.join(CLOUD_FILE).exists());
        let cloud = s.add(drive("Cloud"), signed_in()).unwrap();
        let ftp = s.add(conn("Box", Protocol::Ftps), pw("pw")).unwrap();
        // The servers, then the cloud drives: the same list before and after a restart.
        assert_eq!(names(&s), ["NAS", "Box", "Cloud"]);
        assert_eq!(as_an_older_version_reads_it(&dir), ["NAS", "Box"]);
        let kept = std::fs::read_to_string(dir.join(CLOUD_FILE)).unwrap();
        assert!(
            kept.contains("\"gdrive\"") && !kept.contains("NAS"),
            "{kept}"
        );
        for secret in ["s3cret-of-the-app", "access", "refresh", "hunter2"] {
            assert!(!kept.contains(secret), "{kept}");
        }
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS", "Box", "Cloud"]);
        assert_eq!(s.get(&nas.conn.id).unwrap().1, pw("hunter2"));
        assert_eq!(s.get(&ftp.conn.id).unwrap().1, pw("pw"));
        assert_eq!(s.get(&cloud.conn.id).unwrap().1, signed_in());
        // One list of IDs for both files.
        let another = s.add(drive("NAS"), no_sign_in()).unwrap();
        let ids: std::collections::HashSet<_> = s.list().into_iter().map(|v| v.conn.id).collect();
        assert_eq!(ids.len(), 4);
        assert!(another.conn.id.starts_with("nas-"));
    }

    #[cfg(unix)]
    #[test]
    fn the_cloud_drives_file_is_private_too() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        s.add(drive("Cloud"), signed_in()).unwrap();
        let mode = std::fs::metadata(dir.join(CLOUD_FILE)).unwrap();
        assert_eq!(mode.permissions().mode() & 0o777, 0o600);
    }

    /// Every secret is sealed anew when its file is written, so a file that is the same to the
    /// byte was not written.
    #[test]
    fn a_change_is_written_to_the_file_of_what_changed_and_no_other() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let nas = s.add(conn("NAS", Protocol::Sftp), pw("pw")).unwrap().conn;
        let cloud = s.add(drive("Cloud"), signed_in()).unwrap().conn;
        let read = |file: &str| std::fs::read(dir.join(file)).unwrap();
        let (servers, clouds) = (read(SERVERS_FILE), read(CLOUD_FILE));
        // A cloud drive's sign-in, its edit and its end.
        s.set_tokens(&cloud.id, None, None, true).unwrap();
        let mut renamed = cloud.clone();
        renamed.name = "Mine".into();
        s.update(&cloud.id, renamed, None).unwrap();
        s.remove(&cloud.id).unwrap();
        assert_eq!(read(SERVERS_FILE), servers);
        assert_ne!(read(CLOUD_FILE), clouds);
        assert!(!String::from_utf8(read(CLOUD_FILE))
            .unwrap()
            .contains("gdrive"));
        // A server's key, its edit and its end.
        let clouds = read(CLOUD_FILE);
        s.set_host_key(&nas.id, "SHA256:abc").unwrap();
        let mut moved = nas.clone();
        moved.port = 2222;
        s.update(&nas.id, moved, None).unwrap();
        s.remove(&nas.id).unwrap();
        assert_eq!(read(CLOUD_FILE), clouds);
        assert_ne!(read(SERVERS_FILE), servers);
        assert!(Store::open(&dir).unwrap().list().is_empty());
    }

    #[test]
    fn a_damaged_file_costs_only_what_was_in_it() {
        let asides = |dir: &Path| {
            let all = std::fs::read_dir(dir).unwrap().flatten();
            let mut names: Vec<_> = all
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.contains(".bad-"))
                .collect();
            names.sort();
            names
        };
        // The cloud drives' file: the servers stay.
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        s.add(conn("NAS", Protocol::Smb), pw("hunter2")).unwrap();
        s.add(drive("Cloud"), signed_in()).unwrap();
        std::fs::write(dir.join(CLOUD_FILE), b"{ not json").unwrap();
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS"]);
        assert_eq!(s.get(&s.list()[0].conn.id).unwrap().1, pw("hunter2"));
        assert_eq!(asides(&dir).len(), 1);
        assert!(asides(&dir)[0].starts_with("connections-cloud.json.bad-"));
        // And it works from there.
        s.add(drive("Again"), no_sign_in()).unwrap();
        assert_eq!(names(&Store::open(&dir).unwrap()), ["NAS", "Again"]);
        // Gone altogether: the same.
        std::fs::remove_file(dir.join(CLOUD_FILE)).unwrap();
        assert_eq!(names(&Store::open(&dir).unwrap()), ["NAS"]);

        // The servers' file: the cloud drives stay, with their sign-in.
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        s.add(conn("NAS", Protocol::Smb), pw("hunter2")).unwrap();
        let cloud = s.add(drive("Cloud"), signed_in()).unwrap();
        std::fs::write(dir.join(SERVERS_FILE), b"{ not json").unwrap();
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["Cloud"]);
        assert_eq!(s.get(&cloud.conn.id).unwrap().1, signed_in());
        assert!(asides(&dir)[0].starts_with("connections.json.bad-"));
        std::fs::remove_file(dir.join(SERVERS_FILE)).ok();
        assert_eq!(names(&Store::open(&dir).unwrap()), ["Cloud"]);
    }

    /// A file that is there and cannot be opened is no empty one: nothing is put in its place.
    #[test]
    fn a_file_that_cannot_be_opened_is_an_error_and_stays_as_it_is() {
        for file in [SERVERS_FILE, CLOUD_FILE] {
            let dir = test_dir();
            let s = Store::open(&dir).unwrap();
            s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
            s.add(drive("Cloud"), signed_in()).unwrap();
            // A folder in its place, as EIO or EACCES would be.
            std::fs::remove_file(dir.join(file)).unwrap();
            std::fs::create_dir(dir.join(file)).unwrap();
            assert!(Store::open(&dir).is_err(), "{file}");
            assert!(dir.join(file).is_dir());
            let other = [SERVERS_FILE, CLOUD_FILE].into_iter().find(|f| *f != file);
            assert!(dir.join(other.unwrap()).is_file());
        }
    }

    /// A build of 14.0.21 before the two files kept everything in `connections.json`.
    #[test]
    fn cloud_drives_saved_in_the_servers_file_are_read_and_move_to_their_own() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let nas = s.add(conn("NAS", Protocol::Smb), pw("hunter2")).unwrap();
        let cloud = s.add(drive("Cloud"), signed_in()).unwrap();
        let all = s.lock().clone();
        let as_that_build_wrote_it = |s: &Store| {
            s.write(SERVERS_FILE, &[], all.iter()).unwrap();
            std::fs::remove_file(dir.join(CLOUD_FILE)).unwrap();
        };
        as_that_build_wrote_it(&s);
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS", "Cloud"]);
        assert_eq!(s.get(&cloud.conn.id).unwrap().1, signed_in());
        // The next save of anything, here of the server, moves them.
        s.set_host_key(&nas.conn.id, "SHA256:abc").unwrap();
        assert_eq!(as_an_older_version_reads_it(&dir), ["NAS"]);
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS", "Cloud"]);
        assert_eq!(s.get(&cloud.conn.id).unwrap().1, signed_in());
        assert_eq!(s.get(&nas.conn.id).unwrap().1, pw("hunter2"));

        // The same when what is saved next is the cloud drive's own sign-in.
        as_that_build_wrote_it(&s);
        let s = Store::open(&dir).unwrap();
        assert!(s.set_tokens(&cloud.conn.id, None, None, false).unwrap());
        assert_eq!(as_an_older_version_reads_it(&dir), ["NAS"]);
        // Moved, and the servers' file could not be written: the copy left in it is the older one.
        s.write(SERVERS_FILE, &[], all.iter()).unwrap();
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS", "Cloud"]);
        assert!(s.get(&cloud.conn.id).unwrap().1.tokens().is_none());
    }

    /// An older version does not look into the cloud drives' file when it makes an ID.
    #[test]
    fn a_server_added_by_an_older_version_under_a_cloud_drives_id_keeps_both() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let cloud = s.add(drive("Games"), signed_in()).unwrap();
        let mut nas = conn("Games", Protocol::Smb);
        nas.id = cloud.conn.id.clone();
        s.write(SERVERS_FILE, &[], [(nas, pw("pw"))].iter())
            .unwrap();
        let s = Store::open(&dir).unwrap();
        let all = s.list();
        assert_eq!(all.len(), 2);
        // The server keeps the ID: it is the one the older version's links name.
        assert_eq!(all[0].conn.id, cloud.conn.id);
        assert_eq!(all[0].conn.protocol, Protocol::Smb);
        assert_ne!(all[1].conn.id, cloud.conn.id);
        assert_eq!(s.get(&all[1].conn.id).unwrap().1, signed_in());
        // Saved under its new ID with the next change.
        s.set_host_key(&all[0].conn.id, "SHA256:abc").unwrap();
        let again = Store::open(&dir).unwrap().list();
        assert_eq!(again[1].conn.id, all[1].conn.id);
    }

    #[test]
    fn a_failed_write_puts_the_old_state_back_whichever_file_it_was() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let nas = s.add(conn("NAS", Protocol::Sftp), pw("pw")).unwrap();
        let cloud = s.add(drive("Cloud"), no_sign_in()).unwrap();
        let blocked = |file: &str| dir.join(format!("{file}.tmp"));
        // A folder in the way of the file being written.
        std::fs::create_dir(blocked(CLOUD_FILE)).unwrap();
        assert!(s.add(drive("More"), no_sign_in()).is_err());
        assert!(s
            .set_tokens(&cloud.conn.id, None, Some(sign_in()), false)
            .is_err());
        assert!(s.remove(&cloud.conn.id).is_err());
        assert_eq!(names(&s), ["NAS", "Cloud"]);
        assert_eq!(s.list()[1].cloud.as_ref().unwrap().sign_in, "none");
        // The servers are saved all the same.
        s.set_host_key(&nas.conn.id, "SHA256:abc").unwrap();
        std::fs::remove_dir(blocked(CLOUD_FILE)).unwrap();

        std::fs::create_dir(blocked(SERVERS_FILE)).unwrap();
        assert!(s.add(conn("Box", Protocol::Ftp), Secret::None).is_err());
        assert!(s.set_host_key(&nas.conn.id, "SHA256:other").is_err());
        assert!(s.remove(&nas.conn.id).is_err());
        assert_eq!(names(&s), ["NAS", "Cloud"]);
        let key = |s: &Store| s.get(&nas.conn.id).unwrap().0.host_key;
        assert_eq!(key(&s).as_deref(), Some("SHA256:abc"));
        // And the cloud drives.
        assert!(s
            .set_tokens(&cloud.conn.id, None, Some(sign_in()), false)
            .unwrap());
        std::fs::remove_dir(blocked(SERVERS_FILE)).unwrap();
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS", "Cloud"]);
        assert_eq!(key(&s).as_deref(), Some("SHA256:abc"));
        assert_eq!(s.list()[1].cloud.as_ref().unwrap().sign_in, "ok");
    }

    /// Each kind has its file, and a change is written to one file.
    #[test]
    fn a_server_does_not_become_a_cloud_drive_nor_the_other_way_round() {
        let s = Store::open(&test_dir()).unwrap();
        let nas = s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
        let cloud = s.add(drive("Cloud"), signed_in()).unwrap();
        assert!(s.update(&nas.conn.id, drive("NAS"), None).is_err());
        let as_server = conn("Cloud", Protocol::Ftp);
        assert!(s.update(&cloud.conn.id, as_server, None).is_err());
        assert_eq!(s.get(&nas.conn.id).unwrap(), (nas.conn, pw("pw")));
        assert_eq!(s.get(&cloud.conn.id).unwrap(), (cloud.conn, signed_in()));
    }

    /// The entries of one of the two files, as they are written there.
    fn written(dir: &Path, file: &str) -> Vec<serde_json::Value> {
        let raw = std::fs::read(dir.join(file)).unwrap();
        let all: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        all["connections"].as_array().unwrap().clone()
    }

    /// Writes one of the two files with these entries, as any version writes it.
    fn write_file(dir: &Path, file: &str, entries: &[serde_json::Value]) {
        let all = serde_json::json!({ "version": 1, "connections": entries });
        std::fs::write(dir.join(file), serde_json::to_vec_pretty(&all).unwrap()).unwrap();
    }

    /// An entry as a version after this one may write it: a protocol this one has never heard of,
    /// fields it does not know, and a secret sealed that version's way.
    fn of_a_newer_version(id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id, "name": "Bucket of a newer version", "protocol": "s3",
            "host": "s3.example.test", "port": 443, "region": "eu-1",
            "more": { "list": [1, 2.5, null, true] },
            "secret": "c2VhbGVkLWJ5LWEtbmV3ZXItdmVyc2lvbg==",
        })
    }

    /// A file a newer version saved: what this one cannot read in it is that version's, and stays.
    #[test]
    fn what_a_newer_version_saved_is_kept_as_it_is_and_never_shown() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let nas = s.add(conn("NAS", Protocol::Smb), pw("hunter2")).unwrap();
        let cloud = s.add(drive("Cloud"), signed_in()).unwrap();
        // One file with a server, an entry of a newer version and a cloud drive (where a build
        // before the two files kept those).
        let newer = of_a_newer_version("bucket-0001");
        let (servers, clouds) = (written(&dir, SERVERS_FILE), written(&dir, CLOUD_FILE));
        let all = [servers[0].clone(), newer.clone(), clouds[0].clone()];
        write_file(&dir, SERVERS_FILE, &all);
        std::fs::remove_file(dir.join(CLOUD_FILE)).unwrap();

        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS", "Cloud"]);
        assert_eq!(s.get(&nas.conn.id).unwrap().1, pw("hunter2"));
        assert_eq!(s.get(&cloud.conn.id).unwrap().1, signed_in());
        // Not there for anybody who asks for it.
        assert!(s.get("bucket-0001").is_none());
        assert!(s.remove("bucket-0001").is_err());
        let mine = conn("Mine", Protocol::Smb);
        assert!(s.update("bucket-0001", mine, None).is_err());
        assert!(s.set_host_key("bucket-0001", "SHA256:abc").is_err());
        let signed = s.set_tokens("bucket-0001", None, Some(sign_in()), false);
        assert!(!signed.unwrap());
        // Reading writes nothing.
        assert_eq!(written(&dir, SERVERS_FILE), all);

        // An add, an update and a remove: it is in the file as it was, in its place.
        let kept = |at: usize, of: usize| {
            let all = written(&dir, SERVERS_FILE);
            assert_eq!(all.len(), of, "{all:?}");
            assert_eq!(all[at], newer, "{all:?}");
        };
        let ftp = s.add(conn("Box", Protocol::Ftp), pw("pw")).unwrap();
        // The cloud drive has moved to its own file.
        kept(1, 3);
        assert_eq!(written(&dir, SERVERS_FILE)[2]["name"], "Box");
        let mut renamed = nas.conn.clone();
        renamed.name = "Home".into();
        s.update(&nas.conn.id, renamed, None).unwrap();
        kept(1, 3);
        assert_eq!(written(&dir, SERVERS_FILE)[0]["name"], "Home");
        s.set_host_key(&ftp.conn.id, "SHA256:abc").unwrap();
        kept(1, 3);
        s.remove(&nas.conn.id).unwrap();
        kept(0, 2);
        s.remove(&ftp.conn.id).unwrap();
        kept(0, 1);
        // After a restart too, with what this version saves beside it.
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["Cloud"]);
        s.add(conn("Again", Protocol::Sftp), Secret::None).unwrap();
        kept(0, 2);
        assert_eq!(written(&dir, SERVERS_FILE)[1]["name"], "Again");
    }

    /// The same in the cloud drives' file. And an entry of a protocol this version knows, with a
    /// kind of secret that came later, is that later version's as well: its secret must not be
    /// taken for one that can no longer be read, and saved over.
    #[test]
    fn the_cloud_drives_file_and_a_later_kind_of_secret_are_kept_too() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let one = s.add(drive("One"), signed_in()).unwrap();
        let two = s.add(drive("Two"), no_sign_in()).unwrap();
        let nas = s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
        let newer = of_a_newer_version("mega-0001");
        let later = br#"{"kind":"passkey","credential":"of a newer version"}"#;
        let later = seal(&s.key, later).unwrap();
        let (servers, clouds) = (written(&dir, SERVERS_FILE), written(&dir, CLOUD_FILE));
        let as_later = |entry: &serde_json::Value, id: &str| {
            let mut entry = entry.clone();
            entry["id"] = id.into();
            entry["secret"] = later.clone().into();
            entry
        };
        let (drive_later, nas_later) = (
            as_later(&clouds[1], "three-0001"),
            as_later(&servers[0], "nas-0001"),
        );
        let all = [
            clouds[0].clone(),
            newer.clone(),
            drive_later.clone(),
            clouds[1].clone(),
        ];
        write_file(&dir, CLOUD_FILE, &all);
        write_file(&dir, SERVERS_FILE, &[nas_later.clone(), servers[0].clone()]);

        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS", "One", "Two"]);
        for id in ["mega-0001", "three-0001", "nas-0001"] {
            assert!(s.get(id).is_none(), "{id}");
        }
        // A sign-in, a new drive, a drive that goes.
        s.set_tokens(&two.conn.id, None, Some(sign_in()), false)
            .unwrap();
        s.add(drive("Four"), no_sign_in()).unwrap();
        let now = written(&dir, CLOUD_FILE);
        assert_eq!(now.len(), 5, "{now:?}");
        assert_eq!((&now[1], &now[2]), (&newer, &drive_later));
        assert_eq!(now[3]["name"], "Two");
        assert_eq!(now[4]["name"], "Four");
        s.remove(&one.conn.id).unwrap();
        let now = written(&dir, CLOUD_FILE);
        assert_eq!((&now[0], &now[1]), (&newer, &drive_later));
        assert_eq!(now.len(), 4);
        // The servers' file was not written by any of that, and is as it was when it is.
        assert_eq!(written(&dir, SERVERS_FILE)[0], nas_later);
        s.set_host_key(&nas.conn.id, "SHA256:abc").unwrap();
        let now = written(&dir, SERVERS_FILE);
        assert_eq!(now.len(), 2);
        assert_eq!(now[0], nas_later);
        let s = Store::open(&dir).unwrap();
        assert_eq!(names(&s), ["NAS", "Two", "Four"]);
        assert_eq!(s.get(&nas.conn.id).unwrap().1, pw("pw"));
    }

    /// An ID is a slug and four hex digits. With every one of them but one held by entries of a
    /// newer version, in both files, a new connection gets the one that is left.
    #[test]
    fn a_new_connection_never_gets_the_id_of_a_newer_versions_entry() {
        let dir = test_dir();
        Store::open(&dir).unwrap();
        let held = |file: u32| -> Vec<serde_json::Value> {
            (0..=0xffff_u32)
                .filter(|n| *n != 0x5eed && n % 2 == file)
                .map(|n| serde_json::json!({ "id": format!("nas-{n:04x}"), "protocol": "s3" }))
                .collect()
        };
        write_file(&dir, SERVERS_FILE, &held(0));
        write_file(&dir, CLOUD_FILE, &held(1));
        let s = Store::open(&dir).unwrap();
        assert!(s.list().is_empty());
        let nas = s.add(conn("NAS", Protocol::Smb), Secret::None).unwrap();
        assert_eq!(nas.conn.id, "nas-5eed");
        // A cloud drive is given its ID the same way.
        s.remove(&nas.conn.id).unwrap();
        let cloud = s.add(drive("NAS"), no_sign_in()).unwrap();
        assert_eq!(cloud.conn.id, "nas-5eed");
        // All of them are still there: 0x8000 in one file, and one fewer with the new drive.
        assert_eq!(written(&dir, SERVERS_FILE).len(), 0x8000);
        assert_eq!(written(&dir, CLOUD_FILE).len(), 0x8000);
    }

    /// Only an entry is ever kept for a newer version. A file that is no list of connections at
    /// all is not ours to read, and goes aside whole as before.
    #[test]
    fn a_file_of_another_shape_is_still_set_aside_whole() {
        for file in [SERVERS_FILE, CLOUD_FILE] {
            for other in [
                r#"[{"id":"nas-0001","name":"NAS","protocol":"smb","host":"nas","port":445}]"#,
                r#"{"connections":[]}"#,
                r#"{"version":1}"#,
                r#"{"version":1,"connections":{"nas-0001":{}}}"#,
                r#"{"version":"1","connections":[]}"#,
                r#""connections""#,
                "{ not json",
            ] {
                let dir = test_dir();
                let s = Store::open(&dir).unwrap();
                s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
                s.add(drive("Cloud"), signed_in()).unwrap();
                std::fs::write(dir.join(file), other).unwrap();
                let s = Store::open(&dir).unwrap();
                let left = if file == SERVERS_FILE { "Cloud" } else { "NAS" };
                assert_eq!(names(&s), [left], "{file}: {other}");
                assert!(!dir.join(file).exists(), "{file}: {other}");
                let aside: Vec<_> = std::fs::read_dir(&dir)
                    .unwrap()
                    .flatten()
                    .filter(|e| e.file_name().to_string_lossy().contains(".bad-"))
                    .collect();
                assert_eq!(aside.len(), 1, "{file}: {other}");
                assert_eq!(std::fs::read(aside[0].path()).unwrap(), other.as_bytes());
            }
        }
    }

    #[test]
    fn a_failed_write_leaves_a_newer_versions_entries_where_they_were() {
        let dir = test_dir();
        let s = Store::open(&dir).unwrap();
        let nas = s.add(conn("NAS", Protocol::Smb), pw("pw")).unwrap();
        let newer = of_a_newer_version("bucket-0001");
        let servers = written(&dir, SERVERS_FILE);
        write_file(&dir, SERVERS_FILE, &[newer.clone(), servers[0].clone()]);
        let s = Store::open(&dir).unwrap();
        let before = std::fs::read(dir.join(SERVERS_FILE)).unwrap();
        // A folder in the way of the file being written.
        let blocked = dir.join(format!("{SERVERS_FILE}.tmp"));
        std::fs::create_dir(&blocked).unwrap();
        assert!(s.add(conn("Box", Protocol::Ftp), Secret::None).is_err());
        assert!(s.remove(&nas.conn.id).is_err());
        assert_eq!(names(&s), ["NAS"]);
        assert_eq!(std::fs::read(dir.join(SERVERS_FILE)).unwrap(), before);
        std::fs::remove_dir(&blocked).unwrap();
        // The next save that goes through has all of it.
        s.add(conn("Box", Protocol::Ftp), Secret::None).unwrap();
        let now = written(&dir, SERVERS_FILE);
        assert_eq!(now.len(), 3, "{now:?}");
        assert_eq!(now[0], newer);
        assert_eq!(now[1]["name"], "NAS");
        assert_eq!(now[2]["name"], "Box");
    }

    #[test]
    fn a_load_says_how_many_entries_it_kept_for_a_newer_version_and_nothing_of_them() {
        let dir = test_dir();
        Store::open(&dir).unwrap();
        let newer = |n: u32| of_a_newer_version(&format!("bucket-{n:04}"));
        // Whatever a newer version may put in the list, also what is no connection at all.
        let odd = serde_json::json!(["bucket", { "s3": "eu-1" }]);
        let theirs = [newer(1), odd, newer(2)];
        write_file(&dir, SERVERS_FILE, &theirs);
        write_file(&dir, CLOUD_FILE, &[newer(3)]);
        let s = Store::open(&dir).unwrap();
        assert!(s.list().is_empty());
        s.add(conn("NAS", Protocol::Smb), Secret::None).unwrap();
        assert_eq!(written(&dir, SERVERS_FILE)[..3], theirs);
        assert_eq!(written(&dir, CLOUD_FILE), [newer(3)]);
        let folder = dir.to_string_lossy().into_owned();
        let said: Vec<String> = crate::engine_log::tail_since(0)
            .iter()
            .filter(|line| line.msg.contains(&folder))
            .map(|line| line.msg.replace(&folder, ""))
            .collect();
        // One line for the load that kept some, none for the one that found nothing.
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].contains("3 in connections.json"), "{said:?}");
        assert!(said[0].contains("1 in connections-cloud.json"), "{said:?}");
        for theirs in ["ucket", "s3", "eu-1", "c2VhbGVk"] {
            assert!(!said[0].contains(theirs), "{said:?}");
        }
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
