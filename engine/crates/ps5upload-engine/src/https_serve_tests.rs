//! HTTPS: when it is on, the certificate's names and life, its files, and the real router served
//! over TLS beside plain HTTP with every guard in force.

use super::*;
use std::io::{Read, Write};

fn scratch(tag: &str) -> PathBuf {
    let dir = crate::test_scratch(std::env::temp_dir().join(format!(
        "ps5upload-https-{tag}-{}-{}",
        std::process::id(),
        unix_now(SystemTime::now())
    )));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn ip(s: &str) -> IpAddr {
    s.parse().unwrap()
}

#[test]
fn https_is_off_unless_asked_and_takes_the_next_port() {
    assert_eq!(port_from(None, None, 19113), None);
    assert_eq!(port_from(Some(""), None, 19113), None);
    assert_eq!(port_from(Some("1"), None, 19113), Some(19114));
    assert_eq!(port_from(Some("on"), None, 19200), Some(19201));
    assert_eq!(port_from(Some("TRUE"), Some(""), 19200), Some(19201));
    // a port alone turns it on
    assert_eq!(port_from(None, Some("8443"), 19113), Some(8443));
    // off wins over a port
    assert_eq!(port_from(Some("0"), Some("8443"), 19113), None);
    assert_eq!(port_from(Some("off"), None, 19113), None);
    // a port that is no port, or the HTTP port itself, is not taken
    assert_eq!(port_from(Some("1"), Some("x"), 19113), Some(19114));
    assert_eq!(port_from(Some("1"), Some("19113"), 19113), Some(19114));
    assert_eq!(port_from(None, Some("0"), 19113), None);
    // no port after 65535
    assert_eq!(port_from(Some("1"), None, 65535), None);
}

#[test]
fn the_certificate_covers_this_computer_its_addresses_and_the_operators_names() {
    let names = wanted_names(
        &[
            ip("192.168.1.20"),
            ip("127.0.0.1"),
            ip("0.0.0.0"),
            ip("169.254.3.4"),
            ip("fe80::1"),
            ip("fd7a:115c:a1e0::1"),
            ip("100.101.102.103"),
            ip("192.168.1.20"),
        ],
        Some("Living-Room-PC"),
        "ps5.example.com, *.home.example, *, Evil Name!, [::1]:19113",
        " 192.168.86.199 ",
    );
    assert_eq!(
        names,
        [
            "*.home.example",
            "100.101.102.103",
            "127.0.0.1",
            "192.168.1.20",
            "192.168.86.199",
            "::1",
            "fd7a:115c:a1e0::1",
            "living-room-pc",
            "living-room-pc.local",
            "localhost",
            "ps5.example.com",
        ]
    );
    // a dotted host name gets no `.local`
    let n = wanted_names(&[], Some("nas.lan"), "", "");
    assert!(n.contains(&"nas.lan".to_string()) && !n.iter().any(|x| x.ends_with(".local")));
    // nothing set: this computer by loopback alone
    assert_eq!(
        wanted_names(&[], None, "", "not an ip"),
        ["127.0.0.1", "::1", "localhost"]
    );
}

#[test]
fn a_name_must_be_one_a_certificate_can_carry() {
    for ok in [
        "a",
        "a-b.c",
        "*.x.y",
        "10.0.0.1",
        "::1",
        "xn--bcher-kva.example",
    ] {
        assert!(usable_name(ok), "{ok}");
    }
    for bad in [
        "",
        "*",
        "*.",
        "a..b",
        "-a",
        "a-",
        "a b",
        "ä.example",
        "a_b",
        "*.*.x",
    ] {
        assert!(!usable_name(bad), "{bad}");
    }
}

#[test]
fn a_certificate_is_made_once_kept_and_its_key_is_the_owners_alone() {
    let dir = scratch("keep");
    let now = SystemTime::now();
    let names = vec!["127.0.0.1".to_string(), "localhost".to_string()];
    let (first, why) = load_or_make(&dir, &names, now).unwrap();
    assert_eq!(why.as_deref(), Some("none yet"));
    // the files read back as what was made
    let (again, why) = load_or_make(&dir, &names, now).unwrap();
    assert_eq!(why, None);
    assert_eq!(again.cert_der, first.cert_der);
    assert_eq!(again.key_der, first.key_der);
    assert_eq!(again.sha256(), first.sha256());
    // fewer names wanted: still covered, kept
    let (_, why) = load_or_make(&dir, &names[..1], now).unwrap();
    assert_eq!(why, None);
    // the fingerprint is SHA-256 as browsers show it
    let fp = first.sha256();
    assert_eq!(fp.len(), 32 * 3 - 1, "{fp}");
    assert!(fp.split(':').all(|b| b.len() == 2
        && b.chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_lowercase())));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir.join("key.pem")), 0o600);
        assert_eq!(mode(&dir), 0o700);
        // a key made readable by others (a restore) is the owner's again at the next start
        std::fs::set_permissions(dir.join("key.pem"), std::fs::Permissions::from_mode(0o644))
            .unwrap();
        load_or_make(&dir, &names, now).unwrap();
        assert_eq!(mode(&dir.join("key.pem")), 0o600);
    }
    let text = std::fs::read_to_string(dir.join("key.pem")).unwrap();
    assert!(text.starts_with("-----BEGIN PRIVATE KEY-----\n"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_new_name_or_the_end_near_makes_a_new_certificate_that_keeps_the_old_names() {
    let dir = scratch("renew");
    let now = SystemTime::now();
    let home = vec!["192.168.1.20".to_string(), "localhost".to_string()];
    let (first, _) = load_or_make(&dir, &home, now).unwrap();
    // another network
    let away = vec!["10.0.0.5".to_string(), "localhost".to_string()];
    let (second, why) = load_or_make(&dir, &away, now).unwrap();
    assert_eq!(why.as_deref(), Some("new names: 10.0.0.5"));
    assert_ne!(second.cert_der, first.cert_der);
    assert_eq!(second.names, ["10.0.0.5", "192.168.1.20", "localhost"]);
    // home again: covered, no new warning
    let (_, why) = load_or_make(&dir, &home, now).unwrap();
    assert_eq!(why, None);
    // near its end
    let later = now + Duration::from_secs((VALID_DAYS - RENEW_BEFORE_DAYS + 1) as u64 * 86_400);
    let (_, why) = load_or_make(&dir, &home, later).unwrap();
    assert_eq!(why.as_deref(), Some("near its end"));
    // a damaged file is a new certificate, not a failure
    std::fs::write(dir.join("key.pem"), "junk").unwrap();
    let (_, why) = load_or_make(&dir, &home, now).unwrap();
    assert_eq!(why.as_deref(), Some("none yet"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn too_many_names_start_again_from_todays() {
    let old = Meta {
        names: (0..MAX_NAMES).map(|i| format!("10.0.0.{i}")).collect(),
        not_after: i64::MAX / 2,
    };
    let dir = scratch("many");
    let id = Identity {
        cert_der: vec![1],
        key_der: vec![2],
        names: old.names.clone(),
    };
    save(&dir, &id, &old).unwrap();
    let (id, why) = load_or_make(&dir, &["10.9.9.9".to_string()], SystemTime::now()).unwrap();
    assert!(why.is_some());
    assert_eq!(id.names, ["10.9.9.9"]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn each_certificate_gets_its_own_serial_and_the_right_shape() {
    let names = vec!["127.0.0.1".to_string()];
    let (a, _) = make(&names, SystemTime::now()).unwrap();
    let (b, _) = make(&names, SystemTime::now()).unwrap();
    assert_ne!(a.cert_der, b.cert_der);
    assert_ne!(a.key_der, b.key_der);
    // a TLS server that rustls accepts with this key
    tls_config(&a).unwrap();
}

// ── Over the wire ───────────────────────────────────────────────────────────────────────────────

/// A client that takes any certificate: what a browser does once the user accepted the warning.
#[derive(Debug)]
struct AcceptAny(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for AcceptAny {
    fn verify_server_cert(
        &self,
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: &rustls::pki_types::ServerName<'_>,
        _: &[u8],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &rustls::pki_types::CertificateDer<'_>,
        d: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &rustls::pki_types::CertificateDer<'_>,
        d: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// The client config: trusting the engine's certificate, or (`None`) anything.
fn client_config(trust: Option<&Identity>) -> Arc<rustls::ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .unwrap();
    let config = match trust {
        Some(id) => {
            let mut roots = rustls::RootCertStore::empty();
            roots
                .add(rustls::pki_types::CertificateDer::from(id.cert_der.clone()))
                .unwrap();
            builder.with_root_certificates(roots).with_no_client_auth()
        }
        None => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptAny(provider)))
            .with_no_client_auth(),
    };
    Arc::new(config)
}

/// One HTTP/1.1 GET over TLS to `at`, as server name `sni`; the status line and body.
fn tls_get(
    at: SocketAddr,
    sni: &str,
    trust: Option<&Identity>,
    path: &str,
    headers: &[(&str, &str)],
) -> std::io::Result<String> {
    tls_request(at, sni, trust, path, headers).map(|(text, _)| text)
}

/// [`tls_get`], and the client's own end of the connection.
fn tls_request(
    at: SocketAddr,
    sni: &str,
    trust: Option<&Identity>,
    path: &str,
    headers: &[(&str, &str)],
) -> std::io::Result<(String, SocketAddr)> {
    let name =
        rustls::pki_types::ServerName::try_from(sni.to_string()).map_err(std::io::Error::other)?;
    let mut conn =
        rustls::ClientConnection::new(client_config(trust), name).map_err(std::io::Error::other)?;
    let mut sock = std::net::TcpStream::connect_timeout(&at, Duration::from_secs(3))?;
    sock.set_read_timeout(Some(Duration::from_secs(5)))?;
    let local = sock.local_addr()?;
    let mut tls = rustls::Stream::new(&mut conn, &mut sock);
    let mut req = format!("GET {path} HTTP/1.1\r\nConnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    tls.write_all(req.as_bytes())?;
    let mut out = Vec::new();
    match tls.read_to_end(&mut out) {
        Ok(_) => {}
        // The server closing without close_notify after `Connection: close`.
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof && !out.is_empty() => {}
        Err(e) => return Err(e),
    }
    Ok((String::from_utf8_lossy(&out).into_owned(), local))
}

fn plain_get(at: SocketAddr, path: &str, headers: &[(&str, &str)]) -> std::io::Result<String> {
    let mut s = std::net::TcpStream::connect_timeout(&at, Duration::from_secs(3))?;
    s.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut req = format!("GET {path} HTTP/1.1\r\nConnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes())?;
    let mut out = String::new();
    s.read_to_string(&mut out)?;
    Ok(out)
}

fn status(resp: &str) -> u16 {
    resp.split(' ')
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or(0)
}

/// The engine's real router, with `allow` as `PS5UPLOAD_ALLOW_IP`.
fn real_app(allow: &str) -> axum::Router {
    let (events_tx, _) = tokio::sync::broadcast::channel(64);
    let state = crate::AppState {
        jobs: Default::default(),
        default_ps5_addr: "192.0.2.1".to_string(),
        events_tx,
    };
    crate::build_app(
        state,
        Default::default(),
        crate::LoopbackGuardConfig {
            allowed_ips: crate::parse_allow_ips(allow).into(),
        },
        "",
    )
}

struct Served {
    http: SocketAddr,
    https: SocketAddr,
    stop: tokio::sync::watch::Sender<bool>,
    task: tokio::task::JoinHandle<std::io::Result<()>>,
    id: Identity,
}

/// `app` on plain HTTP and on HTTPS, both bound to `host`, as `run` serves them.
async fn serve_both(app: axum::Router, host: IpAddr) -> Served {
    let (id, _) = make(
        &[host.to_string(), "localhost".to_string()],
        SystemTime::now(),
    )
    .unwrap();
    let http = TcpListener::bind((host, 0)).await.unwrap();
    let http_at = http.local_addr().unwrap();
    let plain = app.clone();
    tokio::spawn(async move {
        axum::serve(
            http,
            plain.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
    });
    let tcp = TcpListener::bind((host, 0)).await.unwrap();
    let https_at = tcp.local_addr().unwrap();
    let listener = TlsListener::new(tcp, tls_config(&id).unwrap()).unwrap();
    let (stop, stop_rx) = tokio::sync::watch::channel(false);
    let task = tokio::spawn(serve(listener, app, stop_rx));
    Served {
        http: http_at,
        https: https_at,
        stop,
        task,
        id,
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(f).await.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_real_router_answers_over_https_and_http_alike_with_its_guards() {
    let s = serve_both(real_app(""), ip("127.0.0.1")).await;
    let (http, https) = (s.http, s.https);
    let host = format!("127.0.0.1:{}", https.port());

    // HTTPS: the certificate verifies for its IP name, and the API answers
    let trusted = Identity {
        cert_der: s.id.cert_der.clone(),
        key_der: Vec::new(),
        names: Vec::new(),
    };
    let h = host.clone();
    let r = blocking(move || {
        tls_get(
            https,
            "127.0.0.1",
            Some(&trusted),
            "/api/version",
            &[("Host", &h)],
        )
    })
    .await
    .unwrap();
    assert_eq!(status(&r), 200, "{r}");
    assert!(r.contains("\"version\""), "{r}");

    // HTTP on its own port at the same time
    let hh = format!("127.0.0.1:{}", http.port());
    let r = blocking(move || plain_get(http, "/api/version", &[("Host", &hh)]))
        .await
        .unwrap();
    assert_eq!(status(&r), 200, "{r}");

    // the page's own origin over HTTPS passes the browser origin guard
    let (h, o) = (host.clone(), format!("https://{host}"));
    let r = blocking(move || {
        tls_get(
            https,
            "127.0.0.1",
            None,
            "/api/version",
            &[
                ("Host", &h),
                ("Origin", &o),
                ("Sec-Fetch-Site", "same-origin"),
            ],
        )
    })
    .await
    .unwrap();
    assert_eq!(status(&r), 200, "{r}");

    // another site's page is refused over HTTPS too
    let h = host.clone();
    let r = blocking(move || {
        tls_get(
            https,
            "127.0.0.1",
            None,
            "/api/version",
            &[
                ("Host", &h),
                ("Origin", "https://evil.example"),
                ("Sec-Fetch-Site", "cross-site"),
            ],
        )
    })
    .await
    .unwrap();
    assert_eq!(status(&r), 403, "{r}");

    // a re-pointed public name (DNS rebinding) is refused over HTTPS as over HTTP
    let r = blocking(move || {
        tls_get(
            https,
            "localhost",
            None,
            "/api/version",
            &[("Host", "rebind.evil.example:19114")],
        )
    })
    .await
    .unwrap();
    assert_eq!(status(&r), 403, "{r}");
    assert!(r.contains("host_not_allowed"), "{r}");

    // plain HTTP spoken to the HTTPS port is no request
    let r = blocking(move || plain_get(https, "/api/version", &[("Host", "127.0.0.1")])).await;
    assert!(r.map_or(true, |t| !t.starts_with("HTTP/1.1 200")));

    let _ = s.stop.send(true);
    tokio::time::timeout(Duration::from_secs(5), s.task)
        .await
        .expect("stop ends HTTPS")
        .unwrap()
        .unwrap();
}

/// This computer's first LAN IPv4 address, when it has one: a connection to it comes from it,
/// so the engine sees a peer that is not loopback.
fn lan_ip() -> Option<IpAddr> {
    // A listener on a LAN address makes the macOS firewall ask about every new build of this
    // test program, so on a Mac it runs in CI only. Linux has no such prompt: it always runs.
    if lan_listen_skipped(cfg!(target_os = "macos"), std::env::var_os("CI").is_some()) {
        eprintln!("a LAN listener on a Mac outside CI (the firewall would ask): skipped");
        return None;
    }
    if_addrs::get_if_addrs()
        .ok()?
        .into_iter()
        .map(|i| i.ip())
        .find(|ip| ip.is_ipv4() && reachable_ip(*ip))
}

fn lan_listen_skipped(macos: bool, ci: bool) -> bool {
    macos && !ci
}

#[test]
fn the_lan_listener_test_skips_only_on_a_mac_outside_ci() {
    assert!(lan_listen_skipped(true, false));
    assert!(!lan_listen_skipped(true, true));
    assert!(!lan_listen_skipped(false, false));
    assert!(!lan_listen_skipped(false, true));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_router_sees_the_real_peer_over_https() {
    use axum::extract::ConnectInfo;
    let app = axum::Router::new().route(
        "/peer",
        axum::routing::get(
            |ConnectInfo(peer): ConnectInfo<SocketAddr>| async move { peer.to_string() },
        ),
    );
    let s = serve_both(app, ip("127.0.0.1")).await;
    let https = s.https;
    let (r, local) = blocking(move || tls_request(https, "127.0.0.1", None, "/peer", &[]))
        .await
        .unwrap();
    assert_eq!(status(&r), 200, "{r}");
    assert!(r.ends_with(&local.to_string()), "{r} / {local}");
    let _ = s.stop.send(true);
}

/// The guards take the peer from `ConnectInfo`, which the HTTPS listener fills from the TCP peer
/// (above): a peer outside `PS5UPLOAD_ALLOW_IP` is refused, one inside is served.
#[tokio::test]
async fn allow_ip_decides_for_a_lan_peer() {
    use tower::ServiceExt;
    for (allow, want) in [("", 403), ("192.168.1.0/24", 200)] {
        let mut req = axum::http::Request::get("/api/version")
            .header("Host", "192.168.1.5:19201")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(axum::extract::ConnectInfo::<SocketAddr>(
                "192.168.1.30:50000".parse().unwrap(),
            ));
        let resp = real_app(allow).oneshot(req).await.unwrap();
        assert_eq!(resp.status().as_u16(), want, "{allow}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_lan_peer_needs_allow_ip_over_https_as_over_http() {
    let Some(lan) = lan_ip() else {
        eprintln!("no LAN address here: skipped");
        return;
    };
    let host = |port: u16| format!("{lan}:{port}");

    // not allowed: refused on both
    let s = serve_both(real_app(""), lan).await;
    let (http, https) = (s.http, s.https);
    let (h1, h2) = (host(https.port()), host(http.port()));
    let Ok(r) = blocking(move || plain_get(http, "/api/version", &[("Host", &h2)])).await else {
        // A firewall on this computer drops connections to a new program's LAN port.
        eprintln!("{lan} does not answer this test program (a firewall): skipped");
        return;
    };
    assert_eq!(status(&r), 403, "{r}");
    let r = blocking(move || tls_get(https, "localhost", None, "/api/version", &[("Host", &h1)]))
        .await
        .unwrap();
    assert_eq!(status(&r), 403, "{r}");
    assert!(r.contains("PS5UPLOAD_ALLOW_IP"), "{r}");
    let _ = s.stop.send(true);

    // allowed: served on both
    let s = serve_both(real_app(&format!("{lan}/32")), lan).await;
    let (http, https) = (s.http, s.https);
    let (h1, h2) = (host(https.port()), host(http.port()));
    let r = blocking(move || tls_get(https, "localhost", None, "/api/version", &[("Host", &h1)]))
        .await
        .unwrap();
    assert_eq!(status(&r), 200, "{r}");
    // ...and the plain-HTTP page's origin is another origin for the HTTPS port: refused
    let (h, o) = (host(https.port()), format!("http://{}", host(http.port())));
    let r = blocking(move || {
        tls_get(
            https,
            "localhost",
            None,
            "/api/version",
            &[
                ("Host", &h),
                ("Origin", &o),
                ("Sec-Fetch-Site", "same-site"),
            ],
        )
    })
    .await
    .unwrap();
    assert_eq!(status(&r), 403, "{r}");
    let r = blocking(move || plain_get(http, "/api/version", &[("Host", &h2)]))
        .await
        .unwrap();
    assert_eq!(status(&r), 200, "{r}");
    let _ = s.stop.send(true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_that_never_finishes_its_handshake_holds_up_no_one() {
    let s = serve_both(real_app(""), ip("127.0.0.1")).await;
    let https = s.https;
    // three silent connections
    let _silent: Vec<_> = (0..3)
        .map(|_| std::net::TcpStream::connect(https).unwrap())
        .collect();
    let h = format!("127.0.0.1:{}", https.port());
    let r = blocking(move || tls_get(https, "127.0.0.1", None, "/api/version", &[("Host", &h)]))
        .await
        .unwrap();
    assert_eq!(status(&r), 200, "{r}");
    let _ = s.stop.send(true);
}

#[test]
fn the_private_key_is_never_in_what_the_api_shows() {
    let (id, _) = make(&["localhost".to_string()], SystemTime::now()).unwrap();
    let info = HttpsInfo {
        port: 1,
        sha256: id.sha256(),
        names: id.names.clone(),
    };
    let shown = serde_json::to_string(&info).unwrap();
    use base64::Engine;
    let key_b64 = base64::engine::general_purpose::STANDARD.encode(&id.key_der);
    assert!(!shown.contains(&key_b64[..40]));
    assert!(!shown.to_ascii_lowercase().contains("private"));
}
