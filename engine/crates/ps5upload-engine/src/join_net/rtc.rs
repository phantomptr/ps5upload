//! The engine's one WebRTC endpoint: a UDP socket on each of this computer's IPv4 addresses (one
//! port number for all when it can), shared by every internet guest's peer connection (str0m tells
//! which packet is whose). One task drives them all; the guest sessions talk to it through
//! [`Cmd`].

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::Message;
use str0m::bwe::{Bitrate, BweKind};
use str0m::change::SdpOffer;
use str0m::channel::ChannelId;
use str0m::config::DtlsCert;
use str0m::format::Codec;
use str0m::media::{Direction, Frequency, KeyframeRequestKind, MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;

use super::chunk::{self, Piece, Reassembler};
use super::{nat, netcheck, stun, Flow, Kind, PeerInfo, RtcSocket};

/// Peers being set up or connected at once, every room together.
const MAX_PEERS: usize = 32;
/// …and per room.
const MAX_ROOM_PEERS: usize = 8;
/// ICE and DTLS must be through this soon after the offer.
const CONNECT_WAIT: Duration = Duration::from_secs(30);
/// A connection that lost its path for this long has failed.
const DISCONNECTED_WAIT: Duration = Duration::from_secs(10);
/// A session that ended has this long to get its last messages (the bye) out.
const CLOSE_DRAIN: Duration = Duration::from_secs(2);
/// How long a STUN server's name lookup, or a request's send, may take.
const STUN_WAIT: Duration = Duration::from_secs(2);
/// A STUN request not answered yet goes again after each of these waits, then is given up (RFC
/// 8489's first 500 ms, doubled). Sent once before, a datagram lost at the room's start cost it
/// its outside candidate for as long as it was open.
const STUN_RETRY: [Duration; 3] = [
    Duration::from_millis(500),
    Duration::from_millis(1000),
    Duration::from_millis(2000),
];
/// While an internet room is open the STUN servers are asked again this often (as a browser keeps
/// its own STUN binding alive): the router keeps the ICE port's mapping (many drop an idle UDP
/// mapping after 30 s), so the outside candidate a guest gets an hour later still reaches this
/// engine, and an outside address that changed is trickled.
const STUN_REFRESH: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 25 });
/// Outside addresses kept per socket from STUN (one per server): an older one goes once a newer
/// one differs, so a router that keeps moving the port cannot grow the answer.
const STUN_KEPT: usize = 2;
/// What the data channel's SCTP may hold (str0m's default is 128 KiB, below [`super::HIGH_WATER`]).
pub(crate) const SCTP_BUFFER: usize = 1024 * 1024;
/// Messages queued from the channel to the session before the peer is dropped as a flood.
const TO_SESSION: usize = 256;
/// The video track's send buffer, in packets: what str0m keeps to answer NACKs (and to probe
/// with). About 2 s at 15 Mbit/s (1,200-byte packets), as a browser's jitter buffer waits for a
/// resend at most that long.
pub(crate) const SEND_BUFFER_VIDEO: usize = 3000;
/// The bandwidth estimate starts here (the Play screen's default bitrate) until the session says
/// its own: started lower, the pacer would hold the pictures back while it climbs.
const BWE_START_KBPS: u64 = 15_000;
/// The estimate looks this far above the stream's bitrate (to tell whether the link carries it).
const BWE_HEADROOM: f64 = 1.25;

/// A guest whose link carries less than the stream (#720: about 2 Mbit/s for a 15 Mbit/s stream).
/// str0m's pacer sends at its estimate, and a picture written to the track waits in its queue
/// until the pacer gets to it (up to its 2 s drain): the guest's picture fell seconds behind, and
/// a written picture can't be taken back. So the track keeps its own short queue in front of
/// str0m's ([`Catchup`]) and writes a picture only when str0m's queue is down to
/// [`TRACK_FEED`]: a picture that waited there longer than this is dropped, with every one after
/// it up to the next keyframe, and a keyframe that comes takes the place of every picture still
/// waiting. That guest jumps to a fresh picture; the host's stream, and every other guest, are not
/// touched (the keyframe is asked for through the session's gates).
pub(crate) const TRACK_LAG_MAX: Duration = Duration::from_millis(400);
/// A picture goes to str0m once its queue would send what it holds within this.
const TRACK_FEED: Duration = Duration::from_millis(20);
/// The keyframe is asked for once a picture waited this long (so that it comes before one has to
/// be dropped), and while pictures are dropped, again this often (the session's gates hold the
/// asks to theirs).
const TRACK_ASK_AT: Duration = Duration::from_millis(200);
const TRACK_ASK_EVERY: Duration = Duration::from_millis(500);
/// str0m's queue's wait is reckoned at the rate it was seen to drain at (before that, the
/// estimate), never below this.
const TRACK_FLOOR_KBPS: u32 = 500;
/// str0m's pacer sends at its estimate times this (pacer/control.rs PACING_FACTOR).
const PACING_FACTOR: f64 = 1.1;

/// A peer hands its socket at most this many datagrams in a row (two of the pacer's 63 kB
/// bursts) before the other peers get their turn…
const TURN_DATAGRAMS: usize = 128;
/// …and has its due timeouts taken at once at most this many times in a row with no datagram to
/// show for it: after that the runtime's timer has it (a peer that says "now" over and over
/// must not spin the driver).
const TURN_IDLE: usize = 16;
/// Packets in and commands the driver takes in a turn it does not wait in.
const TURN_TAKES: usize = 16;
/// The driver lets the runtime's other tasks run after this many turns without a wait.
const YIELD_EVERY: u32 = 32;

/// The estimate is raised back to the stream's rate when it fell under this share of it on a
/// clean link ([`KeepUp`]).
const KEEP_UP_UNDER: f64 = 0.9;
/// …a clean link: under this loss (the guest's reports), at most this many NACKs in the second,
/// and a round trip at most this much over the lowest seen.
const KEEP_UP_LOSS: f32 = 0.02;
const KEEP_UP_NACKS: u64 = 2;
const KEEP_UP_RTT_RISE_MS: u32 = 30;
/// …after the link stayed clean this many seconds in a row; a raise followed within
/// [`KEEP_UP_WATCH`] by loss, NACKs or a rising round trip failed (the link is really that slow):
/// the next one waits [`KEEP_UP_EVERY`] doubled per failure, and after [`KEEP_UP_TRIES`] failures
/// this guest's estimate is left alone.
const KEEP_UP_CLEAN_S: u32 = 3;
const KEEP_UP_WATCH: Duration = Duration::from_secs(5);
const KEEP_UP_EVERY: Duration = Duration::from_secs(2);
const KEEP_UP_TRIES: u32 = 3;

/// The estimate kept at the stream's rate on a clean link (#720). Over a light picture (a menu:
/// a fraction of the rate) the congestion control only sees that fraction acknowledged, and any
/// blip of delay takes the estimate down to about it: on a wired home network, 1-2 Mbit/s for a
/// 10 Mbit/s stream. A browser's encoder follows the estimate; the console cannot, so when the
/// game moves again str0m's pacer holds its pictures to a little over that estimate while it
/// climbs back (about 8% a second), and the guest falls seconds behind. A link that is really
/// too slow shows it as loss or a rising round trip, and is left to the estimate and
/// [`Catchup`]. Shared with the link harness (link_sim.rs).
#[derive(Default, Debug)]
pub(crate) struct KeepUp {
    min_rtt_ms: Option<u32>,
    nacks: Option<u64>,
    /// Seconds in a row the link was clean.
    clean_s: u32,
    /// The last raise, and whether the link stayed clean since; raises that failed.
    last: Option<Instant>,
    watching: bool,
    failed: u32,
    /// Times the estimate was raised.
    pub raised: u64,
}

impl KeepUp {
    /// The last second's look found the link clean (no loss, at most a NACK or two, the round
    /// trip at its usual).
    pub(crate) fn clean_now(&self) -> bool {
        self.clean_s > 0
    }
}

impl KeepUp {
    /// Once a second: the rate to raise the estimate to, or None. `nacks` is str0m's running
    /// count, `loss` the guest's last report, `rtt_ms` the round trip now.
    pub(crate) fn second(
        &mut self,
        estimate_kbps: Option<u32>,
        stream_kbps: Option<u32>,
        loss: Option<f32>,
        nacks: u64,
        rtt_ms: Option<u32>,
        now: Instant,
    ) -> Option<u32> {
        let new_nacks = nacks.saturating_sub(self.nacks.unwrap_or(nacks));
        self.nacks = Some(nacks);
        if let Some(r) = rtt_ms {
            self.min_rtt_ms = Some(self.min_rtt_ms.map_or(r, |m| m.min(r)));
        }
        let clean = loss.unwrap_or(0.0) < KEEP_UP_LOSS
            && new_nacks <= KEEP_UP_NACKS
            && match (rtt_ms, self.min_rtt_ms) {
                (Some(r), Some(m)) => r <= m + KEEP_UP_RTT_RISE_MS,
                _ => false,
            };
        let since = self.last.map(|t| now.saturating_duration_since(t));
        if self.watching {
            if !clean {
                self.watching = false;
                self.failed += 1;
            } else if since.is_some_and(|d| d >= KEEP_UP_WATCH) {
                self.watching = false;
            }
        }
        self.clean_s = if clean { self.clean_s + 1 } else { 0 };
        let (est, stream) = (estimate_kbps?, stream_kbps?);
        if stream == 0 || (est as f64) >= stream as f64 * KEEP_UP_UNDER {
            return None;
        }
        let wait = KEEP_UP_EVERY * 2u32.pow(self.failed.min(5));
        if self.failed >= KEEP_UP_TRIES
            || self.watching
            || self.clean_s < KEEP_UP_CLEAN_S
            || since.is_some_and(|d| d < wait)
        {
            return None;
        }
        self.last = Some(now);
        self.watching = true;
        self.raised += 1;
        Some(stream)
    }
}

/// A picture waiting for the track.
#[derive(Debug, Clone)]
pub(crate) struct TrackPic {
    pub key: bool,
    /// When it came, its RTP time, and the access unit as the track sends it.
    pub at: Instant,
    pub rtp: MediaTime,
    pub data: Vec<u8>,
}

/// What [`Catchup`] did, for the counts, the log and the keyframe ask.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Caught {
    /// Pictures written to str0m.
    pub written: u64,
    /// Ask the console for a keyframe now.
    pub ask: bool,
    /// The guest just fell behind: pictures are dropped up to the next keyframe.
    pub fell: bool,
}

/// The track's catch-up ([`TRACK_LAG_MAX`]). Shared with the link harness (link_sim.rs).
#[derive(Default, Debug)]
pub(crate) struct Catchup {
    waiting: VecDeque<TrackPic>,
    /// Pictures are dropped up to the next keyframe; `fell`: that just began (not reported yet).
    need_key: bool,
    fell: bool,
    asked: Option<Instant>,
    /// The bandwidth estimate (kbit/s), and the rate str0m's queue was seen to drain at (bytes/s):
    /// the estimate is a smoothed one, and the pacer can send far under it for a while.
    estimate_kbps: Option<u32>,
    drained: Option<f64>,
    /// str0m's last look at its queue: when, the bytes it held, and the bytes written since.
    seen: Option<(Instant, usize)>,
    since: usize,
    /// Pictures dropped (left waiting too long, or passed over by a newer keyframe), and the
    /// times pictures were dropped.
    pub dropped: u64,
    pub jumps: u64,
    /// The longest a picture waited here before it went to str0m or was dropped, and the most
    /// str0m's queue held (bytes): for the numbers and a bug report.
    pub waited_max: Duration,
    pub queue_peak: usize,
}

impl Catchup {
    /// The track carries a stream of `kbps`: the estimate is aimed at it (it starts there and
    /// probes up to [`BWE_HEADROOM`] over it).
    pub(crate) fn aim(&mut self, rtc: &mut Rtc, kbps: u32) {
        self.estimate(kbps);
        rtc.bwe().reset(Bitrate::kbps(kbps as u64));
        rtc.bwe().set_bitrate(
            Bitrate::kbps(0),
            Bitrate::kbps((kbps as f64 * BWE_HEADROOM) as u64),
        );
    }

    pub(crate) fn estimate(&mut self, kbps: u32) {
        self.estimate_kbps = Some(kbps);
    }

    /// Pictures are being dropped up to the next keyframe.
    #[cfg(test)]
    pub(crate) fn behind(&self) -> bool {
        self.need_key
    }

    /// The rate str0m's queue was last seen to drain at (kbit/s); None: not seen yet.
    pub(crate) fn drain_kbps(&self) -> Option<u32> {
        self.drained.map(|d| (d / 125.0).round() as u32)
    }

    /// Pictures waiting, and how long the oldest has.
    pub(crate) fn waiting(&self, now: Instant) -> (usize, Duration) {
        let oldest = self
            .waiting
            .front()
            .map_or(Duration::ZERO, |p| now.saturating_duration_since(p.at));
        (self.waiting.len(), oldest)
    }

    /// A new picture: a keyframe takes the place of every picture still waiting; one that is not
    /// waits its turn, or is dropped while the guest waits for a keyframe.
    pub(crate) fn push(&mut self, pic: TrackPic) {
        if pic.key {
            if !self.waiting.is_empty() {
                self.dropped += self.waiting.len() as u64;
                self.jumps += 1;
                self.waiting.clear();
            }
            self.need_key = false;
        } else {
            // One waiting past TRACK_LAG_MAX already (str0m's queue does not drain) is dropped
            // now, not on its turn: the queue stays short however long str0m stalls.
            let first = self.waiting.iter().position(|p| !p.key);
            if let Some(i) = first
                .filter(|&i| pic.at.saturating_duration_since(self.waiting[i].at) > TRACK_LAG_MAX)
            {
                self.drop_from(i);
            }
            if self.need_key {
                self.dropped += 1;
                return;
            }
        }
        self.waiting.push_back(pic);
    }

    /// The pictures waiting from `i` on are dropped: the guest waits for a keyframe.
    fn drop_from(&mut self, i: usize) {
        self.waited_max = self.waited_max.max(TRACK_LAG_MAX);
        self.dropped += (self.waiting.len() - i) as u64;
        self.waiting.truncate(i);
        self.need_key = true;
        self.fell = true;
        self.jumps += 1;
    }

    /// How long str0m's queue takes to send `bytes`.
    fn drain(&self, bytes: usize) -> Duration {
        let est = self.estimate_kbps.unwrap_or(BWE_START_KBPS as u32) as f64 * PACING_FACTOR;
        let rate = self
            .drained
            .unwrap_or(est * 125.0)
            .max(TRACK_FLOOR_KBPS as f64 * 125.0);
        Duration::from_secs_f64(bytes as f64 / rate)
    }

    /// str0m's view of its queue ([`track_queue`]): its bytes, its oldest packet's wait, and when
    /// it looked. A new look tells the rate the queue drains at (while it never ran dry); the
    /// bytes written since the look are added to it.
    ///
    /// The rate it reads is a rough one (track_bench.rs, #720): str0m looks with every packet
    /// and its pacer sends a burst and then waits out its debt, so two looks 2 ms apart or more
    /// are often the ones either side of a wait. On a 15 Mbit/s home-network track it read
    /// 22-47 Mbit/s where the pacer sent 24-39; on a link capped at 12 Mbit/s, 0.9-2.9 while
    /// the estimate was 0.3-0.4. Neither cost a picture there, and links that carry less than
    /// the stream were tuned with it as it is (link_sim.rs): it is left alone.
    fn queue(&mut self, q: (usize, Duration, Option<Instant>)) -> (usize, Duration) {
        let (bytes, oldest, at) = q;
        if let Some(at) = at {
            match self.seen {
                Some((t, _)) if t == at => {}
                prev => {
                    if let Some((t, was)) = prev {
                        let dt = at.saturating_duration_since(t).as_secs_f64();
                        let out = (was + self.since).saturating_sub(bytes);
                        if bytes > 0 && out > 0 && dt >= 0.002 {
                            let r = out as f64 / dt;
                            self.drained = Some(self.drained.map_or(r, |d| d * 0.7 + r * 0.3));
                        }
                    }
                    self.seen = Some((at, bytes));
                    self.since = 0;
                }
            }
        }
        (bytes + self.since, oldest)
    }

    /// The next picture for str0m, if its queue (`queued` bytes, the oldest waiting `oldest`) is
    /// short enough. A picture that waited past [`TRACK_LAG_MAX`] is dropped with the rest up to
    /// the next keyframe.
    fn next(&mut self, queued: usize, oldest: Duration, now: Instant) -> Option<TrackPic> {
        if self.drain(queued).max(oldest) > TRACK_FEED {
            return None;
        }
        let pic = self.waiting.front()?;
        if !pic.key && now.saturating_duration_since(pic.at) > TRACK_LAG_MAX {
            self.drop_from(0);
            return None;
        }
        self.waited_max = self.waited_max.max(now.saturating_duration_since(pic.at));
        self.waiting.pop_front()
    }

