//! The conversion on Android, with the phone's own codecs through the NDK's C API (libmediandk,
//! opened at run time like `golive_native/android.rs`): MediaExtractor reads the WebM, the video
//! decoder draws straight into the H.264 encoder's input surface (no picture is copied through
//! our memory), Opus is decoded to PCM and encoded as AAC, and MediaMuxer writes the .mp4. The
//! input surface needs Android 8 (API 26); without it nothing is offered.
//!
//! Two extractors read the file, one per track, and whichever track is behind is stepped next, so
//! the two stay interleaved. The muxer takes samples only once both encoders named their format:
//! the first few wait in memory.

use std::collections::VecDeque;
use std::ffi::{c_char, c_int, c_long, c_void, CStr, CString};
use std::os::fd::AsRawFd;
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::json;

use super::{failure, Control, Failure};

type P = *mut c_void;

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct Info {
    offset: i32,
    size: i32,
    pts_us: i64,
    flags: u32,
}

const ENCODE: u32 = 1;
const FLAG_CONFIG: u32 = 2;
const FLAG_END: u32 = 4;
const TRY_LATER: isize = -1;
const FORMAT_CHANGED: isize = -2;
const BUFFERS_CHANGED: isize = -3;
const COLOR_FORMAT_SURFACE: i32 = 0x7f00_0789;
/// MediaFormat.COLOR_TRANSFER_SDR_VIDEO: asks the decoder to tone-map HDR (Android 12+; an older
/// one ignores it).
const TRANSFER_SDR: i32 = 3;
const WAIT_US: i64 = 10_000;
/// Neither track moved for this long: a codec hung.
const STALL: Duration = Duration::from_secs(30);

macro_rules! api {
    ($($name:ident: $sym:literal = fn($($a:ty),*) $(-> $r:ty)?;)*) => {
        struct Api { $($name: unsafe extern "C" fn($($a),*) $(-> $r)?,)* }
        fn load(find: &dyn Fn(&CStr) -> Option<P>) -> Option<Api> {
            unsafe {
                Some(Api {
                    $($name: std::mem::transmute::<P, unsafe extern "C" fn($($a),*) $(-> $r)?>(find($sym)?),)*
                })
            }
        }
    };
}

