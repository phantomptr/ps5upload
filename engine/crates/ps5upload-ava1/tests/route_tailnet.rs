//! #1055: a console the router sends through the engine's own Tailscale node is dialled at the
//! node's local mapping by every AVA1 connection: the status check and every management call
//! (they share the pool's one session). A fake router maps the console's port to a Rust AVA1
//! server on 127.0.0.1, standing in for the node's mapping; the console's own (TEST-NET) address
//! answers nothing, so a call that went there would fail.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ava1::host::FolderHost;
use ava1::keys::Identity;
use ava1::peers::PeerStore;
use ava1::server::{self, ServerCtx};
use ava1::session::RpcReply;
use ava1::wire::Message;
use ps5upload_ava1::gen;
use ps5upload_ava1::mgmt::AvaTransport;
use ps5upload_ava1::Pool;
use ps5upload_core::mgmt::{m, MgmtTransport};
use ps5upload_core::route::{self, Router, Via};

/// The console's home address: TEST-NET, nothing answers there.
const HOME: &str = "192.0.2.77";

/// Sends [`HOME`]'s helper port to the fake console (the node's mapping) and says the way is
/// Tailscale, relayed; counts the dials it gave.
struct AwayRouter {
    to: SocketAddr,
    dials: AtomicUsize,
}

impl Router for AwayRouter {
    fn dial(&self, host: &str, port: u16, _udp: bool) -> Option<SocketAddr> {
        (host == HOME && port == gen::DEFAULT_PORT).then(|| {
            self.dials.fetch_add(1, Ordering::SeqCst);
            self.to
        })
    }
    fn via(&self, host: &str) -> Via {
        if host == HOME {
            Via::TailnetRelayed
        } else {
            Via::Lan
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn status_and_management_calls_go_through_the_tailnet_mapping() {
    let base = test_tmp::temp_path(format!("p5a-route-tailnet-{}", std::process::id()));
    let ava = base.join("ava");
    std::fs::create_dir_all(&ava).unwrap();
    let me = Identity::load_or_create(&ava.join("identity")).unwrap();
    let mut peers = PeerStore::in_memory();
    peers.add(me.public(), "engine").unwrap();
    let ctx = ServerCtx::new(
        Identity::generate().unwrap(),
        "host",
        peers,
        Box::new(|method, _| {
            assert_eq!(method, gen::METHOD_NODE_STATUS);
            RpcReply {
                status: gen::STATUS_OK,
                body: gen::NodeStatus {
                    version: "9.9.9".into(),
                    ..Default::default()
                }
                .to_bytes()
                .unwrap(),
            }
        }),
    )
    .with_jobs(Arc::new(FolderHost {
        root: base.join("share"),
        jobs_dir: base.join("jobs"),
    }))
    .with_mgmt();
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mapped = l.local_addr().unwrap();
    tokio::spawn(server::serve(l, Arc::new(ctx)));
    let router = Arc::new(AwayRouter {
        to: mapped,
        dials: AtomicUsize::new(0),
    });
    route::install(router.clone());

    // No address override: the pool dials what the router says, as in the engine.
    let pool: &'static Pool = Box::leak(Box::new(Pool::new(ava).with_power_probe(|_| None)));
    let t = Arc::new(AvaTransport::with_pool(pool));
    let call = {
        let t = t.clone();
        move || {
            let t = t.clone();
            async move {
                tokio::task::spawn_blocking(move || {
                    t.call(HOME, m::NODE_STATUS, "STATUS", b"", Duration::from_secs(5))
                })
                .await
                .unwrap()
            }
        }
    };
    let body = call().await.expect("status through the mapping").unwrap();
    assert!(String::from_utf8_lossy(&body).contains("9.9.9"));
    assert_eq!(
        pool.session_dialed(HOME).await.as_deref(),
        Some(mapped.to_string().as_str()),
        "the session went to the node's mapping, not the home address"
    );
    assert!(router.dials.load(Ordering::SeqCst) >= 1);
    assert_eq!(
        route::way(HOME, &mapped.to_string()),
        "Tailscale (this app's own, relayed)"
    );
    // The next call (any management call) reuses that session: no dial anywhere else.
    let before = pool.attempts();
    call().await.unwrap().unwrap();
    assert_eq!(pool.attempts(), before);
    let _ = std::fs::remove_dir_all(&base);
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