    /// Writes what str0m's queue takes now to the track `mid` of `rtc` (payload type `pt`), and
    /// says whether to ask for a keyframe. Called with each new picture and as str0m's queue
    /// drains (each time the driver polls the peer).
    pub(crate) fn pump(&mut self, rtc: &mut Rtc, mid: Mid, pt: Pt, now: Instant) -> Caught {
        let mut c = Caught::default();
        loop {
            let (queued, oldest) = self.queue(track_queue(rtc, mid, now));
            self.queue_peak = self.queue_peak.max(queued);
            let Some(pic) = self.next(queued, oldest, now) else {
                break;
            };
            let size = pic.data.len();
            let Some(w) = rtc.writer(mid) else { break };
            if w.write(pt, now, pic.rtp, pic.data).is_ok() {
                self.since += size;
                c.written += 1;
            }
        }
        c.fell = std::mem::take(&mut self.fell);
        // The keyframe: asked for once a picture waited long, or while pictures are dropped.
        let (_, waited) = self.waiting(now);
        let want = self.need_key || waited >= TRACK_ASK_AT;
        if want
            && self
                .asked
                .is_none_or(|t| now.saturating_duration_since(t) >= TRACK_ASK_EVERY)
        {
            self.asked = Some(now);
            c.ask = true;
        }
        c
    }
}

/// The video track's send queue in str0m (pacer and resends): its bytes, how long the oldest has
/// waited, and when str0m looked (at its last timeout).
pub(crate) fn track_queue(
    rtc: &mut Rtc,
    mid: Mid,
    now: Instant,
) -> (usize, Duration, Option<Instant>) {
    rtc.direct_api()
        .stream_tx_by_mid(mid, None)
        .and_then(|s| s.queue_info())
        .map(|q| {
            let oldest = q
                .first_unsent()
                .map_or(Duration::ZERO, |t| now.saturating_duration_since(t));
            (q.byte_size(), oldest, Some(q.created_at()))
        })
        .unwrap_or_default()
}

/// How often a connected pair's binding is checked (str0m's default is 3 s), and how many tries a
/// check gets. In the path sim (ice_path.rs) a dead path shows after about 15 s instead of about
/// 21; fewer tries change nothing there (str0m's own pair timeouts rule the rest), so they stay
/// generous for a lossy link's first checks. The guest's page notices sooner on its own (no
/// message for 3.5 s) and comes back with its resume token.
pub(crate) const ICE_MAX_RTO: Duration = Duration::from_millis(1000);
pub(crate) const ICE_RETRANSMITS: usize = 6;

/// ICE timing for a game ([`ICE_MAX_RTO`], [`ICE_RETRANSMITS`]). Shared with the path sims.
pub(crate) fn game_ice(b: &mut RtcConfig) {
    b.set_max_stun_rto(ICE_MAX_RTO);
    b.set_max_stun_retransmits(ICE_RETRANSMITS);
}

/// An internet guest's peer connection with the video track on offer: H.264 (H.265 when the offer
/// has it) with str0m's NACK, RTX, PLI/FIR and transport-cc defaults, a send buffer for the
/// resends, and the bandwidth estimate. Shared with the link harness (link_sim.rs).
pub(crate) fn with_track(b: RtcConfig) -> RtcConfig {
    b.clear_codecs()
        .enable_h264(true)
        .enable_h265(true)
        .enable_opus(true, false)
        .set_send_buffer_video(SEND_BUFFER_VIDEO)
        .enable_bwe(Some(Bitrate::kbps(BWE_START_KBPS)))
}

/// The payload types a video section may be sent with, best first per codec: H.264 with
/// packetization mode 1 (FU-A, what a 1080p picture needs) with its profile-level-id, and H.265.
#[derive(Default, Debug, Clone)]
pub(crate) struct TrackPts {
    pub h264: Vec<(Pt, u32)>,
    pub h265: Option<Pt>,
}

impl TrackPts {
    pub(crate) fn of(rtc: &mut Rtc, mid: Mid) -> TrackPts {
        let mut t = TrackPts::default();
        if let Some(w) = rtc.writer(mid) {
            for p in w.payload_params() {
                let spec = p.spec();
                match spec.codec {
                    Codec::H264 if spec.format.packetization_mode == Some(1) => t
                        .h264
                        .push((p.pt(), spec.format.profile_level_id.unwrap_or(0x42e01f))),
                    Codec::H265 if t.h265.is_none() => t.h265 = Some(p.pt()),
                    _ => {}
                }
            }
        }
        t
    }

    /// The H.264 payload type for a stream whose SPS has `profile_idc` (the first one otherwise:
    /// a browser decodes any profile it has, the SDP only names one).
    pub(crate) fn h264_for(&self, profile_idc: Option<u8>) -> Option<Pt> {
        profile_idc
            .and_then(|p| self.h264.iter().find(|(_, plid)| (plid >> 16) as u8 == p))
            .or(self.h264.first())
            .map(|(pt, _)| *pt)
    }
}

/// NAL units of an Annex B access unit: (type, the unit from its header on).
fn nals(au: &[u8], hevc: bool) -> impl Iterator<Item = (u8, &[u8])> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= au.len() {
        if au[i] == 0 && au[i + 1] == 0 && au[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let n = starts.len();
    (0..n).filter_map(move |k| {
        let from = starts[k];
        let mut to = if k + 1 < n {
            starts[k + 1] - 3
        } else {
            au.len()
        };
        // A four-byte start code's leading zero belongs to the next one.
        if k + 1 < n && to > from && au[to - 1] == 0 {
            to -= 1;
        }
        let nal = au.get(from..to).filter(|n| !n.is_empty())?;
        let t = if hevc {
            (nal[0] >> 1) & 0x3f
        } else {
            nal[0] & 0x1f
        };
        Some((t, nal))
    })
}

/// The SPS's profile_idc in an H.264 codec header (Annex B parameter sets).
pub(crate) fn h264_profile(header: &[u8]) -> Option<u8> {
    nals(header, false)
        .find(|(t, _)| *t == 7)
        .and_then(|(_, n)| n.get(1).copied())
}

/// Whether an access unit carries its own parameter sets (SPS, or HEVC's VPS/SPS).
fn has_params(au: &[u8], hevc: bool) -> bool {
    nals(au, hevc).any(|(t, _)| if hevc { (32..=33).contains(&t) } else { t == 7 })
}

/// The video track of one peer: where it goes and what the session sent it.
/// A guest's sound as an Opus RTP track (#720): the console's Opus packets go on as they came,
/// so the browser's own jitter buffer, loss concealment and lip sync play them, not the page.
struct Audio {
    mid: Mid,
    pt: Pt,
    /// The session sends its sound here (else on the data channel).
    on: bool,
    /// RTP ticks (48 kHz) per frame, from the sound's header (kind 3): 480 for 10 ms frames.
    ticks: u64,
    /// The console's frame index (u16, wraps) as a running count, for the RTP time.
    last: Option<u16>,
    count: u64,
}

/// Opus's RTP clock.
const OPUS_HZ: u64 = 48_000;

struct Video {
    mid: Mid,
    pts: TrackPts,
    /// The payload type pictures are written with, once the session chose the track.
    pt: Option<Pt>,
    hevc: bool,
    /// The codec header (kind 0): put in front of each keyframe that lacks it, as a decoder that
    /// joins at that keyframe needs (a browser asks for a keyframe until it has the SPS).
    header: Option<Vec<u8>>,
    t0: Instant,
    /// The pictures' way onto the track ([`Catchup`]), its counts as the peer's state last had
    /// them, and when the log last said the guest fell behind.
    catchup: Catchup,
    counted: (u64, u64),
    noted: Option<Instant>,
    /// The estimate kept at the stream's rate on a clean link ([`KeepUp`]), and the padding
    /// floor set for a guest on the home network (kbit/s; 0: none).
    keep_up: KeepUp,
    floor_kbps: u32,
    /// A home-network guest on a clean link: the estimate is held at this (kbit/s; 0: not held),
    /// and the times it was put back there ([`hold_estimate`]).
    pin_kbps: u32,
    pinned: u64,
    /// …while the link has shown it carries that ([`Hold`]).
    hold: Hold,
}

/// Whether a home-network guest's estimate may still be held over the stream's rate
/// ([`hold_estimate`]). A hold let go within [`KEEP_UP_WATCH`] of being taken (loss, NACKs or a
/// rising round trip came with it) failed: the link does not carry the stream, and after
/// [`KEEP_UP_TRIES`] of those the estimate is left to the link for good.
///
/// Held for ever, a link that carries less than the stream is flooded at the held rate until it
/// loses, let go until the estimate has fallen to a few hundred kbit/s and nothing is sent, found
/// clean for that and flooded again. Measured on a home link capped at 12 Mbit/s under a
/// 15 Mbit/s stream (track_bench.rs, 90 s runs): 6-7 pictures a second reach the guest, one in a
/// hundred over 2.1-2.4 s late; given up after three, 13-30 a second (27 in the middle run of
/// five) and 0.6-1.6 s. 12.4.7 never showed it there, its driver sent 10 Mbit/s at most whatever
/// the estimate: 22-24 a second and 0.43 s, which this link still does not always match.
#[derive(Default, Debug)]
struct Hold {
    since: Option<Instant>,
    failed: u32,
}

impl Hold {
    /// The estimate may be held.
    fn open(&self) -> bool {
        self.failed < KEEP_UP_TRIES
    }

    fn taken(&mut self, now: Instant) {
        self.since = Some(now);
    }

    /// The hold was let go (the link is not clean). True when that was one too many: no more
    /// holds for this guest.
    fn let_go(&mut self, now: Instant) -> bool {
        let soon = self
            .since
            .take()
            .is_some_and(|t| now.saturating_duration_since(t) < KEEP_UP_WATCH);
        if soon && self.open() {
            self.failed += 1;
            return !self.open();
        }
        false
    }
}

/// The log says a guest fell behind at most this often (the counts carry the rest).
const BEHIND_NOTE_EVERY: Duration = Duration::from_secs(10);

/// What the driver is asked.
pub(crate) enum Cmd {
    /// A room is open: gather the outside addresses, keep the router mapping. Its kind says which
    /// session its peers' channels get.
    RoomOpen(String, Kind),
    /// A home-network join's own room (join_net/local_signal.rs): offers are taken in it, with no
    /// router mapping or STUN asked for.
    RoomOpenLocal(String, Kind),
    RoomClose(String),
    /// A guest's offer (signal `data.type == "offer"`); `signal` takes what goes back to them.
    Offer {
        room: String,
        gid: String,
        sdp: String,
        signal: mpsc::UnboundedSender<(String, serde_json::Value)>,
    },
    /// A guest's trickled candidate.
    Remote {
        room: String,
        gid: String,
        candidate: String,
    },
    /// The guest left the hub: a peer not connected yet goes (a connected one keeps playing).
    Left {
        room: String,
        gid: String,
    },
    /// After [`Cmd::Left`] of a guest a knock let in (13.1.10): unless its peer is connected,
    /// the seat its `token` holds is given back now (`join::release_unconnected`) instead of
    /// waiting out the resume window.
    ReleaseUnconnected {
        room: String,
        gid: String,
        token: String,
    },
    /// What the guest's offer said about its own network (netcheck's letter: `o`, `m` or `s`).
    PeerNet {
        room: String,
        gid: String,
        net: String,
    },
    /// The driver's sockets, for the connection check (netcheck.rs).
    Socks(tokio::sync::oneshot::Sender<Vec<(Arc<UdpSocket>, SocketAddr)>>),
    /// A guest session's message (its length as [`Flow`] counted it).
    Up(u64, Message, usize),
    /// The session's pictures (H.265 or not) go on the peer's video track, at this stream bitrate
    /// (kbit/s).
    Track(u64, bool, u32),
    /// One of the session's video messages for the track: `[0][codec header]` or `[1][AU]`.
    Video(u64, Bytes),
    /// The session's sound goes on the peer's audio track from now on.
    AudioOn(u64),
    /// One of the session's sound messages: `[3][header]` or `[4][u16 BE index][Opus packet]`.
    Audio(u64, Bytes),
    /// A Play Rooms voice bundle for the peer's `voice` channel (join_voice.rs).
    Voice(u64, Bytes),
    /// A guest session ended.
    Gone(u64),
    /// The router mapping, made or lost.
    Mapped(Option<(SocketAddr, SocketAddr, &'static str)>),
}

/// A room open on the router for as long as this lives. It closes when dropped, so a hosting task
/// that ends early (a panic, the runtime going away) does not leave its port open.
pub(crate) struct OpenRoom {
    cmd: mpsc::UnboundedSender<Cmd>,
    room: String,
}

impl OpenRoom {
    pub(crate) fn new(cmd: &mpsc::UnboundedSender<Cmd>, room: String, kind: Kind) -> Self {
        let _ = cmd.send(Cmd::RoomOpen(room.clone(), kind));
        Self {
            cmd: cmd.clone(),
            room,
        }
    }

    pub(crate) fn id(&self) -> &str {
        &self.room
    }
}

impl Drop for OpenRoom {
    fn drop(&mut self) {
        let _ = self
            .cmd
            .send(Cmd::RoomClose(std::mem::take(&mut self.room)));
    }
}

/// The engine's certificate and its fingerprint (one per engine run).
pub(crate) fn cert() -> Option<&'static (DtlsCert, String)> {
    static C: OnceLock<Option<(DtlsCert, String)>> = OnceLock::new();
    C.get_or_init(|| {
        let c = super::crypto::new_cert()?;
        let fp = super::crypto::fingerprint_of(&c.certificate);
        Some((c, fp))
    })
    .as_ref()
}

/// The running driver.
pub(crate) struct Net {
    pub(crate) cmd: mpsc::UnboundedSender<Cmd>,
}

/// Datagrams a socket keeps for its next try, at most: a quarter second of a 15 Mbit/s track.
/// Past it the oldest is dropped (a resend is asked for, or it was a resend).
const HELD_MAX: usize = 512;
/// A socket that had no room is tried again this soon, and what it holds is dropped after this
/// long (a picture's packet that late is no use, and a socket that stays shut must not be tried
/// for ever).
const HELD_RETRY: Duration = Duration::from_millis(1);
const HELD_FOR: Duration = Duration::from_millis(500);

/// "No buffer space" as this system numbers it: the interface's queue is full. Where a UDP
/// socket has no send buffer of its own to fill (macOS and the BSDs), this is what a burst too
/// many gets, not "would block".
const ENOBUFS: i32 = if cfg!(windows) {
    10055
} else if cfg!(any(target_os = "linux", target_os = "android")) {
    105
} else {
    55
};

/// The socket has no room for a datagram now (its buffer or the interface's queue is full, or
/// the runtime has not seen a new socket writable yet), as against a send that failed.
fn no_room(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::WouldBlock || e.raw_os_error() == Some(ENOBUFS)
}

/// What became of a datagram handed to a socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Sent {
    Out,
    /// No room: kept for the next try.
    Held,
    /// The send failed.
    Lost,
}

/// One datagram a socket had no room for: since when, whose, where to.
type HeldOne = (Instant, Arc<PeerInfo>, SocketAddr, Vec<u8>);

/// The datagrams a socket had no room for, in order: the players' (and every guest that is not
/// a Play Room viewer) and the viewers' apart. (They were dropped before, `try_send_to` with its
/// result ignored, and nothing counted them.) A player's datagram never waits behind a viewer's:
/// it is tried while only viewers' wait, the players' held go out first, and past [`HELD_MAX`] a
/// viewer's is dropped first.
#[derive(Default)]
struct Held {
    first: VecDeque<HeldOne>,
    viewers: VecDeque<HeldOne>,
}

impl Held {
    fn is_empty(&self) -> bool {
        self.first.is_empty() && self.viewers.is_empty()
    }

    fn len(&self) -> usize {
        self.first.len() + self.viewers.len()
    }

    /// A datagram of `who`'s for `to`, through `send` (the socket's non-blocking send): behind
    /// the ones of its kind still held, if any (a viewer's also behind any player's). One past
    /// [`HELD_MAX`] pushes the oldest viewer's out, else the oldest player's.
    fn send(
        &mut self,
        who: &Arc<PeerInfo>,
        to: SocketAddr,
        data: &[u8],
        now: Instant,
        send: impl FnOnce(&[u8], SocketAddr) -> std::io::Result<usize>,
    ) -> Sent {
        let viewer = who.viewer();
        let clear = if viewer {
            self.is_empty()
        } else {
            self.first.is_empty()
        };
        if clear {
            match send(data, to) {
                Ok(_) => return Sent::Out,
                Err(e) if no_room(&e) => {}
                Err(_) => {
                    who.with(|s| s.udp.lost += 1);
                    return Sent::Lost;
                }
            }
        }
        who.with(|s| s.udp.waited += 1);
        if self.len() >= HELD_MAX {
            let old = match self.viewers.pop_front() {
                Some(o) => Some(o),
                None => self.first.pop_front(),
            };
            if let Some((_, old, ..)) = old {
                old.with(|s| s.udp.lost += 1);
            }
        }
        let q = if viewer {
            &mut self.viewers
        } else {
            &mut self.first
        };
        q.push_back((now, who.clone(), to, data.to_vec()));
        Sent::Held
    }

    /// The held ones again, the players' first, each oldest first, until the socket has no room;
    /// one held past [`HELD_FOR`] is dropped untried. True: none is left.
    fn flush(
        &mut self,
        now: Instant,
        mut send: impl FnMut(&[u8], SocketAddr) -> std::io::Result<usize>,
    ) -> bool {
        for q in [&mut self.first, &mut self.viewers] {
            while let Some((since, who, to, data)) = q.front() {
                if now.saturating_duration_since(*since) > HELD_FOR {
                    who.with(|s| s.udp.lost += 1);
                } else {
                    match send(data, *to) {
                        Ok(_) => {}
                        Err(e) if no_room(&e) => return false,
                        Err(_) => who.with(|s| s.udp.lost += 1),
                    }
                }
                q.pop_front();
            }
        }
        true
    }
}

/// One of the driver's sockets: its address, and what it could not take yet.
struct Sock {
    s: Arc<UdpSocket>,
    addr: SocketAddr,
    held: Held,
    /// This computer no longer has its address (another Wi-Fi, a new lease): offered to nobody
    /// until it is back.
    gone: bool,
    reader: tokio::task::JoinHandle<()>,
}

/// A datagram and the socket (by its place in [`Driver::socks`]) it came in on.
type Packet = (usize, SocketAddr, Vec<u8>);

/// Hands what arrives on socket `i` to the driver.
fn read_from(i: usize, s: Arc<UdpSocket>, tx: mpsc::Sender<Packet>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut buf = vec![0u8; 2048];
        loop {
            match s.recv_from(&mut buf).await {
                Ok((n, from)) => {
                    if tx.send((i, from, buf[..n].to_vec())).await.is_err() {
                        return;
                    }
                }
                // An ICMP "port unreachable" from an earlier send shows up here on some
                // systems (Windows): not the socket's end.
                Err(_) => {
                    if tx.is_closed() {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }
        }
    })
}

/// How often this computer's addresses are looked at while a room is open.
const ADDRS_EVERY: Duration = Duration::from_secs(10);
/// Sockets kept at most: temporary IPv6 addresses change every day.
const SOCKS_MAX: usize = 64;

/// The router mapping now: outside address and how it was made.
pub(crate) static NET_MAPPED: Mutex<Option<(SocketAddr, &'static str)>> = Mutex::new(None);

/// The UDP port internet friends connect to (0 before the driver starts).
pub(crate) static NET_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

/// The router has answered (or not) since the mapping was last asked for: until then the host's
/// page says nothing about it.
pub(crate) static NET_ASKED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// The port in the settings was taken by another program when the driver started: it runs on
/// another one until the engine starts again.
static NET_PORT_TAKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The last start of the driver found no address: this computer has no network.
static NO_NETWORK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn no_network() -> bool {
    NO_NETWORK.load(std::sync::atomic::Ordering::Relaxed)
}

pub(crate) fn port_taken() -> bool {
    NET_PORT_TAKEN.load(Ordering::Relaxed)
}

/// What the router said about letting IPv6 in on the engine's port (PCP), while a room is open:
/// 0 not asked (or no public IPv6 address), 1 it does, 2 it does not.
static NET_PINHOLE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

pub(crate) fn pinhole() -> Option<bool> {
    match NET_PINHOLE.load(Ordering::Relaxed) {
        1 => Some(true),
        2 => Some(false),
        _ => None,
    }
}

/// Internet rooms open on the driver now.
static INTERNET_ROOMS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub(crate) fn internet_room_open() -> bool {
    INTERNET_ROOMS.load(Ordering::Relaxed) > 0
}

/// The driver's sockets, when it runs (it is never started for this): the connection check asks
/// from the engine's real port then.
pub(crate) async fn driver_socks() -> Option<Vec<(Arc<UdpSocket>, SocketAddr)>> {
    let net = NET
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .filter(|n| !n.cmd.is_closed())?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    net.cmd.send(Cmd::Socks(tx)).ok()?;
    tokio::time::timeout(Duration::from_secs(1), rx)
        .await
        .ok()?
        .ok()
        .filter(|s| !s.is_empty())
}

/// What the host's page says about the router (#822): "off" (asking is off in the settings),
/// "asking", "open" (a port is open to the internet), "shared" (a port is open, but on an address
/// that is not the internet's: another router or the provider's shared address sits in front),
/// "none" (the router did not open one: UPnP off or absent).
pub(crate) fn router_state(upnp: bool) -> &'static str {
    let mapped = *NET_MAPPED.lock().unwrap_or_else(|e| e.into_inner());
    router_word(
        upnp,
        NET_ASKED.load(std::sync::atomic::Ordering::Relaxed),
        mapped.map(|(a, _)| a.ip()),
    )
}

pub(crate) fn router_word(upnp: bool, asked: bool, outside: Option<IpAddr>) -> &'static str {
    match outside {
        Some(ip) if outside_shared(ip) => "shared",
        Some(_) => "open",
        None if !upnp => "off",
        None if !asked => "asking",
        None => "none",
    }
}

