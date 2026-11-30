//! A WebRTC data-channel peer for the PS5 app, as a C ABI over str0m (sans-IO): how PS5Upload
//! Play joins a Play Room over the internet by itself (src/net/rtc.cpp, docs/ROUTES.md).
//!
//! The app owns the UDP socket and the clock: it feeds each datagram in with `prtc_input`, calls
//! `prtc_timeout` when the time `prtc_poll` gave comes, and sends what `prtc_poll` hands out. No
//! threads, no sockets, no system calls of its own here (see README.md for what the library still
//! needs from libc).
//!
//! One peer is one connection with one reliable ordered channel (label given at creation, "join"
//! for Play Rooms). The offerer side is what the app would be (a guest, like the browser page);
//! the answerer side is here so the two can be tested against each other on any computer.
//!
//! SPDX-License-Identifier: GPL-3.0-or-later

#![allow(clippy::missing_safety_doc)]

mod crypto;

use std::ffi::{CStr, c_char, c_int};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::{Duration, Instant};

use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::{ChannelConfig, ChannelId, Reliability};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

/// On the console every random byte (the DTLS key and certificate, the ICE credentials' seed,
/// DTLS randoms) comes from the app, which has sceRandom; FreeBSD's getrandom(2) is not in the
/// SDK's libc. Both getrandom 0.3 (x25519-dalek, through rand 0.9) and 0.4 call this one symbol;
/// their `Error` is the same `NonZeroU32` either way.
#[cfg(getrandom_backend = "custom")]
mod platform_random {
    unsafe extern "C" {
        /// Fills `buf` with `len` bytes from the system's secure generator; 0 on success.
        fn prtc_platform_random(buf: *mut u8, len: usize) -> std::ffi::c_int;
    }

    #[unsafe(no_mangle)]
    unsafe extern "Rust" fn __getrandom_v03_custom(
        dest: *mut u8,
        len: usize,
    ) -> Result<(), getrandom::Error> {
        if unsafe { prtc_platform_random(dest, len) } == 0 {
            Ok(())
        } else {
            Err(getrandom::Error::UNSUPPORTED)
        }
    }
}

/// What the channel's SCTP may hold before `prtc_send` says "full" (the engine uses the same).
const SCTP_BUFFER: usize = 1024 * 1024;

pub const PRTC_OK: c_int = 0;
pub const PRTC_ERR: c_int = -1;
/// The buffer given to `prtc_poll` / `prtc_offer` is too small: `len` (or the return) says how
/// much is needed, and the same output comes again next call.
pub const PRTC_SMALL: c_int = -2;
/// `prtc_send`: the channel is not open yet, or its buffer is full (try after the next poll).
pub const PRTC_BUSY: c_int = -3;

pub const PRTC_EV_TIMEOUT: c_int = 1;
pub const PRTC_EV_TRANSMIT: c_int = 2;
pub const PRTC_EV_OPEN: c_int = 3;
pub const PRTC_EV_DATA: c_int = 4;
pub const PRTC_EV_CLOSED: c_int = 5;
pub const PRTC_EV_ICE: c_int = 6;
pub const PRTC_EV_CONNECTED: c_int = 7;
/// The pair ICE uses now: `src` this side's address (the socket's), `dst` the other side's.
pub const PRTC_EV_PAIR: c_int = 8;

/// ICE timing for a game, as the engine's `join_net::rtc::game_ice` (a check every second at most,
/// six tries): a path that stops answering is noticed in seconds, not half a minute.
const ICE_MAX_RTO: Duration = Duration::from_millis(1000);
const ICE_RETRANSMITS: usize = 6;

/// An IPv4 address and port: `ip` in network order (a.b.c.d), `port` in host order.
#[repr(C)]
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct PrtcAddr {
    pub ip: [u8; 4],
    pub port: u16,
}

impl PrtcAddr {
    fn sock(self) -> SocketAddr {
        SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::from(self.ip), self.port))
    }
    fn of(a: SocketAddr) -> Self {
        match a {
            SocketAddr::V4(v) => PrtcAddr {
                ip: v.ip().octets(),
                port: v.port(),
            },
            SocketAddr::V6(_) => PrtcAddr::default(),
        }
    }
}