api! {
    ex_new: c"AMediaExtractor_new" = fn() -> P;
    ex_delete: c"AMediaExtractor_delete" = fn(P) -> c_int;
    ex_source: c"AMediaExtractor_setDataSourceFd" = fn(P, c_int, i64, i64) -> c_int;
    ex_tracks: c"AMediaExtractor_getTrackCount" = fn(P) -> usize;
    ex_format: c"AMediaExtractor_getTrackFormat" = fn(P, usize) -> P;
    ex_select: c"AMediaExtractor_selectTrack" = fn(P, usize) -> c_int;
    ex_read: c"AMediaExtractor_readSampleData" = fn(P, *mut u8, usize) -> isize;
    ex_time: c"AMediaExtractor_getSampleTime" = fn(P) -> i64;
    ex_advance: c"AMediaExtractor_advance" = fn(P) -> bool;
    mux_new: c"AMediaMuxer_new" = fn(c_int, c_int) -> P;
    mux_delete: c"AMediaMuxer_delete" = fn(P) -> c_int;
    mux_track: c"AMediaMuxer_addTrack" = fn(P, P) -> isize;
    mux_start: c"AMediaMuxer_start" = fn(P) -> c_int;
    mux_stop: c"AMediaMuxer_stop" = fn(P) -> c_int;
    mux_write: c"AMediaMuxer_writeSampleData" = fn(P, usize, *const u8, *const Info) -> c_int;
    decoder: c"AMediaCodec_createDecoderByType" = fn(*const c_char) -> P;
    encoder: c"AMediaCodec_createEncoderByType" = fn(*const c_char) -> P;
    configure: c"AMediaCodec_configure" = fn(P, P, P, P, u32) -> c_int;
    input_surface: c"AMediaCodec_createInputSurface" = fn(P, *mut P) -> c_int;
    end_input: c"AMediaCodec_signalEndOfInputStream" = fn(P) -> c_int;
    start: c"AMediaCodec_start" = fn(P) -> c_int;
    stop: c"AMediaCodec_stop" = fn(P) -> c_int;
    delete: c"AMediaCodec_delete" = fn(P) -> c_int;
    in_next: c"AMediaCodec_dequeueInputBuffer" = fn(P, i64) -> isize;
    in_buf: c"AMediaCodec_getInputBuffer" = fn(P, usize, *mut usize) -> *mut u8;
    in_queue: c"AMediaCodec_queueInputBuffer" = fn(P, usize, c_long, usize, u64, u32) -> c_int;
    out_next: c"AMediaCodec_dequeueOutputBuffer" = fn(P, *mut Info, i64) -> isize;
    out_buf: c"AMediaCodec_getOutputBuffer" = fn(P, usize, *mut usize) -> *mut u8;
    out_format: c"AMediaCodec_getOutputFormat" = fn(P) -> P;
    out_release: c"AMediaCodec_releaseOutputBuffer" = fn(P, usize, bool) -> c_int;
    out_release_at: c"AMediaCodec_releaseOutputBufferAtTime" = fn(P, usize, i64) -> c_int;
    f_new: c"AMediaFormat_new" = fn() -> P;
    f_delete: c"AMediaFormat_delete" = fn(P) -> c_int;
    f_i32: c"AMediaFormat_getInt32" = fn(P, *const c_char, *mut i32) -> bool;
    f_i64: c"AMediaFormat_getInt64" = fn(P, *const c_char, *mut i64) -> bool;
    f_str: c"AMediaFormat_getString" = fn(P, *const c_char, *mut *const c_char) -> bool;
    f_set_i32: c"AMediaFormat_setInt32" = fn(P, *const c_char, i32);
    f_set_str: c"AMediaFormat_setString" = fn(P, *const c_char, *const c_char);
    window_release: c"ANativeWindow_release" = fn(P);
}

extern "C" {
    fn dlopen(path: *const c_char, mode: c_int) -> P;
    fn dlsym(handle: P, name: *const c_char) -> P;
}

fn api() -> Option<&'static Api> {
    static API: OnceLock<Option<Api>> = OnceLock::new();
    API.get_or_init(|| {
        let libs = [c"libmediandk.so", c"libandroid.so"].map(|l| unsafe { dlopen(l.as_ptr(), 1) });
        load(&|n: &CStr| {
            libs.iter()
                .filter(|l| !l.is_null())
                .map(|l| unsafe { dlsym(*l, n.as_ptr()) })
                .find(|p| !p.is_null())
        })
    })
    .as_ref()
}

pub(super) fn status() -> serde_json::Value {
    let have = api().is_some();
    json!({ "available": have, "by": have.then_some("phone"), "ffmpeg": null })
}

fn bad(what: &str, rc: impl std::fmt::Display) -> Failure {
    failure("convert", format!("{what}: {rc}"))
}

/// Something of the library's, let go of with its owner.
struct Owned {
    p: P,
    free: unsafe extern "C" fn(P) -> c_int,
}

impl Owned {
    fn new(p: P, free: unsafe extern "C" fn(P) -> c_int, what: &str) -> Result<Owned, Failure> {
        if p.is_null() {
            return Err(bad(what, "not available"));
        }
        Ok(Owned { p, free })
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { (self.free)(self.p) };
    }
}

fn get_i32(a: &Api, f: &Owned, k: &CStr) -> Option<i32> {
    let mut v = 0;
    unsafe { (a.f_i32)(f.p, k.as_ptr(), &mut v) }.then_some(v)
}

