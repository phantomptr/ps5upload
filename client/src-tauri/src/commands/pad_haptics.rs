//! A DualSense's haptics while Remote Play plays (USB only).
//!
//! In DualSense mode a PS5 game drives the pad's two voice-coil actuators with sound rather
//! than rumble levels: the engine passes on 10 ms frames of 3 kHz stereo s16le PCM (rp_stream
//! `StreamSink::haptics`), the page hands each to `pad_haptics_push`, and they are played on
//! the controller's own USB audio device, whose channels 3 and 4 are the left and right
//! actuators (1 and 2 are its speaker and headphones, left silent): stereo → 4 channels,
//! 3 kHz → 48 kHz.
//!
//! Over Bluetooth the pad has no audio device (its haptics travel in vendor reports nobody has
//! documented), and a Mac shows the USB device as stereo until it is set to 4 channels in
//! Audio MIDI Setup; then no stream opens here, `pad_haptics_push` answers false, and the page
//! turns the haptics into rumble instead (lib/dualSense.ts).
//!
//! In the Android app only a PlayStation Portal's own controller is played this way, when its switch
//! is on and everything says the sound gets there (`fine`, #1435): the same frames, brought to
//! 48 kHz the same way, through a player of its own (`sles`).

// The HID and desktop audio sides are not built for phones.
#![cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;

#[cfg(target_os = "android")]
#[path = "pad_haptics_android.rs"]
mod android;
#[path = "pad_haptics_fine.rs"]
pub(crate) mod fine;
#[path = "pad_haptics_sles.rs"]
mod sles;
#[cfg(target_os = "android")]
pub(crate) use android::{look_again, sounding, wake};

/// The rate the console sends haptics at, and the rate they are played at.
pub const IN_RATE: u32 = 3000;
pub const OUT_RATE: u32 = 48000;
const RATIO: usize = (OUT_RATE / IN_RATE) as usize;
/// Played frames kept ready after a gap before playing starts again: 40 ms. The frames come in
/// bursts (they pass through the page, which is held up now and then), and 20 ms ran dry over and
/// over: the actuators stopped and started, a buzzy, broken feel instead of the game's. 40 ms is
/// about what the game's sound waits too, so the two stay together.
const PREFILL: usize = OUT_RATE as usize / 25;
/// The most kept: past this (150 ms) a burst is cut back to `PREFILL * 2`, the oldest dropped, so
/// haptics never trail the game for long. Cut back only to the cap (as before), one burst left
/// them that far behind until the stream next ran dry.
const MAX_QUEUED: usize = OUT_RATE as usize * 3 / 20;
const AFTER_CUT: usize = PREFILL * 2;

/// How much a [`Queue`] holds.
#[derive(Debug, Clone, Copy)]
struct Limits {
    prefill: usize,
    max: usize,
    after_cut: usize,
}
const DESKTOP_LIMITS: Limits = Limits {
    prefill: PREFILL,
    max: MAX_QUEUED,
    after_cut: AFTER_CUT,
};
/// The Portal's player has 15 ms of its own on top, and its own controls are held in the hand that
/// feels them: 20 ms before playing, 40 ms at most.
#[cfg(any(target_os = "android", test))]
const FINE_LIMITS: Limits = Limits {
    prefill: OUT_RATE as usize / 50,
    max: OUT_RATE as usize / 25,
    after_cut: OUT_RATE as usize / 50,
};

/// Names the controller's audio device goes by: "DualSense Wireless Controller" on macOS and
/// Windows, "Wireless Controller" (ALSA's card) on Linux.
const NEEDLES: [&str; 2] = ["DualSense", "Wireless Controller"];

pub fn is_dualsense_audio(name: &str) -> bool {
    NEEDLES.iter().any(|n| name.contains(n))
}

/// 3 kHz stereo s16le → 48 kHz stereo f32 (-1..1), linear between samples, carried across
/// frames so a frame boundary is not a step.
#[derive(Debug, Default)]
pub struct Upsampler {
    last: [f32; 2],
}

impl Upsampler {
    pub fn push(&mut self, pcm: &[u8], out: &mut VecDeque<[f32; 2]>) {
        for s in pcm.as_chunks::<4>().0 {
            let next = [
                f32::from(i16::from_le_bytes([s[0], s[1]])) / 32768.0,
                f32::from(i16::from_le_bytes([s[2], s[3]])) / 32768.0,
            ];
            for k in 1..=RATIO {
                let t = k as f32 / RATIO as f32;
                out.push_back([
                    self.last[0] + (next[0] - self.last[0]) * t,
                    self.last[1] + (next[1] - self.last[1]) * t,
                ]);
            }
            self.last = next;
        }
    }
}

