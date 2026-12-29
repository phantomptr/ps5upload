//! NFS exports: an NFSv3 client (RFC 1813) over ONC RPC on TCP (RFC 5531), for NAS boxes and Linux
//! servers. The portmapper (RFC 1833), asked over TCP and then UDP, says where the MOUNT service
//! is, and a MOUNT service reachable only over UDP is called over UDP; a server without a
//! portmapper (go-nfs, rclone) is asked on the NFS port. Calls carry AUTH_SYS with the connection's `uid:gid`, the
//! connection's user field, from a source port below 1024 when this system allows it: exports marked
//! "secure", the Linux default, refuse any other.
//!
//! The connection's share is the export. Without one, the server's exports are folders:
//! `/volume1/games` is reached as volume1 > games. The approach and the export tree follow
//! fthdgn-gh/Alembic's client (GPL-3.0-or-later), which is written from the same RFCs.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpSocket, TcpStream};
use tokio::sync::Mutex;

use super::store::Connection;
use super::{Entry, Page, RemoteError, RemoteFile, RemoteFs};

const PORTMAP: u32 = 100_000;
const MOUNT: u32 = 100_005;
const NFS: u32 = 100_003;
const GETPORT: u32 = 3;
const MNT: u32 = 1;
const EXPORT: u32 = 5;
const NULL: u32 = 0;
const GETATTR: u32 = 1;
const LOOKUP: u32 = 3;
const READ: u32 = 6;
const WRITE: u32 = 7;
const CREATE: u32 = 8;
const MKDIR: u32 = 9;
const REMOVE: u32 = 12;
const RMDIR: u32 = 13;
const RENAME: u32 = 14;
const READDIR: u32 = 16;
const READDIRPLUS: u32 = 17;
const FSSTAT: u32 = 18;
const FSINFO: u32 = 19;
const COMMIT: u32 = 21;
const TYPE_DIR: u32 = 2;
const NOT_SUPPORTED: u32 = 10004;
const STALE: u32 = 70;
const STEP: Duration = Duration::from_secs(30);
/// A TCP connect: a server that drops it silently (a firewall) is given up on after this, so the
/// mount service's UDP port is tried without a long wait (#796).
const CONNECT: Duration = Duration::from_secs(10);
const MAX_RECORD: usize = 64 << 20;
/// The most entries a folder listing takes: a server that never ends one isn't waited for.
const MAX_LISTED: usize = 2_000_000;
/// Bytes of READ calls a read keeps in flight on the connection.
const READ_IN_FLIGHT: u64 = 4 << 20;
/// Most READ calls one round of a read prepares; the rest of a long read follows in the next.
const MAX_READS_PER_ROUND: usize = 256;

fn status_text(s: u32) -> String {
    match s {
        1 => "not allowed (the export maps this uid:gid to a user without rights)",
        2 => "no such file or folder",
        5 => "input/output error on the server",
        13 => "access denied",
        17 => "it already exists",
        18 => "can't move across file systems",
        20 => "not a folder",
        21 => "it is a folder",
        27 => "the file is too large",
        28 => "the disk is full",
        30 => "the export is read-only",
        63 => "the name is too long",
        66 => "the folder is not empty",
        69 => "over the quota",
        70 => "stale file handle (moved or deleted on the server)",
        10004 => "not supported by the server",
        10006 => "server fault",
        10008 => "the server is busy, try again",
        other => return format!("error {other}"),
    }
    .to_string()
}

fn status_error(what: &str, s: u32) -> RemoteError {
    let text = format!("{what}: {}", status_text(s));
    match s {
        2 => RemoteError::NotFound(text),
        1 | 13 => RemoteError::Auth(text),
        17 => RemoteError::Exists(text),
        _ => RemoteError::Io(text),
    }
}

/// XDR (RFC 4506): big-endian, everything padded to 4 bytes.
#[derive(Default)]
struct Xdr(Vec<u8>);

impl Xdr {
    fn u32(mut self, v: u32) -> Self {
        self.0.extend_from_slice(&v.to_be_bytes());
        self
    }
    fn u64(mut self, v: u64) -> Self {
        self.0.extend_from_slice(&v.to_be_bytes());
        self
    }
    fn fixed(mut self, b: &[u8]) -> Self {
        self.0.extend_from_slice(b);
        while !self.0.len().is_multiple_of(4) {
            self.0.push(0);
        }
        self
    }
    fn opaque(self, b: &[u8]) -> Self {
        self.u32(b.len() as u32).fixed(b)
    }
    /// A directory handle and a name in it, the name as the bytes the server listed
    /// ([`super::name_bytes`]).
    fn dir_op(self, dir: &[u8], name: &str) -> Self {
        self.opaque(dir).opaque(&super::name_bytes::encode(name))
    }
}

/// A reply being read; running off its end sets `bad` and reads as zeros.
struct In<'a> {
    b: &'a [u8],
    at: usize,
    bad: bool,
}

impl<'a> In<'a> {
    fn new(b: &'a [u8]) -> Self {
        Self {
            b,
            at: 0,
            bad: false,
        }
    }
    fn take(&mut self, n: usize) -> &'a [u8] {
        match self.at.checked_add(n).filter(|end| *end <= self.b.len()) {
            Some(end) => {
                let out = &self.b[self.at..end];
                self.at = end;
                out
            }
            None => {
                self.bad = true;
                self.at = self.b.len();
                &[]
            }
        }
    }
    fn u32(&mut self) -> u32 {
        let v = self.take(4);
        if v.len() == 4 {
            u32::from_be_bytes([v[0], v[1], v[2], v[3]])
        } else {
            0
        }
    }
    fn u64(&mut self) -> u64 {
        (u64::from(self.u32()) << 32) | u64::from(self.u32())
    }
    fn skip(&mut self, n: usize) {
        self.take(n.saturating_add(3) & !3);
    }
    fn opaque(&mut self, max: usize) -> Vec<u8> {
        let n = self.u32() as usize;
        if n > max {
            self.bad = true;
            return Vec::new();
        }
        let out = self.take(n).to_vec();
        self.skip_padding(n);
        out
    }
    fn skip_padding(&mut self, n: usize) {
        self.take((4 - n % 4) % 4);
    }
    /// A name or path the server sent, every byte kept: a name that is not UTF-8 (Latin-1 from
    /// an older system) read lossily could not be looked up again, and the folder holding it
    /// failed to list ([`super::name_bytes`]).
    fn text(&mut self) -> String {
        super::name_bytes::decode(&self.opaque(4096))
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq)]
struct Attr {
    kind: u32,
    size: u64,
    mtime: i64,
}

fn fattr3(i: &mut In) -> Attr {
    let kind = i.u32();
    i.skip(16); // mode, nlink, uid, gid
    let size = i.u64();
    i.skip(32); // used, rdev, fsid, fileid
    i.skip(8); // atime
    let mtime = i64::from(i.u32());
    i.skip(4);
    i.skip(8); // ctime
    Attr { kind, size, mtime }
}

fn post_op_attr(i: &mut In) -> Option<Attr> {
    (i.u32() != 0).then(|| fattr3(i))
}

fn wcc_data(i: &mut In) {
    if i.u32() != 0 {
        i.skip(24);
    }
    post_op_attr(i);
}

/// One TCP connection to an RPC program, with record marking and one call at a time.
struct Rpc {
    stream: TcpStream,
    port: u16,
    program: u32,
    version: u32,
    uid: u32,
    gid: u32,
    next_xid: u32,
}

/// What a program is called in a message.
fn program_name(program: u32) -> &'static str {
    match program {
        PORTMAP => "the portmapper",
        MOUNT => "the mount service",
        _ => "NFS",
    }
}

/// An ONC RPC call message: the header, AUTH_SYS (none for the portmapper), the arguments.
fn call_message(
    xid: u32,
    program: u32,
    version: u32,
    proc: u32,
    (uid, gid): (u32, u32),
    args: &Xdr,
) -> Xdr {
    let mut m = Xdr::default()
        .u32(xid)
        .u32(0) // a call
        .u32(2)
        .u32(program)
        .u32(version)
        .u32(proc);
    m = if program == PORTMAP {
        m.u32(0).u32(0)
    } else {
        let cred = Xdr::default()
            .u32(0)
            .opaque(b"ps5upload")
            .u32(uid)
            .u32(gid)
            .u32(1)
            .u32(gid);
        m.u32(1).opaque(&cred.0)
    };
    m = m.u32(0).u32(0); // verifier
    m.0.extend_from_slice(&args.0);
    m
}

async fn address(host: &str, port: u16) -> Result<std::net::SocketAddr, RemoteError> {
    let addrs: Vec<_> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| RemoteError::Unreachable(format!("{host}: {e}")))?
        .collect();
    addrs
        .first()
        .copied()
        .ok_or_else(|| RemoteError::Unreachable(format!("{host}: no address")))
}

/// Binds a source port below 1024 when this system allows it: exports marked "secure" want one,
/// and only an administrator (or a PS5 payload) can bind it. A phone app or a desktop app run as
/// a normal user gets an ordinary port.
fn bind_low(mut bind: impl FnMut(std::net::SocketAddr) -> std::io::Result<()>, v4: bool) {
    let any: std::net::IpAddr = if v4 {
        std::net::Ipv4Addr::UNSPECIFIED.into()
    } else {
        std::net::Ipv6Addr::UNSPECIFIED.into()
    };
    for local in (665..1024u16).rev().take(32) {
        match bind((any, local).into()) {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => break,
            Err(_) => {}
        }
    }
}

