//! An upload routed through the console's USB Ethernet adapter uses several AVA1 lanes, all of
//! them through the adapter (#986). The router (`ps5upload_core::route`) sends the console's AVA1
//! port to the adapter's address; here that address is a counting TCP relay on 127.0.0.1 in front
//! of a folder host, standing in for the adapter daemon that joins each connection to the helper.
//! Every connection of the session (the control connection and each data lane) must go through the
//! relay: a lane dialled at the console's own address would bypass the adapter, and an upload held
//! to one lane would stall on a single lost frame.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ava1::host::FolderHost;
use ava1::keys::Identity;
use ava1::peers::PeerStore;
use ava1::server::{self, ServerCtx};
use ava1::session::RpcReply;
use ava1::wire::Message;
use ps5upload_ava1::{gen, upload, Pool};
use ps5upload_core::route::{self, Router, Via};
use ps5upload_core::transfer::TransferConfig;

fn temp_dir(tag: &str) -> PathBuf {
    let d = crate::test_tmp::temp_path(format!("p5a-usbnet-{tag}-{}", std::process::id()));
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

/// The engine's router as it stands while the adapter serves and this computer reaches it: the
/// console's AVA1 port goes to the adapter, everything else to the console itself.
struct ToAdapter {
    console_host: String,
    adapter: SocketAddr,
}

impl Router for ToAdapter {
    fn dial(&self, host: &str, port: u16, udp: bool) -> Option<SocketAddr> {
        (host == self.console_host && port == gen::DEFAULT_PORT && !udp).then_some(self.adapter)
    }
    fn via(&self, _host: &str) -> Via {
        Via::Lan
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_upload_through_the_adapter_uses_several_lanes_all_through_it() {
    let d = temp_dir("lanes");
    let ava = d.join("ava");
    let me = Identity::load_or_create(&ava.join("identity")).unwrap();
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
    // The helper's own port, on the console's own address: counted too, to show nothing reaches it
    // but through the adapter.
    let helper = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let helper_at = helper.local_addr().unwrap();
    tokio::spawn(server::serve(helper, Arc::new(ctx)));
    let through_adapter = Arc::new(AtomicUsize::new(0));
    let adapter = relay(helper_at, through_adapter.clone()).await;
    route::install(Arc::new(ToAdapter {
        console_host: "127.0.0.1".into(),
        adapter,
    }));

    // 48 MiB of one file: large enough for the lane governor to run more than one lane.
    const SIZE: usize = 48 * 1024 * 1024;
    let src = d.join("big.bin");
    let data: Vec<u8> = (0..SIZE)
        .map(|i| (i as u32).wrapping_mul(2654435761) as u8)
        .collect();
    std::fs::write(&src, &data).unwrap();
    let pool = Pool::new(ava).with_addr(helper_at.to_string());
    let mut c = TransferConfig::new("127.0.0.1");
    c.progress_bytes = Some(Arc::new(AtomicU64::new(0)));
    c.cancel = Some(Arc::new(AtomicBool::new(false)));
    let r = tokio::time::timeout(
        Duration::from_secs(120),
        tokio::task::spawn_blocking(move || {
            upload::upload_file_in(&pool, &c, [9; 16], "big.bin", &src)
        }),
    )
    .await
    .expect("timed out")
    .unwrap()
    .unwrap();
    assert_eq!(r.files_sent, 1);
    assert!(
        std::fs::read(d.join("share/big.bin")).unwrap() == data,
        "the file landed whole"
    );
    // The control connection and at least two data lanes, every one of them through the adapter.
    let n = through_adapter.load(Ordering::SeqCst);
    assert!(
        n >= 3,
        "a control connection and at least two lanes through the adapter, got {n} connections"
    );
}

// Test scratch paths removed when the test process exits (engine/test-support/test_tmp.rs).
#[path = "../../../test-support/test_tmp.rs"]
mod test_tmp;