/// What the audio callback plays from.
#[derive(Debug)]
pub struct Queue {
    frames: VecDeque<[f32; 2]>,
    up: Upsampler,
    limits: Limits,
    /// Waiting for `prefill` frames before playing (at the start, and after running dry).
    filling: bool,
}

impl Queue {
    fn new(limits: Limits) -> Self {
        Queue {
            frames: VecDeque::new(),
            up: Upsampler::default(),
            limits,
            filling: true,
        }
    }

    /// Queue a frame; how many played frames were dropped for it.
    pub fn push(&mut self, pcm: &[u8]) -> usize {
        self.up.push(pcm, &mut self.frames);
        if self.frames.len() <= self.limits.max {
            return 0;
        }
        let over = self.frames.len() - self.limits.after_cut;
        self.frames.drain(..over);
        over
    }

    /// Forget what waits: something else has the actuators.
    fn clear(&mut self) {
        *self = Queue::new(self.limits);
    }

    /// Fill `out` (interleaved, `channels` per frame) with the haptics on channels 3 and 4; how
    /// many frames of it are haptics and not silence.
    pub fn fill<T>(&mut self, out: &mut [T], channels: usize, conv: impl Fn(f32) -> T) -> usize {
        if self.filling && self.frames.len() >= self.limits.prefill {
            self.filling = false;
        }
        let mut played = 0;
        for f in out.chunks_mut(channels) {
            let v = if self.filling {
                None
            } else {
                self.frames.pop_front()
            };
            if v.is_none() {
                self.filling = true;
            } else {
                played += 1;
            }
            let [l, r] = v.unwrap_or([0.0, 0.0]);
            for (c, s) in f.iter_mut().enumerate() {
                *s = conv(match c {
                    2 => l,
                    3 => r,
                    _ => 0.0,
                });
            }
        }
        played
    }
}

/// The next piece for the Portal's player: 16-bit, four channels, silence where nothing waits.
#[cfg(target_os = "android")]
fn play_into(out: &mut [i16]) {
    match QUEUE.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        Some(q) => fine::count_played(q.fill(out, sles::CHANNELS, to_i16)),
        None => out.fill(0),
    }
}

#[cfg(any(target_os = "android", test))]
fn to_i16(v: f32) -> i16 {
    (v * 32767.0) as i16
}

static QUEUE: Mutex<Option<Queue>> = Mutex::new(None);
/// The controller's stream: closed (or it could not be opened), opening, or playing.
const CLOSED: u8 = 0;
const OPENING: u8 = 1;
const PLAYING: u8 = 2;
static STATE: AtomicU8 = AtomicU8::new(CLOSED);
/// The console's haptics strength setting (0 off, 1 strong, 2 medium, 3 weak).
static STRENGTH: AtomicU8 = AtomicU8::new(1);

pub fn set_strength(s: u8) {
    STRENGTH.store(s, Ordering::Relaxed);
}