async fn dial(host: &str, port: u16) -> Result<TcpStream, RemoteError> {
    let addr = address(host, port).await?;
    let socket = if addr.is_ipv4() {
        TcpSocket::new_v4()
    } else {
        TcpSocket::new_v6()
    }
    .map_err(|e| RemoteError::Io(e.to_string()))?;
    bind_low(|a| socket.bind(a), addr.is_ipv4());
    let stream = tokio::time::timeout(CONNECT, socket.connect(addr))
        .await
        .map_err(|_| {
            RemoteError::Unreachable(format!(
                "{host}:{port}: no answer after {} s",
                CONNECT.as_secs()
            ))
        })?
        .map_err(|e| RemoteError::Unreachable(format!("{host}:{port}: {e}")))?;
    // Calls are small and each waits for its reply: with Nagle's algorithm on, a call could sit
    // in the send buffer until the server's delayed ACK (40 ms or more), every call (#992).
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

/// One RPC program over UDP: servers whose portmapper or mount service only speaks UDP. Each
/// call is sent again while no reply comes, as RPC over UDP expects.
struct UdpRpc {
    socket: tokio::net::UdpSocket,
    port: u16,
    program: u32,
    version: u32,
    uid: u32,
    gid: u32,
    next_xid: u32,
}

impl UdpRpc {
    async fn open(
        host: &str,
        port: u16,
        program: u32,
        version: u32,
        (uid, gid): (u32, u32),
    ) -> Result<Self, RemoteError> {
        let addr = address(host, port).await?;
        let any: std::net::SocketAddr = if addr.is_ipv4() {
            (std::net::Ipv4Addr::UNSPECIFIED, 0).into()
        } else {
            (std::net::Ipv6Addr::UNSPECIFIED, 0).into()
        };
        let mut socket = None;
        bind_low(
            |a| {
                std::net::UdpSocket::bind(a).map(|s| {
                    socket = Some(s);
                })
            },
            addr.is_ipv4(),
        );
        let socket = match socket {
            Some(s) => s,
            None => std::net::UdpSocket::bind(any).map_err(|e| RemoteError::Io(e.to_string()))?,
        };
        socket
            .set_nonblocking(true)
            .map_err(|e| RemoteError::Io(e.to_string()))?;
        let socket =
            tokio::net::UdpSocket::from_std(socket).map_err(|e| RemoteError::Io(e.to_string()))?;
        socket
            .connect(addr)
            .await
            .map_err(|e| RemoteError::Unreachable(format!("{host}:{port}: {e}")))?;
        Ok(Self {
            socket,
            port,
            program,
            version,
            uid,
            gid,
            next_xid: 0x5055_0000,
        })
    }

    async fn call(&mut self, proc: u32, args: &Xdr, tries: u32) -> Result<Vec<u8>, RemoteError> {
        let xid = self.next_xid;
        self.next_xid = self.next_xid.wrapping_add(1);
        let m = call_message(
            xid,
            self.program,
            self.version,
            proc,
            (self.uid, self.gid),
            args,
        );
        let mut buf = vec![0u8; 65_536];
        for attempt in 1..=tries {
            self.socket
                .send(&m.0)
                .await
                .map_err(|e| RemoteError::Unreachable(format!("UDP port {}: {e}", self.port)))?;
            let wait = Duration::from_millis(700 * u64::from(attempt));
            let reply = tokio::time::timeout(wait, async {
                loop {
                    // A refused port shows here as an error (ICMP port unreachable).
                    let n = self.socket.recv(&mut buf).await.map_err(|e| {
                        RemoteError::Unreachable(format!("UDP port {}: {e}", self.port))
                    })?;
                    if let Some(results) =
                        parse_reply(&buf[..n], xid).map_err(|e| self.in_context(e))?
                    {
                        return Ok::<_, RemoteError>(results);
                    }
                }
            })
            .await;
            if let Ok(r) = reply {
                return r;
            }
        }
        Err(RemoteError::Unreachable(format!(
            "{} gave no answer on UDP port {}",
            program_name(self.program),
            self.port
        )))
    }

    fn in_context(&self, e: RemoteError) -> RemoteError {
        unavailable_in_context(e, self.program, self.port, "UDP ")
    }
}

/// PROG_UNAVAIL says which program wasn't there and on which port.
fn unavailable_in_context(e: RemoteError, program: u32, port: u16, via: &str) -> RemoteError {
    match e {
        RemoteError::Unreachable(m) if m == PROG_UNAVAIL_TEXT => RemoteError::Unreachable(format!(
            "NFS: {via}port {port} doesn't serve {}{}",
            program_name(program),
            if program == NFS {
                " (it is usually at port 2049)"
            } else {
                ""
            }
        )),
        other => other,
    }
}

impl Rpc {
    async fn open(
        host: &str,
        port: u16,
        program: u32,
        version: u32,
        uid: u32,
        gid: u32,
    ) -> Result<Self, RemoteError> {
        Ok(Self {
            stream: dial(host, port).await?,
            port,
            program,
            version,
            uid,
            gid,
            // A different start each connection: a server that remembers recent calls by
            // (address, port, xid) must not answer a new call with an old reply.
            next_xid: {
                let mut b = [0u8; 2];
                let _ = getrandom::fill(&mut b);
                0x5053_0000 | u32::from(u16::from_be_bytes(b) & 0x7FFF)
            },
        })
    }

    /// The call as one record, marked as the last fragment, ready to send in a single write.
    fn record(&mut self, proc: u32, args: &Xdr) -> (u32, Vec<u8>) {
        let xid = self.next_xid;
        self.next_xid = self.next_xid.wrapping_add(1);
        let m = call_message(
            xid,
            self.program,
            self.version,
            proc,
            (self.uid, self.gid),
            args,
        );
        let mark = 0x8000_0000u32 | m.0.len() as u32;
        let mut out = Vec::with_capacity(4 + m.0.len());
        out.extend_from_slice(&mark.to_be_bytes());
        out.extend_from_slice(&m.0);
        (xid, out)
    }

    async fn call(&mut self, proc: u32, args: &Xdr) -> Result<Vec<u8>, RemoteError> {
        let (xid, record) = self.record(proc, args);
        let io = |e: std::io::Error| RemoteError::Io(format!("NFS: {e}"));
        let exchange = async {
            self.stream.write_all(&record).await.map_err(io)?;
            loop {
                let record = self.read_record().await?;
                if let Some(results) = parse_reply(&record, xid)
                    .map_err(|e| unavailable_in_context(e, self.program, self.port, ""))?
                {
                    return Ok(results);
                }
            }
        };
        tokio::time::timeout(STEP, exchange)
            .await
            .map_err(|_| RemoteError::Io("NFS: no answer after 30 s".to_string()))?
    }

    /// The calls sent back to back with up to `window` awaiting a reply at once, the results
    /// in the order of `args`. Replies are matched to calls by xid, so a server that answers out
    /// of order (several threads) is fine. One call at a time paid a full round trip for each,
    /// which over Wi-Fi capped a read at a few MB/s (#992).
    async fn call_pipelined(
        &mut self,
        proc: u32,
        args: &[Xdr],
        window: usize,
    ) -> Result<Vec<Vec<u8>>, RemoteError> {
        let window = window.max(1);
        let mut results: Vec<Option<Vec<u8>>> = vec![None; args.len()];
        let mut waiting: HashMap<u32, usize> = HashMap::new();
        let (mut next, mut done) = (0usize, 0usize);
        let io = |e: std::io::Error| RemoteError::Io(format!("NFS: {e}"));
        while done < args.len() {
            // Fill the window in one write.
            let mut batch = Vec::new();
            while next < args.len() && waiting.len() < window {
                let (xid, record) = self.record(proc, &args[next]);
                waiting.insert(xid, next);
                batch.extend_from_slice(&record);
                next += 1;
            }
            if !batch.is_empty() {
                tokio::time::timeout(STEP, self.stream.write_all(&batch))
                    .await
                    .map_err(|_| RemoteError::Io("NFS: no answer after 30 s".to_string()))?
                    .map_err(io)?;
            }
            let record = tokio::time::timeout(STEP, self.read_record())
                .await
                .map_err(|_| RemoteError::Io("NFS: no answer after 30 s".to_string()))??;
            let Some(head) = record.get(..4) else {
                continue;
            };
            let xid = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
            let Some(slot) = waiting.get(&xid).copied() else {
                // A late reply to an earlier call: not ours.
                continue;
            };
            if let Some(r) = parse_reply(&record, xid)
                .map_err(|e| unavailable_in_context(e, self.program, self.port, ""))?
            {
                waiting.remove(&xid);
                results[slot] = Some(r);
                done += 1;
            }
        }
        Ok(results.into_iter().map(Option::unwrap_or_default).collect())
    }

    async fn read_record(&mut self) -> Result<Vec<u8>, RemoteError> {
        let mut record = Vec::new();
        loop {
            let mut head = [0u8; 4];
            let io = |e: std::io::Error| RemoteError::Io(format!("NFS: {e}"));
            self.stream.read_exact(&mut head).await.map_err(io)?;
            let mark = u32::from_be_bytes(head);
            let n = (mark & 0x7FFF_FFFF) as usize;
            if record.len() + n > MAX_RECORD {
                return Err(RemoteError::Io("NFS: reply too large".to_string()));
            }
            let at = record.len();
            record.resize(at + n, 0);
            self.stream
                .read_exact(&mut record[at..])
                .await
                .map_err(io)?;
            if mark & 0x8000_0000 != 0 {
                return Ok(record);
            }
        }
    }
}

/// PROG_UNAVAIL before the caller says which program and port it was.
const PROG_UNAVAIL_TEXT: &str = "NFS: that program isn't available on this port";

/// The results of a reply to `xid`; `None` for a reply to anything else.
fn parse_reply(record: &[u8], xid: u32) -> Result<Option<Vec<u8>>, RemoteError> {
    let mut i = In::new(record);
    let id = i.u32();
    if i.u32() != 1 || id != xid {
        return Ok(None);
    }
    if i.u32() != 0 {
        return Err(if i.u32() == 1 {
            RemoteError::Auth(
                "NFS: the server refused the login: check the user and group ID, and that the \
                 export lets this computer in"
                    .to_string(),
            )
        } else {
            RemoteError::Io("NFS: the server doesn't speak this RPC version".to_string())
        });
    }
    i.u32(); // verifier flavour
    i.opaque(400);
    let accept = i.u32();
    if i.bad {
        return Err(RemoteError::Io("NFS: malformed reply".to_string()));
    }
    match accept {
        0 => Ok(Some(record[i.at..].to_vec())),
        1 => Err(RemoteError::Unreachable(PROG_UNAVAIL_TEXT.to_string())),
        2 => Err(RemoteError::Io(
            "NFS: the server doesn't speak NFS version 3".to_string(),
        )),
        3 => Err(RemoteError::Unsupported(
            "NFS: the server doesn't offer that call".to_string(),
        )),
        _ => Err(RemoteError::Io(
            "NFS: the server could not decode a request".to_string(),
        )),
    }
}

fn split(path: &str) -> Vec<&str> {
    path.split('/')
        .filter(|p| !p.is_empty() && *p != ".")
        .collect()
}

fn joined(parts: &[&str]) -> String {
    format!("/{}", parts.join("/"))
}

/// The names one level below `dir` in a set of export paths.
fn export_children(exports: &[String], dir: &str) -> Vec<String> {
    let dir = split(dir);
    let mut names = BTreeSet::new();
    for e in exports {
        let parts = split(e);
        if parts.len() > dir.len() && parts[..dir.len()] == dir[..] {
            names.insert(parts[dir.len()].to_string());
        }
    }
    names.into_iter().collect()
}

/// The export a path is in: the longest that it starts with.
fn export_of(exports: &[String], path: &str) -> Option<String> {
    let p = split(path);
    exports
        .iter()
        .filter(|e| {
            let parts = split(e);
            parts.len() <= p.len() && parts[..] == p[..parts.len()]
        })
        .max_by_key(|e| split(e).len())
        .cloned()
}

/// `uid:gid` from the connection's user field: `1000:1000`, or `1000` for both; empty is root.
fn parse_ids(text: &str) -> Result<(u32, u32), RemoteError> {
    let t = text.trim();
    if t.is_empty() {
        return Ok((0, 0));
    }
    let (u, g) = t.split_once(':').unwrap_or((t, t));
    match (u.trim().parse(), g.trim().parse()) {
        (Ok(uid), Ok(gid)) => Ok((uid, gid)),
        _ => Err(RemoteError::Auth(format!(
            "NFS has no passwords: the user field is a user and group ID, such as 1000:1000, not {t:?}"
        ))),
    }
}

/// Where the mount service answers.
#[derive(Clone, Debug)]
struct MountAt {
    /// Its TCP and UDP ports, 0 where it has none.
    ports: Ports,
    /// Why the NFS port is tried: what the portmapper said (or didn't).
    guessed: Option<String>,
}

/// One program's connection, over TCP or UDP.
enum Link {
    Tcp(Rpc),
    Udp(UdpRpc),
}

impl Link {
    async fn call(&mut self, proc: u32, args: &Xdr) -> Result<Vec<u8>, RemoteError> {
        match self {
            Link::Tcp(r) => r.call(proc, args).await,
            Link::Udp(r) => r.call(proc, args, 4).await,
        }
    }
}

fn upper_first(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

/// A program's TCP and UDP ports, 0 for neither.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Ports {
    tcp: u16,
    udp: u16,
}

/// The ports the portmapper gives `program`; `None` when it lists neither.
async fn ask_portmapper(
    pm: &mut Link,
    program: u32,
    version: u32,
) -> Result<Option<Ports>, RemoteError> {
    let mut found = Ports::default();
    for (proto, udp) in [(6u32, false), (17, true)] {
        let reply = pm
            .call(
                GETPORT,
                &Xdr::default().u32(program).u32(version).u32(proto).u32(0),
            )
            .await?;
        let mut i = In::new(&reply);
        let port = i.u32();
        if i.bad {
            return Err(RemoteError::Io(
                "NFS: malformed portmapper reply".to_string(),
            ));
        }
        let port = u16::try_from(port).unwrap_or(0);
        if udp {
            found.udp = port;
        } else {
            found.tcp = port;
        }
    }
    Ok((found != Ports::default()).then_some(found))
}

/// Asks the portmapper (RFC 1833) at `pm_port` where `program` is: over TCP, and over UDP when
/// TCP gets nowhere, as some servers only answer there. `Err` says why neither answered.
async fn portmap_lookup(
    host: &str,
    pm_port: u16,
    program: u32,
    version: u32,
) -> Result<Option<Ports>, String> {
    let tcp = tokio::time::timeout(Duration::from_secs(3), async {
        let mut pm = Link::Tcp(Rpc::open(host, pm_port, PORTMAP, 2, 0, 0).await?);
        ask_portmapper(&mut pm, program, version).await
    })
    .await;
    let tcp_failed = match tcp {
        Ok(Ok(found)) => return Ok(found),
        Ok(Err(RemoteError::Unreachable(m))) => m,
        Ok(Err(e)) => e.to_string(),
        Err(_) => "no answer after 3 s".to_string(),
    };
    let udp = tokio::time::timeout(Duration::from_secs(4), async {
        let mut pm = Link::Udp(UdpRpc::open(host, pm_port, PORTMAP, 2, (0, 0)).await?);
        ask_portmapper(&mut pm, program, version).await
    })
    .await;
    match udp {
        Ok(Ok(found)) => Ok(found),
        _ => Err(tcp_failed),
    }
}

/// How many NFS connections one sign-in opens at most. A call has one to itself until its reply is
/// here, so over a single one the files of an upload were looked up and read one round trip after
/// another, however many readers it had.
const LANES: usize = 4;

/// The NFS connections of one sign-in: opened when a call finds none idle.
struct Lanes {
    /// The last used is taken first: calls that follow each other stay on one.
    idle: std::sync::Mutex<Vec<Lane>>,
    turns: tokio::sync::Semaphore,
    /// How many are open, in use or idle.
    open: Arc<AtomicUsize>,
}

/// One of them. A call that is dropped half way takes it along: half a reply on it would be read as
/// the next call's.
struct Lane {
    rpc: Rpc,
    _open: Counted,
}

struct Counted(Arc<AtomicUsize>);

impl Counted {
    fn new(n: &Arc<AtomicUsize>) -> Self {
        n.fetch_add(1, Ordering::SeqCst);
        Self(Arc::clone(n))
    }
}

impl Drop for Counted {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Lanes {
    fn new(first: Rpc) -> Self {
        let open = Arc::default();
        let first = Lane {
            rpc: first,
            _open: Counted::new(&open),
        };
        Self {
            idle: std::sync::Mutex::new(vec![first]),
            turns: tokio::sync::Semaphore::new(LANES),
            open,
        }
    }

    fn idle(&self) -> std::sync::MutexGuard<'_, Vec<Lane>> {
        self.idle.lock().unwrap_or_else(|e| e.into_inner())
    }
}

struct State {
    mount_at: Option<MountAt>,
    exports: Option<Vec<String>>,
    roots: HashMap<String, Vec<u8>>,
    /// Handles of paths already looked up, by export and path.
    handles: HashMap<String, Vec<u8>>,
}

/// A folder moved or deleted on the server since it was looked up.
fn is_stale<T>(r: &Result<T, RemoteError>) -> bool {
    matches!(r, Err(RemoteError::Io(m)) if m.contains(&status_text(STALE)))
}

struct Inner {
    host: String,
    port: u16,
    /// The portmapper's port: 111, another only in tests.
    portmap: u16,
    uid: u32,
    gid: u32,
    /// The export of the connection, `/volume1/games`; empty for all of them.
    root: String,
    lanes: Lanes,
    state: Mutex<State>,
    read_size: Mutex<u32>,
    write_size: Mutex<u32>,
}

impl Inner {
    async fn new_lane(&self) -> Result<Lane, RemoteError> {
        let open = Counted::new(&self.lanes.open);
        let rpc = Rpc::open(&self.host, self.port, NFS, 3, self.uid, self.gid).await?;
        Ok(Lane { rpc, _open: open })
    }

    /// A connection for one call, and the turn to use it. A server that takes no more connections
    /// than it has is gone on with over those: this call waits for one of them.
    async fn lane(&self) -> Result<(Lane, tokio::sync::SemaphorePermit<'_>), RemoteError> {
        loop {
            let turn = self
                .lanes
                .turns
                .acquire()
                .await
                .map_err(|_| RemoteError::Io(format!("NFS: {}: closed", self.host)))?;
            let idle = self.lanes.idle().pop();
            if let Some(lane) = idle {
                return Ok((lane, turn));
            }
            // One more than the server takes may be opened and closed at once, so it is tried with a
            // call that does nothing: the caller's own may be one that must not go out twice.
            let one_more = self.lanes.open.load(Ordering::SeqCst) > 0;
            let opened = async {
                let mut lane = self.new_lane().await?;
                if one_more {
                    lane.rpc.call(NULL, &Xdr::default()).await?;
                }
                Ok(lane)
            };
            match opened.await {
                Ok(lane) => return Ok((lane, turn)),
                // None of the others works either: the server is gone.
                Err(e) if self.lanes.open.load(Ordering::SeqCst) == 0 => return Err(e),
                Err(e) => {
                    turn.forget();
                    crate::log_info!("remote nfs: {} takes no more connections: {e}", self.host);
                }
            }
        }
    }

    /// A new connection in place of one that broke. Those that are idle broke with it, most likely.
    async fn lane_again(&self, broken: Lane) -> Result<Lane, RemoteError> {
        drop(broken);
        self.lanes.idle().clear();
        self.new_lane().await
    }

    async fn nfs_call(&self, proc: u32, args: Xdr) -> Result<Vec<u8>, RemoteError> {
        let (mut lane, _turn) = self.lane().await?;
        let done = match lane.rpc.call(proc, &args).await {
            Err(RemoteError::Io(m)) => {
                lane = self.lane_again(lane).await?;
                // A server that dropped an idle connection: once more on a new one, for a call
                // that gives the same answer twice. One that changes something may have been done
                // already, with only its reply lost, so saying it failed is all that can be said.
                if matches!(
                    proc,
                    GETATTR
                        | LOOKUP
                        | READ
                        | WRITE
                        | READDIR
                        | READDIRPLUS
                        | FSSTAT
                        | FSINFO
                        | COMMIT
                ) {
                    lane.rpc.call(proc, &args).await
                } else {
                    Err(RemoteError::Io(m))
                }
            }
            other => other,
        };
        // After a call that failed on the way there is no telling what still comes on it.
        if !matches!(done, Err(RemoteError::Io(_))) {
            self.lanes.idle().push(lane);
        }
        done
    }

    /// Where the mount service is: the portmapper's answer, or the NFS port when it has none.
    async fn mount_at(&self) -> MountAt {
        if let Some(at) = self.state.lock().await.mount_at.clone() {
            return at;
        }
        let at = match portmap_lookup(&self.host, self.portmap, MOUNT, 3).await {
            Ok(Some(ports)) => MountAt {
                ports,
                guessed: None,
            },
            found => MountAt {
                ports: Ports {
                    tcp: self.port,
                    udp: 0,
                },
                guessed: Some(match found {
                    Err(why) => format!(
                        "the portmapper at port {} didn't answer ({why})",
                        self.portmap
                    ),
                    _ => format!(
                        "the portmapper at port {} doesn't list a version 3 mount service",
                        self.portmap
                    ),
                }),
            },
        };
        crate::engine_log::record(
            "info",
            format!(
                "nfs: {}: mount service at TCP port {}, UDP port {}{}",
                self.host,
                at.ports.tcp,
                at.ports.udp,
                at.guessed
                    .as_deref()
                    .map(|g| format!(" ({g})"))
                    .unwrap_or_default()
            ),
        );
        self.state.lock().await.mount_at = Some(at.clone());
        at
    }

    /// A call to the mount service, saying what to check when it isn't where it was looked for.
    async fn mount_call(&self, proc: u32, args: Xdr) -> Result<Vec<u8>, RemoteError> {
        let at = self.mount_at().await;
        let Ports { tcp, udp } = at.ports;
        // TCP first; UDP when there is no TCP port or a firewall lets only UDP through.
        let tcp_link = if tcp != 0 {
            Some(Rpc::open(&self.host, tcp, MOUNT, 3, self.uid, self.gid).await)
        } else {
            None
        };
        let done = match tcp_link {
            Some(Ok(rpc)) => Link::Tcp(rpc).call(proc, &args).await,
            Some(Err(e)) if udp == 0 => Err(e),
            _ => match UdpRpc::open(&self.host, udp, MOUNT, 3, (self.uid, self.gid)).await {
                Ok(rpc) => Link::Udp(rpc).call(proc, &args).await,
                Err(e) => Err(e),
            },
        };
        match (done, &at.guessed) {
            (Err(RemoteError::Unreachable(m)), Some(why)) => {
                Err(RemoteError::Unreachable(format!(
                    "NFS: the server's mount service wasn't found. {}, and the NFS port {} \
                     doesn't answer for it either ({}). Check that the server runs its \
                     portmapper (rpcbind) and mount service, and that its firewall lets port {} \
                     through",
                    upper_first(why),
                    tcp,
                    m.trim_start_matches("NFS: "),
                    self.portmap
                )))
            }
            (done, _) => done,
        }
    }

    async fn mount(&self, export: &str) -> Result<Vec<u8>, RemoteError> {
        if let Some(h) = self.state.lock().await.roots.get(export) {
            return Ok(h.clone());
        }
        let reply = self
            .mount_call(
                MNT,
                Xdr::default().opaque(&super::name_bytes::encode(export)),
            )
            .await?;
        let mut i = In::new(&reply);
        match i.u32() {
            0 => {}
            1 | 13 => {
                return Err(RemoteError::Auth(format!(
                    "the server doesn't let this computer mount {export}: check the export's \
                     allowed addresses. Exports marked \"secure\" need a port below 1024, so \
                     mark it \"insecure\" or run the app as an administrator"
                )))
            }
            2 => {
                return Err(RemoteError::NotFound(format!(
                    "the server has no export {export}"
                )))
            }
            s => return Err(status_error(&format!("mounting {export}"), s)),
        }
        let handle = i.opaque(64);
        if i.bad || handle.is_empty() {
            return Err(RemoteError::Io("NFS: malformed mount reply".to_string()));
        }
        self.state
            .lock()
            .await
            .roots
            .insert(export.to_string(), handle.clone());
        // The server's read and write sizes, for any export: only a connection with its share
        // set asked before, and one browsing the exports read 64 KiB per call (#992).
        self.read_limits(&handle).await;
        Ok(handle)
    }

    async fn exports(&self) -> Result<Vec<String>, RemoteError> {
        if let Some(e) = &self.state.lock().await.exports {
            return Ok(e.clone());
        }
        let mut list = Vec::new();
        // A mount service that won't list its exports may still mount one; one that isn't there
        // at all says so.
        let listed = self.mount_call(EXPORT, Xdr::default()).await;
        if let Err(e @ RemoteError::Unreachable(_)) = listed {
            return Err(e);
        }
        if let Ok(reply) = listed {
            let mut i = In::new(&reply);
            while !i.bad && i.u32() != 0 {
                let dir = i.text();
                while !i.bad && i.u32() != 0 {
                    i.text();
                }
                if !i.bad && dir.starts_with('/') {
                    list.push(dir);
                }
            }
        }
        // A server that lists nothing (go-nfs, rclone) serves one tree at "/".
        if list.is_empty() {
            list.push("/".to_string());
        }
        self.state.lock().await.exports = Some(list.clone());
        Ok(list)
    }

    /// The export `path` is in and the rest of the path; `None` for a place above the exports.
    async fn place(&self, path: &str) -> Result<Option<(String, String)>, RemoteError> {
        if !self.root.is_empty() {
            return Ok(Some((self.root.clone(), joined(&split(path)))));
        }
        let all = self.exports().await?;
        Ok(export_of(&all, path).map(|e| {
            let skip = split(&e).len();
            let p = split(path);
            (e, joined(&p[skip..]))
        }))
    }

    async fn lookup(&self, dir: &[u8], name: &str) -> Result<(Vec<u8>, Option<Attr>), RemoteError> {
        let reply = self
            .nfs_call(LOOKUP, Xdr::default().dir_op(dir, name))
            .await?;
        let mut i = In::new(&reply);
        let status = i.u32();
        if status != 0 {
            return Err(status_error(name, status));
        }
        let handle = i.opaque(64);
        let attr = post_op_attr(&mut i);
        if i.bad {
            return Err(RemoteError::Io("NFS: malformed lookup reply".to_string()));
        }
        Ok((handle, attr))
    }

    /// The handle of a place inside an export, and its details when it was looked up just now. From
    /// the nearest folder above it that is known: every file of a folder took as many lookups as
    /// it lies deep.
    async fn resolve(
        &self,
        export: &str,
        rel: &str,
    ) -> Result<(Vec<u8>, Option<Attr>), RemoteError> {
        let parts = split(rel);
        let key = |n: usize| format!("{export}\0{}", joined(&parts[..n]));
        let known = {
            let s = self.state.lock().await;
            (0..=parts.len())
                .rev()
                .find_map(|n| s.handles.get(&key(n)).map(|h| (h.clone(), n)))
        };
        let (mut handle, from) = match known {
            Some(k) => k,
            None => (self.mount(export).await?, 0),
        };
        let mut attr = None;
        for (n, part) in parts.iter().enumerate().skip(from) {
            (handle, attr) = self.lookup(&handle, part).await?;
            let mut s = self.state.lock().await;
            // Enough for a walk through a big library; a stale one clears them all.
            if s.handles.len() > 4096 {
                s.handles.clear();
            }
            s.handles.insert(key(n + 1), handle.clone());
        }
        Ok((handle, attr))
    }

    async fn forget_handles(&self) {
        self.state.lock().await.handles.clear();
    }

    async fn handle_of(&self, path: &str) -> Result<Vec<u8>, RemoteError> {
        Ok(self.found(path).await?.0)
    }

    /// The handle of `path`, once more from the top if a folder above it came back stale, and its
    /// details when that came with it.
    async fn found(&self, path: &str) -> Result<(Vec<u8>, Option<Attr>), RemoteError> {
        let Some((export, rel)) = self.place(path).await? else {
            return Err(RemoteError::NotFound(format!(
                "{path} is above the exports"
            )));
        };
        let found = self.resolve(&export, &rel).await;
        if is_stale(&found) {
            self.forget_handles().await;
            return self.resolve(&export, &rel).await;
        }
        found
    }

    /// A path's folder and name.
    async fn parent_of(&self, path: &str) -> Result<(Vec<u8>, String), RemoteError> {
        let parts = split(path);
        let Some((name, dir)) = parts.split_last() else {
            return Err(RemoteError::Io(
                "that is the root of the server".to_string(),
            ));
        };
        Ok((self.handle_of(&joined(dir)).await?, (*name).to_string()))
    }

    async fn read_limits(&self, root: &[u8]) {
        let Ok(reply) = self.nfs_call(FSINFO, Xdr::default().opaque(root)).await else {
            return;
        };
        let mut i = In::new(&reply);
        if i.u32() != 0 {
            return;
        }
        post_op_attr(&mut i);
        let (rtmax, rtpref) = (i.u32(), i.u32());
        i.u32();
        let (wtmax, wtpref) = (i.u32(), i.u32());
        if i.bad {
            return;
        }
        // As much as the server takes per request, up to 1 MiB.
        let pick = |max: u32, pref: u32| (if max != 0 { max } else { pref }).clamp(4096, 1 << 20);
        let (read, write) = (pick(rtmax, rtpref), pick(wtmax, wtpref));
        *self.read_size.lock().await = read;
        *self.write_size.lock().await = write;
        crate::engine_log::record(
            "info",
            format!(
                "nfs: {}: reads of {} KiB, writes of {} KiB (server max {rtmax}/{wtmax})",
                self.host,
                read / 1024,
                write / 1024
            ),
        );
    }

    async fn getattr(&self, handle: &[u8]) -> Result<Attr, RemoteError> {
        let reply = self
            .nfs_call(GETATTR, Xdr::default().opaque(handle))
            .await?;
        let mut i = In::new(&reply);
        let status = i.u32();
        if status != 0 {
            return Err(status_error("reading a file's details", status));
        }
        let a = fattr3(&mut i);
        if i.bad {
            return Err(RemoteError::Io("NFS: malformed reply".to_string()));
        }
        Ok(a)
    }

    /// A folder's entries, without `.` and `..`.
    async fn read_dir(&self, handle: &[u8]) -> Result<Vec<Entry>, RemoteError> {
        match self.read_dir_plus(handle).await {
            Err(RemoteError::Unsupported(_)) => self.read_dir_plain(handle).await,
            other => other,
        }
    }

    async fn read_dir_plus(&self, handle: &[u8]) -> Result<Vec<Entry>, RemoteError> {
        let mut out = Vec::new();
        let (mut cookie, mut verf) = (0u64, [0u8; 8]);
        loop {
            let before = cookie;
            let args = Xdr::default()
                .opaque(handle)
                .u64(cookie)
                .fixed(&verf)
                .u32(1 << 16)
                .u32(1 << 20);
            let reply = self.nfs_call(READDIRPLUS, args).await?;
            let mut i = In::new(&reply);
            let status = i.u32();
            if status == NOT_SUPPORTED {
                return Err(RemoteError::Unsupported("READDIRPLUS".to_string()));
            }
            if status != 0 {
                return Err(status_error("listing a folder", status));
            }
            post_op_attr(&mut i);
            verf.copy_from_slice(i.take(8).get(..8).unwrap_or(&[0; 8]));
            while i.u32() != 0 && !i.bad {
                i.u64(); // fileid
                let name = i.text();
                cookie = i.u64();
                let attr = post_op_attr(&mut i);
                if i.u32() != 0 {
                    i.opaque(64);
                }
                if name != "." && name != ".." {
                    // Linux leaves these out for an entry that is another mount.
                    let a = match attr {
                        Some(a) => a,
                        None => {
                            let (h, found) = self.lookup(handle, &name).await?;
                            match found {
                                Some(a) => a,
                                None => self.getattr(&h).await?,
                            }
                        }
                    };
                    out.push(Entry {
                        name,
                        is_dir: a.kind == TYPE_DIR,
                        size: a.size,
                        mtime: (a.mtime != 0).then_some(a.mtime),
                    });
                }
            }
            let eof = i.u32() != 0;
            if i.bad {
                return Err(RemoteError::Io("NFS: malformed listing".to_string()));
            }
            if eof {
                return Ok(out);
            }
            if cookie == before || out.len() > MAX_LISTED {
                return Err(RemoteError::Io(
                    "NFS: a folder listing doesn't end".to_string(),
                ));
            }
        }
    }

    async fn read_dir_plain(&self, handle: &[u8]) -> Result<Vec<Entry>, RemoteError> {
        let mut names = Vec::new();
        let (mut cookie, mut verf) = (0u64, [0u8; 8]);
        loop {
            let before = cookie;
            let args = Xdr::default()
                .opaque(handle)
                .u64(cookie)
                .fixed(&verf)
                .u32(1 << 16);
            let reply = self.nfs_call(READDIR, args).await?;
            let mut i = In::new(&reply);
            let status = i.u32();
            if status != 0 {
                return Err(status_error("listing a folder", status));
            }
            post_op_attr(&mut i);
            verf.copy_from_slice(i.take(8).get(..8).unwrap_or(&[0; 8]));
            while i.u32() != 0 && !i.bad {
                i.u64();
                let name = i.text();
                cookie = i.u64();
                if name != "." && name != ".." {
                    names.push(name);
                }
            }
            let eof = i.u32() != 0;
            if i.bad {
                return Err(RemoteError::Io("NFS: malformed listing".to_string()));
            }
            if eof {
                break;
            }
            if cookie == before || names.len() > MAX_LISTED {
                return Err(RemoteError::Io(
                    "NFS: a folder listing doesn't end".to_string(),
                ));
            }
        }
        let mut out = Vec::with_capacity(names.len());
        for name in names {
            let (h, attr) = self.lookup(handle, &name).await?;
            let a = match attr {
                Some(a) => a,
                None => self.getattr(&h).await?,
            };
            out.push(Entry {
                name,
                is_dir: a.kind == TYPE_DIR,
                size: a.size,
                mtime: (a.mtime != 0).then_some(a.mtime),
            });
        }
        Ok(out)
    }

    async fn entries(&self, path: &str) -> Result<Vec<Entry>, RemoteError> {
        let Some((export, rel)) = self.place(path).await? else {
            // Above the exports: the next step down each of them.
            let all = self.exports().await?;
            return Ok(export_children(&all, path)
                .into_iter()
                .map(|name| Entry {
                    name,
                    is_dir: true,
                    size: 0,
                    mtime: None,
                })
                .collect());
        };
        let listed = async {
            let (handle, _) = self.resolve(&export, &rel).await?;
            self.read_dir(&handle).await
        }
        .await;
        if is_stale(&listed) {
            self.forget_handles().await;
            let (handle, _) = self.resolve(&export, &rel).await?;
            return self.read_dir(&handle).await;
        }
        listed
    }

    /// READ calls pipelined on the NFS connection, with one reconnect when the server dropped
    /// it (a READ gives the same answer twice).
    async fn nfs_reads(&self, args: &[Xdr], window: usize) -> Result<Vec<Vec<u8>>, RemoteError> {
        let (mut lane, _turn) = self.lane().await?;
        let done = match lane.rpc.call_pipelined(READ, args, window).await {
            Err(RemoteError::Io(_)) => {
                lane = self.lane_again(lane).await?;
                lane.rpc.call_pipelined(READ, args, window).await
            }
            other => other,
        };
        if done.is_ok() {
            self.lanes.idle().push(lane);
        }
        done
    }

    async fn read_at(&self, handle: &[u8], offset: u64, len: u64) -> Result<Vec<u8>, RemoteError> {
        let chunk = u64::from(*self.read_size.lock().await).max(1);
        // Calls in flight at once: about READ_IN_FLIGHT bytes, whatever the server's read size.
        let window = (READ_IN_FLIGHT / chunk).clamp(2, 64) as usize;
        let mut out = Vec::with_capacity(len as usize);
        while (out.len() as u64) < len {
            // The rest of the range as chunk-sized READs, sent together.
            let mut asks = Vec::new();
            let mut args = Vec::new();
            let mut at = offset + out.len() as u64;
            let end = offset + len;
            while at < end && asks.len() < MAX_READS_PER_ROUND {
                let want = (end - at).min(chunk) as u32;
                asks.push(want);
                args.push(Xdr::default().opaque(handle).u64(at).u32(want));
                at += u64::from(want);
            }
            let replies = self.nfs_reads(&args, window).await?;
            for (reply, want) in replies.iter().zip(asks) {
                let mut i = In::new(reply);
                let status = i.u32();
                if status != 0 {
                    return Err(status_error("reading a file", status));
                }
                post_op_attr(&mut i);
                i.u32(); // count
                let eof = i.u32() != 0;
                let data = i.opaque(MAX_RECORD);
                if i.bad {
                    return Err(RemoteError::Io("NFS: malformed read reply".to_string()));
                }
                // No more than was asked for, whatever the server sent: the copy writes what it
                // is given, and a longer answer made a longer file.
                let got = data.len().min(want as usize);
                out.extend_from_slice(&data[..got]);
                if eof || got == 0 {
                    return Ok(out);
                }
                if got < want as usize {
                    // A short answer (allowed without EOF): the replies after it start past a
                    // hole, so ask again from here.
                    break;
                }
            }
        }
        Ok(out)
    }
}

/// `sattr3` with a mode, or a size of 0 too for a file made new.
fn sattr(mode: u32, truncate: bool) -> Xdr {
    let x = Xdr::default().u32(1).u32(mode).u32(0).u32(0);
    let x = if truncate { x.u32(1).u64(0) } else { x.u32(0) };
    x.u32(0).u32(0)
}

pub struct NfsFs {
    inner: Arc<Inner>,
}

impl NfsFs {
    pub async fn connect(conn: &Connection) -> Result<Self, RemoteError> {
        Self::connect_via(conn, 111).await
    }

    /// `connect` with the portmapper at `portmap`: 111, another only in tests.
    async fn connect_via(conn: &Connection, portmap: u16) -> Result<Self, RemoteError> {
        let (uid, gid) = parse_ids(&conn.user)?;
        let share = conn.share.trim().trim_matches('/');
        let root = if share.is_empty() {
            String::new()
        } else {
            format!("/{share}")
        };
        let host = conn
            .host
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']');
        // The port given, or where the portmapper says NFS is when nothing answers there.
        let (nfs, port) = match Rpc::open(host, conn.port, NFS, 3, uid, gid).await {
            Ok(nfs) => (nfs, conn.port),
            Err(e) => match portmap_lookup(host, portmap, NFS, 3).await {
                Ok(Some(Ports { tcp: p, .. })) if p != 0 && p != conn.port => {
                    crate::engine_log::record(
                        "info",
                        format!(
                            "nfs: {host}: nothing at port {} ({e}); the portmapper puts NFS at {p}",
                            conn.port
                        ),
                    );
                    (Rpc::open(host, p, NFS, 3, uid, gid).await?, p)
                }
                _ => return Err(e),
            },
        };
        let inner = Arc::new(Inner {
            host: host.to_string(),
            port,
            portmap,
            uid,
            gid,
            root,
            lanes: Lanes::new(nfs),
            state: Mutex::new(State {
                mount_at: None,
                exports: None,
                roots: HashMap::new(),
                handles: HashMap::new(),
            }),
            read_size: Mutex::new(1 << 16),
            write_size: Mutex::new(1 << 16),
        });
        // Signing in = reaching the start folder (or the export, or the list of them).
        let start = conn.start_path.trim();
        let fs = Self { inner };
        fs.inner
            .entries(if start.is_empty() { "/" } else { start })
            .await?;
        if !fs.inner.root.is_empty() {
            fs.inner.mount(&fs.inner.root).await?;
        }
        Ok(fs)
    }
}

