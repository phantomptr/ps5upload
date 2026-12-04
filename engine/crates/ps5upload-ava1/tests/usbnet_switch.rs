//! #986: once the router sends the console's AVA1 port to its USB adapter, new uploads go
//! through the adapter, even while a read-only call (the console journal's 15 s long-poll, which
//! every client's sync keeps open) holds the session made earlier to the console's own address.
//! Before the fix the pool let a session on the old path go only when nothing at all held it, so
//! the long-poll kept it, and every upload reused it: "through the console's own network port
//! (the USB adapter was not chosen)" with the engine saying transfers go through the adapter.
//!
//! The adapter is a counting TCP relay on 127.0.0.1 in front of a folder host (the helper); the
//! router is a fake whose choice the test flips.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ava1::host::FolderHost;
use ava1::keys::Identity;
use ava1::peers::PeerStore;
use ava1::server::{self, ServerCtx};
use ava1::session::RpcReply;
use ava1::wire::Message;
use ps5upload_ava1::{gen, upload, Pool};
use ps5upload_core::route::{self, Router, UsbLink, Via};
use ps5upload_core::transfer::TransferConfig;

fn temp_dir(tag: &str) -> PathBuf {
    let d = crate::test_tmp::temp_path(format!("p5a-usbsw-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn node_info_rpc() -> ava1::server::RpcHandler {
    Box::new(|method, _| {
        if method == gen::METHOD_NODE_INFO {
            let info = gen::NodeInfo {
                version: "test".into(),
                platform: "rust".into(),
                name: "host".into(),
                firmware: None,
            };
            RpcReply {
                status: gen::STATUS_OK,
                body: info.to_bytes().unwrap(),
            }
        } else {
            RpcReply {
                status: gen::ERR_UNKNOWN_METHOD,
                body: Vec::new(),
            }
        }
    })
}

/// The adapter: every connection it takes is counted and joined to `to` (the helper's port).
async fn relay(to: SocketAddr, taken: Arc<AtomicUsize>) -> SocketAddr {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = l.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut inbound, _)) = l.accept().await {
            taken.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                if let Ok(mut outbound) = tokio::net::TcpStream::connect(to).await {
                    let _ = tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await;
                }
            });
        }
    });
    at
}

/// What the fake router says now: the adapter's address, whether the AVA1 port goes there, and
/// why not when it does not.
struct Choice {
    adapter: Option<SocketAddr>,
    on: bool,
    why: Option<String>,
}

static CHOICE: Mutex<Choice> = Mutex::new(Choice {
    adapter: None,
    on: false,
    why: None,
});
/// The router is process-wide: one test at a time.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Fake;

impl Router for Fake {
    fn dial(&self, host: &str, port: u16, udp: bool) -> Option<SocketAddr> {
        let c = CHOICE.lock().unwrap();
        (host == "127.0.0.1" && port == gen::DEFAULT_PORT && !udp && c.on)
            .then_some(c.adapter)
            .flatten()
    }
    fn via(&self, _host: &str) -> Via {
        Via::Lan
    }
    fn usb(&self, _host: &str) -> Option<UsbLink> {
        let c = CHOICE.lock().unwrap();
        Some(UsbLink {
            addr: c.adapter,
            mbps: 10000,
            chip: "RTL8159".into(),
        })
    }
    fn usb_why_not(&self, _host: &str) -> Option<String> {
        let c = CHOICE.lock().unwrap();
        (!c.on).then(|| c.why.clone().unwrap_or_default())
    }
}

fn choose(adapter: SocketAddr, on: bool, why: Option<&str>) {
    *CHOICE.lock().unwrap() = Choice {
        adapter: Some(adapter),
        on,
        why: why.map(str::to_string),
    };
}