/// The controller's stream in a word, for a bug report (pad_report.rs).
pub fn state_name() -> &'static str {
    match STATE.load(Ordering::Relaxed) {
        PLAYING => "playing",
        OPENING => "opening",
        _ => "closed",
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod output {
    use super::*;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;
    use std::time::Duration;

    static RUNNING: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

    fn device_name(d: &cpal::Device) -> String {
        d.description()
            .map(|x| {
                let mut s = x.name().to_string();
                for e in x.extended() {
                    s.push(' ');
                    s.push_str(e);
                }
                s
            })
            .unwrap_or_default()
    }

    fn candidates() -> Vec<cpal::Device> {
        let host = cpal::default_host();
        match host.output_devices() {
            Ok(it) => it.filter(|d| is_dualsense_audio(&device_name(d))).collect(),
            Err(_) => Vec::new(),
        }
    }

    pub fn present() -> bool {
        !candidates().is_empty()
    }

    /// A 48 kHz config with 4 channels or more, in a sample format we write.
    fn config(d: &cpal::Device) -> Option<(cpal::StreamConfig, cpal::SampleFormat)> {
        let mut best: Option<cpal::SupportedStreamConfig> = None;
        for c in d.supported_output_configs().ok()? {
            if c.channels() < 4
                || !matches!(
                    c.sample_format(),
                    cpal::SampleFormat::F32 | cpal::SampleFormat::I16
                )
            {
                continue;
            }
            let Some(c) = c.try_with_sample_rate(OUT_RATE) else {
                continue;
            };
            // Fewest channels (4 when offered), f32 when both are.
            let better = best.as_ref().is_none_or(|b| {
                c.channels() < b.channels()
                    || (c.channels() == b.channels()
                        && c.sample_format() == cpal::SampleFormat::F32)
            });
            if better {
                best = Some(c);
            }
        }
        let c = best?;
        let format = c.sample_format();
        Some((c.into(), format))
    }

    fn build(d: &cpal::Device, stop: Arc<AtomicBool>) -> Option<cpal::Stream> {
        let (cfg, format) = config(d)?;
        let ch = usize::from(cfg.channels);
        let on_err = move |e: cpal::Error| {
            // A late buffer is a small gap in the rumble; only a stream that has stopped ends it.
            if e.kind() == cpal::ErrorKind::Xrun {
                return;
            }
            crate::commands::pad_dualsense::note(&format!("[pad-haptics] stream error: {e}"));
            stop.store(true, Ordering::Relaxed);
        };
        fn cb<T: cpal::Sample + cpal::FromSample<f32>>(
            ch: usize,
        ) -> impl FnMut(&mut [T], &cpal::OutputCallbackInfo) + Send + 'static {
            move |out: &mut [T], _| {
                let mut g = QUEUE.lock().unwrap_or_else(|e| e.into_inner());
                match g.as_mut() {
                    Some(q) => {
                        q.fill(out, ch, T::from_sample);
                    }
                    None => out.fill(T::EQUILIBRIUM),
                }
            }
        }
        let s = match format {
            cpal::SampleFormat::F32 => {
                d.build_output_stream::<f32, _, _>(cfg, cb::<f32>(ch), on_err, None)
            }
            _ => d.build_output_stream::<i16, _, _>(cfg, cb::<i16>(ch), on_err, None),
        };
        match s {
            Ok(s) => s.play().ok().map(|_| s),
            Err(e) => {
                crate::commands::pad_dualsense::note(&format!(
                    "[pad-haptics] cannot open {}: {e}",
                    device_name(d)
                ));
                None
            }
        }
    }

    fn run(stop: Arc<AtomicBool>) {
        let stream = candidates()
            .into_iter()
            .find_map(|d| build(&d, stop.clone()).map(|s| (s, device_name(&d))));
        let Some((stream, name)) = stream else {
            crate::commands::pad_dualsense::note(
                "[pad-haptics] no DualSense audio device with 4 channels at 48 kHz",
            );
            STATE.store(CLOSED, Ordering::Relaxed);
            return;
        };
        crate::commands::pad_dualsense::note(&format!("[pad-haptics] playing haptics on {name}"));
        STATE.store(PLAYING, Ordering::Relaxed);
        while !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
        STATE.store(CLOSED, Ordering::Relaxed);
        drop(stream);
    }

    pub fn set(on: bool) {
        let mut cur = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if on {
            if cur.as_ref().is_some_and(|s| !s.load(Ordering::Relaxed)) {
                return;
            }
            *QUEUE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Queue::new(DESKTOP_LIMITS));
            STATE.store(OPENING, Ordering::Relaxed);
            let stop = Arc::new(AtomicBool::new(false));
            *cur = Some(stop.clone());
            let spawned = std::thread::Builder::new()
                .name("pad-haptics".into())
                .spawn(move || run(stop));
            if let Err(e) = spawned {
                crate::commands::pad_dualsense::note(&format!(
                    "[pad-haptics] could not start: {e}"
                ));
                STATE.store(CLOSED, Ordering::Relaxed);
                *cur = None;
            }
        } else {
            if let Some(stop) = cur.take() {
                stop.store(true, Ordering::Relaxed);
            }
            *QUEUE.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
    }
}

/// The controller's audio device is there (USB). Desktop only.
pub fn device_present() -> bool {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        output::present()
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        false
    }
}