struct NfsFile {
    inner: Arc<Inner>,
    handle: Vec<u8>,
    size: u64,
}

#[async_trait::async_trait]
impl RemoteFile for NfsFile {
    fn size(&self) -> u64 {
        self.size
    }
    async fn read_at(&self, offset: u64, len: u64) -> Result<Vec<u8>, RemoteError> {
        if offset >= self.size || len == 0 {
            return Ok(Vec::new());
        }
        let len = len.min(self.size - offset);
        // On its own task, as the writer's calls are: a read dropped half way (a cancelled
        // transfer, a parallel read that lost a race) must not leave half a reply on the shared
        // connection for the next call to misread.
        let inner = Arc::clone(&self.inner);
        let handle = self.handle.clone();
        tokio::spawn(async move { inner.read_at(&handle, offset, len).await })
            .await
            .map_err(|e| RemoteError::Io(format!("NFS: {e}")))?
    }
}

#[async_trait::async_trait]
impl RemoteFs for NfsFs {
    async fn list(&self, path: &str, _cursor: Option<String>) -> Result<Page, RemoteError> {
        Ok(Page {
            entries: self.inner.entries(path).await?,
            next_cursor: None,
        })
    }

    /// Without an export of its own the connection lists the server's exports, which a server also
    /// tells a computer it lets into none of them: Test said "Connected" and every folder was then
    /// refused (#1165). One export that opens is enough; else the first refusal is the answer.
    async fn check(&self, start: &str) -> Result<(), RemoteError> {
        self.inner.entries(start).await?;
        if self.inner.place(start).await?.is_some() {
            return Ok(());
        }
        let mut refused = None;
        for export in self.inner.exports().await? {
            match self.inner.mount(&export).await {
                Ok(_) => return Ok(()),
                Err(e) => refused = refused.or(Some(e)),
            }
        }
        refused.map_or(Ok(()), Err)
    }