/// One output of `prtc_poll`.
#[repr(C)]
#[derive(Default, Debug)]
pub struct PrtcEvent {
    pub kind: c_int,
    /// TRANSMIT: send `len` bytes of the buffer from `src` (the app's socket) to `dst`.
    pub src: PrtcAddr,
    pub dst: PrtcAddr,
    /// TIMEOUT: call `prtc_timeout` at this time (the app's clock, microseconds).
    pub at_us: u64,
    /// TRANSMIT / DATA: bytes put in the buffer (or needed, with PRTC_SMALL).
    pub len: usize,
    /// DATA: 1 binary, 0 text.
    pub binary: c_int,
    /// ICE: 0 new, 1 checking, 2 connected, 3 completed, 4 disconnected.
    pub ice: c_int,
}

pub struct Prtc {
    rtc: Rtc,
    /// The app's clock at `base`.
    base_us: u64,
    base: Instant,
    label: String,
    pending: Option<SdpPendingOffer>,
    offer: String,
    chan: Option<ChannelId>,
    held: Option<Output>,
    /// The last pair said (PRTC_EV_PAIR comes once per change).
    pair: Option<(SocketAddr, SocketAddr)>,
}

impl Prtc {
    fn at(&self, us: u64) -> Instant {
        self.base + Duration::from_micros(us.saturating_sub(self.base_us))
    }
    fn us(&self, t: Instant) -> u64 {
        self.base_us + t.saturating_duration_since(self.base).as_micros() as u64
    }
}

unsafe fn cstr<'a>(p: *const c_char) -> Option<&'a str> {
    if p.is_null() {
        return None;
    }
    unsafe { CStr::from_ptr(p) }.to_str().ok()
}

/// Copies `s` with a NUL; returns its length, or PRTC_SMALL's need (len + 1, negated) when short.
unsafe fn put(s: &str, out: *mut c_char, cap: usize) -> c_int {
    if out.is_null() || cap < s.len() + 1 {
        return -((s.len() + 1) as c_int);
    }
    unsafe {
        std::ptr::copy_nonoverlapping(s.as_ptr(), out as *mut u8, s.len());
        *out.add(s.len()) = 0;
    }
    s.len() as c_int
}

/// A new peer. `now_us` is the app's monotonic clock; `label` the channel's ("join").
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_new(now_us: u64, label: *const c_char) -> *mut Prtc {
    let Some(label) = (unsafe { cstr(label) }) else {
        return std::ptr::null_mut();
    };
    let Some(cert) = crypto::new_cert() else {
        return std::ptr::null_mut();
    };
    let base = Instant::now();
    let mut cfg = Rtc::builder()
        .set_crypto_provider(crypto::provider())
        .set_dtls_cert(cert)
        .set_sctp_max_buffered_amount(SCTP_BUFFER)
        // the selected pair comes with the stats (PRTC_EV_PAIR)
        .set_stats_interval(Some(Duration::from_secs(1)));
    cfg.set_max_stun_rto(ICE_MAX_RTO);
    cfg.set_max_stun_retransmits(ICE_RETRANSMITS);
    let rtc = cfg.build(base);
    Box::into_raw(Box::new(Prtc {
        rtc,
        base_us: now_us,
        base,
        label: label.to_owned(),
        pending: None,
        offer: String::new(),
        chan: None,
        held: None,
        pair: None,
    }))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_free(p: *mut Prtc) {
    if !p.is_null() {
        drop(unsafe { Box::from_raw(p) });
    }
}

/// A local candidate: this socket's address as seen here (host) or by a STUN server (srflx, with
/// `base` the socket's own). Call before the offer, or later to trickle. `line` (may be null) gets
/// the candidate as its SDP line ("candidate:…", what a trickle signal carries). Returns the line's
/// length, PRTC_ERR when it was not taken (a duplicate, a bad address), or minus the size needed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_add_local(
    p: *mut Prtc,
    addr: PrtcAddr,
    srflx: c_int,
    base: PrtcAddr,
    line: *mut c_char,
    cap: usize,
) -> c_int {
    let p = unsafe { &mut *p };
    let c = if srflx != 0 {
        Candidate::server_reflexive(addr.sock(), base.sock(), Protocol::Udp)
    } else {
        Candidate::host(addr.sock(), Protocol::Udp)
    };
    let Some(added) = c.ok().and_then(|c| p.rtc.add_local_candidate(c).cloned()) else {
        return PRTC_ERR;
    };
    if line.is_null() {
        return 0;
    }
    unsafe { put(&added.to_sdp_string(), line, cap) }
}

