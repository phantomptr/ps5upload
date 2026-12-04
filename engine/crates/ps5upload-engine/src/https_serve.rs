//! The web UI over HTTPS, with a certificate this engine makes for itself.
//!
//! A browser treats a page from `http://<LAN address>` as insecure, and hides from it what a
//! web app needs here: controllers (the Gamepad API), the microphone and WebCodecs. So, when
//! turned on, the engine serves the same router a second time over TLS, on its own port. Plain
//! HTTP stays as it is: the PS5 fetches `/pkg-host/` over it, and the desktop app talks to it.
//!
//! * `PS5UPLOAD_HTTPS`: `1`/`on` turns it on, `0`/`off` off (the web UI Docker image sets `1`).
//! * `PS5UPLOAD_HTTPS_PORT`: its port (and turns it on); else the HTTP port + 1.
//!
//! The certificate is self-signed (ECDSA P-256), made once per data folder, and made again when
//! this computer has an address or name it does not cover yet, or when it is near its end. The
//! browser warns once about it; its SHA-256 fingerprint is in the engine log and in Settings, so
//! the user can tell it is this engine's. The private key stays in `<data>/https/key.pem`
//! (owner-only), and is never logged or served.
//!
//! The HTTPS listener serves the very same `Router` (every guard: the loopback guard and
//! `PS5UPLOAD_ALLOW_IP`, the browser origin and host guards, the trusted proxy's
//! `X-Forwarded-For`), and hands it the real peer address, as the HTTP listener does.

use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Semaphore};

/// How long a certificate is good for. Under the 825 days Apple's platforms take for a TLS
/// server certificate, so Safari on a Mac, iPhone or iPad does not refuse it for that.
const VALID_DAYS: i64 = 800;
/// Made again this long before its end, at the next start.
const RENEW_BEFORE_DAYS: i64 = 30;
/// A browser that opens the port and never finishes the handshake is dropped after this.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Handshakes in progress at once; more wait in the kernel's queue.
const MAX_HANDSHAKES: usize = 128;
/// More names than this (a laptop on many networks over time): start again from today's.
const MAX_NAMES: usize = 48;

/// What the UI and `/api/version` show while HTTPS is up. A typed API body (api_types.rs): the
/// fields stay in name order, as the `json!` it replaced wrote them.
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct HttpsInfo {
    /// The names and addresses the certificate covers.
    pub names: Vec<String>,
    pub port: u16,
    /// SHA-256 of the certificate, `AB:CD:...`, as browsers show it.
    pub sha256: String,
}

static INFO: OnceLock<HttpsInfo> = OnceLock::new();

/// HTTPS as it runs now, or `None` when it is off or failed to start.
pub(crate) fn info() -> Option<&'static HttpsInfo> {
    INFO.get()
}

/// The HTTPS port the environment asks for, or `None` for none. `http_port` is the engine's.
pub(crate) fn port_from_env(http_port: u16) -> Option<u16> {
    port_from(
        std::env::var("PS5UPLOAD_HTTPS").ok().as_deref(),
        std::env::var("PS5UPLOAD_HTTPS_PORT").ok().as_deref(),
        http_port,
    )
}

fn port_from(switch: Option<&str>, port: Option<&str>, http_port: u16) -> Option<u16> {
    let switch = switch.map(|s| s.trim().to_ascii_lowercase());
    if matches!(switch.as_deref(), Some("0" | "off" | "false" | "no")) {
        return None;
    }
    let pinned = port
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .and_then(|p| p.parse::<u16>().ok())
        .filter(|p| *p != 0 && *p != http_port);
    let on = pinned.is_some() || matches!(switch.as_deref(), Some("1" | "on" | "true" | "yes"));
    if !on {
        return None;
    }
    pinned.or_else(|| http_port.checked_add(1))
}

// ── Names ───────────────────────────────────────────────────────────────────────────────────────

/// A name a certificate can carry: an IP literal, or an ASCII host name (`*.` first allowed).
fn usable_name(name: &str) -> bool {
    if name.parse::<IpAddr>().is_ok() {
        return true;
    }
    let rest = name.strip_prefix("*.").unwrap_or(name);
    !rest.is_empty()
        && rest.len() <= 253
        && rest.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
}

/// An address a browser on another device could have used: not loopback (added anyway), not
/// unspecified or multicast, and no IPv6 link-local address (a URL cannot carry its zone).
fn reachable_ip(ip: IpAddr) -> bool {
    if ip.is_unspecified() || ip.is_multicast() || ip.is_loopback() {
        return false;
    }
    match ip {
        IpAddr::V4(v4) => !v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) != 0xfe80,
    }
}