    async fn stat(&self, path: &str) -> Result<Entry, RemoteError> {
        let parts = split(path);
        let name = parts.last().copied().unwrap_or("/").to_string();
        if self.inner.place(path).await?.is_none() {
            return Ok(Entry {
                name,
                is_dir: true,
                size: 0,
                mtime: None,
            });
        }
        let handle = self.inner.handle_of(path).await?;
        let a = self.inner.getattr(&handle).await?;
        Ok(Entry {
            name,
            is_dir: a.kind == TYPE_DIR,
            size: a.size,
            mtime: (a.mtime != 0).then_some(a.mtime),
        })
    }

    async fn open(&self, path: &str) -> Result<Arc<dyn RemoteFile>, RemoteError> {
        let (handle, attr) = self.inner.found(path).await?;
        let a = match attr {
            Some(a) => a,
            None => self.inner.getattr(&handle).await?,
        };
        if a.kind == TYPE_DIR {
            return Err(RemoteError::Io(format!("{path} is a folder")));
        }
        Ok(Arc::new(NfsFile {
            inner: Arc::clone(&self.inner),
            handle,
            size: a.size,
        }))
    }

    async fn walk_until(
        &self,
        path: &str,
        limit: usize,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<Vec<(String, Entry)>, RemoteError> {
        let mut out = Vec::new();
        let mut stack = vec![String::new()];
        while let Some(rel) = stack.pop() {
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(super::walk_cancelled());
            }
            let dir = if rel.is_empty() {
                path.to_string()
            } else {
                format!("{}/{rel}", path.trim_end_matches('/'))
            };
            for e in self.inner.entries(&dir).await? {
                let child = if rel.is_empty() {
                    e.name.clone()
                } else {
                    format!("{rel}/{}", e.name)
                };
                if e.is_dir {
                    stack.push(child);
                } else {
                    out.push((child, e));
                    if out.len() >= limit {
                        return Ok(out);
                    }
                }
            }
        }
        Ok(out)
    }

