//! Does PS5Upload's helper answer at an address? For the network search: an open port alone says
//! nothing there, since some routers and proxies take every connection.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use ava1::frame::{Header, HEADER_LEN};
use ava1::gen::{Error, HelloInfo, Hs1, Hs2, PROTOCOL_VERSION};
use ava1::keys::{Handshake, Identity};
use ava1::wire::{FrameMessage, Message};
use ps5upload_core::discover::{self, DiscoverOptions, DiscoverResult};

/// How long a port that opened has to answer as our helper does. Several times what a busy one
/// takes: a real PS5 must not be missed, and an address that says nothing is asked beside others.
const HELPER_ANSWER: Duration = Duration::from_secs(2);

/// The network search ([`discover::discover`]), asking each address whether our helper answers.
/// The engine's route and the desktop app's own command both search with this.
pub fn find_consoles(opts: &DiscoverOptions) -> anyhow::Result<DiscoverResult> {
    let probe = HelperProbe::new()?;
    Ok(discover::discover(opts, &|ip| {
        let addr = SocketAddr::new(ip, discover::PS5_AVA1_PORT);
        probe.answers(addr, discover::PROBE_TIMEOUT, HELPER_ANSWER)
    }))
}

/// The first message of a handshake (SPEC.md §5), made once and sent to every address of a search.
/// It carries nothing of this device: its key and name would come in message 3, which is never sent.
pub struct HelperProbe {
    hello: Vec<u8>,
}

impl HelperProbe {
    pub fn new() -> anyhow::Result<Self> {
        let info = HelloInfo {
            version_min: PROTOCOL_VERSION,
            version_max: PROTOCOL_VERSION,
            caps: 0,
        };
        let noise = Handshake::initiator(&Identity::generate()?)?.write(&info.to_bytes()?)?;
        let body = Hs1 { noise }.to_bytes()?;
        let mut hello = Header {
            ty: Hs1::TYPE,
            flags: 0,
            channel: 0,
            body_len: u32::try_from(body.len())?,
        }
        .encode()
        .to_vec();
        hello.extend_from_slice(&body);
        Ok(Self { hello })
    }

    /// Whether a helper answers at `addr`: message 2, or a refusal in the protocol's own words (one
    /// that is busy, or speaks another version). It answers before it knows who asks, so one that
    /// belongs to another device does too. `connect` and `answer` bound the two waits.
    pub fn answers(&self, addr: SocketAddr, connect: Duration, answer: Duration) -> bool {
        let Ok(mut s) = TcpStream::connect_timeout(&addr, connect) else {
            return false;
        };
        let until = Instant::now() + answer;
        if s.set_write_timeout(Some(answer)).is_err() || s.write_all(&self.hello).is_err() {
            return false;
        }
        let mut head = [0u8; HEADER_LEN];
        let mut got = 0;
        // One deadline for the whole header: junk that drips in must not hold the search up.
        while got < HEADER_LEN {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() || s.set_read_timeout(Some(left)).is_err() {
                return false;
            }
            match s.read(&mut head[got..]) {
                Ok(n) if n > 0 => got += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                _ => return false,
            }
        }
        // The header has a checksum of its own.
        Header::decode(&head).is_ok_and(|h| h.ty == Hs2::TYPE || h.ty == Error::TYPE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::Arc;

    const LONG: Duration = Duration::from_secs(20);

    fn ask(addr: SocketAddr, answer: Duration) -> bool {
        HelperProbe::new().unwrap().answers(addr, LONG, answer)
    }

    /// A listener that reads the question, then writes `reply` and closes.
    fn replies(reply: Vec<u8>) -> SocketAddr {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut b = [0u8; 512];
            let _ = s.read(&mut b);
            let _ = s.write_all(&reply);
        });
        addr
    }

    #[test]
    fn a_port_that_takes_the_connection_and_says_nothing_is_no_helper() {
        // Never accepted by the program: the system takes the connection, as such a router does.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        assert!(!ask(l.local_addr().unwrap(), Duration::from_millis(200)));
        // Nothing listens at all.
        let gone = l.local_addr().unwrap();
        drop(l);
        assert!(!ask(gone, LONG));
    }

    #[test]
    fn junk_is_no_helper() {
        assert!(!ask(
            replies(b"HTTP/1.1 400 Bad Request\r\n\r\n".to_vec()),
            LONG
        ));
        assert!(!ask(replies(b"A1".to_vec()), LONG));
        // It sends back what it got: a frame of ours, but not an answer.
        let hello = HelperProbe::new().unwrap().hello;
        assert!(!ask(replies(hello), LONG));
        // The right start with a wrong checksum.
        let mut bad = refusal();
        bad[HEADER_LEN - 1] ^= 1;
        assert!(!ask(replies(bad), LONG));
    }

    fn refusal() -> Vec<u8> {
        let body = Error {
            code: ava1::gen::ERR_UNSUPPORTED_VERSION,
            message: "no protocol version in common".into(),
        }
        .to_bytes()
        .unwrap();
        let mut out = Header {
            ty: Error::TYPE,
            flags: 0,
            channel: 0,
            body_len: body.len() as u32,
        }
        .encode()
        .to_vec();
        out.extend_from_slice(&body);
        out
    }

    #[test]
    fn a_helper_of_another_version_is_one() {
        assert!(ask(replies(refusal()), LONG));
    }

    #[test]
    fn a_helper_that_belongs_to_another_device_is_one() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let addr = rt.block_on(async {
            let mut peers = ava1::peers::PeerStore::in_memory();
            peers.add([7; 32], "another device").unwrap();
            let rpc = Box::new(|_, _: &[u8]| unreachable!("no session is opened"));
            let ctx =
                ava1::server::ServerCtx::new(Identity::generate().unwrap(), "PS5", peers, rpc);
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = l.local_addr().unwrap();
            tokio::spawn(ava1::server::serve(l, Arc::new(ctx)));
            addr
        });
        assert!(ask(addr, LONG));
    }
}