/// The names the certificate should cover: this computer by loopback, its addresses, its host
/// name (and `<name>.local`), the names the operator lets in (`PS5UPLOAD_ALLOW_HOST`, `*` left
/// out) and the address consoles are given (`PS5UPLOAD_PKG_HOST_IP`, which in Docker is often
/// the only one the container knows of its host). Sorted, no repeats.
fn wanted_names(
    ips: &[IpAddr],
    host_name: Option<&str>,
    allow_host: &str,
    pkg_host_ip: &str,
) -> Vec<String> {
    let mut names: Vec<String> = vec!["localhost".into(), "127.0.0.1".into(), "::1".into()];
    names.extend(
        ips.iter()
            .filter(|ip| reachable_ip(**ip))
            .map(ToString::to_string),
    );
    if let Some(host) = host_name {
        let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if !host.is_empty() {
            if !host.contains('.') {
                names.push(format!("{host}.local"));
            }
            names.push(host);
        }
    }
    for entry in allow_host.split(',') {
        let name = crate::host_guard::name_of(entry);
        if !name.is_empty() && name != "*" {
            names.push(name);
        }
    }
    let pkg = pkg_host_ip.trim();
    if pkg.parse::<IpAddr>().is_ok() {
        names.push(pkg.to_string());
    }
    names.retain(|n| usable_name(n));
    names.sort();
    names.dedup();
    names
}

/// This computer's host name, when it has one worth putting in a certificate. Not in Docker
/// (the container's is its id).
fn host_name() -> Option<String> {
    if crate::pkg_install::in_container() {
        return None;
    }
    let raw = if cfg!(windows) {
        std::env::var("COMPUTERNAME").ok()
    } else {
        std::env::var("HOSTNAME")
            .ok()
            .filter(|h| !h.trim().is_empty())
            .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
            .or_else(|| {
                if !cfg!(target_os = "macos") {
                    return None;
                }
                let out = std::process::Command::new("scutil")
                    .args(["--get", "LocalHostName"])
                    .output()
                    .ok()?;
                Some(String::from_utf8_lossy(&out.stdout).into_owned())
            })
    }?;
    let name = raw.trim().to_ascii_lowercase();
    usable_name(&name).then_some(name)
}

fn names_now() -> Vec<String> {
    let ips: Vec<IpAddr> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .map(|i| i.ip())
        .collect();
    wanted_names(
        &ips,
        host_name().as_deref(),
        &std::env::var("PS5UPLOAD_ALLOW_HOST").unwrap_or_default(),
        &std::env::var("PS5UPLOAD_PKG_HOST_IP").unwrap_or_default(),
    )
}

// ── The certificate ─────────────────────────────────────────────────────────────────────────────

/// What is kept beside the certificate: what it covers and when it ends, so a start can tell
/// whether to make a new one without reading the certificate back.
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Meta {
    names: Vec<String>,
    /// Unix seconds.
    not_after: i64,
}

/// A certificate and its key, in DER.
pub(crate) struct Identity {
    pub cert_der: Vec<u8>,
    pub key_der: Vec<u8>,
    pub names: Vec<String>,
}

impl Identity {
    pub(crate) fn sha256(&self) -> String {
        use sha2::Digest;
        sha2::Sha256::digest(&self.cert_der)
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(":")
    }
}

fn unix_now(now: SystemTime) -> i64 {
    now.duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// A new self-signed certificate for `names`, from `now`.
fn make(names: &[String], now: SystemTime) -> anyhow::Result<(Identity, Meta)> {
    use rcgen::{
        CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
        KeyUsagePurpose, SerialNumber,
    };
    let key = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
    let mut params = CertificateParams::new(names.to_vec())?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "PS5Upload engine");
    dn.push(DnType::OrganizationName, "PS5Upload (self-signed)");
    params.distinguished_name = dn;
    params.is_ca = IsCa::ExplicitNoCa;
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    // A new random serial each time: Firefox refuses outright (no way past it) a certificate
    // whose issuer and serial match one it saw before with other contents.
    let mut serial = [0u8; 16];
    getrandom::fill(&mut serial).map_err(|e| anyhow::anyhow!("random serial: {e}"))?;
    serial[0] &= 0x7f; // positive
    serial[0] |= 0x01; // and no leading zero byte
    params.serial_number = Some(SerialNumber::from_slice(&serial));
    let start = unix_now(now) - 60 * 60; // a clock a little behind still accepts it
    let end = unix_now(now) + VALID_DAYS * 24 * 60 * 60;
    params.not_before = time::OffsetDateTime::from_unix_timestamp(start)?;
    params.not_after = time::OffsetDateTime::from_unix_timestamp(end)?;
    let cert = params.self_signed(&key)?;
    Ok((
        Identity {
            cert_der: cert.der().to_vec(),
            key_der: key.serialize_der(),
            names: names.to_vec(),
        },
        Meta {
            names: names.to_vec(),
            not_after: end,
        },
    ))
}