fn mime_of(a: &Api, f: &Owned) -> Option<CString> {
    let mut s: *const c_char = std::ptr::null();
    let ok = unsafe { (a.f_str)(f.p, c"mime".as_ptr(), &mut s) };
    (ok && !s.is_null()).then(|| unsafe { CStr::from_ptr(s) }.to_owned())
}

fn format(a: &'static Api, mime: &CStr, set: &[(&CStr, i32)]) -> Result<Owned, Failure> {
    let f = Owned::new(unsafe { (a.f_new)() }, a.f_delete, "AMediaFormat_new")?;
    unsafe { (a.f_set_str)(f.p, c"mime".as_ptr(), mime.as_ptr()) };
    for (k, v) in set {
        unsafe { (a.f_set_i32)(f.p, k.as_ptr(), *v) };
    }
    Ok(f)
}

/// One track of the clip: its own extractor, on the first track whose type starts with `kind`.
struct Track {
    ex: Owned,
    format: Owned,
    mime: CString,
    ended: bool,
}

fn track(
    a: &'static Api,
    file: &std::fs::File,
    len: u64,
    kind: &str,
) -> Result<Option<Track>, Failure> {
    let ex = Owned::new(unsafe { (a.ex_new)() }, a.ex_delete, "AMediaExtractor_new")?;
    let rc = unsafe { (a.ex_source)(ex.p, file.as_raw_fd(), 0, len as i64) };
    if rc != 0 {
        return Err(failure("unreadable", format!("setDataSourceFd: {rc}")));
    }
    for i in 0..unsafe { (a.ex_tracks)(ex.p) } {
        let f = Owned::new(
            unsafe { (a.ex_format)(ex.p, i) },
            a.f_delete,
            "getTrackFormat",
        )?;
        let Some(mime) = mime_of(a, &f) else { continue };
        if mime.to_bytes().starts_with(kind.as_bytes()) {
            let rc = unsafe { (a.ex_select)(ex.p, i) };
            if rc != 0 {
                return Err(bad("selectTrack", rc));
            }
            return Ok(Some(Track {
                ex,
                format: f,
                mime,
                ended: false,
            }));
        }
    }
    Ok(None)
}

/// A codec, stopped (when started) and deleted with its owner.
struct Codec {
    a: &'static Api,
    p: P,
    started: bool,
}

impl Drop for Codec {
    fn drop(&mut self) {
        unsafe {
            if self.started {
                (self.a.stop)(self.p);
            }
            (self.a.delete)(self.p);
        }
    }
}

impl Codec {
    fn configured(
        a: &'static Api,
        mime: &CStr,
        f: &Owned,
        surface: P,
        encode: bool,
    ) -> Result<Codec, Failure> {
        let p = unsafe {
            if encode {
                (a.encoder)(mime.as_ptr())
            } else {
                (a.decoder)(mime.as_ptr())
            }
        };
        let name = mime.to_string_lossy();
        if p.is_null() {
            return Err(bad(&name, "this phone has no codec for it"));
        }
        let c = Codec {
            a,
            p,
            started: false,
        };
        let flags = if encode { ENCODE } else { 0 };
        let rc = unsafe { (a.configure)(p, f.p, surface, std::ptr::null_mut(), flags) };
        if rc != 0 {
            return Err(bad(&format!("configure {name}"), rc));
        }
        Ok(c)
    }

    fn start(&mut self) -> Result<(), Failure> {
        match unsafe { (self.a.start)(self.p) } {
            0 => {
                self.started = true;
                Ok(())
            }
            rc => Err(bad("start", rc)),
        }
    }