    async fn create_dir(&self, path: &str) -> Result<(), RemoteError> {
        let (dir, name) = self.inner.parent_of(path).await?;
        let args = Xdr::default().dir_op(&dir, &name);
        let mut args = args;
        args.0.extend_from_slice(&sattr(0o755, false).0);
        let reply = self.inner.nfs_call(MKDIR, args).await?;
        let status = In::new(&reply).u32();
        match status {
            0 => Ok(()),
            // Something is there already: a folder is fine, a file is not.
            17 => {
                if self.stat(path).await?.is_dir {
                    Ok(())
                } else {
                    Err(RemoteError::Exists(format!("{path} is a file")))
                }
            }
            s => Err(status_error(path, s)),
        }
    }

    async fn rename(&self, from: &str, to: &str) -> Result<(), RemoteError> {
        // NFS's RENAME replaces what it lands on, which this must never do.
        match self.stat(to).await {
            Ok(_) => return Err(RemoteError::Exists(format!("{to} already exists"))),
            Err(RemoteError::NotFound(_)) => {}
            Err(e) => return Err(e),
        }
        let (from_dir, from_name) = self.inner.parent_of(from).await?;
        let (to_dir, to_name) = self.inner.parent_of(to).await?;
        let args = Xdr::default()
            .dir_op(&from_dir, &from_name)
            .dir_op(&to_dir, &to_name);
        let reply = self.inner.nfs_call(RENAME, args).await?;
        self.inner.forget_handles().await;
        match In::new(&reply).u32() {
            0 => Ok(()),
            s => Err(status_error(from, s)),
        }
    }

    async fn remove_dir(&self, path: &str) -> Result<(), RemoteError> {
        let (dir, name) = self.inner.parent_of(path).await?;
        let reply = self
            .inner
            .nfs_call(RMDIR, Xdr::default().dir_op(&dir, &name))
            .await?;
        self.inner.forget_handles().await;
        match In::new(&reply).u32() {
            0 => Ok(()),
            s => Err(status_error(path, s)),
        }
    }

    async fn remove_file(&self, path: &str) -> Result<(), RemoteError> {
        let (dir, name) = self.inner.parent_of(path).await?;
        let reply = self
            .inner
            .nfs_call(REMOVE, Xdr::default().dir_op(&dir, &name))
            .await?;
        self.inner.forget_handles().await;
        match In::new(&reply).u32() {
            0 => Ok(()),
            s => Err(status_error(path, s)),
        }
    }