fn pem(label: &str, der: &[u8]) -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let mut out = format!("-----BEGIN {label}-----\n");
    for line in b64.as_bytes().chunks(64) {
        out.push_str(std::str::from_utf8(line).unwrap_or_default());
        out.push('\n');
    }
    out.push_str(&format!("-----END {label}-----\n"));
    out
}

fn unpem(label: &str, text: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let begin = format!("-----BEGIN {label}-----");
    let end = format!("-----END {label}-----");
    let body = text.split_once(&begin)?.1.split_once(&end)?.0;
    let joined: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(joined)
        .ok()
        .filter(|d| !d.is_empty())
}

struct Files {
    cert: PathBuf,
    key: PathBuf,
    meta: PathBuf,
}

fn files(dir: &Path) -> Files {
    Files {
        cert: dir.join("cert.pem"),
        key: dir.join("key.pem"),
        meta: dir.join("cert.json"),
    }
}

/// The saved certificate, when it reads back whole.
fn load(dir: &Path) -> Option<(Identity, Meta)> {
    let f = files(dir);
    let meta: Meta = serde_json::from_slice(&std::fs::read(&f.meta).ok()?).ok()?;
    let cert_der = unpem("CERTIFICATE", &std::fs::read_to_string(&f.cert).ok()?)?;
    let key_der = unpem("PRIVATE KEY", &std::fs::read_to_string(&f.key).ok()?)?;
    tighten(&f.key);
    Some((
        Identity {
            cert_der,
            key_der,
            names: meta.names.clone(),
        },
        meta,
    ))
}

/// The key file is the owner's alone, whatever made it otherwise (a copy, a restore).
fn tighten(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(m) = std::fs::metadata(path) {
            if m.permissions().mode() & 0o077 != 0 {
                let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn save(dir: &Path, id: &Identity, meta: &Meta) -> anyhow::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let f = files(dir);
    // The key first, owner-only from its first byte (a left-over temporary file is replaced, not
    // reused with whatever mode it had).
    let _ = std::fs::remove_file(f.key.with_extension("tmp"));
    crate::join_room::write_private(&f.key, pem("PRIVATE KEY", &id.key_der).as_bytes())?;
    tighten(&f.key);
    crate::join_room::write_private(&f.cert, pem("CERTIFICATE", &id.cert_der).as_bytes())?;
    crate::join_room::write_private(&f.meta, &serde_json::to_vec_pretty(meta)?)?;
    Ok(())
}

/// Why a new certificate is made, or `None` to keep the saved one.
fn renew_reason(saved: Option<&Meta>, wanted: &[String], now: SystemTime) -> Option<String> {
    let Some(meta) = saved else {
        return Some("none yet".into());
    };
    let missing: Vec<&str> = wanted
        .iter()
        .filter(|n| !meta.names.contains(n))
        .map(String::as_str)
        .collect();
    if !missing.is_empty() {
        return Some(format!("new names: {}", missing.join(", ")));
    }
    if meta.not_after - unix_now(now) < RENEW_BEFORE_DAYS * 24 * 60 * 60 {
        return Some("near its end".into());
    }
    None
}

/// The saved certificate, or a new one when there is none, it does not cover `wanted`, or it is
/// near its end. A new one keeps the names the old one had (a laptop moving between two networks
/// does not get a new certificate, and a new warning, at every move), up to [`MAX_NAMES`].
/// Returns the identity and, when it was made now, why.
pub(crate) fn load_or_make(
    dir: &Path,
    wanted: &[String],
    now: SystemTime,
) -> anyhow::Result<(Identity, Option<String>)> {
    let saved = load(dir);
    let Some(reason) = renew_reason(saved.as_ref().map(|(_, m)| m), wanted, now) else {
        let (id, _) = saved.expect("kept only when saved");
        return Ok((id, None));
    };
    let mut names: Vec<String> = wanted.to_vec();
    if let Some((_, old)) = &saved {
        names.extend(old.names.iter().cloned());
        names.sort();
        names.dedup();
        if names.len() > MAX_NAMES {
            names = wanted.to_vec();
        }
    }
    let (id, meta) = make(&names, now)?;
    save(dir, &id, &meta)?;
    Ok((id, Some(reason)))
}

fn tls_config(id: &Identity) -> anyhow::Result<Arc<rustls::ServerConfig>> {
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(id.cert_der.clone())],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key_der.clone())),
        )?;
    // The engine speaks HTTP/1.1 (WebSockets and the event stream included).
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

// ── The listener ────────────────────────────────────────────────────────────────────────────────

/// Accepts TCP, finishes each TLS handshake on its own task (a slow or silent client holds up no
/// one), and hands axum the finished streams with the real peer address.
pub(crate) struct TlsListener {
    rx: mpsc::Receiver<(tokio_rustls::server::TlsStream<TcpStream>, SocketAddr)>,
    local: SocketAddr,
}