    /// The next sample of `t` into an input buffer, if one is free. True when it took one.
    fn feed(&self, t: &mut Track) -> Result<bool, Failure> {
        if t.ended {
            return Ok(false);
        }
        let a = self.a;
        let i = unsafe { (a.in_next)(self.p, 0) };
        if i < 0 {
            return Ok(false);
        }
        let mut cap = 0usize;
        let b = unsafe { (a.in_buf)(self.p, i as usize, &mut cap) };
        if b.is_null() {
            return Err(bad("getInputBuffer", "null"));
        }
        let n = unsafe { (a.ex_read)(t.ex.p, b, cap) };
        let (len, us, flags) = if n < 0 {
            t.ended = true;
            (0, 0, FLAG_END)
        } else {
            (n as usize, unsafe { (a.ex_time)(t.ex.p) }.max(0) as u64, 0)
        };
        let rc = unsafe { (a.in_queue)(self.p, i as usize, 0, len, us, flags) };
        if rc != 0 {
            return Err(bad("queueInputBuffer", rc));
        }
        if n >= 0 {
            unsafe { (a.ex_advance)(t.ex.p) };
        }
        Ok(true)
    }

    /// The next output: its buffer's index and what is in it.
    fn output(&self, wait_us: i64) -> Result<Out, Failure> {
        let mut info = Info::default();
        match unsafe { (self.a.out_next)(self.p, &mut info, wait_us) } {
            TRY_LATER | BUFFERS_CHANGED => Ok(Out::None),
            FORMAT_CHANGED => Ok(Out::Format),
            i if i < 0 => Err(bad("dequeueOutputBuffer", i)),
            i => Ok(Out::Buffer(i as usize, info)),
        }
    }

    fn bytes(&self, i: usize, info: &Info) -> &[u8] {
        let mut cap = 0usize;
        let p = unsafe { (self.a.out_buf)(self.p, i, &mut cap) };
        let (off, size) = (info.offset.max(0) as usize, info.size.max(0) as usize);
        if p.is_null() || size == 0 || off + size > cap {
            return &[];
        }
        unsafe { std::slice::from_raw_parts(p.add(off), size) }
    }
}

enum Out {
    None,
    Format,
    Buffer(usize, Info),
}

/// The .mp4 being written. `tracks` are the muxer's numbers once their formats are known.
struct Mux {
    a: &'static Api,
    m: Owned,
    tracks: Vec<Option<usize>>,
    started: bool,
    early: VecDeque<(usize, Vec<u8>, Info)>,
}

impl Mux {
    fn add(&mut self, which: usize, codec: &Codec) -> Result<(), Failure> {
        if self.tracks[which].is_some() {
            return Ok(());
        }
        let a = self.a;
        let f = Owned::new(
            unsafe { (a.out_format)(codec.p) },
            a.f_delete,
            "getOutputFormat",
        )?;
        let n = unsafe { (a.mux_track)(self.m.p, f.p) };
        if n < 0 {
            return Err(bad("addTrack", n));
        }
        self.tracks[which] = Some(n as usize);
        if self.tracks.iter().all(Option::is_some) {
            let rc = unsafe { (a.mux_start)(self.m.p) };
            if rc != 0 {
                return Err(bad("muxer start", rc));
            }
            self.started = true;
            while let Some((w, b, i)) = self.early.pop_front() {
                self.write(w, &b, i)?;
            }
        }
        Ok(())
    }

    fn write(&mut self, which: usize, b: &[u8], mut info: Info) -> Result<(), Failure> {
        info.offset = 0;
        info.size = b.len() as i32;
        info.flags &= !FLAG_END;
        if !self.started {
            self.early.push_back((which, b.to_vec(), info));
            return Ok(());
        }
        let n = self.tracks[which].unwrap_or(0);
        match unsafe { (self.a.mux_write)(self.m.p, n, b.as_ptr(), &info) } {
            0 => Ok(()),
            rc => Err(failure("disk", format!("writeSampleData: {rc}"))),
        }
    }
}

/// What an encoder has ready, into the file. Its time reached, or None when nothing was ready.
fn take_encoded(
    c: &Codec,
    which: usize,
    mux: &mut Mux,
    at: &mut i64,
    ended: &mut bool,
) -> Result<bool, Failure> {
    match c.output(0)? {
        Out::None => Ok(false),
        Out::Format => mux.add(which, c).map(|()| true),
        Out::Buffer(i, info) => {
            if info.flags & FLAG_CONFIG == 0 && info.size > 0 {
                mux.write(which, c.bytes(i, &info), info)?;
                *at = (*at).max(info.pts_us);
            }
            *ended |= info.flags & FLAG_END != 0;
            unsafe { (c.a.out_release)(c.p, i, false) };
            Ok(true)
        }
    }
}