    /// CREATE (UNCHECKED, size 0) and WRITEs at their offsets, UNSTABLE, with one COMMIT at the
    /// end. From a byte past the start the file is looked up and written on from there.
    async fn create_writer<'a>(
        &'a self,
        path: &str,
        _size: u64,
        from: u64,
    ) -> Result<Box<dyn super::RemoteWriter + 'a>, RemoteError> {
        let (dir, name) = self.inner.parent_of(path).await?;
        let handle = if from == 0 {
            let mut args = Xdr::default().dir_op(&dir, &name).u32(0); // UNCHECKED
            args.0.extend_from_slice(&sattr(0o644, true).0);
            let reply = self.inner.nfs_call(CREATE, args).await?;
            let mut i = In::new(&reply);
            let status = i.u32();
            if status != 0 {
                return Err(status_error(path, status));
            }
            if i.u32() != 0 {
                i.opaque(64)
            } else {
                self.inner.lookup(&dir, &name).await?.0
            }
        } else {
            let (handle, attr) = self.inner.lookup(&dir, &name).await?;
            let size = match attr {
                Some(a) => a.size,
                None => self.inner.getattr(&handle).await?.size,
            };
            if size < from {
                return Err(RemoteError::NotFound(format!(
                    "{path} holds {size} bytes, not the {from} to go on from"
                )));
            }
            handle
        };
        let chunk = (*self.inner.write_size.lock().await).min(super::PUT_CHUNK as u32) as usize;
        Ok(Box::new(NfsWriter {
            inner: Arc::clone(&self.inner),
            handle,
            path: path.to_string(),
            at: from,
            chunk,
            verifier: None,
        }))
    }

    fn writes_from(&self) -> bool {
        true
    }

    /// FSSTAT's `abytes`: what this user may still write on the export.
    async fn free_space(&self, path: &str) -> Result<Option<u64>, RemoteError> {
        if self.inner.place(path).await?.is_none() {
            return Ok(None);
        }
        let handle = self.inner.handle_of(path).await?;
        let reply = self
            .inner
            .nfs_call(FSSTAT, Xdr::default().opaque(&handle))
            .await?;
        let mut i = In::new(&reply);
        let status = i.u32();
        if status != 0 {
            return Err(status_error(path, status));
        }
        post_op_attr(&mut i);
        let (_total, _free, avail) = (i.u64(), i.u64(), i.u64());
        if i.bad {
            return Err(RemoteError::Io("NFS: malformed FSSTAT reply".to_string()));
        }
        Ok(Some(avail))
    }
}

/// A file being written on an export. Every call runs as its own task: a write given up part
/// way (a cancel, a stall) never leaves half a call on the shared connection.
struct NfsWriter {
    inner: Arc<Inner>,
    handle: Vec<u8>,
    path: String,
    at: u64,
    chunk: usize,
    /// The server's write verifier: a different one later means it restarted and may have
    /// lost UNSTABLE writes.
    verifier: Option<Vec<u8>>,
}

impl NfsWriter {
    async fn call(&self, proc: u32, args: Xdr) -> Result<Vec<u8>, RemoteError> {
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move { inner.nfs_call(proc, args).await })
            .await
            .map_err(|e| RemoteError::Io(format!("NFS: {e}")))?
    }

    fn restarted(&self) -> RemoteError {
        RemoteError::Io(format!(
            "NFS: the server restarted while writing {}; send it again",
            self.path
        ))
    }
}

#[async_trait::async_trait]
impl super::RemoteWriter for NfsWriter {
    async fn write(&mut self, data: &[u8]) -> Result<(), RemoteError> {
        for piece in data.chunks(self.chunk.max(1)) {
            let args = Xdr::default()
                .opaque(&self.handle)
                .u64(self.at)
                .u32(piece.len() as u32)
                .u32(0) // UNSTABLE, committed at the end
                .opaque(piece);
            let reply = self.call(WRITE, args).await?;
            let mut i = In::new(&reply);
            let status = i.u32();
            if status != 0 {
                return Err(status_error(&self.path, status));
            }
            wcc_data(&mut i);
            let wrote = i.u32() as usize;
            i.u32(); // committed
            let verf = i.take(8).to_vec();
            if i.bad || wrote != piece.len() {
                return Err(RemoteError::Io(format!(
                    "NFS: a short write to {}: {wrote} of {} bytes",
                    self.path,
                    piece.len()
                )));
            }
            if self.verifier.get_or_insert_with(|| verf.clone()) != &verf {
                return Err(self.restarted());
            }
            self.at += piece.len() as u64;
        }
        Ok(())
    }

    async fn finish(self: Box<Self>) -> Result<(), RemoteError> {
        let args = Xdr::default().opaque(&self.handle).u64(0).u32(0);
        let reply = self.call(COMMIT, args).await?;
        let mut i = In::new(&reply);
        let status = i.u32();
        if status != 0 {
            return Err(status_error(&self.path, status));
        }
        wcc_data(&mut i);
        let verf = i.take(8).to_vec();
        if self.verifier.as_ref().is_some_and(|v| *v != verf) {
            return Err(self.restarted());
        }
        Ok(())
    }

    /// Nothing is held open: NFS has no open files.
    async fn abort(self: Box<Self>) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against a real server: `NFS_TEST=host:port`, a tree with `games/big.bin`, writable. rclone's
    /// `serve nfs` in Docker does. Reads, a write that reads back, and the refusals.
    #[tokio::test]
    #[ignore = "needs an NFS server"]
    async fn against_a_real_server() {
        use sha2::{Digest, Sha256};
        let target = std::env::var("NFS_TEST").expect("NFS_TEST=host:port");
        let (host, port) = target.split_once(':').unwrap();
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Nfs);
        conn.host = host.to_string();
        conn.port = port.parse().unwrap();
        conn.user = "1000:1000".to_string();
        conn.share = String::new();
        conn.start_path = String::new();
        let fs = NfsFs::connect(&conn).await.unwrap();
        let listed = fs.list("/", None).await.unwrap();
        assert!(listed.entries.iter().any(|e| e.name == "games" && e.is_dir));
        let f = fs.open("/games/big.bin").await.unwrap();
        let all = f.read_at(0, f.size()).await.unwrap();
        assert_eq!(all.len() as u64, f.size());
        let middle = f.read_at(70_000, 9).await.unwrap();
        assert_eq!(middle, all[70_000..70_009]);
        let sum: String = Sha256::digest(&all)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        println!("big.bin sha256 {sum}");
        assert!(f.read_at(f.size(), 9).await.unwrap().is_empty());
        assert!(matches!(
            fs.stat("/games/nope").await,
            Err(RemoteError::NotFound(_))
        ));

        fs.create_dir("/t").await.unwrap();
        fs.create_dir("/t").await.unwrap();
        let src = crate::test_tmp::temp_path(format!("nfs-put-{}", std::process::id()));
        std::fs::write(&src, &all[..3_000_000]).unwrap();
        let sent = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let add = Arc::clone(&sent);
        let progress = crate::remote::PutProgress {
            add: Box::new(move |n| {
                add.fetch_add(n, std::sync::atomic::Ordering::Relaxed);
            }),
            cancel: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        fs.put_file("/t/a.bin", &src, &progress).await.unwrap();
        assert_eq!(sent.load(std::sync::atomic::Ordering::Relaxed), 3_000_000);
        let back = fs.open("/t/a.bin").await.unwrap();
        assert_eq!(
            back.read_at(0, back.size()).await.unwrap(),
            all[..3_000_000]
        );
        fs.put_file("/t/b.bin", &src, &progress).await.unwrap();
        assert!(matches!(
            fs.rename("/t/a.bin", "/t/b.bin").await,
            Err(RemoteError::Exists(_))
        ));
        fs.rename("/t/a.bin", "/t/c.bin").await.unwrap();
        assert!(fs.stat("/t/c.bin").await.is_ok());
        assert!(matches!(fs.remove_dir("/t").await, Err(RemoteError::Io(_))));
        fs.remove_file("/t/b.bin").await.unwrap();
        fs.remove_file("/t/c.bin").await.unwrap();
        fs.remove_dir("/t").await.unwrap();
        let walked = fs.walk("/games", 10).await.unwrap();
        assert!(walked.iter().any(|(p, _)| p == "big.bin"));
        let _ = std::fs::remove_file(&src);
    }

