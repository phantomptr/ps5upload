//! A folder of many small files on a server, read the way an upload to the console reads it: the
//! sender's reader threads ([`READERS`]) take one file after another from a common list, open it
//! and read it whole through [`RemoteSourceFs`].

use std::collections::VecDeque;
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use ps5upload_core::source_fs::SourceFs;

use super::pool::{Pool, RealConnector};
use super::source_fs::RemoteSourceFs;
use super::store::{self, Protocol, Secret, Store};
use super::RemoteError;

/// `REMOTE_SOURCE_READERS` in ps5upload-ava1's upload.rs.
const READERS: usize = 16;

/// Reads every file of `files` as the sender does; the first error ends it, as it ends the job.
fn read_side_by_side(fs: &Arc<RemoteSourceFs>, files: Vec<(PathBuf, u64)>) -> std::io::Result<()> {
    let queue = Mutex::new(VecDeque::from(files));
    let failed: Mutex<Option<std::io::Error>> = Mutex::new(None);
    std::thread::scope(|s| {
        for _ in 0..READERS {
            s.spawn(|| loop {
                if failed.lock().unwrap().is_some() {
                    return;
                }
                let Some((path, size)) = queue.lock().unwrap().pop_front() else {
                    return;
                };
                let mut data = vec![0u8; size as usize];
                let read = fs.open(&path).and_then(|mut f| f.read_exact(&mut data));
                if let Err(e) = read {
                    failed.lock().unwrap().get_or_insert(e);
                }
            });
        }
    });
    failed.into_inner().unwrap().map_or(Ok(()), Err)
}

/// Files a second from real servers, set in `PS5UPLOAD_RATE_TEST` as
/// `smb=host:445/share/many,ftp=host:21/many,...`, user and password `t`
/// (NFS: 1000:1000). Put a delay on them
/// (`tc qdisc add dev eth0 root netem delay 10ms`) or the round trips do not show.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs file servers; see the doc comment"]
async fn files_a_second() {
    let Ok(servers) = std::env::var("PS5UPLOAD_RATE_TEST") else {
        return;
    };
    for server in servers.split(',') {
        let (kind, at) = server.split_once('=').unwrap();
        let (addr, folder) = at.split_once('/').unwrap();
        let (host, port) = addr.split_once(':').unwrap();
        let protocol = match kind {
            "smb" => Protocol::Smb,
            "ftp" => Protocol::Ftp,
            "sftp" => Protocol::Sftp,
            "webdav" => Protocol::Webdav,
            "nfs" => Protocol::Nfs,
            other => panic!("{other}?"),
        };
        let mut conn = store::conn("t", protocol);
        conn.host = host.into();
        conn.port = port.parse().unwrap();
        conn.user = "t".into();
        conn.from_root = true;
        let mut folder = format!("/{folder}");
        if kind == "smb" {
            let (share, rest) = at.split_once('/').unwrap().1.split_once('/').unwrap();
            conn.share = share.into();
            folder = format!("/{rest}");
        } else {
            conn.share = String::new();
        }
        let secret = if kind == "nfs" {
            conn.user = "1000:1000".into();
            Secret::None
        } else {
            Secret::Password {
                password: "t".into(),
            }
        };
        if kind == "sftp" {
            let unknown = super::sftp_fs::SftpFs::connect(&conn, &secret).await;
            let Err(RemoteError::HostKey { fingerprint, .. }) = unknown.map(|_| ()) else {
                panic!("expected an unknown key");
            };
            conn.host_key = Some(fingerprint);
        }
        let saved = Arc::new(Store::open(&store::test_dir()).unwrap());
        let id = saved.add(conn, secret).unwrap().conn.id;
        let pool = Arc::new(Pool::new(Box::new(RealConnector)));
        let fs = Arc::new(RemoteSourceFs::new(pool, saved, &id).await.unwrap());
        let kind = kind.to_string();
        tokio::task::spawn_blocking(move || {
            let t = Instant::now();
            let files: Vec<_> = fs
                .read_dir(&PathBuf::from(&folder))
                .unwrap()
                .into_iter()
                .filter(|(_, dir)| !dir)
                .map(|(p, _)| {
                    let len = fs.metadata(&p).unwrap().len;
                    (p, len)
                })
                .collect();
            let listed = t.elapsed();
            let n = files.len();
            let t = Instant::now();
            read_side_by_side(&fs, files).unwrap();
            let took = t.elapsed();
            eprintln!(
                "{kind}: {n} files listed in {} ms, read in {} ms: {:.1} ms a file, {:.0} files a second",
                listed.as_millis(),
                took.as_millis(),
                took.as_secs_f64() * 1000.0 / n as f64,
                n as f64 / took.as_secs_f64()
            );
        })
        .await
        .unwrap();
    }
}