/// A paired helper on 127.0.0.1 and the adapter relay in front of it: (pool data dir, helper's
/// own address, the adapter's, its connection count).
async fn console(tag: &str) -> (PathBuf, SocketAddr, SocketAddr, Arc<AtomicUsize>) {
    let d = temp_dir(tag);
    let me = Identity::load_or_create(&d.join("ava").join("identity")).unwrap();
    let mut peers = PeerStore::in_memory();
    peers.add(me.public(), "engine").unwrap();
    let ctx = ServerCtx::new(
        Identity::generate().unwrap(),
        "host",
        peers,
        node_info_rpc(),
    )
    .with_jobs(Arc::new(FolderHost {
        root: d.join("share"),
        jobs_dir: d.join("hjobs"),
    }));
    let helper = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let helper_at = helper.local_addr().unwrap();
    tokio::spawn(server::serve(helper, Arc::new(ctx)));
    let taken = Arc::new(AtomicUsize::new(0));
    let adapter = relay(helper_at, taken.clone()).await;
    route::install(Arc::new(Fake));
    (d, helper_at, adapter, taken)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_after_the_adapter_came_up_goes_through_it_while_a_read_holds_the_old_session() {
    let _one = ONE_AT_A_TIME.lock().await;
    let (d, helper_at, adapter, through_adapter) = console("read").await;
    let own = helper_at.to_string();
    let pool: &'static Pool = Box::leak(Box::new(Pool::new(d.join("ava")).with_addr(own.clone())));

    // The adapter is not up yet: the journal's long-poll opens the session at the console's own
    // address and keeps it (a read in flight).
    choose(
        adapter,
        false,
        Some("the adapter has no address yet (not serving)"),
    );
    let long_poll = pool.session_for_read("127.0.0.1").await.unwrap();
    assert_eq!(
        pool.session_dialed("127.0.0.1").await.as_deref(),
        Some(own.as_str())
    );
    assert_eq!(through_adapter.load(Ordering::SeqCst), 0);

    // The adapter comes up and the router picks it. The long-poll still holds the old session.
    choose(adapter, true, None);
    let src = d.join("f.bin");
    let data: Vec<u8> = (0..256 * 1024u32).map(|i| (i * 7) as u8).collect();
    std::fs::write(&src, &data).unwrap();
    let mut c = TransferConfig::new("127.0.0.1");
    c.progress_bytes = Some(Arc::new(AtomicU64::new(0)));
    c.cancel = Some(Arc::new(AtomicBool::new(false)));
    let r = tokio::time::timeout(
        Duration::from_secs(60),
        tokio::task::spawn_blocking(move || {
            upload::upload_file_in(pool, &c, [7; 16], "f.bin", &src)
        }),
    )
    .await
    .expect("timed out")
    .unwrap()
    .unwrap();
    assert_eq!(r.files_sent, 1);
    assert!(std::fs::read(d.join("share/f.bin")).unwrap() == data);
    // The upload's session went through the adapter, and the pool's session is the adapter's now.
    assert!(
        through_adapter.load(Ordering::SeqCst) >= 1,
        "the upload dialled the adapter"
    );
    assert_eq!(
        pool.session_dialed("127.0.0.1").await,
        Some(adapter.to_string())
    );
    drop(long_poll);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_in_use_is_kept_and_the_log_says_why_the_adapter_was_not_used() {
    let _one = ONE_AT_A_TIME.lock().await;
    let (d, helper_at, adapter, through_adapter) = console("busy").await;
    let own = helper_at.to_string();
    let pool = Pool::new(d.join("ava")).with_addr(own.clone());

    // Held back: the router's own reason is the upload's.
    let why = "held back 80 s more after 3 connections through it in a row failed or ended";
    choose(adapter, false, Some(why));
    let s = pool.session("127.0.0.1").await.unwrap();
    assert_eq!(pool.why_not_usb("127.0.0.1", &s).await, why);

    // A transfer holds the session when the adapter comes up: it is kept (taking it away would
    // end the transfer), and the reason says so.
    choose(adapter, true, None);
    assert!(!pool.forget_idle_if_moved("127.0.0.1").await);
    assert_eq!(
        pool.session_dialed("127.0.0.1").await.as_deref(),
        Some(own.as_str())
    );
    assert!(pool
        .why_not_usb("127.0.0.1", &s)
        .await
        .contains("made before the adapter was chosen"));

    // A read alongside it changes nothing; once the transfer lets go, the read alone does not
    // keep the session on the old path.
    let read = pool.session_for_read("127.0.0.1").await.unwrap();
    assert!(!pool.forget_idle_if_moved("127.0.0.1").await);
    drop(s);
    assert!(pool.forget_idle_if_moved("127.0.0.1").await);
    let next = pool.session("127.0.0.1").await.unwrap();
    assert_eq!(
        pool.session_dialed("127.0.0.1").await,
        Some(adapter.to_string())
    );
    assert!(through_adapter.load(Ordering::SeqCst) >= 1);
    drop((read, next));
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