    /// Against a real server with a portmapper and a mount service on a port of its own (#796):
    /// `NFS_TEST=host:port NFS_PORTMAP=port NFS_EXPORT=/export`. unfs3 and rpcbind in Docker do:
    /// `rpcbind -w; unfsd -m 20048 -n 2049`, with the portmapper published at NFS_PORTMAP and
    /// 20048 published as itself, TCP and UDP.
    #[tokio::test]
    #[ignore = "needs an NFS server with a portmapper"]
    async fn a_real_server_with_a_portmapper() {
        let target = std::env::var("NFS_TEST").expect("NFS_TEST=host:port");
        let (host, port) = target.split_once(':').unwrap();
        let pm: u16 = std::env::var("NFS_PORTMAP").map_or(111, |p| p.parse().unwrap());
        let mut conn = nfs_conn(port.parse().unwrap());
        conn.host = host.to_string();
        conn.share = std::env::var("NFS_EXPORT").expect("NFS_EXPORT=/export");
        let fs = NfsFs::connect_via(&conn, pm).await.unwrap();
        let listed = fs.list("/", None).await.unwrap();
        println!(
            "listed {:?}",
            listed.entries.iter().map(|e| &e.name).collect::<Vec<_>>()
        );
        conn.share = String::new();
        let fs = NfsFs::connect_via(&conn, pm).await.unwrap();
        println!(
            "exports {:?}",
            fs.list("/", None)
                .await
                .unwrap()
                .entries
                .iter()
                .map(|e| &e.name)
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn exports_make_a_tree() {
        let all = vec![
            "/volume1/games".to_string(),
            "/volume1/media".to_string(),
            "/srv".to_string(),
        ];
        assert_eq!(export_children(&all, "/"), ["srv", "volume1"]);
        assert_eq!(export_children(&all, "/volume1"), ["games", "media"]);
        assert!(export_children(&all, "/volume1/games").is_empty());
        assert_eq!(
            export_of(&all, "/volume1/games/a/b").as_deref(),
            Some("/volume1/games")
        );
        assert_eq!(export_of(&all, "/volume1"), None, "above the exports");
        let root = vec!["/".to_string(), "/deep/er".to_string()];
        assert_eq!(export_of(&root, "/deep/er/x").as_deref(), Some("/deep/er"));
        assert_eq!(export_of(&root, "/deep").as_deref(), Some("/"));
    }

    #[test]
    fn ids_read_as_a_user_and_group() {
        assert_eq!(parse_ids("").unwrap(), (0, 0));
        assert_eq!(parse_ids("1000").unwrap(), (1000, 1000));
        assert_eq!(parse_ids(" 1000:100 ").unwrap(), (1000, 100));
        assert!(matches!(parse_ids("admin"), Err(RemoteError::Auth(_))));
    }

    #[test]
    fn a_reply_is_matched_to_its_call() {
        let reply = |xid: u32, stat: u32, accept: u32| {
            Xdr::default()
                .u32(xid)
                .u32(1)
                .u32(stat)
                .u32(0)
                .u32(0)
                .u32(accept)
                .u32(7)
                .0
        };
        assert_eq!(
            parse_reply(&reply(1, 0, 0), 1).unwrap().unwrap(),
            7u32.to_be_bytes()
        );
        assert!(parse_reply(&reply(2, 0, 0), 1).unwrap().is_none());
        assert!(matches!(
            parse_reply(&reply(1, 0, 2), 1),
            Err(RemoteError::Io(m)) if m.contains("version 3")
        ));
        let denied = Xdr::default().u32(1).u32(1).u32(1).u32(1).0;
        assert!(matches!(parse_reply(&denied, 1), Err(RemoteError::Auth(_))));
    }

    #[test]
    fn a_short_reply_is_noticed_not_read_past() {
        let mut i = In::new(&[0, 0, 0, 9, 1]);
        assert_eq!(i.opaque(100), Vec::<u8>::new());
        assert!(i.bad);
        let padded = Xdr::default().opaque(b"abcde").u32(3).0;
        let mut i = In::new(&padded);
        assert_eq!(i.opaque(100), b"abcde");
        assert_eq!(i.u32(), 3);
        assert!(!i.bad);
    }

    /// What a fake server serves: the programs it answers, and the portmapper's table of
    /// `(program, protocol) -> port` when it is one.
    #[derive(Clone, Default)]
    struct Fake {
        mount: bool,
        nfs: bool,
        map: Vec<((u32, u32), u16)>,
        /// The export holds one file named in Latin-1 (`LATIN1_NAME`, not UTF-8), listed
        /// without its attributes, so the client must look it up by the exact bytes.
        latin1: bool,
        /// Lists its export and lets nobody mount it (MNT3ERR_ACCES).
        refuses: bool,
    }

    const LATIN1_NAME: &[u8] = b"caf\xE9.bin";

    impl Fake {
        /// The accept_stat and results for a call, PROG_UNAVAIL for a program it doesn't serve.
        fn answer(&self, program: u32, proc: u32, args: &[u8]) -> (u32, Vec<u8>) {
            match program {
                PORTMAP if !self.map.is_empty() && proc == GETPORT => {
                    let mut i = In::new(args);
                    let (prog, _vers, proto) = (i.u32(), i.u32(), i.u32());
                    let port = self
                        .map
                        .iter()
                        .find(|(k, _)| *k == (prog, proto))
                        .map_or(0, |(_, p)| u32::from(*p));
                    (0, Xdr::default().u32(port).0)
                }
                MOUNT if self.refuses && proc == MNT => (0, Xdr::default().u32(13).0),
                MOUNT if self.mount && proc == MNT => (
                    0,
                    Xdr::default().u32(0).opaque(b"root-handle").u32(1).u32(1).0,
                ),
                MOUNT if self.mount && proc == EXPORT => {
                    (0, Xdr::default().u32(1).opaque(b"/PS4 NFS").u32(0).u32(0).0)
                }
                NFS if self.latin1 && proc == READDIRPLUS => (
                    0,
                    Xdr::default()
                        .u32(0)
                        .u32(0)
                        .fixed(&[0; 8])
                        .u32(1)
                        .u64(1)
                        .opaque(LATIN1_NAME)
                        .u64(1)
                        .u32(0) // no attributes: looked up by name
                        .u32(0)
                        .u32(0)
                        .u32(1)
                        .0,
                ),
                NFS if self.latin1 && proc == GETATTR => {
                    let file = Xdr::default()
                        .u32(0)
                        .u32(1) // a regular file
                        .fixed(&[0; 16])
                        .u64(5)
                        .fixed(&[0; 56]);
                    (0, file.0)
                }
                NFS if self.latin1 && proc == LOOKUP => {
                    let mut i = In::new(args);
                    i.opaque(64); // the folder's handle
                    if i.opaque(255) != LATIN1_NAME {
                        return (0, Xdr::default().u32(2).0); // NFS3ERR_NOENT
                    }
                    let file = Xdr::default()
                        .u32(0)
                        .opaque(b"file-handle")
                        .u32(1)
                        .u32(1) // a regular file
                        .fixed(&[0; 16])
                        .u64(5)
                        .fixed(&[0; 56]);
                    (0, file.0)
                }
                NFS if self.nfs && proc == READDIRPLUS => (
                    0,
                    Xdr::default()
                        .u32(0)
                        .u32(0)
                        .fixed(&[0; 8])
                        .u32(1)
                        .u64(1)
                        .opaque(b"game")
                        .u64(1)
                        .u32(1)
                        .u32(TYPE_DIR)
                        .fixed(&[0; 80]) // the rest of fattr3
                        .u32(0)
                        .u32(0)
                        .u32(1)
                        .0,
                ),
                NFS if self.nfs => (0, Xdr::default().u32(NOT_SUPPORTED).0),
                _ => (1, Vec::new()),
            }
        }

        fn reply(&self, call: &[u8]) -> Vec<u8> {
            let mut i = In::new(call);
            let xid = i.u32();
            i.u32(); // a call
            i.u32(); // RPC version
            let (program, _version, proc) = (i.u32(), i.u32(), i.u32());
            i.u32();
            i.opaque(400); // credentials
            i.u32();
            i.opaque(400); // verifier
            let (accept, results) = self.answer(program, proc, &call[i.at..]);
            let mut r = Xdr::default()
                .u32(xid)
                .u32(1)
                .u32(0)
                .u32(0)
                .u32(0)
                .u32(accept);
            r.0.extend_from_slice(&results);
            r.0
        }

        async fn tcp(self) -> u16 {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            self.serve_tcp(listener);
            port
        }

        fn serve_tcp(self, listener: tokio::net::TcpListener) {
            tokio::spawn(async move {
                while let Ok((mut s, _)) = listener.accept().await {
                    let fake = self.clone();
                    tokio::spawn(async move {
                        let mut head = [0u8; 4];
                        while s.read_exact(&mut head).await.is_ok() {
                            let n = (u32::from_be_bytes(head) & 0x7FFF_FFFF) as usize;
                            let mut call = vec![0u8; n];
                            if s.read_exact(&mut call).await.is_err() {
                                return;
                            }
                            let r = fake.reply(&call);
                            let mark = 0x8000_0000u32 | r.len() as u32;
                            let _ = s.write_all(&mark.to_be_bytes()).await;
                            let _ = s.write_all(&r).await;
                        }
                    });
                }
            });
        }

        fn serve_udp(self, socket: tokio::net::UdpSocket) {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65_536];
                while let Ok((n, from)) = socket.recv_from(&mut buf).await {
                    let _ = socket.send_to(&self.reply(&buf[..n]), from).await;
                }
            });
        }