/// A remote candidate, as its SDP line ("candidate:…" or "a=candidate:…").
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_add_remote(p: *mut Prtc, line: *const c_char) -> c_int {
    let p = unsafe { &mut *p };
    let Some(line) = (unsafe { cstr(line) }) else {
        return PRTC_ERR;
    };
    let line = line.trim().trim_start_matches("a=");
    match Candidate::from_sdp_string(line) {
        Ok(c) => {
            p.rtc.add_remote_candidate(c);
            PRTC_OK
        }
        Err(_) => PRTC_ERR,
    }
}

/// The offer (the app's side): writes the SDP into `out`; returns its length, or minus the size
/// needed when `cap` is short (call again: the same offer comes).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_offer(p: *mut Prtc, out: *mut c_char, cap: usize) -> c_int {
    let p = unsafe { &mut *p };
    if p.pending.is_none() {
        let mut api = p.rtc.sdp_api();
        let id = api.add_channel_with_config(ChannelConfig {
            label: p.label.clone(),
            ordered: true,
            reliability: Reliability::Reliable,
            ..Default::default()
        });
        let Some((offer, pending)) = api.apply() else {
            return PRTC_ERR;
        };
        p.chan = Some(id);
        p.pending = Some(pending);
        p.offer = offer.to_sdp_string();
    }
    unsafe { put(&p.offer, out, cap) }
}

/// The other side's answer to `prtc_offer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_accept_answer(p: *mut Prtc, sdp: *const c_char) -> c_int {
    let p = unsafe { &mut *p };
    let (Some(sdp), Some(pending)) = (unsafe { cstr(sdp) }, p.pending.take()) else {
        return PRTC_ERR;
    };
    let Ok(answer) = SdpAnswer::from_sdp_string(sdp) else {
        return PRTC_ERR;
    };
    match p.rtc.sdp_api().accept_answer(pending, answer) {
        Ok(()) => PRTC_OK,
        Err(_) => PRTC_ERR,
    }
}

/// The answerer side (tests, or a console that hosts): answers `offer` into `out`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_answer(
    p: *mut Prtc,
    offer: *const c_char,
    out: *mut c_char,
    cap: usize,
) -> c_int {
    let p = unsafe { &mut *p };
    let Some(offer) = (unsafe { cstr(offer) }).and_then(|s| SdpOffer::from_sdp_string(s).ok())
    else {
        return PRTC_ERR;
    };
    match p.rtc.sdp_api().accept_offer(offer) {
        Ok(a) => unsafe { put(&a.to_sdp_string(), out, cap) },
        Err(_) => PRTC_ERR,
    }
}