impl TlsListener {
    pub(crate) fn new(
        tcp: TcpListener,
        config: Arc<rustls::ServerConfig>,
    ) -> std::io::Result<Self> {
        let local = tcp.local_addr()?;
        let (tx, rx) = mpsc::channel(64);
        let acceptor = tokio_rustls::TlsAcceptor::from(config);
        let permits = Arc::new(Semaphore::new(MAX_HANDSHAKES));
        tokio::spawn(async move {
            loop {
                let Ok(permit) = permits.clone().acquire_owned().await else {
                    return;
                };
                let accepted = tokio::select! {
                    // The server stopped: the listening socket goes with this task.
                    _ = tx.closed() => return,
                    a = tcp.accept() => a,
                };
                let (stream, peer) = match accepted {
                    Ok(a) => a,
                    Err(_) => {
                        // Out of descriptors and the like: do not spin.
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                };
                let _ = stream.set_nodelay(true);
                let acceptor = acceptor.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let shaken = tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream));
                    if let Ok(Ok(tls)) = shaken.await {
                        drop(permit);
                        let _ = tx.send((tls, peer)).await;
                    }
                });
            }
        });
        Ok(Self { rx, local })
    }
}

impl axum::serve::Listener for TlsListener {
    type Io = tokio_rustls::server::TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.rx.recv().await {
            Some(conn) => conn,
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        Ok(self.local)
    }
}

/// `app` over TLS on `listener` until `stop` turns true. `ConnectInfo<SocketAddr>` is the TCP
/// peer, as on the HTTP listener (the guards read it).
pub(crate) async fn serve(
    listener: TlsListener,
    app: axum::Router,
    mut stop: tokio::sync::watch::Receiver<bool>,
) -> std::io::Result<()> {
    use axum::serve::ListenerExt;
    fn nothing(_: &mut tokio_rustls::server::TlsStream<TcpStream>) {}
    // `tap_io` (doing nothing) is what gives a custom listener axum's `ConnectInfo<SocketAddr>`.
    let listener = listener.tap_io(nothing as fn(&mut tokio_rustls::server::TlsStream<TcpStream>));
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = stop.wait_for(|s| *s).await;
    })
    .await
}

/// Where the certificate lives: `<data>/https`.
fn cert_dir() -> Option<PathBuf> {
    ps5upload_core::state_dir::state_dir().map(|d| d.join("https"))
}

/// Turns HTTPS on at `bind` (`0.0.0.0:<port>`), serving `app` until `stop`. Failing here leaves
/// the engine on HTTP alone, with a line in the log saying why.
pub(crate) async fn start(
    bind: String,
    app: axum::Router,
    stop: tokio::sync::watch::Receiver<bool>,
) {
    let made = tokio::task::spawn_blocking(|| {
        let dir = cert_dir().ok_or_else(|| anyhow::anyhow!("no data folder"))?;
        load_or_make(&dir, &names_now(), SystemTime::now())
    })
    .await
    .map_err(|e| anyhow::anyhow!("{e}"))
    .and_then(|r| r);
    let (id, made) = match made {
        Ok(v) => v,
        Err(e) => {
            crate::log_warn!("HTTPS is off: no certificate ({e:#})");
            return;
        }
    };
    let config = match tls_config(&id) {
        Ok(c) => c,
        Err(e) => {
            crate::log_warn!("HTTPS is off: the certificate does not load ({e:#})");
            return;
        }
    };
    let tcp = match TcpListener::bind(&bind).await {
        Ok(l) => l,
        Err(e) => {
            crate::log_warn!(
                "HTTPS is off: cannot listen on {bind} ({e}). Set PS5UPLOAD_HTTPS_PORT to a free port."
            );
            return;
        }
    };
    let port = tcp.local_addr().map_or(0, |a| a.port());
    let listener = match TlsListener::new(tcp, config) {
        Ok(l) => l,
        Err(e) => {
            crate::log_warn!("HTTPS is off: {e}");
            return;
        }
    };
    let info = HttpsInfo {
        port,
        sha256: id.sha256(),
        names: id.names.clone(),
    };
    if let Some(why) = made {
        crate::log_info!("HTTPS: made a new self-signed certificate ({why})");
    }
    let line = format!(
        "listening on https://{bind}  (certificate SHA-256 {}; covers {})",
        info.sha256,
        info.names.join(", ")
    );
    {
        use std::io::Write;
        let _ = writeln!(std::io::stdout(), "[ps5upload-engine] {line}");
    }
    crate::log_info!("{line}");
    let _ = INFO.set(info);
    if let Err(e) = serve(listener, app, stop).await {
        crate::log_warn!("HTTPS stopped: {e}");
    }
}

#[cfg(test)]
#[path = "https_serve_tests.rs"]
mod tests;