        async fn udp(self) -> u16 {
            let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let port = socket.local_addr().unwrap().port();
            self.serve_udp(socket);
            port
        }
    }

    /// A port with nothing listening on it (TCP). It stays taken for the rest of the run, without
    /// `listen`: one let go again was given to another fake server of the same test now and then.
    async fn closed_port() -> u16 {
        let s = tokio::net::TcpSocket::new_v4().unwrap();
        s.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let port = s.local_addr().unwrap().port();
        std::mem::forget(s);
        port
    }

    fn nfs_conn(port: u16) -> Connection {
        let mut conn = crate::remote::store::conn("t", crate::remote::store::Protocol::Nfs);
        conn.host = "127.0.0.1".to_string();
        conn.port = port;
        conn.user = "1000:1000".to_string();
        conn.share = "PS4 NFS".to_string();
        conn.start_path = String::new();
        conn
    }

    fn nfs_only() -> Fake {
        Fake {
            nfs: true,
            ..Fake::default()
        }
    }

    fn mount_only() -> Fake {
        Fake {
            mount: true,
            ..Fake::default()
        }
    }

    fn portmapper(map: Vec<((u32, u32), u16)>) -> Fake {
        Fake {
            map,
            ..Fake::default()
        }
    }

    async fn lists_the_game(fs: NfsFs) {
        let listed = fs.list("/", None).await.unwrap();
        assert_eq!(listed.entries.len(), 1);
        assert_eq!(listed.entries[0].name, "game");
    }

    /// #1165: the server lists its exports and lets this computer into none of them.
    #[tokio::test]
    async fn a_test_without_an_export_says_when_every_one_is_refused() {
        for refuses in [true, false] {
            let both = Fake {
                mount: true,
                nfs: true,
                refuses,
                ..Fake::default()
            }
            .tcp()
            .await;
            let mut conn = nfs_conn(both);
            conn.share = String::new();
            let fs = NfsFs::connect_via(&conn, closed_port().await)
                .await
                .unwrap();
            assert_eq!(fs.list("/", None).await.unwrap().entries.len(), 1);
            match fs.check("/").await {
                Ok(()) => assert!(!refuses),
                Err(RemoteError::Auth(m)) => assert!(refuses && m.contains("/PS4 NFS"), "{m}"),
                Err(e) => panic!("{e}"),
            }
        }
    }

    /// A file named in Latin-1 on an older NAS: its name was read as lossy UTF-8, so looking it
    /// up (which a listing without attributes does) failed and the whole folder could not be
    /// listed. The name now keeps its bytes and is asked for exactly as listed.
    #[tokio::test]
    async fn a_name_that_is_not_utf8_lists_and_is_found_again() {
        let both = Fake {
            mount: true,
            nfs: true,
            latin1: true,
            ..Fake::default()
        }
        .tcp()
        .await;
        let fs = NfsFs::connect_via(&nfs_conn(both), closed_port().await)
            .await
            .unwrap();
        let listed = fs.list("/", None).await.unwrap();
        assert_eq!(listed.entries.len(), 1);
        let entry = &listed.entries[0];
        assert!(!entry.is_dir);
        assert_eq!(entry.size, 5);
        assert!(!entry.name.contains('\u{FFFD}'), "{:?}", entry.name);
        assert_eq!(super::super::name_bytes::encode(&entry.name), LATIN1_NAME);
        let found = fs.stat(&format!("/{}", entry.name)).await.unwrap();
        assert_eq!(found.size, 5);
    }

    /// #796: NFS at 2049 and the mount service on a port of its own, which only the portmapper
    /// knows. The NFS port answers PROG_UNAVAIL for MOUNT.
    #[tokio::test]
    async fn the_mount_service_is_found_through_the_portmapper() {
        let nfs = nfs_only().tcp().await;
        let mount = mount_only().tcp().await;
        let pm = portmapper(vec![((MOUNT, 6), mount)]).tcp().await;
        let fs = NfsFs::connect_via(&nfs_conn(nfs), pm).await.unwrap();
        lists_the_game(fs).await;
    }

    #[tokio::test]
    async fn a_mount_service_only_on_udp_is_used_over_udp() {
        let nfs = nfs_only().tcp().await;
        let mount = mount_only().udp().await;
        let pm = portmapper(vec![((MOUNT, 17), mount)]).tcp().await;
        let fs = NfsFs::connect_via(&nfs_conn(nfs), pm).await.unwrap();
        lists_the_game(fs).await;
    }

    /// A firewall that lets only UDP through to the mount service.
    #[tokio::test]
    async fn a_mount_service_closed_on_tcp_is_tried_over_udp() {
        let nfs = nfs_only().tcp().await;
        let mount = mount_only().udp().await;
        let closed = closed_port().await;
        let pm = portmapper(vec![((MOUNT, 6), closed), ((MOUNT, 17), mount)])
            .tcp()
            .await;
        let fs = NfsFs::connect_via(&nfs_conn(nfs), pm).await.unwrap();
        lists_the_game(fs).await;
    }

    #[tokio::test]
    async fn a_portmapper_only_on_udp_is_asked_over_udp() {
        let nfs = nfs_only().tcp().await;
        let mount = mount_only().tcp().await;
        // UDP at a port where nothing listens on TCP.
        let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let pm = socket.local_addr().unwrap().port();
        portmapper(vec![((MOUNT, 6), mount)]).serve_udp(socket);
        let fs = NfsFs::connect_via(&nfs_conn(nfs), pm).await.unwrap();
        lists_the_game(fs).await;
    }

    /// go-nfs and rclone have no portmapper and answer MOUNT on the NFS port.
    #[tokio::test]
    async fn without_a_portmapper_the_nfs_port_is_asked() {
        let both = Fake {
            mount: true,
            nfs: true,
            ..Fake::default()
        }
        .tcp()
        .await;
        let fs = NfsFs::connect_via(&nfs_conn(both), closed_port().await)
            .await
            .unwrap();
        lists_the_game(fs).await;
        // A portmapper that doesn't list MOUNT is the same.
        let pm = portmapper(vec![((NFS, 6), both)]).tcp().await;
        let fs = NfsFs::connect_via(&nfs_conn(both), pm).await.unwrap();
        lists_the_game(fs).await;
    }

    /// No mount service anywhere: the message says which service, which ports, and what to check,
    /// not "that program isn't available on this port".
    #[tokio::test]
    async fn a_missing_mount_service_says_what_to_check() {
        let nfs = nfs_only().tcp().await;
        let pm = closed_port().await;
        let Err(RemoteError::Unreachable(m)) = NfsFs::connect_via(&nfs_conn(nfs), pm).await else {
            panic!("expected Unreachable");
        };
        assert!(m.contains("mount service wasn't found"), "{m}");
        assert!(
            m.contains(&format!("portmapper at port {pm} didn't answer")),
            "{m}"
        );
        assert!(m.contains(&format!("NFS port {nfs}")), "{m}");
        let shown = RemoteError::Unreachable(m).to_string();
        assert!(super::super::hints::hint_for(&shown)
            .unwrap()
            .contains("port 111"));

        let pm = portmapper(vec![((NFS, 6), nfs)]).tcp().await;
        let Err(RemoteError::Unreachable(m)) = NfsFs::connect_via(&nfs_conn(nfs), pm).await else {
            panic!("expected Unreachable");
        };
        assert!(m.contains("doesn't list a version 3 mount service"), "{m}");
    }

    #[tokio::test]
    async fn nfs_is_found_through_the_portmapper_when_the_port_is_wrong() {
        let both = Fake {
            mount: true,
            nfs: true,
            ..Fake::default()
        }
        .tcp()
        .await;
        let pm = portmapper(vec![((NFS, 6), both), ((MOUNT, 6), both)])
            .tcp()
            .await;
        let fs = NfsFs::connect_via(&nfs_conn(closed_port().await), pm)
            .await
            .unwrap();
        lists_the_game(fs).await;
    }

    #[tokio::test]
    async fn a_port_that_isnt_nfs_is_named() {
        let mount = mount_only().tcp().await;
        let pm = portmapper(vec![((MOUNT, 6), mount)]).tcp().await;
        let Err(RemoteError::Unreachable(m)) = NfsFs::connect_via(&nfs_conn(mount), pm).await
        else {
            panic!("expected Unreachable");
        };
        assert!(
            m.contains(&format!("port {mount} doesn't serve NFS")),
            "{m}"
        );
    }

    #[test]
    fn a_status_becomes_the_right_kind_of_failure() {
        assert!(matches!(status_error("x", 2), RemoteError::NotFound(_)));
        assert!(matches!(status_error("x", 13), RemoteError::Auth(_)));
        assert!(matches!(status_error("x", 17), RemoteError::Exists(_)));
        assert!(matches!(status_error("x", 28), RemoteError::Io(m) if m.contains("disk is full")));
    }

    /// A server that answers each call after a delay of its own, several at once and out of
    /// order, like a NAS over Wi-Fi: one 128 KiB read size (FSINFO), one short answer.
    #[derive(Clone)]
    struct SlowFile {
        data: Arc<Vec<u8>>,
        waiting: Arc<std::sync::atomic::AtomicUsize>,
        most_waiting: Arc<std::sync::atomic::AtomicUsize>,
        read_sizes: Arc<std::sync::Mutex<BTreeSet<u32>>>,
        short_once: Arc<std::sync::atomic::AtomicBool>,
        /// Connections it takes at once (one more is closed), how many it has, and how many it
        /// closed so.
        limit: Arc<std::sync::atomic::AtomicUsize>,
        here: Arc<std::sync::atomic::AtomicUsize>,
        refused: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl SlowFile {
        fn answer(&self, program: u32, proc: u32, args: &[u8]) -> (u32, Vec<u8>) {
            let file_attr = |x: Xdr| {
                x.u32(1) // a regular file
                    .fixed(&[0; 16])
                    .u64(self.data.len() as u64)
                    .fixed(&[0; 56])
            };
            match (program, proc) {
                (MOUNT, MNT) => (0, Xdr::default().u32(0).opaque(b"root").u32(0).0),
                (NFS, FSINFO) => (
                    0,
                    Xdr::default()
                        .u32(0)
                        .u32(0) // no attributes
                        .u32(128 * 1024) // rtmax
                        .u32(64 * 1024)
                        .u32(4096)
                        .u32(128 * 1024)
                        .u32(64 * 1024)
                        .0,
                ),
                (NFS, LOOKUP) => (0, file_attr(Xdr::default().u32(0).opaque(b"file").u32(1)).0),
                (NFS, GETATTR) => (0, file_attr(Xdr::default().u32(0)).0),
                // An empty folder: no entries, the end.
                (NFS, READDIRPLUS) => (
                    0,
                    Xdr::default().u32(0).u32(0).fixed(&[0; 8]).u32(0).u32(1).0,
                ),
                (NFS, READ) => {
                    let mut i = In::new(args);
                    i.opaque(64);
                    let (at, want) = (i.u64() as usize, i.u32() as usize);
                    self.read_sizes.lock().unwrap().insert(want as u32);
                    let mut end = (at + want).min(self.data.len());
                    if at == 3 * 128 * 1024
                        && self
                            .short_once
                            .swap(false, std::sync::atomic::Ordering::SeqCst)
                    {
                        end = at + 1000;
                    }
                    let eof = end == self.data.len();
                    let r = Xdr::default()
                        .u32(0)
                        .u32(0)
                        .u32((end - at) as u32)
                        .u32(u32::from(eof))
                        .opaque(&self.data[at..end]);
                    (0, r.0)
                }
                _ => (0, Xdr::default().u32(NOT_SUPPORTED).0),
            }
        }

        async fn tcp(self) -> u16 {
            use std::sync::atomic::Ordering::SeqCst;
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            tokio::spawn(async move {
                while let Ok((s, _)) = listener.accept().await {
                    if self.here.load(SeqCst) >= self.limit.load(SeqCst) {
                        self.refused.fetch_add(1, SeqCst);
                        continue;
                    }
                    let one = Counted::new(&self.here);
                    let (mut rx, mut tx) = s.into_split();
                    let (send, mut sent) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
                    tokio::spawn(async move {
                        while let Some(r) = sent.recv().await {
                            let mark = 0x8000_0000u32 | r.len() as u32;
                            let mut out = mark.to_be_bytes().to_vec();
                            out.extend_from_slice(&r);
                            if tx.write_all(&out).await.is_err() {
                                return;
                            }
                        }
                    });
                    let me = self.clone();
                    tokio::spawn(async move {
                        let _one = one;
                        let mut head = [0u8; 4];
                        while rx.read_exact(&mut head).await.is_ok() {
                            let n = (u32::from_be_bytes(head) & 0x7FFF_FFFF) as usize;
                            let mut call = vec![0u8; n];
                            if rx.read_exact(&mut call).await.is_err() {
                                return;
                            }
                            let now = me.waiting.fetch_add(1, SeqCst) + 1;
                            me.most_waiting.fetch_max(now, SeqCst);
                            let (me, send) = (me.clone(), send.clone());
                            tokio::spawn(async move {
                                let mut i = In::new(&call);
                                let xid = i.u32();
                                i.u32();
                                i.u32();
                                let (program, _v, proc) = (i.u32(), i.u32(), i.u32());
                                i.u32();
                                i.opaque(400);
                                i.u32();
                                i.opaque(400);
                                // Odd calls take longer: their replies overtake.
                                let ms = if xid % 2 == 1 { 30 } else { 10 };
                                tokio::time::sleep(Duration::from_millis(ms)).await;
                                let (accept, results) = me.answer(program, proc, &call[i.at..]);
                                let mut r = Xdr::default()
                                    .u32(xid)
                                    .u32(1)
                                    .u32(0)
                                    .u32(0)
                                    .u32(0)
                                    .u32(accept);
                                r.0.extend_from_slice(&results);
                                me.waiting.fetch_sub(1, SeqCst);
                                let _ = send.send(r.0);
                            });
                        }
                    });
                }
            });
            port
        }
    }

    /// #992: a read was one call at a time, 64 KiB each, so every 64 KiB paid a full round trip
    /// (1.5 MB/s from a NAS over a phone's Wi-Fi). Calls now go out together at the server's read
    /// size, replies are matched in any order, and a short answer is asked again, not skipped.
    #[tokio::test]
    async fn a_read_keeps_many_calls_in_flight_at_the_servers_size() {
        use std::sync::atomic::Ordering::SeqCst;
        let data: Vec<u8> = (0..(5 * 1024 * 1024 + 123))
            .map(|i| (i % 251) as u8)
            .collect();
        let server = SlowFile {
            data: Arc::new(data.clone()),
            waiting: Arc::default(),
            most_waiting: Arc::default(),
            read_sizes: Arc::default(),
            short_once: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            limit: Arc::new(usize::MAX.into()),
            here: Arc::default(),
            refused: Arc::default(),
        };
        let port = server.clone().tcp().await;
        let fs = NfsFs::connect_via(&nfs_conn(port), closed_port().await)
            .await
            .unwrap();
        let f = fs.open("/big.bin").await.unwrap();
        assert_eq!(f.size(), data.len() as u64);
        let started = std::time::Instant::now();
        let all = f.read_at(0, f.size()).await.unwrap();
        let took = started.elapsed();
        assert!(all == data, "the bytes read back differ");
        assert!(
            !server.short_once.load(SeqCst),
            "the short answer was never given"
        );
        let sizes = server.read_sizes.lock().unwrap().clone();
        assert_eq!(sizes.iter().max(), Some(&(128 * 1024)), "{sizes:?}");
        let most = server.most_waiting.load(SeqCst);
        assert!(most >= 8, "only {most} calls were in flight at once");
        // One at a time this is 41 calls of 10-30 ms each, about 800 ms.
        assert!(took < Duration::from_millis(600), "took {took:?}");
        // A read in the middle still returns exactly what was asked for.
        let middle = f.read_at(300_000, 9).await.unwrap();
        assert_eq!(middle, data[300_000..300_009]);
    }

    /// The files of an upload were looked up and read one call after another. Now over a few
    /// connections at once, and over those it gets from a server that takes fewer.
    #[tokio::test]
    async fn small_files_are_read_side_by_side_over_the_connections_there_are() {
        use std::sync::atomic::Ordering::SeqCst;
        for limit in [usize::MAX, 2, 1] {
            let data: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
            let server = SlowFile {
                data: Arc::new(data.clone()),
                waiting: Arc::default(),
                most_waiting: Arc::default(),
                read_sizes: Arc::default(),
                short_once: Arc::default(),
                limit: Arc::new(usize::MAX.into()),
                here: Arc::default(),
                refused: Arc::default(),
            };
            let port = server.clone().tcp().await;
            let fs = NfsFs::connect_via(&nfs_conn(port), closed_port().await)
                .await
                .unwrap();
            // The one to the mount service is gone again.
            while server.here.load(SeqCst) > 1 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            server.limit.store(limit, SeqCst);
            let one = |n: usize| {
                let (fs, data) = (&fs, &data);
                async move {
                    let f = fs.open(&format!("/a/b/{n}.bin")).await.unwrap();
                    assert_eq!(&f.read_at(0, 1000).await.unwrap(), data);
                }
            };
            futures_util::future::join_all((0..16).map(one)).await;
            let most = server.most_waiting.load(SeqCst);
            let may = limit.min(4);
            assert!(
                (may.min(2)..=may).contains(&most),
                "{most} at once, not {may}"
            );
            let refused = server.refused.load(SeqCst);
            assert!(refused <= 4 - may, "asked {refused} times");
            assert_eq!(refused > 0, may < 4);
        }
    }
}