/// Open (on) or close (off) the controller's audio device for haptics.
#[tauri::command]
pub fn pad_haptics_set(on: bool) -> bool {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        output::set(on);
        if !on {
            STRENGTH.store(1, Ordering::Relaxed);
        }
        true
    }
    #[cfg(target_os = "android")]
    {
        android::set(on);
        if !on {
            STRENGTH.store(1, Ordering::Relaxed);
        }
        true
    }
    #[cfg(target_os = "ios")]
    {
        let _ = on;
        false
    }
}

/// The Android app: a stream with a controller on USB starts, and the switch for fine vibration is
/// `on` or not. True: its haptics can be played on the controller (`pad_haptics_set` starts it).
#[tauri::command]
pub async fn pad_haptics_look(on: bool) -> bool {
    #[cfg(target_os = "android")]
    {
        tauri::async_runtime::spawn_blocking(move || android::look_at_start(on))
            .await
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = on;
        false
    }
}

/// One 10 ms haptics frame (3 kHz stereo s16le). True when it is played on the pad (or the
/// pad's stream is still opening); false tells the page to make rumble of it instead.
#[tauri::command]
pub fn pad_haptics_push(pcm: Vec<u8>) -> bool {
    // On the Portal the console's plain rumble has the actuators while it lasts; a computer's pad
    // sorts that out by itself.
    let motors = cfg!(target_os = "android") && crate::commands::pad_dualsense::motors_on();
    let taken = push(&pcm, motors);
    match taken {
        Taken::LeftOut => fine::count_left_out(),
        t => crate::commands::pad_dualsense::count_haptics(t == Taken::Queued),
    }
    taken != Taken::No
}

/// What became of a frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Taken {
    Queued,
    /// Not played, and nothing else should play for it.
    LeftOut,
    /// Rumble instead.
    No,
}

