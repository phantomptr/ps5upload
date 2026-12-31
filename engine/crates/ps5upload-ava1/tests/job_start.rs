//! The start of a job while the link to the console breaks: a console that was ready a moment ago
//! is waited for, and the job starts once it answers again.
use std::sync::Arc;
use std::time::Duration;

use ava1::host::FolderHost;
use ava1::keys::Identity;
use ava1::peers::PeerStore;
use ava1::server::{self, ServerCtx};
use ava1::session::RpcReply;
use ps5upload_ava1::console::{require_for_job_in, require_in};
use ps5upload_ava1::gen;
use ps5upload_ava1::Pool;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_job_starts_once_the_console_that_was_just_there_is_back() {
    let base = std::env::temp_dir().join(format!("p5a-jobstart-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let ava = base.join("ava");
    std::fs::create_dir_all(&ava).unwrap();
    let me = Identity::load_or_create(&ava.join("identity")).unwrap();
    // The console keeps its key over the break, as the helper does.
    let key_file = base.join("console-identity");
    let console_key = move || Identity::load_or_create(&key_file).unwrap();
    let root = base.clone();
    let engine = me.public();
    let ctx = move || {
        let mut peers = PeerStore::in_memory();
        peers.add(engine, "engine").unwrap();
        let none = Box::new(|_: u16, _: &[u8]| RpcReply {
            status: gen::ERR_UNKNOWN_METHOD,
            body: Vec::new(),
        });
        Arc::new(
            ServerCtx::new(console_key(), "host", peers, none)
                .with_jobs(Arc::new(FolderHost {
                    root: root.join("share"),
                    jobs_dir: root.join("jobs"),
                }))
                .with_mgmt(),
        )
    };
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap().to_string();
    let up = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let std_l = l.into_std().unwrap();
    let c = ctx();
    up.spawn(
        async move { server::serve(tokio::net::TcpListener::from_std(std_l).unwrap(), c).await },
    );

    let pool: &'static Pool = Box::leak(Box::new(Pool::new(ava).with_addr(addr.clone())));
    let ask = move |wait: u64| {
        tokio::task::spawn_blocking(move || {
            require_for_job_in(
                pool,
                "job-start",
                Duration::from_millis(wait),
                Duration::from_millis(100),
            )
        })
    };
    ask(0).await.unwrap().expect("ready at first");

    // The console goes: its runtime takes the listener and every connection with it.
    up.shutdown_background();
    let t = std::time::Instant::now();
    while tokio::task::spawn_blocking(move || require_in(pool, "job-start", gen::CAP_DATA_PLANE))
        .await
        .unwrap()
        .is_ok()
    {
        assert!(
            t.elapsed() < Duration::from_secs(20),
            "the break was never seen"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let job = ask(30_000);
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(!job.is_finished(), "it waits instead of failing at once");
    let l = tokio::net::TcpListener::bind(&addr).await.unwrap();
    tokio::spawn(server::serve(l, ctx()));
    job.await
        .unwrap()
        .expect("the job starts once the console is back");
    let _ = std::fs::remove_dir_all(&base);
}