/// An outside address the internet can't reach: private, the providers' shared range
/// (100.64.0.0/10, CGNAT), loopback, link-local or none.
pub(crate) fn outside_shared(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            v.is_private()
                || v.is_loopback()
                || v.is_link_local()
                || v.is_unspecified()
                || (o[0] == 100 && (o[1] & 0xc0) == 64)
        }
        IpAddr::V6(v) => {
            v.is_loopback() || v.is_unspecified() || (v.segments()[0] & 0xe000) != 0x2000
        }
    }
}

static NET: Mutex<Option<Arc<Net>>> = Mutex::new(None);

/// Every port a driver started on in this process (the tests'): a test telling the driver's
/// router mappings from others' checks against all of them.
#[cfg(test)]
pub(crate) static TEST_DRIVER_PORTS: Mutex<Vec<u16>> = Mutex::new(Vec::new());

/// The tests' driver runs in a runtime of its own that outlives every test, as the engine's one
/// runtime outlives every room. In the runtime of the test that started it, it ended with that
/// test: another test's room kept sending guests' offers to the ended driver, and nobody answered
/// (the flaky `the_bridge_maps_its_own_port…`, #1220).
#[cfg(test)]
fn test_driver_runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("test-rtc-driver")
            .build()
            .expect("the tests' driver runtime")
    })
}

/// The tests' state dumps: is a driver running now (its task not ended)?
#[cfg(test)]
pub(crate) fn test_driver_alive() -> bool {
    NET.lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|n| !n.cmd.is_closed())
}

/// The driver, started on first use (in a Tokio runtime). None when no socket could be opened.
/// A driver whose task ended (its runtime shut down: each test has its own) is started again.
pub(crate) async fn net() -> Option<Arc<Net>> {
    let alive = |n: &Option<Arc<Net>>| n.clone().filter(|n| !n.cmd.is_closed());
    if let Some(n) = alive(&NET.lock().unwrap_or_else(|e| e.into_inner())) {
        return Some(n);
    }
    #[cfg(not(test))]
    let n = start().await?;
    #[cfg(test)]
    let n = test_driver_runtime().spawn(start()).await.ok()??;
    let mut g = NET.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(other) = alive(&g) {
        return Some(other); // another start won; this one's sockets close with its task
    }
    *g = Some(n.clone());
    Some(n)
}

/// The tests' engine for the guest page's Playwright test (a browser does not pair with a loopback
/// candidate): the real interfaces, as a running engine has them.
#[cfg(test)]
pub(crate) static TEST_REAL_IPS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// The addresses the sockets go on: every IPv4 interface but loopback and link-local, and the
/// public IPv6 ones ([`pick_v6`]); the tests: loopback, both families. The home network's first
/// ([`reach_rank`]).
///
/// IPv6 is how a computer behind the provider's shared IPv4 (CGNAT, where no port can be
/// forwarded) is still reached directly: a public IPv6 address has no NAT in front of it, only the
/// router's firewall, which lets the guest in because both ends send to each other at once (ICE).
pub(crate) fn local_ips() -> Vec<IpAddr> {
    #[cfg(test)]
    if !TEST_REAL_IPS.load(Ordering::Relaxed) {
        return vec![
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ];
    }
    let all = if_addrs::get_if_addrs().unwrap_or_default();
    let mut v: Vec<IpAddr> = all
        .iter()
        .filter_map(|i| match &i.addr {
            if_addrs::IfAddr::V4(a) if !a.ip.is_loopback() && !a.ip.is_link_local() => {
                Some(IpAddr::V4(a.ip))
            }
            _ => None,
        })
        .collect();
    v.extend(
        pick_v6(all.iter().filter_map(|i| match &i.addr {
            if_addrs::IfAddr::V6(a) => Some((i.name.as_str(), a.ip)),
            _ => None,
        }))
        .into_iter()
        .map(IpAddr::V6),
    );
    order_ips(&mut v, default_v4());
    v
}

/// The IPv4 address this computer sends from to reach the internet (the default route's), when
/// it has one. A UDP connect sends nothing; it only picks the route.
fn default_v4() -> Option<IpAddr> {
    let s = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    s.connect((Ipv4Addr::new(1, 1, 1, 1), 53)).ok()?;
    let ip = s.local_addr().ok()?.ip();
    (!ip.is_unspecified()).then_some(ip)
}

/// Best first ([`reach_rank`]), and within the home network the default route's address before
/// the others: a computer with a virtual adapter (WSL, Hyper-V, Docker, a VM) has more private
/// addresses, and one that sorts before the real network card (172.x before 192.168.x) sent the
/// connection check's STUN and router requests where nothing answers (#1146).
pub(crate) fn order_ips(v: &mut Vec<IpAddr>, default_v4: Option<IpAddr>) {
    v.sort_by_key(|ip| (reach_rank(*ip), ip.is_ipv6(), Some(*ip) != default_v4, *ip));
    v.dedup();
}

/// The most IPv6 addresses taken from one interface (a computer keeps several temporary ones while
/// old ones expire), and in all.
const V6_PER_IFACE: usize = 2;
const V6_MAX: usize = 4;

/// The IPv6 addresses a guest on the internet can reach: global unicast (2000::/3) only, not the
/// tailnet's (its IPv4 address is there already), and on an interface that also has a temporary
/// (random) address, not the one made from the network card's MAC (EUI-64, `…ff:fe…`), which
/// would follow the computer from network to network.
pub(crate) fn pick_v6<'a>(addrs: impl IntoIterator<Item = (&'a str, Ipv6Addr)>) -> Vec<Ipv6Addr> {
    let mut by_iface: Vec<(&str, Vec<Ipv6Addr>)> = Vec::new();
    for (name, ip) in addrs {
        if (ip.segments()[0] & 0xe000) != 0x2000 || reach_rank(IpAddr::V6(ip)) != 2 {
            continue;
        }
        match by_iface.iter_mut().find(|(n, _)| *n == name) {
            Some((_, v)) => v.push(ip),
            None => by_iface.push((name, vec![ip])),
        }
    }
    let mut out = Vec::new();
    for (_, mut v) in by_iface {
        if v.iter().any(|ip| !is_eui64(*ip)) {
            v.retain(|ip| !is_eui64(*ip));
        }
        v.sort();
        v.dedup();
        out.extend(v.into_iter().take(V6_PER_IFACE));
    }
    out.truncate(V6_MAX);
    out
}

/// An address made from a MAC (modified EUI-64: `ff:fe` in the middle of the interface id).
fn is_eui64(ip: Ipv6Addr) -> bool {
    let o = ip.octets();
    o[11] == 0xff && o[12] == 0xfe
}

/// Which network an address is on, best first for a guest: 0 the home network (RFC 1918,
/// link-local, IPv6 ULA and link-local; loopback too), 1 Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48), 2
/// anything else (a public address).
///
/// ICE ranks this engine's host candidates by the order they are added (str0m gives each its local
/// preference from a counter: is::default_local_preference), so the sockets are kept in this order
/// and their candidates added in it ([`add_host_candidates`]): a guest on the same Wi-Fi as a
/// computer that also runs Tailscale pairs with the home network's address, not the tailnet's
/// (sorted by address, 100.x came before 192.168.x).
pub(crate) fn reach_rank(ip: IpAddr) -> u8 {
    match ip {
        IpAddr::V4(a) => {
            let o = a.octets();
            if a.is_private() || a.is_link_local() || a.is_loopback() {
                0
            } else if o[0] == 100 && (64..128).contains(&o[1]) {
                1
            } else {
                2
            }
        }
        IpAddr::V6(a) => {
            let s = a.segments();
            if s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0 {
                1
            } else if (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 || a.is_loopback() {
                0
            } else {
                2
            }
        }
    }
}

/// The way a connection goes, from its selected candidate pair (this engine's socket, the guest's
/// address as packets come from it): `"tailscale"` when either end is on the tailnet, `"lan"` when
/// the guest's address is on the home network, else `"internet"` (straight through both routers).
/// A public IPv6 address in this engine's own /64 is a guest on the same home network too.
pub(crate) fn path_of(local: SocketAddr, remote: SocketAddr) -> &'static str {
    match (reach_rank(local.ip()), reach_rank(remote.ip())) {
        (1, _) | (_, 1) => "tailscale",
        (_, 0) => "lan",
        _ if same_v6_net(local.ip(), remote.ip()) => "lan",
        _ => "internet",
    }
}

/// Both IPv6 and in one /64 (one home network: providers hand out a /64 or more per home).
pub(crate) fn same_v6_net(a: IpAddr, b: IpAddr) -> bool {
    match (a, b) {
        (IpAddr::V6(a), IpAddr::V6(b)) => a.segments()[..4] == b.segments()[..4],
        _ => false,
    }
}

/// This engine's host candidates on `rtc`, the home network's first (their ICE priority follows
/// the order: [`reach_rank`]).
pub(crate) fn add_host_candidates(rtc: &mut Rtc, addrs: impl IntoIterator<Item = SocketAddr>) {
    let mut v: Vec<SocketAddr> = addrs.into_iter().collect();
    v.sort_by_key(|a| reach_rank(a.ip()));
    for a in v {
        if let Ok(c) = Candidate::host(a, "udp") {
            rtc.add_local_candidate(c);
        }
    }
}

async fn start() -> Option<Arc<Net>> {
    let mut socks: Vec<Arc<UdpSocket>> = Vec::new();
    // The host's port (Settings::port), else the one picked now, kept for the next runs (#822).
    let wanted = if cfg!(test) {
        0
    } else {
        crate::join::settings().port
    };
    let mut port = wanted;
    for ip in local_ips() {
        // One port number for every address when it is free (one mapping fits them all).
        let s = match UdpSocket::bind((ip, port)).await {
            Ok(s) => s,
            Err(_) => match UdpSocket::bind((ip, 0)).await {
                Ok(s) => s,
                Err(_) => continue,
            },
        };
        if port == 0 {
            port = s.local_addr().map(|a| a.port()).unwrap_or(0);
        }
        socks.push(Arc::new(s));
    }
    if wanted != 0
        && !socks
            .iter()
            .any(|s| s.local_addr().is_ok_and(|a| a.port() == wanted))
    {
        let port = socks
            .first()
            .and_then(|s| s.local_addr().ok())
            .map_or(0, |a| a.port());
        crate::log_at!(
            Warn,
            "together",
            "join: UDP port {wanted} for internet guests is taken by another program; using {port} this run"
        );
        NET_PORT_TAKEN.store(true, Ordering::Relaxed);
    }
    let first = socks
        .first()
        .and_then(|s| s.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(0);
    NET_PORT.store(first, std::sync::atomic::Ordering::Relaxed);
    #[cfg(test)]
    TEST_DRIVER_PORTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .extend(
            socks
                .iter()
                .filter_map(|s| s.local_addr().ok())
                .map(|a| a.port()),
        );
    if wanted == 0 {
        crate::join::keep_picked_port(first);
    }
    // Said once, not at every look for a network.
    let was_none = NO_NETWORK.swap(socks.is_empty(), Ordering::Relaxed);
    if socks.is_empty() {
        if !was_none {
            crate::log_at!(
                Info,
                "together",
                "join: no address for internet guests (no network)"
            );
        }
        return None;
    }
    let local: Vec<SocketAddr> = socks.iter().filter_map(|s| s.local_addr().ok()).collect();
    // Info, not Debug: whether this computer has IPv6 is the first question when a friend behind
    // a shared IPv4 (CGNAT) cannot connect.
    crate::log_at!(
        Info,
        "together",
        "join: internet guests' UDP port {port} on {} address(es), {} of them IPv6",
        local.len(),
        local
            .iter()
            .filter(|a| a.is_ipv6() && !a.ip().is_loopback())
            .count()
    );
    let (cmd, cmd_rx) = mpsc::unbounded_channel();
    let (pkt_tx, pkt_rx) = mpsc::channel(1024);
    let net = Arc::new(Net { cmd: cmd.clone() });
    let d = Driver {
        socks: socks
            .into_iter()
            .zip(local.iter().copied())
            .enumerate()
            .map(|(i, (s, addr))| Sock {
                reader: read_from(i, s.clone(), pkt_tx.clone()),
                s,
                addr,
                held: Held::default(),
                gone: false,
            })
            .collect(),
        ips: local.iter().map(|a| a.ip()).collect(),
        looked: Instant::now(),
        pkt_tx,
        extra: Vec::new(),
        peers: Vec::new(),
        rooms: HashMap::new(),
        local_rooms: std::collections::HashSet::new(),
        stun_pending: StunPending::default(),
        stun_ask: None,
        stun_kept: HashMap::new(),
        cmd: cmd.clone(),
        nat_want: None,
        nat_task: None,
    };
    tokio::spawn(d.run(cmd_rx, pkt_rx));
    Some(net)
}

struct Peer {
    id: u64,
    /// Its room's kind: the channel label it may open and the session that gets it.
    kind: Kind,
    info: Arc<PeerInfo>,
    rtc: Rtc,
    /// The offer's data section, for trickled candidates.
    mid: String,
    signal: mpsc::UnboundedSender<(String, serde_json::Value)>,
    cid: Option<ChannelId>,
    /// Play Rooms voice's own channel (the page's `voice`, unordered and without resends).
    vcid: Option<ChannelId>,
    to_session: Option<mpsc::Sender<Message>>,
    flow: Arc<Flow>,
    /// Data-channel messages (binary pieces already framed) not yet taken by the channel.
    out: VecDeque<(bool, Vec<u8>)>,
    out_bytes: usize,
    reasm: Reassembler,
    started: Instant,
    disconnected_at: Option<Instant>,
    closing_at: Option<Instant>,
    /// Where its packets last came from (the guest's address, for the connect limit).
    last_src: Option<SocketAddr>,
    /// The kinds of candidates the guest gave (counts only), and its own word for its network
    /// when its offer carried one: what a connection that could not be made is explained with.
    remote: netcheck::Kinds,
    guest_tier: netcheck::Tier,
    /// The video track may be used (a Play Together room, the host's setting on).
    track_ok: bool,
    /// The video track, when the offer had one the engine can send on.
    video: Option<Video>,
    /// The audio track, when the offer had one with Opus.
    audio: Option<Audio>,
}

static NEXT_PEER: AtomicU64 = AtomicU64::new(1);

struct Driver {
    socks: Vec<Sock>,
    /// This computer's addresses when last looked at, best first, and when that was.
    ips: Vec<IpAddr>,
    looked: Instant,
    pkt_tx: mpsc::Sender<Packet>,
    /// Outside candidates (STUN's, the router's), added to every new peer.
    extra: Vec<Candidate>,
    peers: Vec<Peer>,
    rooms: HashMap<String, Kind>,
    /// The rooms in `rooms` that are home-network joins' own ([`Cmd::RoomOpenLocal`]): they want
    /// no router mapping.
    local_rooms: std::collections::HashSet<String>,
    /// STUN requests in flight: transaction id → socket index (filled by [`keep_stun`]).
    stun_pending: StunPending,
    /// The STUN task, while an internet room is open (a change asks the servers again now).
    stun_ask: Option<tokio::sync::watch::Sender<u64>>,
    /// The outside addresses STUN gave each socket, newest last (at most [`STUN_KEPT`]).
    stun_kept: HashMap<SocketAddr, VecDeque<SocketAddr>>,
    cmd: mpsc::UnboundedSender<Cmd>,
    /// The task keeping the router mapping, while one is wanted.
    nat_want: Option<tokio::sync::watch::Sender<bool>>,
    /// That task: the next one starts when it has taken its own mapping off the router.
    nat_task: Option<tokio::task::JoinHandle<()>>,
}

fn ice_name(s: IceConnectionState) -> &'static str {
    match s {
        IceConnectionState::New => "new",
        IceConnectionState::Checking => "checking",
        IceConnectionState::Connected => "connected",
        IceConnectionState::Completed => "completed",
        IceConnectionState::Disconnected => "disconnected",
    }
}