/// One datagram that came to the app's socket `dst` from `src`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_input(
    p: *mut Prtc,
    now_us: u64,
    src: PrtcAddr,
    dst: PrtcAddr,
    data: *const u8,
    len: usize,
) -> c_int {
    let p = unsafe { &mut *p };
    if data.is_null() {
        return PRTC_ERR;
    }
    let buf = unsafe { std::slice::from_raw_parts(data, len) };
    let Ok(r) = Receive::new(Protocol::Udp, src.sock(), dst.sock(), buf) else {
        return PRTC_ERR; // not STUN, DTLS or RTP: not ours
    };
    let now = p.at(now_us);
    match p.rtc.handle_input(Input::Receive(now, r)) {
        Ok(()) => PRTC_OK,
        Err(_) => PRTC_ERR,
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_timeout(p: *mut Prtc, now_us: u64) -> c_int {
    let p = unsafe { &mut *p };
    let now = p.at(now_us);
    match p.rtc.handle_input(Input::Timeout(now)) {
        Ok(()) => PRTC_OK,
        Err(_) => PRTC_ERR,
    }
}

/// The next output. Call until it gives TIMEOUT (then wait for that time or a datagram).
/// `buf` takes a TRANSMIT's datagram or a DATA's message.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_poll(
    p: *mut Prtc,
    ev: *mut PrtcEvent,
    buf: *mut u8,
    cap: usize,
) -> c_int {
    let p = unsafe { &mut *p };
    let ev = unsafe { &mut *ev };
    *ev = PrtcEvent::default();
    loop {
        let out = match p.held.take() {
            Some(o) => o,
            None => match p.rtc.poll_output() {
                Ok(o) => o,
                Err(_) => return PRTC_ERR,
            },
        };
        let copy = |bytes: &[u8], ev: &mut PrtcEvent| -> bool {
            ev.len = bytes.len();
            if buf.is_null() || cap < bytes.len() {
                return false;
            }
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), buf, bytes.len()) };
            true
        };
        match out {
            Output::Timeout(t) => {
                ev.kind = PRTC_EV_TIMEOUT;
                ev.at_us = p.us(t);
                return PRTC_OK;
            }
            Output::Transmit(ref t) => {
                ev.kind = PRTC_EV_TRANSMIT;
                ev.src = PrtcAddr::of(t.source);
                ev.dst = PrtcAddr::of(t.destination);
                if !copy(&t.contents, ev) {
                    p.held = Some(out);
                    return PRTC_SMALL;
                }
                return PRTC_OK;
            }
            Output::Event(Event::ChannelOpen(id, _)) if Some(id) == p.chan || p.chan.is_none() => {
                p.chan = Some(id);
                ev.kind = PRTC_EV_OPEN;
                return PRTC_OK;
            }
            Output::Event(Event::ChannelData(ref d)) => {
                ev.kind = PRTC_EV_DATA;
                ev.binary = d.binary as c_int;
                if !copy(&d.data, ev) {
                    p.held = Some(out);
                    return PRTC_SMALL;
                }
                return PRTC_OK;
            }
            Output::Event(Event::ChannelClose(_)) => {
                ev.kind = PRTC_EV_CLOSED;
                return PRTC_OK;
            }
            Output::Event(Event::Connected) => {
                ev.kind = PRTC_EV_CONNECTED;
                return PRTC_OK;
            }
            Output::Event(Event::IceConnectionStateChange(s)) => {
                ev.kind = PRTC_EV_ICE;
                ev.ice = match s {
                    IceConnectionState::New => 0,
                    IceConnectionState::Checking => 1,
                    IceConnectionState::Connected => 2,
                    IceConnectionState::Completed => 3,
                    IceConnectionState::Disconnected => 4,
                };
                return PRTC_OK;
            }
            Output::Event(Event::PeerStats(s)) => {
                let pair = s
                    .selected_candidate_pair
                    .map(|c| (c.local.addr, c.remote.addr));
                if let Some((l, r)) = pair.filter(|_| pair != p.pair) {
                    p.pair = pair;
                    ev.kind = PRTC_EV_PAIR;
                    ev.src = PrtcAddr::of(l);
                    ev.dst = PrtcAddr::of(r);
                    return PRTC_OK;
                }
                continue;
            }
            Output::Event(_) => continue, // other stats and the like
        }
    }
}

/// Sends one message on the channel. PRTC_BUSY: not open yet, or its buffer is full.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_send(
    p: *mut Prtc,
    data: *const u8,
    len: usize,
    binary: c_int,
) -> c_int {
    let p = unsafe { &mut *p };
    let Some(id) = p.chan else {
        return PRTC_BUSY;
    };
    let Some(mut ch) = p.rtc.channel(id) else {
        return PRTC_BUSY;
    };
    let buf = unsafe { std::slice::from_raw_parts(data, len) };
    match ch.write(binary != 0, buf) {
        Ok(true) => PRTC_OK,
        Ok(false) => PRTC_BUSY,
        Err(_) => PRTC_ERR,
    }
}

/// Bytes queued on the channel not yet acknowledged.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_buffered(p: *mut Prtc) -> usize {
    let p = unsafe { &mut *p };
    p.chan
        .and_then(|id| p.rtc.channel(id))
        .map(|mut c| c.buffered_amount())
        .unwrap_or(0)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_alive(p: *mut Prtc) -> c_int {
    unsafe { &*p }.rtc.is_alive() as c_int
}

/// Ends the connection: the channel's SCTP shutdown and DTLS close_notify go out with the next
/// `prtc_poll` (the engine's bridge does the same), else it is dropped at once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn prtc_close(p: *mut Prtc) {
    let p = unsafe { &mut *p };
    if p.rtc.is_alive() && p.rtc.close().is_err() {
        p.rtc.disconnect();
    }
}
