//! The PS5's own page at this device's loopback address, for the Android app (#1226).
//!
//! Android lets the app load plain `http` from this device only (network_security_config, written
//! by scripts/release/android-postinit-patch.sh), so the app cannot open the page at the PS5's
//! address. This passes the bytes on: `127.0.0.1:<port>` here to `<PS5>:<port>`, the port the same
//! on both sides, so the page's own address check (payload/src/webui_auth.c) sees
//! `127.0.0.1:<port>`, as it does on the PS5. Nothing is read or changed, and the page's key is
//! still asked for. One PS5 at a time, its private address only.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use tokio::net::{TcpListener, TcpStream};

const CONNECT: Duration = Duration::from_secs(5);

struct Relay {
    target: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

fn slot() -> &'static tokio::sync::Mutex<Option<Relay>> {
    static S: OnceLock<tokio::sync::Mutex<Option<Relay>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// A PS5 at home: a private IPv4 address (never the internet, a name, or a Tailscale address,
/// where the page is not served).
fn home_address(addr: &str) -> Option<Ipv4Addr> {
    let host = addr.trim().split(':').next()?;
    let ip: Ipv4Addr = host.parse().ok()?;
    (ip.is_private() || ip.is_link_local()).then_some(ip)
}

/// Accepts on `listener` and passes each connection to `target`, until the task is dropped: the
/// open ones go with it, so a page of the PS5 before never talks to the next one.
async fn serve(listener: TcpListener, target: SocketAddr) {
    let mut open = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            got = listener.accept() => match got {
                Ok((mut near, _)) => {
                    open.spawn(async move {
                        if let Ok(Ok(mut far)) =
                            tokio::time::timeout(CONNECT, TcpStream::connect(target)).await
                        {
                            let _ = tokio::io::copy_bidirectional(&mut near, &mut far).await;
                        }
                    });
                }
                // Out of descriptors, say: not a tight loop.
                Err(_) => tokio::time::sleep(Duration::from_millis(200)).await,
            },
            Some(_) = open.join_next() => {}
        }
    }
}

async fn open(target: SocketAddr, listen: u16) -> std::io::Result<u16> {
    let mut slot = slot().lock().await;
    if let Some(r) = slot.as_ref() {
        if r.target == target && !r.task.is_finished() {
            return Ok(listen);
        }
    }
    if let Some(old) = slot.take() {
        old.task.abort();
        let _ = old.task.await; // its port is free once it has ended
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, listen)).await?;
    let port = listener.local_addr()?.port();
    crate::log_info!("ps5 page: 127.0.0.1:{port} -> {target}");
    *slot = Some(Relay {
        target,
        task: tokio::spawn(serve(listener, target)),
    });
    Ok(port)
}

#[derive(Deserialize)]
pub(crate) struct OpenReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    /// The page's port on the PS5 (`port` of /api/ps5/minion/tile).
    port: Option<u16>,
}

/// `POST /api/ps5/minion/relay` — `{addr, port?}`: the PS5's page at this device's own address, for
/// an app that may load plain http from its own device only. Answers `{ok, url}`.
pub(crate) async fn post_open(Json(req): Json<OpenReq>) -> Response {
    let bad = |code: StatusCode, e: String| (code, Json(json!({ "error": e }))).into_response();
    let Some(ip) = req.addr.as_deref().and_then(home_address) else {
        return bad(
            StatusCode::BAD_REQUEST,
            "addr must be the PS5's address on your home network".into(),
        );
    };
    let port = req.port.unwrap_or(9180);
    if port < 1024 {
        return bad(StatusCode::BAD_REQUEST, "unexpected port".into());
    }
    match open(SocketAddr::new(IpAddr::V4(ip), port), port).await {
        Ok(p) => {
            Json(json!({ "ok": true, "url": format!("http://127.0.0.1:{p}/") })).into_response()
        }
        Err(e) => bad(
            StatusCode::CONFLICT,
            format!("port {port} on this device is in use: {e}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn only_a_ps5_at_home() {
        assert!(home_address("192.168.1.5").is_some());
        assert!(home_address("10.0.0.5:9120").is_some());
        for no in [
            "8.8.8.8",
            "100.100.1.1",
            "127.0.0.1",
            "ps5.example",
            "",
            "::1",
        ] {
            assert!(home_address(no).is_none(), "{no}");
        }
    }

    /// A PS5 that answers `name` to whatever it is sent.
    async fn ps5(name: &'static str) -> SocketAddr {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = l.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let mut b = [0u8; 64];
                    while matches!(s.read(&mut b).await, Ok(n) if n > 0) {
                        let _ = s.write_all(name.as_bytes()).await;
                    }
                });
            }
        });
        at
    }

    async fn ask(s: &mut TcpStream) -> Option<String> {
        s.write_all(b"hi").await.ok()?;
        let mut b = [0u8; 8];
        let n = tokio::time::timeout(Duration::from_secs(5), s.read(&mut b))
            .await
            .ok()?
            .ok()?;
        (n > 0).then(|| String::from_utf8_lossy(&b[..n]).into_owned())
    }

    #[tokio::test]
    async fn passes_on_to_one_ps5_and_drops_the_one_before() {
        let (a, b) = (ps5("first").await, ps5("second").await);
        let port = open(a, 0).await.unwrap();
        let mut one = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        assert_eq!(ask(&mut one).await.as_deref(), Some("first"));
        // The same PS5 again: the same relay, its connections left alone.
        assert_eq!(open(a, port).await.unwrap(), port);
        assert_eq!(ask(&mut one).await.as_deref(), Some("first"));
        // Another: the same address here, and nothing of the first is still open.
        assert_eq!(open(b, port).await.unwrap(), port);
        assert_eq!(ask(&mut one).await, None);
        let mut two = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        assert_eq!(ask(&mut two).await.as_deref(), Some("second"));
    }
}