/// The `a=mid:` of an offer's first section (the data channel's, in a data-only offer).
fn first_mid(sdp: &str) -> String {
    sdp.lines()
        .find_map(|l| l.trim().strip_prefix("a=mid:"))
        .unwrap_or("0")
        .to_string()
}

fn candidate_json(c: &Candidate, mid: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "candidate",
        "candidate": c.to_sdp_string(),
        "sdpMid": mid,
        "sdpMLineIndex": 0,
    })
}

impl Driver {
    async fn run(
        mut self,
        mut cmd_rx: mpsc::UnboundedReceiver<Cmd>,
        mut pkt_rx: mpsc::Receiver<Packet>,
    ) {
        // Turns in a row without a wait.
        let mut busy = 0u32;
        loop {
            let now = Instant::now();
            let mut next = now + Duration::from_millis(250);
            // What a socket had no room for goes first, ahead of anything new.
            for s in &mut self.socks {
                let sock = &s.s;
                s.held.flush(now, |d, to| sock.try_send_to(d, to));
            }
            // Players first: a viewer's turn never stands between a player's picture and the
            // socket (Play Rooms; every other guest counts as a player here).
            for viewers in [false, true] {
                for p in self.peers.iter_mut().filter(|p| p.info.viewer() == viewers) {
                    next = next.min(poll(p, &mut self.socks, &self.cmd, now));
                }
            }
            if self.socks.iter().any(|s| !s.held.is_empty()) {
                next = next.min(now + HELD_RETRY);
            }
            self.housekeep(now);
            if !self.rooms.is_empty() && now.duration_since(self.looked) >= ADDRS_EVERY {
                self.on_addrs(local_ips());
            }
            if next <= Instant::now() {
                // A peer has more for its socket now (its share of this turn is out): what came
                // meanwhile is taken without a wait. The runtime's timer is no way to wait for
                // "now": it wakes at the next millisecond, a packet at a time (see `drive`).
                busy += 1;
                if busy.is_multiple_of(YIELD_EVERY) {
                    tokio::task::yield_now().await;
                }
                for _ in 0..TURN_TAKES {
                    match pkt_rx.try_recv() {
                        Ok((i, from, data)) => self.on_packet(i, from, &data),
                        Err(mpsc::error::TryRecvError::Empty) => break,
                        Err(mpsc::error::TryRecvError::Disconnected) => return,
                    }
                }
                for _ in 0..TURN_TAKES {
                    match cmd_rx.try_recv() {
                        Ok(c) => self.on_cmd(c).await,
                        Err(mpsc::error::TryRecvError::Empty) => break,
                        Err(mpsc::error::TryRecvError::Disconnected) => return,
                    }
                }
            } else {
                busy = 0;
                tokio::select! {
                    pkt = pkt_rx.recv() => match pkt {
                        Some((i, from, data)) => self.on_packet(i, from, &data),
                        None => return,
                    },
                    cmd = cmd_rx.recv() => match cmd {
                        Some(c) => {
                            self.on_cmd(c).await;
                            // The rest of what came with it (one picture is a message for each
                            // guest's session): all of them are in str0m before any peer is
                            // driven, so the players' go out first.
                            for _ in 0..TURN_TAKES {
                                match cmd_rx.try_recv() {
                                    Ok(c) => self.on_cmd(c).await,
                                    Err(_) => break,
                                }
                            }
                        }
                        None => return,
                    },
                    _ = tokio::time::sleep_until(next.into()) => {}
                }
            }
            let now = Instant::now();
            for p in &mut self.peers {
                if p.rtc.is_alive() {
                    if let Err(e) = p.rtc.handle_input(Input::Timeout(now)) {
                        fail(p, "error", &format!("{e}"));
                    }
                }
            }
        }
    }

    fn on_packet(&mut self, i: usize, from: SocketAddr, data: &[u8]) {
        if let Some(tx) = stun::response_tx(data) {
            let ours = self
                .stun_pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&tx)
                .is_some();
            if ours {
                self.on_stun(i, data);
                return;
            }
        }
        let Some(dest) = self.socks.get(i).map(|s| s.addr) else {
            return;
        };
        // An answer the connection check waits for (it asks from these sockets while it runs).
        if netcheck::take(dest, from, data) {
            return;
        }
        let Ok(contents) = data.try_into() else {
            return;
        };
        let input = Input::Receive(
            Instant::now(),
            Receive {
                proto: Protocol::Udp,
                source: from,
                destination: dest,
                contents,
            },
        );
        if let Some(p) = self
            .peers
            .iter_mut()
            .find(|p| p.rtc.is_alive() && p.rtc.accepts(&input))
        {
            p.last_src = Some(from);
            if let Err(e) = p.rtc.handle_input(input) {
                fail(p, "error", &format!("{e}"));
            }
        }
    }

    fn on_stun(&mut self, i: usize, data: &[u8]) {
        let (Some(addr), Some(base)) = (stun::mapped(data), self.socks.get(i).map(|s| s.addr))
        else {
            return;
        };
        if addr == base || addr.is_ipv4() != base.is_ipv4() {
            return; // no NAT in between: the host candidate says it already
        }
        // The servers are asked again while a room is open (keep_stun): a router that moved the
        // mapping gives a new address, trickled like any; past STUN_KEPT for this socket the
        // oldest is no longer given to new peers (unless the router mapping is that address).
        let kept = self.stun_kept.entry(base).or_default();
        if kept.contains(&addr) {
            return;
        }
        kept.push_back(addr);
        if kept.len() > STUN_KEPT {
            if let Some(old) = kept.pop_front() {
                let mapped = NET_MAPPED
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .map(|(a, _)| a);
                if mapped != Some(old) {
                    self.extra.retain(|c| c.addr() != old);
                }
                // Its forwarded-port guess goes with the last address at that outside IP.
                let guess = SocketAddr::new(old.ip(), base.port());
                if !kept.iter().any(|k| k.ip() == old.ip()) && mapped != Some(guess) {
                    self.extra.retain(|c| c.addr() != guess);
                }
            }
        }
        self.add_extra(Candidate::server_reflexive(addr, base, "udp").ok(), "stun");
        // A port forwarded by hand: the router sends its outside port of the same number to this
        // socket, whatever port it gave this request (a strict router gives each destination
        // another). One more address to try; where nothing is forwarded it simply never answers.
        if addr.is_ipv4() && addr.port() != base.port() {
            let guess = SocketAddr::new(addr.ip(), base.port());
            self.add_extra(
                Candidate::server_reflexive(guess, base, "udp").ok(),
                "a forwarded port",
            );
        }
    }

    /// The kinds of candidates this engine gives a guest now (counts only).
    fn local_kinds(&self) -> netcheck::Kinds {
        let mut k = netcheck::Kinds::default();
        for a in self.addrs() {
            if let Ok(c) = Candidate::host(a, "udp") {
                k.note(&c, false);
            }
        }
        let mapped = NET_MAPPED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .map(|(a, _)| a);
        for c in &self.extra {
            k.note(c, Some(c.addr()) == mapped);
        }
        k
    }

    /// A new outside candidate: for new peers, and trickled to the ones there are.
    fn add_extra(&mut self, c: Option<Candidate>, how: &str) {
        let Some(c) = c else { return };
        if self.extra.iter().any(|e| e.addr() == c.addr()) {
            return;
        }
        crate::log_at!(
            Debug,
            "together",
            "join: internet candidate from {how}: port {}",
            c.addr().port()
        );
        for p in &mut self.peers {
            // Not to a peer whose channel is open: its page has left the hub (the signal would
            // only meet `no_peer`), and the connection is up on the pair it has.
            if p.closing_at.is_none()
                && p.cid.is_none()
                && p.rtc.add_local_candidate(c.clone()).is_some()
            {
                let _ = p
                    .signal
                    .send((p.info.gid.clone(), candidate_json(&c, &p.mid)));
            }
        }
        self.extra.push(c);
    }

    /// The sockets on addresses this computer has now, the best address first.
    fn here(&self) -> impl Iterator<Item = (Arc<UdpSocket>, SocketAddr)> + '_ {
        self.ips.iter().filter_map(|ip| {
            self.socks
                .iter()
                .find(|s| !s.gone && s.addr.ip() == *ip)
                .map(|s| (s.s.clone(), s.addr))
        })
    }

    fn addrs(&self) -> impl Iterator<Item = SocketAddr> + '_ {
        self.here().map(|(_, a)| a)
    }

    /// Follows this computer onto another network. The sockets were made once, on the addresses
    /// it had then: after a change of Wi-Fi or a new address from the router, nobody could join
    /// over the internet until the engine started again.
    fn on_addrs(&mut self, ips: Vec<IpAddr>) {
        self.looked = Instant::now();
        if ips == self.ips {
            return;
        }
        let mut changed = false;
        for s in &mut self.socks {
            let gone = !ips.contains(&s.addr.ip());
            changed |= gone != s.gone;
            s.gone = gone;
        }
        let port = self.socks.first().map_or(0, |s| s.addr.port());
        for ip in &ips {
            if self.socks.iter().any(|s| s.addr.ip() == *ip) {
                continue;
            }
            changed |= self.add_sock(*ip, port);
        }
        self.ips = ips;
        if !changed {
            return;
        }
        crate::log_at!(
            Info,
            "together",
            "join: this computer's network changed; internet guests are now taken on {} address(es)",
            self.addrs().count()
        );
        // What the old network's router and STUN said is not true here: both are asked again.
        self.extra.clear();
        self.stun_kept.clear();
        if self.rooms.len() > self.local_rooms.len() {
            self.want_mapping(false);
            self.want_stun(false);
            self.want_mapping(true);
            self.want_stun(true);
        }
    }

    /// A socket on `ip`, on the same port as the others when it is free there.
    fn add_sock(&mut self, ip: IpAddr, port: u16) -> bool {
        // In the place of one whose address is gone, once nobody can still be using it.
        let free = self
            .peers
            .is_empty()
            .then(|| self.socks.iter().position(|s| s.gone))
            .flatten();
        if free.is_none() && self.socks.len() >= SOCKS_MAX {
            return false;
        }
        let made = std::net::UdpSocket::bind((ip, port))
            .or_else(|_| std::net::UdpSocket::bind((ip, 0)))
            .and_then(|s| {
                s.set_nonblocking(true)?;
                UdpSocket::from_std(s)
            })
            .and_then(|s| Ok((s.local_addr()?, Arc::new(s))));
        let Ok((addr, s)) = made else { return false };
        let i = free.unwrap_or(self.socks.len());
        let sock = Sock {
            reader: read_from(i, s.clone(), self.pkt_tx.clone()),
            s,
            addr,
            held: Held::default(),
            gone: false,
        };
        match self.socks.get_mut(i) {
            Some(old) => {
                old.reader.abort();
                *old = sock;
            }
            None => self.socks.push(sock),
        }
        true
    }

    /// Asks the STUN servers while an internet room is open ([`keep_stun`], its own task), now
    /// when `want` (a room just opened); stops when not.
    fn want_stun(&mut self, want: bool) {
        match (&self.stun_ask, want) {
            (Some(tx), true) => tx.send_modify(|n| *n += 1),
            (Some(_), false) => self.stun_ask = None, // its task ends with the sender
            (None, true) => {
                let (tx, rx) = tokio::sync::watch::channel(0u64);
                let socks = self.here().collect();
                tokio::spawn(keep_stun(socks, self.stun_pending.clone(), rx));
                self.stun_ask = Some(tx);
            }
            (None, false) => {}
        }
    }

    fn want_mapping(&mut self, want: bool) {
        let want = want && crate::join::settings().upnp;
        match (&self.nat_want, want) {
            (Some(tx), false) => {
                let _ = tx.send(false);
                self.nat_want = None;
            }
            (None, true) => {
                // The address the router sees: the first IPv4 socket's (the one toward the LAN).
                // UPnP and NAT-PMP map IPv4 ports only. IPv6 has no port to map, but the router's
                // firewall is asked to let the engine's port in where it speaks PCP (nat.rs).
                let v4 = self.addrs().find(|a| a.is_ipv4());
                let v6: Vec<SocketAddr> = self
                    .addrs()
                    .filter(|a| a.is_ipv6() && !outside_shared(a.ip()))
                    .collect();
                if v4.is_none() && v6.is_empty() {
                    return;
                }
                let (tx, rx) = tokio::sync::watch::channel(true);
                self.nat_want = Some(tx);
                NET_ASKED.store(false, std::sync::atomic::Ordering::Relaxed);
                let (before, cmd) = (self.nat_task.take(), self.cmd.clone());
                self.nat_task = Some(tokio::spawn(async move {
                    // It ends by taking its port off the router, which is the same port.
                    if let Some(t) = before {
                        let _ = t.await;
                    }
                    keep_mapping(v4, v6, rx, cmd).await;
                }));
            }
            _ => {}
        }
    }

    async fn on_cmd(&mut self, c: Cmd) {
        match c {
            Cmd::RoomOpen(r, kind) => {
                self.on_addrs(local_ips());
                self.rooms.insert(r, kind);
                self.want_mapping(true);
                self.want_stun(true);
                INTERNET_ROOMS.store(self.rooms.len() - self.local_rooms.len(), Ordering::Relaxed);
                // The connection check runs by itself once the router has had its time.
                netcheck::kick();
            }
            Cmd::RoomOpenLocal(r, kind) => {
                self.on_addrs(local_ips());
                self.rooms.insert(r.clone(), kind);
                self.local_rooms.insert(r);
            }
            Cmd::RoomClose(r) => {
                self.rooms.remove(&r);
                self.local_rooms.remove(&r);
                INTERNET_ROOMS.store(self.rooms.len() - self.local_rooms.len(), Ordering::Relaxed);
                if self.rooms.len() == self.local_rooms.len() {
                    self.want_mapping(false);
                    self.want_stun(false);
                }
            }
            Cmd::Socks(tx) => {
                let _ = tx.send(self.here().collect());
            }
            Cmd::PeerNet { room, gid, net } => {
                if let Some(p) = self
                    .peers
                    .iter_mut()
                    .find(|p| p.info.room == room && p.info.gid == gid && p.closing_at.is_none())
                {
                    p.guest_tier = netcheck::Tier::from_letter(&net);
                }
            }
            Cmd::Offer {
                room,
                gid,
                sdp,
                signal,
            } => self.on_offer(room, gid, sdp, signal),
            Cmd::Remote {
                room,
                gid,
                candidate,
            } => {
                let c = candidate.trim();
                let c = c.strip_prefix("a=").unwrap_or(c);
                if let Some(p) = self
                    .peers
                    .iter_mut()
                    .find(|p| p.info.room == room && p.info.gid == gid && p.closing_at.is_none())
                {
                    p.remote.note_line(c);
                }
                if c.is_empty() || c.contains(".local ") {
                    return;
                }
                if let (Some(p), Ok(cand)) = (
                    self.peers.iter_mut().find(|p| {
                        p.info.room == room && p.info.gid == gid && p.closing_at.is_none()
                    }),
                    Candidate::from_sdp_string(c),
                ) {
                    // Both families: a guest's public IPv6 address is how two homes behind
                    // their providers' shared IPv4 (CGNAT) still meet directly.
                    p.rtc.add_remote_candidate(cand);
                }
            }
            Cmd::ReleaseUnconnected { room, gid, token } => {
                let connected = self
                    .peers
                    .iter()
                    .any(|p| p.info.room == room && p.info.gid == gid && p.rtc.is_connected());
                if !connected {
                    crate::join::release_unconnected(&token);
                }
            }
            Cmd::Left { room, gid } => {
                let local = self.local_kinds();
                let now = Instant::now();
                for p in self
                    .peers
                    .iter_mut()
                    .filter(|p| p.info.room == room && p.info.gid == gid && !p.rtc.is_connected())
                {
                    // A guest that gave up after trying for a while could not get through (its
                    // page waits 15 s): the reason is kept for the host's panel and a bug report.
                    if p.closing_at.is_none() && now.duration_since(p.started) > GAVE_UP_AFTER {
                        no_connection(p, local);
                    }
                    fail(p, "left", "the guest left before connecting");
                }
            }
            Cmd::Up(id, m, len) => {
                if let Some(p) = self.peers.iter_mut().find(|p| p.id == id) {
                    p.flow.unwritten.fetch_sub(len, Ordering::Relaxed);
                    queue(p, m);
                    flush(p);
                }
            }
            Cmd::Track(id, hevc, kbps) => {
                if let Some(p) = self.peers.iter_mut().find(|p| p.id == id) {
                    track_on(p, hevc, kbps);
                }
            }
            Cmd::Video(id, b) => {
                if let Some(p) = self.peers.iter_mut().find(|p| p.id == id) {
                    p.flow.media.fetch_sub(b.len(), Ordering::Relaxed);
                    if past_video_gap(p, &b) {
                        to_track(p, &b, Instant::now());
                    }
                }
            }
            Cmd::AudioOn(id) => {
                if let Some(a) = self
                    .peers
                    .iter_mut()
                    .find(|p| p.id == id)
                    .and_then(|p| p.audio.as_mut())
                {
                    a.on = true;
                }
            }
            Cmd::Audio(id, b) => {
                if let Some(p) = self.peers.iter_mut().find(|p| p.id == id) {
                    p.flow.media.fetch_sub(b.len(), Ordering::Relaxed);
                    to_audio(p, &b, Instant::now());
                }
            }
            Cmd::Voice(id, b) => {
                if let Some(p) = self.peers.iter_mut().find(|p| p.id == id) {
                    p.flow.media.fetch_sub(b.len(), Ordering::Relaxed);
                    to_voice(p, &b);
                }
            }
            Cmd::Gone(id) => {
                if let Some(p) = self.peers.iter_mut().find(|p| p.id == id) {
                    p.to_session = None;
                    if p.closing_at.is_none() {
                        p.closing_at = Some(Instant::now());
                    }
                }
            }
            Cmd::Mapped(m) => {
                *NET_MAPPED.lock().unwrap_or_else(|e| e.into_inner()) =
                    m.map(|(ext, _, how)| (ext, how));
                if let Some((ext, base, how)) = m {
                    self.add_extra(Candidate::server_reflexive(ext, base, "udp").ok(), how);
                }
                // The router's port came or went: this side's word may have changed with it.
                netcheck::kick();
            }
        }
    }

    fn on_offer(
        &mut self,
        room: String,
        gid: String,
        sdp: String,
        signal: mpsc::UnboundedSender<(String, serde_json::Value)>,
    ) {
        let bye = |why: &str| {
            let _ = signal.send((gid.clone(), serde_json::json!({"type": "bye", "why": why})));
        };
        let Some(&kind) = self.rooms.get(&room) else {
            return;
        };
        // A new offer from the same guest replaces one that did not connect.
        for p in self.peers.iter_mut().filter(|p| {
            p.info.room == room && p.info.gid == gid && p.cid.is_none() && p.closing_at.is_none()
        }) {
            fail(p, "replaced", "a newer offer");
        }
        let live = |p: &&Peer| p.closing_at.is_none();
        if self.peers.iter().filter(live).count() >= MAX_PEERS
            || self
                .peers
                .iter()
                .filter(live)
                .filter(|p| p.info.room == room)
                .count()
                >= MAX_ROOM_PEERS
        {
            bye("full");
            return;
        }
        let Some((cert, _)) = cert() else {
            bye("offer");
            return;
        };
        let Ok(offer) = SdpOffer::from_sdp_string(&sdp) else {
            bye("offer");
            return;
        };
        let now = Instant::now();
        let mut b = Rtc::builder()
            .set_crypto_provider(super::crypto::provider())
            .set_dtls_cert(cert.clone())
            .set_stats_interval(Some(Duration::from_secs(1)))
            .set_sctp_max_buffered_amount(SCTP_BUFFER);
        game_ice(&mut b);
        // The picture as a video track for a Play Together page that offers one (a pad page's
        // watcher keeps its data channel: pad_link.rs has no track).
        let track = kind == Kind::Join && crate::join::settings().video_track;
        if track {
            b = with_track(b);
        }
        let mut rtc = b.build(now);
        add_host_candidates(&mut rtc, self.addrs().collect::<Vec<_>>());
        for c in &self.extra {
            rtc.add_local_candidate(c.clone());
        }
        let answer = match rtc.sdp_api().accept_offer(offer) {
            Ok(a) => a,
            Err(e) => {
                crate::log_at!(Debug, "together", "join: an internet offer refused: {e}");
                bye("offer");
                return;
            }
        };
        let info = PeerInfo::new(&room, &gid);
        info.with(|s| s.ice = "checking");
        let flow = Arc::new(Flow::default());
        let _ = info.flow.set(flow.clone());
        // `net`: this side's word from the connection check (netcheck's letter), when known. The
        // guest explains a connection that could not be made with it.
        let mut said = serde_json::json!({"type": "answer", "sdp": answer.to_sdp_string()});
        if let Some(l) = netcheck::tier_now().letter() {
            said["net"] = l.into();
        }
        let _ = signal.send((gid.clone(), said));
        crate::log_at!(Debug, "together", "join: internet guest {gid}: answered");
        self.peers.push(Peer {
            id: NEXT_PEER.fetch_add(1, Ordering::Relaxed),
            kind,
            info,
            rtc,
            mid: first_mid(&sdp),
            signal,
            cid: None,
            vcid: None,
            to_session: None,
            flow,
            out: VecDeque::new(),
            out_bytes: 0,
            reasm: Reassembler::new(crate::join::GUEST_MSG_MAX),
            // From the answer on (the guest cannot connect before it has it): making the answer
            // can take a while on a busy computer, and that is not the guest's wait.
            started: Instant::now(),
            disconnected_at: None,
            closing_at: None,
            last_src: None,
            remote: netcheck::Kinds::of_sdp(&sdp),
            guest_tier: netcheck::Tier::Unknown,
            track_ok: track,
            video: None,
            audio: None,
        });
    }

    /// Ends what timed out, drains what is closing, forgets what is gone.
    fn housekeep(&mut self, now: Instant) {
        let timed_out = |p: &Peer| {
            p.cid.is_none()
                && p.closing_at.is_none()
                && now.duration_since(p.started) > CONNECT_WAIT
        };
        // Reckoned only when a peer timed out (this runs on every turn of the driver).
        let local = self.peers.iter().any(timed_out).then(|| self.local_kinds());
        for p in &mut self.peers {
            if timed_out(p) {
                let ice = p.info.with(|s| s.ice);
                if let Some(local) = local {
                    no_connection(p, local);
                }
                fail(p, "timeout", &format!("no connection (ICE {ice})"));
            }
            if p.disconnected_at
                .is_some_and(|t| now.duration_since(t) > DISCONNECTED_WAIT)
            {
                p.disconnected_at = None;
                fail(p, "lost", "the path to the guest was lost");
            }
            if let Some(t) = p.closing_at {
                let drained = p.out.is_empty()
                    && p.cid
                        .and_then(|c| p.rtc.channel(c).map(|mut ch| ch.buffered_amount()))
                        .unwrap_or(0)
                        == 0;
                if p.rtc.is_alive()
                    && (drained || now.duration_since(t) > CLOSE_DRAIN)
                    && p.rtc.close().is_err()
                {
                    p.rtc.disconnect();
                }
            }
        }
        self.peers.retain(|p| {
            let keep = p.rtc.is_alive();
            if !keep {
                p.flow.close();
                p.info.with(|s| {
                    s.ended.get_or_insert(now);
                });
            }
            keep
        });
    }
}