fn push(pcm: &[u8], motors: bool) -> Taken {
    match STATE.load(Ordering::Relaxed) {
        PLAYING => {}
        OPENING => return Taken::LeftOut,
        _ => return Taken::No,
    }
    // The console's settings turned vibration off: nothing to play, and nothing to rumble.
    if STRENGTH.load(Ordering::Relaxed) == 0 {
        return Taken::LeftOut;
    }
    if let Some(q) = QUEUE.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        if motors {
            q.clear();
            return Taken::LeftOut;
        }
        fine::count_dropped(q.push(pcm));
    }
    Taken::Queued
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(pairs: &[(i16, i16)]) -> Vec<u8> {
        pairs
            .iter()
            .flat_map(|(l, r)| [l.to_le_bytes(), r.to_le_bytes()].concat())
            .collect()
    }

    #[test]
    fn upsamples_by_16_with_a_straight_line_between_samples() {
        let mut u = Upsampler::default();
        let mut out = VecDeque::new();
        u.push(&frame(&[(16384, -16384)]), &mut out);
        assert_eq!(out.len(), 16);
        // From silence up to 0.5 / -0.5: evenly, ending exactly there.
        assert!((out[7][0] - 0.25).abs() < 1e-6);
        assert!((out[15][0] - 0.5).abs() < 1e-6);
        assert!((out[15][1] + 0.5).abs() < 1e-6);
        // The next frame starts from where this one ended.
        out.clear();
        u.push(&frame(&[(16384, -16384)]), &mut out);
        assert!(out.iter().all(|f| (f[0] - 0.5).abs() < 1e-6));
        // A console frame: 30 stereo samples, 120 bytes → 480 played frames (10 ms).
        out.clear();
        u.push(&[0u8; 120], &mut out);
        assert_eq!(out.len(), 480);
    }

    #[test]
    fn haptics_go_to_channels_3_and_4_after_a_prefill() {
        let mut q = Queue::new(DESKTOP_LIMITS);
        q.push(&frame(&[(32767, -32768); 30]));
        // 480 frames queued, under the 1920-frame prefill: silence.
        let mut out = vec![1.0f32; 4 * 8];
        q.fill(&mut out, 4, |v| v);
        assert!(out.iter().all(|&s| s == 0.0));
        for _ in 0..3 {
            q.push(&frame(&[(32767, -32768); 30]));
        }
        let mut out = vec![1.0f32; 4 * 1920];
        q.fill(&mut out, 4, |v| v);
        let last = &out[4 * 1919..];
        assert_eq!(last[0], 0.0);
        assert_eq!(last[1], 0.0);
        assert!((last[2] - 32767.0 / 32768.0).abs() < 1e-6);
        assert_eq!(last[3], -1.0);
        // Run dry: silence, and waiting for a prefill again.
        let mut out = vec![1i16; 4 * 4];
        q.fill(&mut out, 4, |v| (v * 32767.0) as i16);
        assert!(out.iter().all(|&s| s == 0));
    }

    #[test]
    fn the_queue_never_lags_more_than_its_cap() {
        let mut q = Queue::new(DESKTOP_LIMITS);
        // 15 frames of 10 ms fill it to the cap; the 16th goes over and it is cut back.
        for _ in 0..16 {
            q.push(&[0u8; 120]);
        }
        assert_eq!(q.frames.len(), AFTER_CUT);
        for _ in 0..50 {
            q.push(&[0u8; 120]);
            assert!(q.frames.len() <= MAX_QUEUED);
        }
    }

    #[test]
    fn finds_the_controller_by_name() {
        assert!(is_dualsense_audio("DualSense Wireless Controller"));
        assert!(is_dualsense_audio("Wireless Controller, USB Audio"));
        assert!(!is_dualsense_audio("MacBook Pro Speakers"));
    }

    /// Four 16-bit channels as the Portal's player gets them: silence for the speaker, then the
    /// left and the right actuator.
    #[test]
    fn the_portals_sound_is_silent_on_the_speakers_channels() {
        let mut q = Queue::new(FINE_LIMITS);
        assert_eq!(q.push(&frame(&[(16384, -16384); 30])), 0);
        let mut out = vec![7i16; 4 * sles::BUFFER_FRAMES];
        assert_eq!(q.fill(&mut out, sles::CHANNELS, to_i16), 0);
        assert!(out.iter().all(|&s| s == 0), "silence until 20 ms wait");
        q.push(&frame(&[(16384, -16384); 30]));
        for _ in 0..4 {
            assert_eq!(
                q.fill(&mut out, sles::CHANNELS, to_i16),
                sles::BUFFER_FRAMES
            );
            for f in out.as_chunks::<4>().0 {
                assert_eq!((f[0], f[1]), (0, 0));
                assert!(f[2] > 0 && f[3] < 0);
            }
        }
        assert_eq!(out[out.len() - 2..], [16383, -16383]);
        // Nothing more comes: silence, never the last level held.
        assert_eq!(q.fill(&mut out, sles::CHANNELS, to_i16), 0);
        assert!(out.iter().all(|&s| s == 0));
    }

    #[test]
    fn the_portals_haptics_are_at_most_40_ms_behind_and_the_oldest_go() {
        let mut q = Queue::new(FINE_LIMITS);
        for n in 1..=4i16 {
            assert_eq!(q.push(&frame(&[(n * 1000, 0); 30])), 0, "{n}");
        }
        // The fifth 10 ms frame: 30 ms go, the newest two frames stay.
        assert_eq!(q.push(&frame(&[(5000, 0); 30])), 3 * 480);
        assert_eq!(q.frames.len(), 2 * 480);
        assert!((q.frames[479][0] - 4000.0 / 32768.0).abs() < 1e-6);
        assert!((q.frames[959][0] - 5000.0 / 32768.0).abs() < 1e-6);
        for _ in 0..50 {
            q.push(&[0u8; 120]);
            assert!(q.frames.len() <= 4 * 480);
        }
    }

    /// The shared stream, by its state: what the page is told of each frame.
    #[test]
    fn a_frame_is_played_left_out_or_made_rumble_of() {
        let pcm = frame(&[(9000, 9000); 30]);
        let waiting = || QUEUE.lock().unwrap().as_ref().unwrap().frames.len();
        *QUEUE.lock().unwrap() = Some(Queue::new(FINE_LIMITS));
        assert_eq!(
            push(&pcm, false),
            Taken::No,
            "closed: the page makes rumble"
        );
        STATE.store(OPENING, Ordering::Relaxed);
        assert_eq!(push(&pcm, false), Taken::LeftOut);
        assert_eq!(waiting(), 0);
        STATE.store(PLAYING, Ordering::Relaxed);
        assert_eq!(push(&pcm, false), Taken::Queued);
        assert_eq!(waiting(), 480);
        // Plain rumble starts: what waits goes, so the two are never felt together.
        assert_eq!(push(&pcm, true), Taken::LeftOut);
        assert_eq!(waiting(), 0);
        assert_eq!(push(&pcm, false), Taken::Queued);
        STATE.store(CLOSED, Ordering::Relaxed);
        *QUEUE.lock().unwrap() = None;
    }
}