struct Window(P, &'static Api);

impl Drop for Window {
    fn drop(&mut self) {
        unsafe { (self.1.window_release)(self.0) };
    }
}

struct Video {
    track: Track,
    dec: Codec,
    enc: Codec,
    /// After the codecs: they are stopped before their surface goes.
    _surface: Window,
    drawn_all: bool,
    at: i64,
    ended: bool,
}

/// About what the PS5 itself records at, by picture size and rate.
fn bitrate(w: i32, h: i32, fps: i32) -> i32 {
    let px = i64::from(w) * i64::from(h) * i64::from(fps.clamp(24, 60));
    (px / 10).clamp(4_000_000, 50_000_000) as i32
}

fn video(a: &'static Api, t: Track) -> Result<Video, Failure> {
    let (w, h) = (
        get_i32(a, &t.format, c"width").unwrap_or(0),
        get_i32(a, &t.format, c"height").unwrap_or(0),
    );
    if w <= 0 || h <= 0 {
        return Err(failure("unreadable", "the clip has no picture size"));
    }
    let fps = get_i32(a, &t.format, c"frame-rate")
        .filter(|f| *f > 0)
        .unwrap_or(60);
    let avc = c"video/avc";
    let f = format(
        a,
        avc,
        &[
            (c"width", w),
            (c"height", h),
            (c"color-format", COLOR_FORMAT_SURFACE),
            (c"bitrate", bitrate(w, h, fps)),
            (c"frame-rate", fps),
            (c"i-frame-interval", 2),
            // BT.709, limited range, SDR: what HD players assume, and what the stream then says.
            (c"color-standard", 1),
            (c"color-range", 2),
            (c"color-transfer", TRANSFER_SDR),
        ],
    )?;
    let mut enc = Codec::configured(a, avc, &f, std::ptr::null_mut(), true)?;
    let mut win: P = std::ptr::null_mut();
    let rc = unsafe { (a.input_surface)(enc.p, &mut win) };
    if rc != 0 || win.is_null() {
        return Err(bad("createInputSurface", rc));
    }
    let surface = Window(win, a);
    enc.start()?;
    unsafe { (a.f_set_i32)(t.format.p, c"color-transfer-request".as_ptr(), TRANSFER_SDR) };
    // A clip that does not say its colours: the decoder would take the old SD ones (BT.601) and
    // every colour would shift. A PS5's clips are HD.
    for (k, v) in [
        (c"color-standard", 1),
        (c"color-range", 2),
        (c"color-transfer", TRANSFER_SDR),
    ] {
        if get_i32(a, &t.format, k).is_none_or(|n| n == 0) {
            unsafe { (a.f_set_i32)(t.format.p, k.as_ptr(), v) };
        }
    }
    let mut dec = Codec::configured(a, &t.mime, &t.format, surface.0, false)?;
    dec.start()?;
    Ok(Video {
        track: t,
        dec,
        enc,
        _surface: surface,
        drawn_all: false,
        at: 0,
        ended: false,
    })
}

impl Video {
    fn step(&mut self, a: &Api, mux: &mut Mux) -> Result<bool, Failure> {
        let mut moved = take_encoded(&self.enc, 0, mux, &mut self.at, &mut self.ended)?;
        if !self.drawn_all {
            moved |= self.dec.feed(&mut self.track)?;
            if let Out::Buffer(i, info) = self.dec.output(0)? {
                moved = true;
                if info.size > 0 || info.flags & FLAG_END == 0 {
                    // Drawn with its own time, which is the encoded frame's time.
                    let rc = unsafe { (a.out_release_at)(self.dec.p, i, info.pts_us * 1000) };
                    if rc != 0 {
                        return Err(bad("releaseOutputBufferAtTime", rc));
                    }
                } else {
                    unsafe { (a.out_release)(self.dec.p, i, false) };
                }
                if info.flags & FLAG_END != 0 {
                    self.drawn_all = true;
                    let rc = unsafe { (a.end_input)(self.enc.p) };
                    if rc != 0 {
                        return Err(bad("signalEndOfInputStream", rc));
                    }
                }
            }
        }
        Ok(moved)
    }
}

struct Audio {
    track: Track,
    dec: Codec,
    enc: Option<Codec>,
    /// Decoded sound the encoder has not taken yet, and the time of its first byte.
    pcm: VecDeque<u8>,
    pcm_us: i64,
    bytes_per_s: i64,
    frame: usize,
    decoded_all: bool,
    fed_all: bool,
    at: i64,
    ended: bool,
}

fn audio(a: &'static Api, t: Track) -> Result<Audio, Failure> {
    let mut dec = Codec::configured(a, &t.mime, &t.format, std::ptr::null_mut(), false)?;
    dec.start()?;
    Ok(Audio {
        track: t,
        dec,
        enc: None,
        pcm: VecDeque::new(),
        pcm_us: 0,
        bytes_per_s: 0,
        frame: 0,
        decoded_all: false,
        fed_all: false,
        at: 0,
        ended: false,
    })
}

impl Audio {
    /// The encoder, once the decoder said what its sound is like.
    fn open_encoder(&mut self, a: &'static Api) -> Result<(), Failure> {
        if self.enc.is_some() {
            return Ok(());
        }
        let f = Owned::new(
            unsafe { (a.out_format)(self.dec.p) },
            a.f_delete,
            "getOutputFormat",
        )?;
        let rate = get_i32(a, &f, c"sample-rate").unwrap_or(48_000);
        let ch = get_i32(a, &f, c"channel-count").unwrap_or(2);
        // 2 is 16-bit, what decoders give unless asked; nothing else is asked for.
        if get_i32(a, &f, c"pcm-encoding").unwrap_or(2) != 2 || ch < 1 || rate < 8000 {
            return Err(bad("sound", format!("{ch} channels at {rate}")));
        }
        self.frame = ch as usize * 2;
        self.bytes_per_s = i64::from(rate) * i64::from(ch) * 2;
        let aac = c"audio/mp4a-latm";
        let f = format(
            a,
            aac,
            &[
                (c"sample-rate", rate),
                (c"channel-count", ch),
                (c"bitrate", 96_000 * ch.min(6)),
                (c"aac-profile", 2),
            ],
        )?;
        let mut enc = Codec::configured(a, aac, &f, std::ptr::null_mut(), true)?;
        enc.start()?;
        self.enc = Some(enc);
        Ok(())
    }

    fn step(&mut self, a: &'static Api, mux: &mut Mux) -> Result<bool, Failure> {
        let mut moved = false;
        if let Some(enc) = &self.enc {
            moved |= take_encoded(enc, 1, mux, &mut self.at, &mut self.ended)?;
        }
        if !self.decoded_all && self.pcm.len() < 1 << 18 {
            moved |= self.dec.feed(&mut self.track)?;
            match self.dec.output(0)? {
                Out::None => {}
                Out::Format => {
                    self.open_encoder(a)?;
                    moved = true;
                }
                Out::Buffer(i, info) => {
                    self.open_encoder(a)?;
                    if self.pcm.is_empty() {
                        self.pcm_us = info.pts_us;
                    }
                    self.pcm.extend(self.dec.bytes(i, &info));
                    unsafe { (a.out_release)(self.dec.p, i, false) };
                    self.decoded_all = info.flags & FLAG_END != 0;
                    moved = true;
                }
            }
        }
        let Some(enc) = &self.enc else {
            return Ok(moved);
        };
        if self.fed_all || (self.pcm.is_empty() && !self.decoded_all) {
            return Ok(moved);
        }
        let i = unsafe { (a.in_next)(enc.p, 0) };
        if i < 0 {
            return Ok(moved);
        }
        let mut cap = 0usize;
        let b = unsafe { (a.in_buf)(enc.p, i as usize, &mut cap) };
        if b.is_null() || cap < self.frame {
            return Err(bad("getInputBuffer", cap));
        }
        let n = self.pcm.len().min(cap) / self.frame * self.frame;
        for (k, v) in self.pcm.drain(..n).enumerate() {
            unsafe { *b.add(k) = v };
        }
        let last = self.decoded_all && self.pcm.len() < self.frame;
        let rc = unsafe {
            (a.in_queue)(
                enc.p,
                i as usize,
                0,
                n,
                self.pcm_us.max(0) as u64,
                if last { FLAG_END } else { 0 },
            )
        };
        if rc != 0 {
            return Err(bad("queueInputBuffer", rc));
        }
        self.pcm_us += n as i64 * 1_000_000 / self.bytes_per_s;
        self.fed_all = last;
        Ok(true)
    }
}

pub(super) fn convert(src: &Path, part: &Path, ctl: &Control) -> Result<(), Failure> {
    let a = api().ok_or_else(|| failure("unavailable", "this Android is too old for it"))?;
    let file = std::fs::File::open(src).map_err(|e| failure("missing", e.to_string()))?;
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let t = track(a, &file, len, "video/")?
        .ok_or_else(|| failure("unreadable", "no picture in the clip"))?;
    let mut total = 0i64;
    unsafe { (a.f_i64)(t.format.p, c"durationUs".as_ptr(), &mut total) };
    let mut v = video(a, t)?;
    // A second handle: two extractors on one would share its read position.
    let sound = std::fs::File::open(src).map_err(|e| failure("missing", e.to_string()))?;
    let mut s = track(a, &sound, len, "audio/")?
        .map(|t| audio(a, t))
        .transpose()?;
    let out = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(true)
        .open(part)
        .map_err(|e| failure("disk", e.to_string()))?;
    let m = Owned::new(
        unsafe { (a.mux_new)(out.as_raw_fd(), 0) },
        a.mux_delete,
        "AMediaMuxer_new",
    )?;
    let tracks = vec![None; if s.is_some() { 2 } else { 1 }];
    let mut mux = Mux {
        a,
        m,
        tracks,
        started: false,
        early: VecDeque::new(),
    };
    let mut last = Instant::now();
    loop {
        if ctl.stopped() {
            return Err(failure("stopped", ""));
        }
        let sound_ended = s.as_ref().is_none_or(|s| s.ended);
        if v.ended && sound_ended {
            break;
        }
        // The track that is behind goes first; the other one too when it could do nothing.
        let sound_first = !sound_ended && (v.ended || s.as_ref().is_some_and(|s| s.at < v.at));
        let mut moved = false;
        for sound in [sound_first, !sound_first] {
            if moved {
                break;
            }
            moved = match (&mut s, sound) {
                (Some(s), true) if !s.ended => s.step(a, &mut mux)?,
                (_, false) if !v.ended => v.step(a, &mut mux)?,
                _ => false,
            };
        }
        if moved {
            last = Instant::now();
            ctl.progress(v.at as f64, total as f64);
        } else if last.elapsed() > STALL {
            return Err(bad("codec", "no progress for 30 s"));
        } else {
            std::thread::sleep(Duration::from_micros(WAIT_US as u64 / 5));
        }
    }
    if !mux.started {
        return Err(failure("unreadable", "no frames in the clip"));
    }
    match unsafe { (a.mux_stop)(mux.m.p) } {
        0 => {}
        rc => return Err(failure("disk", format!("muxer stop: {rc}"))),
    }
    drop(mux);
    out.sync_all().map_err(|e| failure("disk", e.to_string()))
}