/// A guest that leaves the hub this long after its offer, still unconnected, could not connect.
/// (Tests: long enough that a guest leaving right after its offer is never counted as giving up,
/// even on a slow, busy runner.)
pub(crate) const GAVE_UP_AFTER: Duration =
    Duration::from_millis(if cfg!(test) { 2000 } else { 8000 });

/// ICE ended without a working pair: why (netcheck::why_failed), from the kinds of candidates
/// each side had and each side's word for its network. For the host's panel, the log and a bug
/// report: counts and words, never an address.
fn no_connection(p: &mut Peer, local: netcheck::Kinds) {
    if p.rtc.is_connected() {
        return;
    }
    let reason = netcheck::why_failed(
        local.side(netcheck::tier_now()),
        p.remote.side(p.guest_tier),
        Some(p.last_src.is_some()),
    );
    let cands = format!("host {}; guest {}", local.words(), p.remote.words());
    crate::log_at!(
        Info,
        "together",
        "join: internet guest {} could not connect: {reason} ({cands}; this side {:?}, the guest {:?}; its packets {})",
        p.info.gid,
        netcheck::tier_now(),
        p.guest_tier,
        if p.last_src.is_some() { "arrived" } else { "never arrived" }
    );
    p.info.with(|s| {
        s.reason = Some(reason);
        s.cands = Some(cands);
    });
}

/// Ends a peer: the session (if any) hears its channel close, the panel says why.
fn fail(p: &mut Peer, why: &'static str, detail: &str) {
    let connected = p.cid.is_some();
    p.info.with(|s| {
        s.failed = (!connected && why != "replaced") || why == "lost";
        s.why.get_or_insert(why);
        s.ended.get_or_insert_with(Instant::now);
    });
    crate::log_at!(
        Debug,
        "together",
        "join: internet guest {} ended ({why}): {detail}",
        p.info.gid
    );
    p.to_session = None;
    p.flow.close();
    if p.closing_at.is_none() {
        p.closing_at = Some(Instant::now());
    }
    p.rtc.disconnect();
}

/// The longest text a data channel takes in one message (str0m's and the browsers' 256 KiB).
/// Text is not split (chunk.rs), so a session keeps its texts under this (Share splits its long
/// ones: share/wire.rs).
pub(crate) const TEXT_DC_MAX: usize = 256 * 1024;

/// A session's message onto the peer's outgoing queue, as data-channel messages.
fn queue(p: &mut Peer, m: Message) {
    let push = |p: &mut Peer, binary: bool, b: Vec<u8>| {
        p.out_bytes += b.len();
        p.out.push_back((binary, b));
    };
    match m {
        // The channel refuses it, and its write error emptied the whole queue unsaid: the guest
        // waited for what never came. The connection ends instead, saying why.
        Message::Text(t) if t.len() > TEXT_DC_MAX => {
            crate::log_at!(
                Info,
                "together",
                "join: a text message of {} bytes is over the data channel's limit; the connection ends",
                t.len()
            );
            fail(
                p,
                "protocol",
                "a text message over the data channel's limit",
            );
        }
        Message::Text(t) => push(p, false, t.as_bytes().to_vec()),
        Message::Binary(b) => {
            for piece in chunk::split(&b) {
                push(p, true, piece);
            }
        }
        // The WebSocket ping's stand-in: the page answers it with a pong (chunk.rs).
        Message::Ping(b) if b.len() == 8 => {
            let mut v = vec![chunk::PING];
            v.extend_from_slice(&b);
            push(p, true, v);
        }
        Message::Close(_) => {
            p.closing_at.get_or_insert_with(Instant::now);
        }
        _ => {}
    }
}

/// The answer to a guest's ping onto the outgoing queue. One waits there at most: a newer ping's
/// takes its place (that round trip is the one that counts). A pong went past the queue's limit,
/// so a guest that pinged without reading what it is sent grew the queue for as long as it liked.
fn queue_pong(out: &mut VecDeque<(bool, Vec<u8>)>, out_bytes: &mut usize, ping: [u8; 8]) {
    let mut v = vec![chunk::PONG];
    v.extend_from_slice(&ping);
    // A binary piece starts with its header byte: only a pong's is PONG.
    if let Some(waiting) = out
        .iter_mut()
        .find(|(binary, d)| *binary && d.first() == Some(&chunk::PONG))
    {
        waiting.1 = v;
        return;
    }
    *out_bytes += v.len();
    out.push_back((true, v));
}

/// Moves what the channel takes from the queue into it, and tells the session how full it is.
fn flush(p: &mut Peer) {
    let Some(cid) = p.cid else {
        return;
    };
    let mut buffered = 0;
    if let Some(mut ch) = p.rtc.channel(cid) {
        while let Some((binary, data)) = p.out.front() {
            match ch.write(*binary, data) {
                Ok(true) => {
                    p.out_bytes -= data.len();
                    p.out.pop_front();
                }
                Ok(false) => break,
                Err(_) => {
                    p.out.clear();
                    p.out_bytes = 0;
                    break;
                }
            }
        }
        buffered = ch.buffered_amount();
    }
    p.flow.set_queued(p.out_bytes, buffered);
}

/// Drives one peer until it has nothing more to do now: its packets out, its events handled.
/// Returns when it is to be driven next (now or before: it has more to send, and the other peers
/// get their turn first).
fn poll(
    p: &mut Peer,
    socks: &mut [Sock],
    cmd: &mpsc::UnboundedSender<Cmd>,
    now: Instant,
) -> Instant {
    let mut sent = 0;
    let next = drive(p, socks, cmd, now, &mut sent);
    if sent > 0 {
        p.info.with(|s| s.udp.sent += sent as u64);
    }
    next
}

fn drive(
    p: &mut Peer,
    socks: &mut [Sock],
    cmd: &mpsc::UnboundedSender<Cmd>,
    mut now: Instant,
    sent: &mut usize,
) -> Instant {
    let mut idle = 0;
    loop {
        // Pictures waiting for the track go as str0m's queue drains.
        if p.rtc.is_alive()
            && p.video
                .as_ref()
                .is_some_and(|v| v.catchup.waiting(now).0 > 0)
        {
            pump_track(p, now);
        }
        let (before, mut held) = (*sent, false);
        let t = loop {
            if !p.rtc.is_alive() {
                return now + Duration::from_millis(50);
            }
            let out = match p.rtc.poll_output() {
                Ok(o) => o,
                Err(e) => {
                    fail(p, "error", &format!("{e}"));
                    return now;
                }
            };
            match out {
                Output::Timeout(t) => break t,
                Output::Transmit(t) => {
                    *sent += 1;
                    if let Some(s) = socks.iter_mut().find(|s| s.addr == t.source) {
                        let sock = &s.s;
                        let did = s
                            .held
                            .send(&p.info, t.destination, &t.contents, now, |d, to| {
                                sock.try_send_to(d, to)
                            });
                        held |= did == Sent::Held;
                    }
                }
                Output::Event(e) => on_event(p, e, cmd),
            }
        };
        let at = Instant::now();
        // Its socket has no room: no more for it until the next try.
        if held {
            return t.max(at + HELD_RETRY);
        }
        if t > at {
            return t;
        }
        // A timeout already due is taken here and now (as str0m's own run loop does). Its pacer
        // hands over one packet per timeout and asks for the next at once (pacer/leaky.rs
        // `request_immediate_timeout`); waited for in the runtime's timer, each "at once" lasts
        // to the next whole millisecond (Tokio's timers), so the driver sent about 1,000
        // datagrams a second whatever the estimate: a 15 Mbit/s track needs 1,800, and half its
        // pictures waited over 400 ms and were dropped on a link with nothing wrong (#720,
        // track_bench.rs).
        idle = if *sent > before { 0 } else { idle + 1 };
        if idle >= TURN_IDLE {
            return at + Duration::from_millis(1);
        }
        if *sent >= TURN_DATAGRAMS {
            return t;
        }
        if let Err(e) = p.rtc.handle_input(Input::Timeout(at)) {
            fail(p, "error", &format!("{e}"));
            return at;
        }
        now = at;
    }
}

fn on_event(p: &mut Peer, e: Event, cmd: &mpsc::UnboundedSender<Cmd>) {
    match e {
        Event::IceConnectionStateChange(s) => {
            p.info.with(|st| st.ice = ice_name(s));
            p.disconnected_at = match s {
                IceConnectionState::Disconnected => Some(Instant::now()),
                _ => None,
            };
        }
        Event::Connected => {
            p.info.with(|s| s.connected = true);
            crate::log_at!(
                Debug,
                "together",
                "join: internet guest {}: connected in {} ms",
                p.info.gid,
                p.started.elapsed().as_millis()
            );
        }
        Event::ChannelOpen(cid, label) => {
            // Play Rooms voice: a guest's second channel, once the session's is open.
            if label == VOICE_LABEL
                && p.kind == Kind::Join
                && p.cid.is_some()
                && p.vcid.is_none()
                && p.closing_at.is_none()
            {
                p.vcid = Some(cid);
                p.info.voice.store(true, Ordering::Relaxed);
                crate::log_at!(
                    Debug,
                    "together",
                    "join: internet guest {}: voice channel open",
                    p.info.gid
                );
                return;
            }
            if label != p.kind.label() || p.cid.is_some() || p.closing_at.is_some() {
                return;
            }
            p.cid = Some(cid);
            if let Some(mut ch) = p.rtc.channel(cid) {
                ch.set_buffered_amount_low_threshold(super::HIGH_WATER / 2);
            }
            let ip = p
                .last_src
                .map(|a| a.ip())
                .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
            if !crate::join::connect_allowed(ip, Instant::now()) {
                queue(
                    p,
                    Message::Text(
                        serde_json::json!({"stage": "refused", "why": "slow_down"})
                            .to_string()
                            .into(),
                    ),
                );
                p.closing_at = Some(Instant::now());
                flush(p);
                return;
            }
            let (tx, rx) = mpsc::channel(TO_SESSION);
            p.to_session = Some(tx);
            let socket = RtcSocket {
                id: p.id,
                rx,
                up: cmd.clone(),
                flow: p.flow.clone(),
                info: p.info.clone(),
            };
            crate::log_at!(
                Debug,
                "together",
                "join: internet guest {}: data channel open",
                p.info.gid
            );
            #[cfg(test)]
            let Some(socket) = track_bench::take_session(socket) else {
                return;
            };
            match p.kind {
                Kind::Join => {
                    tokio::spawn(crate::join::guest_session(socket, ip));
                }
                Kind::Pad => {
                    tokio::spawn(crate::pad_link::rtc_session(
                        socket,
                        ip,
                        p.info.room.clone(),
                    ));
                }
                Kind::Share => {
                    tokio::spawn(crate::share::rtc_session(socket, ip, p.info.room.clone()));
                }
            }
        }
        Event::ChannelData(d) => {
            if p.vcid.is_some() && Some(d.id) == p.vcid {
                // Voice frames only, whole, and dropped (never the peer) when the session is busy:
                // they never take the room the pad frames on the session channel need.
                if d.binary
                    && d.data.first() == Some(&crate::join_voice::KIND_VOICE_UP)
                    && d.data.len() <= 4 + crate::join_voice::OPUS_MAX
                {
                    if let Some(tx) = p
                        .to_session
                        .as_ref()
                        .filter(|t| t.capacity() > TO_SESSION / 2)
                    {
                        let _ = tx.try_send(Message::Binary(d.data.into()));
                    }
                }
                return;
            }
            if Some(d.id) != p.cid {
                return;
            }
            let m = if d.binary {
                match p.reasm.push(&d.data) {
                    Ok(Piece::Partial) => return,
                    Ok(Piece::Message(b)) => Message::Binary(b.into()),
                    Ok(Piece::Pong(b)) => Message::Pong(b.to_vec().into()),
                    Ok(Piece::Ping(b)) => {
                        queue_pong(&mut p.out, &mut p.out_bytes, b);
                        flush(p);
                        return;
                    }
                    Err(why) => {
                        fail(p, "protocol", why);
                        return;
                    }
                }
            } else {
                // Over the LAN socket's limit closes it there; so here.
                if d.data.len() > crate::join::GUEST_MSG_MAX {
                    fail(p, "protocol", "a text message over the limit");
                    return;
                }
                match String::from_utf8(d.data) {
                    Ok(t) => Message::Text(t.into()),
                    Err(_) => {
                        fail(p, "protocol", "text that is not UTF-8");
                        return;
                    }
                }
            };
            if let Some(tx) = &p.to_session {
                if tx.try_send(m).is_err() {
                    fail(p, "flood", "the guest sent faster than the session reads");
                }
            }
        }
        Event::ChannelClose(cid) => {
            if Some(cid) == p.vcid {
                p.vcid = None;
                p.info.voice.store(false, Ordering::Relaxed);
                return;
            }
            if Some(cid) == p.cid {
                p.to_session = None;
                if p.closing_at.is_none() {
                    p.closing_at = Some(Instant::now());
                }
            }
        }
        Event::ChannelBufferedAmountLow(_) => flush(p),
        // The offer's video section: the track, if the engine may send on it with a codec it has.
        Event::MediaAdded(m) => {
            if !p.track_ok || !matches!(m.direction, Direction::SendOnly | Direction::SendRecv) {
                return;
            }
            if m.kind == MediaKind::Audio {
                let opus = p.rtc.writer(m.mid).and_then(|w| {
                    w.payload_params()
                        .find(|x| x.spec().codec == Codec::Opus)
                        .map(|x| x.pt())
                });
                if let (None, Some(pt)) = (p.audio.as_ref(), opus) {
                    p.info.audio_offered();
                    p.audio = Some(Audio {
                        mid: m.mid,
                        pt,
                        on: false,
                        ticks: 960,
                        last: None,
                        count: 0,
                    });
                }
                return;
            }
            if p.video.is_some() || m.kind != MediaKind::Video {
                return;
            }
            let pts = TrackPts::of(&mut p.rtc, m.mid);
            if pts.h264.is_empty() && pts.h265.is_none() {
                return;
            }
            p.info
                .track_offered(!pts.h264.is_empty(), pts.h265.is_some());
            p.video = Some(Video {
                mid: m.mid,
                pts,
                pt: None,
                hevc: false,
                header: None,
                t0: Instant::now(),
                catchup: Catchup::default(),
                counted: (0, 0),
                noted: None,
                keep_up: KeepUp::default(),
                floor_kbps: 0,
                pin_kbps: 0,
                pinned: 0,
                hold: Hold::default(),
            });
        }
        // The guest's browser asks for a keyframe (its decoder lost the picture): the session's
        // own keyframe ask, with its gates (join.rs KeyAsk, then rp_stream_api's guest gaps).
        Event::KeyframeRequest(r) => {
            p.info.track_with(|t| match r.kind {
                KeyframeRequestKind::Pli => t.plis += 1,
                KeyframeRequestKind::Fir => t.firs += 1,
            });
            if let Some(tx) = &p.to_session {
                let _ = tx.try_send(Message::Text(r#"{"keyframe":true}"#.into()));
            }
        }
        Event::MediaEgressStats(s) => {
            // The video track's only. The audio track's come the same way, and whichever came
            // last stood in the video's place (the bench read 3,000 packets, the sound's, after
            // 30 s of a 15 Mbit/s picture): its packet and NACK counts, its loss and round trip,
            // on the host's panel and in what `KeepUp` takes for a clean link.
            if p.video.as_ref().is_none_or(|v| v.mid != s.mid) {
                return;
            }
            p.info.track_with(|t| {
                t.packets = s.packets;
                t.nacks = s.nacks;
                t.loss = s.loss.or(t.loss);
                t.rtcp_rtt_ms = s.rtt.map(|d| d.as_millis() as u32).or(t.rtcp_rtt_ms);
            });
        }
        Event::EgressBitrateEstimate(BweKind::Twcc { estimate, .. }) => {
            let mut kbps = (estimate.as_f64() / 1000.0).round().min(u32::MAX as f64) as u32;
            if let Some(v) = p.video.as_mut() {
                kbps = hold_estimate(&mut p.rtc, v, kbps);
                v.catchup.estimate(kbps);
            }
            let now = Instant::now();
            let check = p.info.track_with(|t| {
                t.estimate(kbps, now);
                // The connection check done: said once, for a bug report.
                if t.checked || t.measuring(now) {
                    return None;
                }
                t.checked = true;
                Some((t.stream_kbps, t.rtcp_rtt_ms, t.loss))
            });
            if let Some(Some((stream, rtt, loss))) = check {
                crate::log_at!(
                    Info,
                    "together",
                    "join: guest {} connection check: about {kbps} kbit/s (stream {}), rtt {} ms, loss {}",
                    p.info.gid,
                    stream.map_or("?".into(), |s| s.to_string()),
                    rtt.map_or("?".into(), |r| r.to_string()),
                    loss.map_or("?".into(), |l| format!("{:.1}%", l * 100.0)),
                );
            }
        }
        Event::PeerStats(s) => {
            // The pair ICE sends on now (this engine's socket, the guest's address): the way the
            // connection goes, for the host's panel.
            if let Some(c) = s.selected_candidate_pair.as_ref() {
                let pair = (c.local.addr, c.remote.addr);
                p.info.with(|st| st.pair = Some(pair));
            }
            if let Some(rtt) = s
                .selected_candidate_pair
                .as_ref()
                .and_then(|c| c.current_round_trip_time)
                .or(s.rtt)
            {
                p.info
                    .with(|st| st.rtt_ms = Some((rtt.as_millis() as u32).max(1)));
            }
            p.info.sent(s.peer_bytes_tx, s.timestamp);
            keep_up(p);
            flush(p);
            p.flow.second();
        }
        _ => {}
    }
}

/// Once a second: the estimate back at the stream's rate when it fell on a clean link
/// ([`KeepUp`]), said in the log at most every [`BEHIND_NOTE_EVERY`].
fn keep_up(p: &mut Peer) {
    let now = Instant::now();
    let rtt = p.info.rtt_ms();
    let Some((est, stream, loss, nacks)) = p.info.track_with(|t| {
        (
            t.on.then_some(t.bwe_kbps).flatten(),
            t.stream_kbps,
            t.loss,
            t.nacks,
        )
    }) else {
        return;
    };
    let lan = p.info.net_path() == Some("lan");
    let Some(v) = p.video.as_mut() else { return };
    // A guest on the home network: str0m pads up to the stream's rate when the picture is light,
    // so the estimate sees the link carry the whole rate and never falls to a still menu's
    // trickle. Free on a home network; an internet guest's data is not padded.
    let floor = match stream {
        Some(k) if lan && est.is_some() => k,
        _ => 0,
    };
    if floor != v.floor_kbps {
        v.floor_kbps = floor;
        if let Some(k) = stream {
            set_rates(&mut p.rtc, floor, k);
        }
        crate::log_at!(
            Info,
            "together",
            "join: guest {} on the home network: the track is padded up to {floor} kbit/s",
            p.info.gid
        );
    }
    let raise = v.keep_up.second(est, stream, loss, nacks, rtt, now);
    // On a clean home network the estimate is held over the stream's rate between these looks
    // too (hold_estimate): str0m paces at its estimate, which a home network's clean link was
    // seen to cap at 6-9 Mbit/s for a 15 Mbit/s stream even padded (#720, 12.4.6), dropping
    // pictures whenever the game moved.
    // Not on a link that has shown it does not carry the stream ([`Hold`]).
    let pin = match stream {
        Some(k) if lan && v.hold.open() && v.keep_up.clean_now() => {
            (k as f64 * BWE_HEADROOM) as u32
        }
        _ => 0,
    };
    if pin != v.pin_kbps {
        if pin > 0 {
            v.hold.taken(now);
        } else if v.hold.let_go(now) {
            crate::log_at!(
                Info,
                "together",
                "join: guest {} estimate left to the link from here: {} holds each ended in loss or delay within {} s (the home network does not carry the stream to this guest)",
                p.info.gid,
                KEEP_UP_TRIES,
                KEEP_UP_WATCH.as_secs(),
            );
        }
        let was = v.pin_kbps;
        crate::log_at!(
            Info,
            "together",
            "join: guest {} estimate {} {} kbit/s (home network, clean link: {}; put back {} times so far)",
            p.info.gid,
            if pin > 0 { "held at" } else { "no longer held at" },
            if pin > 0 { pin } else { was },
            if pin > 0 { "yes" } else { "no" },
            v.pinned,
        );
        v.pin_kbps = pin;
    }
    let Some(to) = raise else {
        return;
    };
    v.catchup.aim(&mut p.rtc, to);
    set_rates(&mut p.rtc, v.floor_kbps, to);
    p.info.track_with(|t| t.estimate(to, now));
    let raised = v.keep_up.raised;
    if raised == 1 || raised % 10 == 0 {
        crate::log_at!(
            Info,
            "together",
            "join: guest {} estimate {} kbit/s on a clean link (rtt {} ms, loss {}): raised to the stream's {to} kbit/s ({raised} times)",
            p.info.gid,
            est.map_or("?".into(), |e| e.to_string()),
            rtt.map_or("?".into(), |r| r.to_string()),
            loss.map_or("?".into(), |l| format!("{:.1}%", l * 100.0)),
        );
    }
}

/// A new estimate on a held link ([`Video::pin_kbps`]): one under the stream's rate is put back to
/// the held rate at once, so str0m's pacer never sends under the stream. Returns the estimate
/// that stands.
fn hold_estimate(rtc: &mut Rtc, v: &mut Video, kbps: u32) -> u32 {
    if v.pin_kbps == 0 || (kbps as f64) * BWE_HEADROOM >= v.pin_kbps as f64 {
        return kbps;
    }
    rtc.bwe().reset(Bitrate::kbps(v.pin_kbps as u64));
    v.pinned += 1;
    v.pin_kbps
}

/// str0m's minimum (padded up to, [`Video::floor_kbps`]) and desired rate for a stream of `kbps`.
fn set_rates(rtc: &mut Rtc, floor_kbps: u32, kbps: u32) {
    rtc.bwe().set_bitrate(
        Bitrate::kbps(floor_kbps as u64),
        Bitrate::kbps((kbps as f64 * BWE_HEADROOM) as u64),
    );
}

/// The session chose the track: the payload type for its codec, and the estimate aimed at its
/// bitrate.
fn track_on(p: &mut Peer, hevc: bool, kbps: u32) {
    let lan = p.info.net_path() == Some("lan");
    let Some(v) = p.video.as_mut() else { return };
    v.hevc = hevc;
    let h264 = v.header.as_deref().and_then(h264_profile);
    v.pt = if hevc {
        v.pts.h265
    } else {
        v.pts.h264_for(h264)
    };
    if kbps > 0 {
        v.catchup.aim(&mut p.rtc, kbps);
        // A home-network guest starts with the estimate held (keep_up lets go if the first
        // seconds are not clean): the first pictures are not held to an estimate still settling.
        if lan {
            if v.hold.open() {
                v.pin_kbps = (kbps as f64 * BWE_HEADROOM) as u32;
                v.hold.taken(Instant::now());
            }
            set_rates(&mut p.rtc, kbps, kbps);
            v.floor_kbps = kbps;
        }
    }
}

/// One of the session's video messages for the track: the codec header is kept, a picture joins
/// the track's queue ([`Catchup`]), which writes it to str0m (it packetizes it, paces it out at
/// its estimate and keeps it for resends) once str0m's queue is short.
fn to_track(p: &mut Peer, b: &[u8], now: Instant) {
    let Some(v) = p.video.as_mut() else { return };
    let (Some(&kind), Some(body)) = (b.first(), b.get(1..)) else {
        return;
    };
    match kind {
        0 => {
            if !v.hevc {
                v.pt = v.pts.h264_for(h264_profile(body)).or(v.pt);
            }
            v.header = Some(body.to_vec());
        }
        1 => {
            if v.pt.is_none() {
                return;
            }
            let us = now.saturating_duration_since(v.t0).as_micros() as u64;
            v.catchup.push(TrackPic {
                key: crate::rp_stream_api::is_keyframe(body, v.hevc),
                at: now,
                rtp: MediaTime::new(us * 90 / 1000, Frequency::NINETY_KHZ),
                data: track_au(body, v.hevc, v.header.as_deref()),
            });
            pump_track(p, now);
        }
        _ => {}
    }
}

/// Whether a video message goes on to the track after pictures were dropped at the media queue's
/// cap ([`super::MEDIA_QUEUE_MAX`]): none is, until a keyframe; the keyframe is asked for once.
fn past_video_gap(p: &mut Peer, b: &[u8]) -> bool {
    let gap = p.flow.video_gap.load(Ordering::Relaxed);
    if gap == 0 || b.first() != Some(&1) {
        return true;
    }
    let hevc = p.video.as_ref().is_some_and(|v| v.hevc);
    if crate::rp_stream_api::is_keyframe(&b[1..], hevc) {
        // A drop after this keyframe was queued sets the gap again, and is not lost here.
        let _ = p
            .flow
            .video_gap
            .compare_exchange(gap, 0, Ordering::Relaxed, Ordering::Relaxed);
        return true;
    }
    if gap == 1 {
        p.flow.video_gap.store(2, Ordering::Relaxed);
        if let Some(tx) = &p.to_session {
            let _ = tx.try_send(Message::Text(r#"{"keyframe":true}"#.into()));
        }
    }
    false
}

/// The track's queue into str0m's as it takes them ([`Catchup::pump`]): the counts, the log line
/// when the guest fell behind, and the keyframe ask.
fn pump_track(p: &mut Peer, now: Instant) {
    let Some(v) = p.video.as_mut() else { return };
    let Some(pt) = v.pt else { return };
    let c = v.catchup.pump(&mut p.rtc, v.mid, pt, now);
    let counts = (v.catchup.dropped, v.catchup.jumps);
    if c.written > 0 || counts != v.counted {
        v.counted = counts;
        let (waited, peak) = (v.catchup.waited_max, v.catchup.queue_peak);
        let drain = v.catchup.drain_kbps();
        p.info.track_with(|t| {
            t.frames += c.written;
            (t.dropped, t.jumps) = counts;
            t.wait_max_ms = waited.as_millis() as u32;
            t.queue_peak = peak;
            t.drain_kbps = drain;
        });
    }
    if c.fell
        && v.noted
            .is_none_or(|t| now.saturating_duration_since(t) >= BEHIND_NOTE_EVERY)
    {
        v.noted = Some(now);
        let (bwe, stream) = p
            .info
            .track_with(|t| (t.bwe_kbps, t.stream_kbps))
            .unwrap_or_default();
        let (dropped, jumps) = counts;
        crate::log_at!(
            Info,
            "together",
            "join: guest {} fell behind on the video track (a picture waited over {} ms; estimate {} kbit/s, stream {}): skipped to the next keyframe ({jumps} times, {dropped} pictures so far)",
            p.info.gid,
            TRACK_LAG_MAX.as_millis(),
            bwe.map_or("?".into(), |k| k.to_string()),
            stream.map_or("?".into(), |s| s.to_string()),
        );
    }
    // The session's own keyframe ask, with its gates (as a PLI from the browser).
    if c.ask {
        if let Some(tx) = &p.to_session {
            let _ = tx.try_send(Message::Text(r#"{"keyframe":true}"#.into()));
        }
    }
}

/// One of the session's sound messages onto the audio track: the header sets the frame length,
/// a frame goes out at its own index's time (a lost one leaves its gap, which the browser
/// conceals; a late one is dropped).
fn to_audio(p: &mut Peer, b: &[u8], now: Instant) {
    let Some(a) = p.audio.as_mut().filter(|a| a.on) else {
        return;
    };
    match b.first() {
        Some(3) => {
            if let Some(t) = audio_ticks(&b[1..]) {
                a.ticks = t;
            }
        }
        Some(4) if b.len() > 3 => {
            let idx = u16::from_be_bytes([b[1], b[2]]);
            let Some(count) = audio_count(a.last, a.count, idx) else {
                return;
            };
            a.count = count;
            a.last = Some(idx);
            let t = MediaTime::new(a.count.wrapping_mul(a.ticks), Frequency::FORTY_EIGHT_KHZ);
            let (mid, pt) = (a.mid, a.pt);
            if let Some(w) = p.rtc.writer(mid) {
                let _ = w.write(pt, now, t, b[3..].to_vec());
            }
        }
        _ => {}
    }
}

/// The frame count a sound frame with index `idx` goes out at, after the last one sent (`last`,
/// at `count`), or `None` to drop it. A frame at or behind the last one (wrap-aware: up to half
/// the u16 range back) is late, such as one recovered by FEC after a newer frame went out or one
/// that arrived out of order. Its time has passed, so it is dropped; counting it forward by the
/// wrapped difference jumped the clock about 65535 frames (~11 minutes) for every loss.
fn audio_count(last: Option<u16>, count: u64, idx: u16) -> Option<u64> {
    match last {
        None => Some(0),
        Some(l) => {
            let d = idx.wrapping_sub(l);
            if d == 0 || d >= 0x8000 {
                None
            } else {
                Some(count.wrapping_add(d as u64))
            }
        }
    }
}

/// The label of the data channel a guest page opens for Play Rooms voice.
pub(crate) const VOICE_LABEL: &str = "voice";

/// A voice bundle onto the peer's `voice` channel, whole (one bundle is a few hundred bytes); a
/// bundle the channel does not take now is dropped, never queued.
fn to_voice(p: &mut Peer, b: &[u8]) {
    let Some(cid) = p.vcid else { return };
    if let Some(mut ch) = p.rtc.channel(cid) {
        let _ = ch.write(true, b);
    }
}

/// RTP ticks (48 kHz) per frame from the sound's header: `[channels][?][u32 rate][u32 samples
/// per frame]` (big-endian, pad/watchPlayer.ts reads it the same way).
pub(crate) fn audio_ticks(h: &[u8]) -> Option<u64> {
    let rate = u32::from_be_bytes(h.get(2..6)?.try_into().ok()?) as u64;
    let spf = u32::from_be_bytes(h.get(6..10)?.try_into().ok()?) as u64;
    (rate > 0 && spf > 0).then(|| spf * OPUS_HZ / rate)
}

/// An access unit as the track sends it: a keyframe without its parameter sets gets the codec
/// header in front.
pub(crate) fn track_au(au: &[u8], hevc: bool, header: Option<&[u8]>) -> Vec<u8> {
    match header {
        Some(h) if crate::rp_stream_api::is_keyframe(au, hevc) && !has_params(au, hevc) => {
            [h, au].concat()
        }
        _ => au.to_vec(),
    }
}

/// Keeps the router open for the engine's port while `want` says so (nat::keep): the IPv4 mapping
/// made within the budget, the IPv6 sockets let through the router's firewall where it speaks PCP,
/// both renewed at half the lease and removed at the end.
async fn keep_mapping(
    v4: Option<SocketAddr>,
    v6: Vec<SocketAddr>,
    want: tokio::sync::watch::Receiver<bool>,
    cmd: mpsc::UnboundedSender<Cmd>,
) {
    let Some(search) = nat_search() else { return };
    nat::keep(v4, v6, search, want, |c| match c {
        nat::Change::Asked => NET_ASKED.store(true, Ordering::Relaxed),
        nat::Change::Mapped {
            external,
            local,
            how,
        } => {
            let _ = cmd.send(Cmd::Mapped(Some((external, local, how))));
        }
        nat::Change::Lost => {
            let _ = cmd.send(Cmd::Mapped(None));
        }
        nat::Change::Pinhole(on) => NET_PINHOLE.store(if on { 1 } else { 2 }, Ordering::Relaxed),
    })
    .await;
    NET_PINHOLE.store(0, Ordering::Relaxed);
}

/// STUN requests in flight, shared by [`keep_stun`] (which sends them) and the driver (which takes
/// the answers off its sockets): transaction id → socket index.
type StunPending = Arc<Mutex<HashMap<[u8; 12], usize>>>;

/// The STUN servers in the settings, looked up together (an unanswered lookup no longer waits
/// behind another): one address of each family per server, at most four servers.
async fn stun_servers() -> Vec<SocketAddr> {
    let names = crate::join::settings().stun;
    let looks = names
        .iter()
        .take(4)
        // The tests never look a name up (nor reach a real server).
        .filter(|s| !cfg!(test) || s.parse::<SocketAddr>().is_ok())
        .map(|s| async move {
            match tokio::time::timeout(STUN_WAIT, tokio::net::lookup_host(s.as_str())).await {
                // One of each family: an IPv6 socket asks over IPv6 (its answer is rarely news,
                // but a router that translates IPv6 prefixes, NPTv6, shows there).
                Ok(Ok(found)) => {
                    let found: Vec<SocketAddr> = found.collect();
                    [
                        found.iter().find(|a| a.is_ipv4()).copied(),
                        found.iter().find(|a| a.is_ipv6()).copied(),
                    ]
                }
                _ => [None, None],
            }
        });
    futures_util::future::join_all(looks)
        .await
        .into_iter()
        .flatten()
        .flatten()
        .collect()
}

/// Resolves once the driver no longer wants STUN (its sender is gone).
async fn stun_gone(ask: &mut tokio::sync::watch::Receiver<u64>) {
    while ask.changed().await.is_ok() {}
}

/// Asks the STUN servers from every socket, each request again after [`STUN_RETRY`] until it is
/// answered (the driver takes the answer off `pending`), and all of it again every
/// [`STUN_REFRESH`] or when `ask` changes, until the driver drops its sender. Its own task: name
/// lookups and sends once ran on the driver's, and a slow lookup held every guest's packets.
async fn keep_stun(
    socks: Vec<(Arc<UdpSocket>, SocketAddr)>,
    pending: StunPending,
    mut ask: tokio::sync::watch::Receiver<u64>,
) {
    loop {
        let servers = tokio::select! {
            s = stun_servers() => s,
            _ = stun_gone(&mut ask) => return,
        };
        let mut sent = Vec::new();
        {
            let mut p = pending.lock().unwrap_or_else(|e| e.into_inner());
            p.clear(); // a late answer to the last round tells nothing new
            for (i, (_, base)) in socks.iter().enumerate() {
                for a in servers.iter().filter(|a| a.is_ipv6() == base.is_ipv6()) {
                    let mut tx = [0u8; 12];
                    if getrandom::fill(&mut tx).is_ok() {
                        p.insert(tx, i);
                        sent.push((tx, i, *a));
                    }
                }
            }
        }
        let left = || {
            let p = pending.lock().unwrap_or_else(|e| e.into_inner());
            sent.iter()
                .filter(|(tx, ..)| p.contains_key(tx))
                .copied()
                .collect::<Vec<_>>()
        };
        'round: for wait in STUN_RETRY {
            for (tx, i, a) in left() {
                // Awaited, not `try_send_to`: the sockets are new when the first room opens, and
                // a socket the runtime has not yet seen writable refuses a try (WouldBlock), which
                // lost the request whenever the machine was busy. The same transaction id each
                // time (RFC 8489): any one answer counts.
                let _ = tokio::time::timeout(STUN_WAIT, socks[i].0.send_to(&stun::request(tx), a))
                    .await;
            }
            // Until every request is answered, or it is time to send the rest again.
            let until = tokio::time::Instant::now() + wait;
            while tokio::time::Instant::now() < until {
                if left().is_empty() {
                    break 'round;
                }
                tokio::select! {
                    _ = tokio::time::sleep_until(until.min(tokio::time::Instant::now() + Duration::from_millis(50))) => {}
                    _ = stun_gone(&mut ask) => return,
                }
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(STUN_REFRESH) => {}
            r = ask.changed() => if r.is_err() { return },
        }
    }
}

/// Where to look for the router: the LAN's SSDP and NAT-PMP, or (tests) the fake router a test
/// names, never the real one.
pub(crate) fn nat_search() -> Option<nat::Search> {
    #[cfg(test)]
    {
        TEST_NAT.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    #[cfg(not(test))]
    {
        Some(nat::Search::default())
    }
}

#[cfg(test)]
pub(crate) static TEST_NAT: Mutex<Option<nat::Search>> = Mutex::new(None);

/// The tests that keep a port open on a fake router take turns (held for the whole test): the
/// ones that point [`TEST_NAT`] at theirs (the driver and the bridge then ask it), and the ones
/// that run `nat::keep` themselves. `cargo test` runs a module's tests side by side in one
/// process, where [`TEST_NAT`] is one for all (one test's router, or its `None` at the end, would
/// be the one the other's driver and bridge ask) and `nat::release_all` ends every keeper there is
/// (it took a running bridge's and the driver's ports off their router mid-test, #1032).
#[cfg(test)]
pub(crate) static ROUTER_TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
#[path = "track_bench.rs"]
mod track_bench;
#[cfg(test)]
pub(crate) use track_bench::{hold_room, release_room};

#[cfg(test)]
mod track_tests {
    use super::*;

    #[test]
    fn the_default_route_address_comes_first_on_the_home_network() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        // Ethernet, WSL's virtual adapter, Tailscale: the WSL one sorted first by address (#1146).
        let mut v = vec![ip("192.168.1.20"), ip("172.24.16.1"), ip("100.101.1.2")];
        order_ips(&mut v, Some(ip("192.168.1.20")));
        assert_eq!(
            v,
            vec![ip("192.168.1.20"), ip("172.24.16.1"), ip("100.101.1.2")]
        );
        // No default route known: by address, as before.
        order_ips(&mut v, None);
        assert_eq!(
            v,
            vec![ip("172.24.16.1"), ip("192.168.1.20"), ip("100.101.1.2")]
        );
        // A tailnet default route (an exit node) does not put the tailnet first.
        order_ips(&mut v, Some(ip("100.101.1.2")));
        assert_eq!(v[2], ip("100.101.1.2"));
    }

    /// A guest that pings and never reads: one pong waits, the latest ping's, behind what was
    /// there already.
    #[test]
    fn pings_from_a_guest_that_does_not_read_queue_one_pong() {
        let mut out = VecDeque::new();
        let mut bytes = 0;
        out.push_back((true, vec![chunk::LAST, 1, 2]));
        bytes += 3;
        for i in 0..10_000u64 {
            queue_pong(&mut out, &mut bytes, i.to_le_bytes());
        }
        assert_eq!(out.len(), 2);
        assert_eq!(bytes, 3 + 9);
        let mut last = vec![chunk::PONG];
        last.extend_from_slice(&9_999u64.to_le_bytes());
        assert_eq!(out[1], (true, last));
        // Once it went, the next ping gets a pong of its own.
        out.pop_back();
        bytes -= 9;
        queue_pong(&mut out, &mut bytes, [7; 8]);
        assert_eq!((out.len(), bytes), (2, 12));
    }

    const HEADER: &[u8] = &[0, 0, 0, 1, 0x67, 0x64, 0, 0x2a, 0xac, 0, 0, 1, 0x68, 0xee];

    #[test]
    fn a_keyframe_gets_the_codec_header_in_front_unless_it_has_its_own() {
        assert_eq!(h264_profile(HEADER), Some(0x64));
        let idr = [0, 0, 1, 0x65, 0x88, 0x11];
        assert_eq!(track_au(&idr, false, Some(HEADER)), [HEADER, &idr].concat());
        // Its own SPS, a picture that is not a keyframe, or no header yet: as it came.
        let with_sps = [HEADER, &idr].concat();
        assert_eq!(track_au(&with_sps, false, Some(HEADER)), with_sps);
        let p = [0, 0, 0, 1, 0x41, 0x9a];
        assert_eq!(track_au(&p, false, Some(HEADER)), p);
        assert_eq!(track_au(&idr, false, None), idr);
        // H.265: an IDR (type 19) without a VPS gets the header too.
        let hevc_idr = [0, 0, 1, 19 << 1, 1, 0x22];
        let hevc_hdr = [0, 0, 1, 32 << 1, 1, 0x0c];
        assert_eq!(
            track_au(&hevc_idr, true, Some(&hevc_hdr)),
            [&hevc_hdr[..], &hevc_idr].concat()
        );
    }

    #[test]
    fn a_picture_that_waited_too_long_is_dropped_up_to_the_next_keyframe() {
        let t0 = Instant::now();
        let ms = |n| t0 + Duration::from_millis(n);
        let pic = |key: bool, at: Instant| TrackPic {
            key,
            at,
            rtp: MediaTime::new(0, Frequency::NINETY_KHZ),
            data: vec![0; if key { 180_000 } else { 30_000 }],
        };
        let mut c = Catchup::default();
        c.estimate(10_000); // 11 Mbit/s paced: 1,375 bytes a ms
                            // str0m's queue short: the picture goes at once.
        c.push(pic(false, ms(0)));
        assert!(c.next(0, Duration::ZERO, ms(0)).is_some());
        // str0m's queue long (73 ms to send): the next ones wait their turn…
        c.push(pic(false, ms(16)));
        c.push(pic(false, ms(33)));
        assert!(c.next(100_000, Duration::ZERO, ms(33)).is_none());
        // …or the oldest packet's wait says so, whatever the estimate.
        assert!(c.next(1_000, Duration::from_millis(50), ms(40)).is_none());
        assert_eq!(c.waiting(ms(216)), (2, Duration::from_millis(200)));
        // Its turn after TRACK_LAG_MAX: dropped, with the rest; the guest waits for a keyframe.
        assert!(c.next(0, Duration::ZERO, ms(500)).is_none());
        assert!(c.fell && c.behind());
        c.push(pic(false, ms(516)));
        assert_eq!(
            c.waiting(ms(516)).0,
            0,
            "dropped while waiting for a keyframe"
        );
        // The keyframe: the guest is back, at a fresh picture.
        c.push(pic(true, ms(533)));
        assert!(!c.behind());
        assert!(c.next(0, Duration::ZERO, ms(533)).is_some_and(|p| p.key));
        assert_eq!((c.jumps, c.dropped), (1, 3));
        // A keyframe takes the place of pictures still waiting (no wait for them to age).
        c.push(pic(false, ms(550)));
        c.push(pic(false, ms(566)));
        c.push(pic(true, ms(583)));
        assert_eq!(c.waiting(ms(583)).0, 1);
        assert_eq!((c.jumps, c.dropped), (2, 5));
        // A keyframe that waited past TRACK_LAG_MAX still goes: it is where the guest catches up.
        assert!(c.next(0, Duration::ZERO, ms(1500)).is_some_and(|p| p.key));
        // str0m stalled: a picture past TRACK_LAG_MAX is dropped as the next one comes, not kept.
        c.push(pic(true, ms(2000)));
        for i in 1..=26 {
            c.push(pic(false, ms(2000 + i * 16)));
        }
        assert_eq!(c.waiting(ms(2416)).0, 27, "the keyframe and 26 pictures");
        assert!(!c.behind());
        c.push(pic(false, ms(2432)));
        assert!(c.behind());
        assert_eq!(c.waiting(ms(2432)).0, 1, "the keyframe, still the way back");
    }

    #[test]
    fn the_queue_is_reckoned_at_the_rate_it_drains_at() {
        let t0 = Instant::now();
        let ms = |n| t0 + Duration::from_millis(n);
        let mut c = Catchup::default();
        c.estimate(10_000);
        // Before it was seen to drain: at the estimate (1,375 bytes a ms).
        assert_eq!(c.drain(137_500), Duration::from_millis(100));
        // str0m looked: 100 kB queued; 30 kB written since; 10 ms later it holds 30 kB: 100 kB
        // left in 10 ms.
        assert_eq!(
            c.queue((100_000, Duration::ZERO, Some(ms(0)))),
            (100_000, Duration::ZERO)
        );
        c.since += 30_000;
        assert_eq!(
            c.queue((100_000, Duration::ZERO, Some(ms(0)))).0,
            130_000,
            "the same look"
        );
        c.queue((30_000, Duration::ZERO, Some(ms(10))));
        assert_eq!(c.drain(100_000), Duration::from_millis(10));
        // A queue that ran dry tells nothing of the rate.
        c.queue((0, Duration::ZERO, Some(ms(500))));
        assert_eq!(c.drain(100_000), Duration::from_millis(10));
    }

    #[test]
    fn a_hold_that_keeps_ending_in_loss_is_given_up() {
        let t0 = Instant::now();
        let s = |n| t0 + Duration::from_secs(n);
        let mut h = Hold::default();
        assert!(h.open());
        // Held for a minute, then a blip: the link carried the stream, nothing is counted.
        h.taken(s(0));
        assert!(!h.let_go(s(60)));
        // Let go within the watch, three times: this link does not carry it.
        h.taken(s(70));
        assert!(!h.let_go(s(72)));
        h.taken(s(80));
        assert!(!h.let_go(s(83)));
        assert!(h.open());
        h.taken(s(90));
        assert!(h.let_go(s(91)), "the third: given up, and said once");
        assert!(!h.open());
        assert!(!h.let_go(s(92)));
    }

    #[test]
    fn a_datagram_the_socket_has_no_room_for_is_kept_and_goes_in_order() {
        use super::super::UdpSt;
        let who = PeerInfo::new("held-test", "g");
        let t0 = Instant::now();
        let to: SocketAddr = "127.0.0.1:9".parse().unwrap();
        let full = || -> std::io::Result<usize> { Err(std::io::ErrorKind::WouldBlock.into()) };
        let mut h = Held::default();
        let mut out: Vec<Vec<u8>> = Vec::new();
        // Room: straight out.
        let did = h.send(&who, to, b"a", t0, |d, _| {
            out.push(d.to_vec());
            Ok(d.len())
        });
        assert_eq!(did, Sent::Out);
        // No room: kept, and the next one goes behind it without a try of its own.
        assert_eq!(h.send(&who, to, b"b", t0, |_, _| full()), Sent::Held);
        let did = h.send(&who, to, b"c", t0, |_, _| panic!("tried ahead of one held"));
        assert_eq!(did, Sent::Held);
        // Still none (the interface's queue is full, as macOS says it): they stay.
        assert!(!h.flush(t0, |_, _| Err(std::io::Error::from_raw_os_error(ENOBUFS))));
        // Room again: out in the order they came.
        let ms = Duration::from_millis(1);
        assert!(h.flush(t0 + ms, |d, _| {
            out.push(d.to_vec());
            Ok(d.len())
        }));
        assert_eq!(out, [b"a".to_vec(), b"b".to_vec(), b"c".to_vec()]);
        let waited = UdpSt {
            waited: 2,
            ..UdpSt::default()
        };
        assert_eq!(who.udp(), waited, "two waited, none lost");
        // A send that fails is lost, and counted.
        let did = h.send(&who, to, b"d", t0, |_, _| {
            Err(std::io::ErrorKind::PermissionDenied.into())
        });
        assert_eq!(did, Sent::Lost);
        assert_eq!(who.udp().lost, 1);
        // More than it keeps: the oldest go. Held too long: dropped without a try.
        for i in 0..HELD_MAX + 3 {
            h.send(&who, to, &[i as u8], t0, |_, _| full());
        }
        assert_eq!(h.len(), HELD_MAX);
        assert_eq!(who.udp().lost, 4);
        assert!(h.flush(t0 + HELD_FOR + ms, |_, _| panic!("tried one held too long")));
        assert_eq!(who.udp().lost, 4 + HELD_MAX as u64);
    }

    /// 13.0.8: a viewer's datagrams the socket had no room for never hold up a player's. Before,
    /// one queue held everyone's in order: with a viewer's waiting, a player's went behind them
    /// untried, and a full queue dropped whoever's was oldest.
    #[test]
    fn a_players_datagram_never_waits_behind_a_viewers() {
        let role = |viewer: bool| {
            let w = Arc::new(crate::rp_stream_api::WatchOnly::default());
            w.on.store(viewer, Ordering::Relaxed);
            w
        };
        let (player, viewer) = (
            PeerInfo::new("held-roles", "p"),
            PeerInfo::new("held-roles", "v"),
        );
        let seat = role(true);
        player.set_role(role(false));
        viewer.set_role(seat.clone());
        let t0 = Instant::now();
        let to: SocketAddr = "127.0.0.1:9".parse().unwrap();
        let full = || -> std::io::Result<usize> { Err(std::io::Error::from_raw_os_error(ENOBUFS)) };
        let mut h = Held::default();
        let mut out: Vec<Vec<u8>> = Vec::new();
        // The viewer's are held (no room)…
        assert_eq!(h.send(&viewer, to, b"v1", t0, |_, _| full()), Sent::Held);
        let did = h.send(&viewer, to, b"v2", t0, |_, _| {
            panic!("tried ahead of its own")
        });
        assert_eq!(did, Sent::Held);
        // …and the player's is tried at once, and goes when there is room.
        let did = h.send(&player, to, b"p1", t0, |d, _| {
            out.push(d.to_vec());
            Ok(d.len())
        });
        assert_eq!(did, Sent::Out);
        // No room for the player's either: on the next try it goes before the viewer's.
        assert_eq!(h.send(&player, to, b"p2", t0, |_, _| full()), Sent::Held);
        assert!(h.flush(t0, |d, _| {
            out.push(d.to_vec());
            Ok(d.len())
        }));
        assert_eq!(
            out,
            [
                b"p1".to_vec(),
                b"p2".to_vec(),
                b"v1".to_vec(),
                b"v2".to_vec()
            ]
        );
        // Full: the viewer's go first, the player's are kept.
        for i in 0..HELD_MAX / 2 {
            h.send(&player, to, &[i as u8], t0, |_, _| full());
        }
        for i in 0..HELD_MAX {
            h.send(&viewer, to, &[i as u8], t0, |_, _| full());
        }
        assert_eq!(h.len(), HELD_MAX);
        assert_eq!(player.udp().lost, 0, "no player's datagram was pushed out");
        assert_eq!(viewer.udp().lost, (HELD_MAX / 2) as u64);
        // A viewer the host moves to a seat is a player from its next datagram (join.rs flips
        // the flag the socket was given).
        seat.on.store(false, Ordering::Relaxed);
        assert!(!viewer.viewer());
    }

    #[test]
    fn the_payload_type_follows_the_streams_profile() {
        let t = TrackPts {
            h264: vec![(Pt::from(108), 0x42e01f), (Pt::from(114), 0x64001f)],
            h265: None,
        };
        assert_eq!(t.h264_for(Some(0x64)), Some(Pt::from(114)));
        assert_eq!(
            t.h264_for(Some(0x4d)),
            Some(Pt::from(108)),
            "else the first"
        );
        assert_eq!(t.h264_for(None), Some(Pt::from(108)));
        assert_eq!(TrackPts::default().h264_for(Some(0x64)), None);
    }

    #[test]
    fn the_host_is_told_only_when_the_estimate_stays_under_the_streams_rate() {
        let t0 = Instant::now();
        let mut t = super::super::TrackSt {
            on: true,
            stream_kbps: Some(15_000),
            ..Default::default()
        };
        t.estimate(14_000, t0); // a few percent under: it carries it
        assert!(!t.slow(t0 + Duration::from_secs(9)));
        t.estimate(9_000, t0);
        assert!(!t.slow(t0 + Duration::from_secs(4)));
        t.estimate(8_500, t0 + Duration::from_secs(3));
        assert!(t.slow(t0 + super::super::SLOW_FOR));
        t.estimate(16_000, t0 + Duration::from_secs(6));
        assert!(!t.slow(t0 + Duration::from_secs(20)));
        t.on = false;
        t.estimate(1_000, t0);
        assert!(!t.slow(t0 + Duration::from_secs(20)), "not on the track");
    }

    #[test]
    fn a_late_sound_frame_is_dropped_and_does_not_leap_the_clock() {
        // The first frame starts the count at 0.
        assert_eq!(super::audio_count(None, 0, 100), Some(0));
        // The next frame steps by one; a gap steps over the lost frames.
        assert_eq!(super::audio_count(Some(100), 0, 101), Some(1));
        assert_eq!(super::audio_count(Some(101), 1, 104), Some(4));
        // A frame recovered by FEC after a newer one went out is late: dropped, not 65535 ahead.
        assert_eq!(super::audio_count(Some(101), 1, 100), None);
        // A repeat of the last frame is dropped too.
        assert_eq!(super::audio_count(Some(101), 1, 101), None);
        // The index wraps: 65535 then 0 is one step forward.
        assert_eq!(super::audio_count(Some(65535), 7, 0), Some(8));
        // Late across the wrap: 0 sent, then 65535 arrives.
        assert_eq!(super::audio_count(Some(0), 8, 65535), None);
    }

    #[test]
    fn the_sounds_rtp_time_steps_by_its_frame_length_at_48_khz() {
        // 2 channels, 16 bits, 48 kHz, 480 samples a frame (10 ms): 480 ticks.
        assert_eq!(
            super::audio_ticks(&[2, 16, 0, 0, 0xbb, 0x80, 0, 0, 0x01, 0xe0]),
            Some(480)
        );
        // 24 kHz with 240 samples is still 10 ms: 480 ticks of Opus's 48 kHz clock.
        assert_eq!(
            super::audio_ticks(&[2, 16, 0, 0, 0x5d, 0xc0, 0, 0, 0, 0xf0]),
            Some(480)
        );
        assert_eq!(
            super::audio_ticks(&[2, 16, 0, 0, 0xbb, 0x80]),
            None,
            "short"
        );
        assert_eq!(
            super::audio_ticks(&[2, 16, 0, 0, 0, 0, 0, 0, 1, 0xe0]),
            None
        );
    }

    #[test]
    fn the_connection_check_runs_at_the_start_and_counts_slow_seconds_with_hysteresis() {
        let t0 = Instant::now();
        let mut t = super::super::TrackSt {
            on: true,
            stream_kbps: Some(15_000),
            on_at: Some(t0),
            ..Default::default()
        };
        assert!(t.measuring(t0 + Duration::from_secs(5)), "no estimate yet");
        t.estimate(30_000, t0 + Duration::from_secs(1));
        assert!(t.measuring(t0 + Duration::from_secs(1)));
        assert!(!t.measuring(t0 + super::super::CHECK_FOR));
        // 20% to spare over what it carries.
        assert_eq!(t.fit_kbps(), Some(25_000));
        // Under the line (90% of the rate): counted from then…
        t.estimate(9_000, t0 + Duration::from_secs(2));
        assert_eq!(t.under_s(t0 + Duration::from_secs(12)), 10);
        // …through an estimate between the line and the rate…
        t.estimate(14_000, t0 + Duration::from_secs(5));
        assert_eq!(t.under_s(t0 + Duration::from_secs(12)), 10);
        // …until it is back up to the rate.
        t.estimate(15_000, t0 + Duration::from_secs(6));
        assert_eq!(t.under_s(t0 + Duration::from_secs(12)), 0);
        assert_eq!(t.fit_kbps(), Some(12_500));
    }

    /// #720: on a wired home network the estimate fell to 1.5 Mbit/s over a still menu with no
    /// loss at all. After three clean seconds it is raised back to the stream's rate, and again
    /// whenever it falls while the link stays clean.
    #[test]
    fn keep_up_raises_a_fallen_estimate_on_a_clean_link() {
        let t0 = Instant::now();
        let mut k = KeepUp::default();
        let s = |k: &mut KeepUp, i: u64, est: u32| {
            k.second(
                Some(est),
                Some(10_000),
                Some(0.0),
                0,
                Some(2),
                t0 + Duration::from_secs(i),
            )
        };
        assert_eq!(s(&mut k, 0, 9_500), None, "near the rate: left alone");
        assert_eq!(s(&mut k, 1, 1_500), None, "one clean second is not enough");
        assert_eq!(s(&mut k, 2, 1_500), Some(10_000));
        assert_eq!(s(&mut k, 3, 1_400), None, "not again at once");
        assert_eq!(s(&mut k, 8, 1_400), Some(10_000), "it stayed clean: again");
        assert_eq!(k.raised, 2);
    }

    /// A link that is really slow loses packets once the estimate is raised: after three such
    /// raises its estimate is left alone, and a lossy or delayed link is never raised.
    #[test]
    fn keep_up_leaves_a_really_slow_link_alone() {
        let t0 = Instant::now();
        let mut k = KeepUp::default();
        let mut nacks = 0;
        let mut raised = 0;
        for i in 0..120u64 {
            let r = k.second(
                Some(1_000),
                Some(15_000),
                Some(0.0),
                nacks,
                Some(30),
                t0 + Duration::from_secs(i),
            );
            if r.is_some() {
                raised += 1;
                nacks += 40; // the raise floods it
            }
        }
        assert_eq!(raised, KEEP_UP_TRIES);

        let mut lossy = KeepUp::default();
        let mut rising = KeepUp::default();
        for i in 0..30u64 {
            let at = t0 + Duration::from_secs(i);
            assert_eq!(
                lossy.second(Some(1_000), Some(15_000), Some(0.05), 0, Some(30), at),
                None
            );
            let rtt = if i == 0 { 30 } else { 120 };
            assert_eq!(
                rising.second(Some(1_000), Some(15_000), Some(0.0), 0, Some(rtt), at),
                None
            );
        }
    }
}

#[cfg(test)]
mod network_change {
    use super::*;

    /// A driver on `ips`, as start() makes one.
    fn driver(ips: &[IpAddr]) -> (Driver, mpsc::Receiver<Packet>) {
        let (cmd, _) = mpsc::unbounded_channel();
        let (pkt_tx, pkt_rx) = mpsc::channel(16);
        let mut d = Driver {
            socks: Vec::new(),
            ips: Vec::new(),
            looked: Instant::now(),
            pkt_tx,
            extra: Vec::new(),
            peers: Vec::new(),
            rooms: HashMap::new(),
            local_rooms: std::collections::HashSet::new(),
            stun_pending: StunPending::default(),
            stun_ask: None,
            stun_kept: HashMap::new(),
            cmd,
            nat_want: None,
            nat_task: None,
        };
        d.on_addrs(ips.to_vec());
        (d, pkt_rx)
    }

    #[tokio::test]
    async fn the_sockets_follow_this_computer_to_another_network_and_back() {
        let home = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let cafe = IpAddr::V6(Ipv6Addr::LOCALHOST);
        let (mut d, mut pkts) = driver(&[home]);
        let at_home = d.addrs().next().unwrap();
        assert_eq!((d.socks.len(), at_home.ip()), (1, home));
        d.extra.push(
            Candidate::server_reflexive("198.51.100.7:5000".parse().unwrap(), at_home, "udp")
                .unwrap(),
        );
        // Another network: only its address is offered, and nothing the old router said.
        d.on_addrs(vec![cafe]);
        let there: Vec<_> = d.addrs().collect();
        assert_eq!(there.len(), 1);
        assert_eq!(there[0].ip(), cafe);
        assert!(d.extra.is_empty());
        // What arrives there is heard, under the socket it came in on.
        let from = UdpSocket::bind((cafe, 0)).await.unwrap();
        from.send_to(b"hi", there[0]).await.unwrap();
        let (i, _, data) = tokio::time::timeout(Duration::from_secs(5), pkts.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!((d.socks[i].addr, data.as_slice()), (there[0], &b"hi"[..]));
        // No network for a moment (asleep, Wi-Fi lost), then both: the order is the best first.
        d.on_addrs(vec![]);
        assert_eq!(d.addrs().count(), 0);
        d.on_addrs(vec![home, cafe]);
        let both: Vec<_> = d.addrs().map(|a| a.ip()).collect();
        assert_eq!(both, [home, cafe]);
        assert!(d.socks.len() <= 2, "a place that is free is used again");
    }

    /// A hosting task cut short closes its room: the last step it would have taken never runs.
    #[tokio::test]
    async fn a_room_closes_when_the_task_that_hosts_it_is_cut_short() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let host = tokio::spawn(async move {
            let _room = OpenRoom::new(&tx, "r1".into(), Kind::Join);
            std::future::pending::<()>().await;
        });
        assert!(matches!(rx.recv().await, Some(Cmd::RoomOpen(r, _)) if r == "r1"));
        host.abort();
        assert!(matches!(rx.recv().await, Some(Cmd::RoomClose(r)) if r == "r1"));
    }
}
