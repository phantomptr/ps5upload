//! A DualSense's adaptive triggers while Remote Play plays.
//!
//! A session started in DualSense mode (the page asks for it when `pad_dualsense_info` finds
//! one) gets the console's trigger effects; the page hands them to `pad_dualsense_triggers`,
//! and the HID reader in pad_touchpad.rs, which already has the controller open, writes them
//! as an output report between two reads. When the stream ends, the reader stops, or the app
//! quits, the triggers are set back to off, so the pad never keeps a game's resistance. A pad
//! that drops out and comes back mid-stream (a loose cable, a Bluetooth gap) gets the effect it
//! had written again once it is read again (#1009, #1013): it comes back with free triggers.
//!
//! What was asked for and what reached the pad is counted (`pad_dualsense_stats`), and the
//! readers' own lines go to the app's log (`note`), so a bug report shows both.
//!
//! The report is the one SDL builds (`SDL_hidapi_ps5.c`, `DS5EffectsState_t`), filled
//! from the Remote Play trigger-effects message: the trigger bits in the first flag
//! byte, 0x40 in the second (the effect-strength byte is valid), each trigger's mode and 10
//! parameters, and the strength the console's settings ask for. USB: report 0x02, 48 bytes.
//! Bluetooth: report 0x31, 78 bytes, `0x02` then the same state, and a CRC-32 over a 0xA2
//! byte (the HID transaction header) and the report, little-endian at the end. On Bluetooth it
//! is written only while the pad already sends its full report (0x31): writing to one in its
//! short-report mode would switch it over, and the system's own controller support (Windows,
//! say) would stop reading its buttons.
//!
//! The console's plain rumble goes the same way (#1009): the page hands each level to
//! `pad_dualsense_rumble`, and the reader writes the same report with the vibration bits (0x01
//! the motors' levels are valid, 0x02 they play instead of the audio haptics) and the strong
//! (low-frequency, left) and weak (high-frequency, right) motor levels. The page's own vibration
//! cannot reach a pad this app has open over HID (and some systems' web views never vibrate a
//! DualSense at all), so in DualSense mode this is the only way rumble is felt. Levels closer
//! together than [`RUMBLE_EVERY`] are coalesced (the last one wins); the motors are stopped when
//! the stream ends, when the page asks (paused, in the background, the window left), when the
//! pad drops out, and when no level came for [`RUMBLE_HOLD`].
//!
//! The console's light-bar colour goes the same way too (#1013), in every desktop stream, with or
//! without DualSense mode: the page hands each colour to `pad_dualsense_light`, and the reader
//! writes it in the same report, so a light-bar write carries the running motors' level and never
//! clears a trigger or rumble setting (a report leaves alone what its flags do not name). The
//! console sends the colour many times a second, mostly the same one: only a change is written,
//! at most once per [`LIGHT_EVERY`] (the last colour wins). The first write to a pad takes the
//! light bar over from the pad's own start-up light (the setup byte), as the Linux driver does
//! before its first colour. When the stream ends the pad's own light is given back: the release
//! flag, with Sony's default blue in case the pad keeps the last colour set.
//!
//! The light-bar bytes, from the Linux `hid-playstation` driver's
//! `dualsense_output_report_common` (offsets in the 47-byte state, one less than in the USB
//! report): 1 `valid_flag1` (0x04 light-bar colour valid, 0x08 release the LEDs),
//! 38 `valid_flag2` (0x02 light-bar setup valid), 41 `lightbar_setup` (0x02 fade the pad's own
//! light out), 42 `led_brightness`, 43 `player_leds`, 44-46 red, green, blue.
//!
//! The player lights: the console's pad info carries the pad's player number (from 0), which the
//! page hands to `pad_dualsense_player`; the reader writes the Linux driver's pattern for it
//! ([`player_leds`]: one light in the middle for player 1, up to all five for player 5) with
//! `valid_flag1` 0x10 (player lights valid), and turns them off again at the end.
//!
//! A DualShock 4 gets the light-bar colour too ([`take_ds4_report`]), from the same colour the
//! page hands over; nothing else (its rumble stays with the page). Its output report, from the
//! Linux driver's `dualshock4_output_report_*`: USB report 0x05, 32 bytes; Bluetooth report 0x11,
//! 78 bytes, with `hw_control` 0xC0 (HID data and a CRC follow) at 1, and the same CRC-32 as the
//! DualSense's at the end. The common part starts at 1 (USB) or 3 (Bluetooth): `valid_flag0`
//! (0x02 light-bar colour valid), `valid_flag1`, a reserved byte, the right and left motors, then
//! red, green, blue and the blink times. As for the DualSense, it is written over Bluetooth only
//! while the pad already sends its full report (0x11).

// The HID and audio sides are desktop-only; on a phone only the commands' answers remain.
#![cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

/// One line from a controller reader into the app's log file, which a bug report carries
/// (stderr alone is lost in a Windows app, which has none).
pub(crate) fn note(text: &str) {
    crate::engine::shell_note(text);
}

/// What the readers did for the stream now playing (or the last one), for a bug report.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
pub struct PadStats {
    /// Times the touchpad reader opened a controller, and times it lost one it was reading.
    pub pad_opens: u32,
    pub pad_lost: u32,
    /// Trigger effects the page handed over, output reports written for them, writes that
    /// failed, and effects written again after the pad came back.
    pub triggers_set: u32,
    pub triggers_written: u32,
    pub trigger_write_errors: u32,
    pub triggers_rewritten: u32,
    /// Haptics frames queued for the pad's audio device, and frames it could not take.
    pub haptics_played: u32,
    pub haptics_not_played: u32,
    /// Rumble levels the page handed over while a pad took them, levels refused (no pad took
    /// output reports), output reports written that carried a level, and such writes that failed.
    pub rumble_set: u32,
    pub rumble_refused: u32,
    pub rumble_written: u32,
    pub rumble_write_errors: u32,
    /// Light-bar colours the page handed over (only changes, and a repeat now and then), output
    /// reports written that carried light-bar bytes, and such writes that failed (#1013).
    pub light_set: u32,
    pub light_written: u32,
    pub light_write_errors: u32,
}

static PAD_OPENS: AtomicU32 = AtomicU32::new(0);
static PAD_LOST: AtomicU32 = AtomicU32::new(0);
static TRIGGERS_SET: AtomicU32 = AtomicU32::new(0);
static TRIGGERS_WRITTEN: AtomicU32 = AtomicU32::new(0);
static TRIGGER_WRITE_ERRORS: AtomicU32 = AtomicU32::new(0);
static TRIGGERS_REWRITTEN: AtomicU32 = AtomicU32::new(0);
static HAPTICS_PLAYED: AtomicU32 = AtomicU32::new(0);
static HAPTICS_NOT_PLAYED: AtomicU32 = AtomicU32::new(0);
static RUMBLE_SET: AtomicU32 = AtomicU32::new(0);
static RUMBLE_REFUSED: AtomicU32 = AtomicU32::new(0);
static RUMBLE_WRITTEN: AtomicU32 = AtomicU32::new(0);
static RUMBLE_WRITE_ERRORS: AtomicU32 = AtomicU32::new(0);
static LIGHT_SET: AtomicU32 = AtomicU32::new(0);
static LIGHT_WRITTEN: AtomicU32 = AtomicU32::new(0);
static LIGHT_WRITE_ERRORS: AtomicU32 = AtomicU32::new(0);
/// The reader has a DualSense open whose output reports go through: it sends its full report
/// (so how to write to it is known) and the last write did not fail.
static OUTPUT_OK: AtomicBool = AtomicBool::new(false);

/// A stream starts (its reader does): count from nothing.
pub fn stats_reset() {
    for c in [
        &PAD_OPENS,
        &PAD_LOST,
        &TRIGGERS_SET,
        &TRIGGERS_WRITTEN,
        &TRIGGER_WRITE_ERRORS,
        &TRIGGERS_REWRITTEN,
        &HAPTICS_PLAYED,
        &HAPTICS_NOT_PLAYED,
        &RUMBLE_SET,
        &RUMBLE_REFUSED,
        &RUMBLE_WRITTEN,
        &RUMBLE_WRITE_ERRORS,
        &LIGHT_SET,
        &LIGHT_WRITTEN,
        &LIGHT_WRITE_ERRORS,
    ] {
        c.store(0, Ordering::Relaxed);
    }
}

pub fn count_pad_open() {
    PAD_OPENS.fetch_add(1, Ordering::Relaxed);
}

/// A trigger report was written (or the write failed).
pub fn count_trigger_write(ok: bool) {
    if ok {
        TRIGGERS_WRITTEN.fetch_add(1, Ordering::Relaxed);
    } else {
        TRIGGER_WRITE_ERRORS.fetch_add(1, Ordering::Relaxed);
    }
}

/// An output report carrying a rumble level was written (or the write failed).
pub fn count_rumble_write(ok: bool) {
    if ok {
        RUMBLE_WRITTEN.fetch_add(1, Ordering::Relaxed);
    } else {
        RUMBLE_WRITE_ERRORS.fetch_add(1, Ordering::Relaxed);
    }
}

/// An output report carrying light-bar bytes was written (or the write failed).
pub fn count_light_write(ok: bool) {
    if ok {
        LIGHT_WRITTEN.fetch_add(1, Ordering::Relaxed);
    } else {
        LIGHT_WRITE_ERRORS.fetch_add(1, Ordering::Relaxed);
    }
}

/// The reader says whether output reports reach the pad now (see `OUTPUT_OK`).
pub fn set_output_ok(ok: bool) {
    OUTPUT_OK.store(ok, Ordering::Relaxed);
}

/// Whether output reports reach a DualSense the reader has open now, for a bug report
/// (pad_report.rs).
pub fn output_ok() -> bool {
    OUTPUT_OK.load(Ordering::Relaxed)
}

/// A haptics frame was handed over; `played`: the pad's audio device took it.
pub fn count_haptics(played: bool) {
    if played {
        HAPTICS_PLAYED.fetch_add(1, Ordering::Relaxed);
    } else {
        HAPTICS_NOT_PLAYED.fetch_add(1, Ordering::Relaxed);
    }
}

pub fn stats() -> PadStats {
    let get = |c: &AtomicU32| c.load(Ordering::Relaxed);
    PadStats {
        pad_opens: get(&PAD_OPENS),
        pad_lost: get(&PAD_LOST),
        triggers_set: get(&TRIGGERS_SET),
        triggers_written: get(&TRIGGERS_WRITTEN),
        trigger_write_errors: get(&TRIGGER_WRITE_ERRORS),
        triggers_rewritten: get(&TRIGGERS_REWRITTEN),
        haptics_played: get(&HAPTICS_PLAYED),
        haptics_not_played: get(&HAPTICS_NOT_PLAYED),
        rumble_set: get(&RUMBLE_SET),
        rumble_refused: get(&RUMBLE_REFUSED),
        rumble_written: get(&RUMBLE_WRITTEN),
        rumble_write_errors: get(&RUMBLE_WRITE_ERRORS),
        light_set: get(&LIGHT_SET),
        light_written: get(&LIGHT_WRITTEN),
        light_write_errors: get(&LIGHT_WRITE_ERRORS),
    }
}

/// The readers' counts for the stream now playing, or the last one.
#[tauri::command]
pub fn pad_dualsense_stats() -> PadStats {
    stats()
}

/// One trigger's effect: its mode and 10 parameter bytes.
pub type TriggerEffect = (u8, [u8; 10]);

/// The clear effect: mode 0x05 with no parameters, which leaves a trigger free.
pub const TRIGGER_OFF: TriggerEffect = (0x05, [0; 10]);

/// How the controller is connected, as its input reports show.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Usb,
    /// Bluetooth, sending its full report (0x31).
    Bluetooth,
}

/// The state part of an output report (`DS5EffectsState_t`), 47 bytes.
const STATE_LEN: usize = 47;
const USB_REPORT_LEN: usize = 48;
const BT_REPORT_LEN: usize = 78;

/// CRC-32 (IEEE, as zlib and SDL compute it), continuing from `crc` (0 to start).
pub fn crc32(crc: u32, data: &[u8]) -> u32 {
    let mut c = !crc;
    for &b in data {
        c ^= u32::from(b);
        for _ in 0..8 {
            c = if c & 1 != 0 {
                (c >> 1) ^ 0xedb8_8320
            } else {
                c >> 1
            };
        }
    }
    !c
}

/// The effect-strength byte (`rgucUnknown1[4]` in SDL's struct): the triggers in the high
/// nibble, rumble and haptics in the low one; 0 is full strength. From the console's settings,
/// 0 off, 1 strong, 2 medium, 3 weak (the console's haptics and trigger intensity settings).
pub fn strength_byte(haptics: u8, triggers: u8) -> u8 {
    let t = match triggers {
        0 => 0xf0,
        2 => 0x60,
        3 => 0x90,
        _ => 0x00,
    };
    let h = match haptics {
        0 => 0x0f,
        2 => 0x02,
        3 => 0x03,
        _ => 0x00,
    };
    t | h
}

/// Rumble levels closer together than this are coalesced: the last one is written.
pub const RUMBLE_EVERY: Duration = Duration::from_millis(8);
/// A rumble level no newer one replaced for this long is stopped, so a page that went away
/// mid-rumble (a crash, a lost socket) cannot leave the motors running.
pub const RUMBLE_HOLD: Duration = Duration::from_secs(5);

/// Light-bar colours closer together than this are coalesced: the last one is written.
pub const LIGHT_EVERY: Duration = Duration::from_millis(20);
/// Sony's default blue (the Linux driver's colour for player 1), set as the pad's light is given
/// back at the end, for a pad that keeps the last colour it was set to.
pub const LIGHT_DEFAULT: [u8; 3] = [0x00, 0x00, 0x40];

/// Take the light bar over from the pad's own light (its start-up animation, or the colour it
/// keeps on Bluetooth): `valid_flag2` 0x02 and `lightbar_setup` 0x02, the pad's light faded out.
/// Without it a pad on Bluetooth may ignore the colour (the Linux driver sends it first).
fn put_light_setup(st: &mut [u8; STATE_LEN]) {
    st[38] |= 0x02;
    st[41] = 0x02;
}

/// Put a light-bar colour into an output state: `valid_flag1` 0x04, then red, green, blue.
fn put_light(st: &mut [u8; STATE_LEN], rgb: [u8; 3]) {
    st[1] |= 0x04;
    st[44..47].copy_from_slice(&rgb);
}

/// Give the light bar back: Sony's default blue and `valid_flag1` 0x08, the LEDs released to the
/// pad.
fn put_light_release(st: &mut [u8; STATE_LEN]) {
    put_light(st, LIGHT_DEFAULT);
    st[1] |= 0x08;
}

/// A player number (from 0) as the pad's five player lights, the Linux driver's patterns: the
/// middle one for player 1, the two beside it for 2, three for 3, four for 4, all five for 5
/// (a sixth player and on start again from 1).
pub fn player_leds(index: u8) -> u8 {
    const PATTERNS: [u8; 5] = [0x04, 0x0a, 0x15, 0x1b, 0x1f];
    PATTERNS[usize::from(index) % PATTERNS.len()]
}

/// Put the player lights into an output state: `valid_flag1` 0x10, then the lights (0: off).
fn put_player(st: &mut [u8; STATE_LEN], leds: u8) {
    st[1] |= 0x10;
    st[43] = leds;
}

/// Put both triggers' effects and the strength byte into an output state.
fn put_triggers(st: &mut [u8; STATE_LEN], left: TriggerEffect, right: TriggerEffect, strength: u8) {
    st[0] |= 0x04 | 0x08; // right and left trigger effects valid
    st[1] |= 0x40; // the strength byte valid
    st[10] = right.0;
    st[11..21].copy_from_slice(&right.1);
    st[21] = left.0;
    st[22..32].copy_from_slice(&left.1);
    st[36] = strength;
}

/// Put the motor levels into an output state. Playing: 0x01 (the levels are valid) and 0x02
/// (the motors play instead of the audio haptics). Stopped (both 0): 0x01 alone, which sets the
/// motors to 0 and hands the actuators back to the audio haptics.
fn put_rumble(st: &mut [u8; STATE_LEN], strong: u8, weak: u8) {
    st[0] |= 0x01;
    if strong != 0 || weak != 0 {
        st[0] |= 0x02;
    }
    st[2] = weak; // the right, high-frequency motor
    st[3] = strong; // the left, low-frequency motor
}

/// The output report for a state: USB 0x02, or Bluetooth 0x31 with its CRC.
fn wrap(transport: Transport, st: &[u8; STATE_LEN]) -> Vec<u8> {
    match transport {
        Transport::Usb => {
            let mut r = vec![0u8; USB_REPORT_LEN];
            r[0] = 0x02;
            r[1..1 + STATE_LEN].copy_from_slice(st);
            r
        }
        Transport::Bluetooth => {
            let mut r = vec![0u8; BT_REPORT_LEN];
            r[0] = 0x31;
            r[1] = 0x02;
            r[2..2 + STATE_LEN].copy_from_slice(st);
            let crc = crc32(crc32(0, &[0xa2]), &r[..BT_REPORT_LEN - 4]);
            r[BT_REPORT_LEN - 4..].copy_from_slice(&crc.to_le_bytes());
            r
        }
    }
}

/// The output report that sets both triggers alone (the reader builds its own, `take_report`).
#[cfg(test)]
pub fn trigger_report(
    transport: Transport,
    left: TriggerEffect,
    right: TriggerEffect,
    strength: u8,
) -> Vec<u8> {
    let mut st = [0u8; STATE_LEN];
    put_triggers(&mut st, left, right, strength);
    wrap(transport, &st)
}

/// The output report that sets the two motors alone (0-255 each; both 0 stops them).
#[cfg(test)]
pub fn rumble_report(transport: Transport, strong: u8, weak: u8) -> Vec<u8> {
    let mut st = [0u8; STATE_LEN];
    put_rumble(&mut st, strong, weak);
    wrap(transport, &st)
}

/// An output report to write, and what it carries (for the counts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Output {
    pub report: Vec<u8>,
    pub triggers: bool,
    pub rumble: bool,
    pub light: bool,
}

impl std::ops::Deref for Output {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.report
    }
}

/// What the page asked for, waiting for the reader to write it.
#[derive(Debug, Clone, Copy)]
struct Effects {
    triggers: (TriggerEffect, TriggerEffect),
    haptics_strength: u8,
    trigger_strength: u8,
    /// Something changed since the reader last wrote.
    dirty: bool,
    /// The triggers are not off: they must be let go at the end.
    engaged: bool,
    /// The motor levels the console asked for last (strong, weak), and when.
    rumble: (u8, u8),
    rumble_asked: Option<Instant>,
    /// A level not written yet.
    rumble_dirty: bool,
    /// When a level was last written, and whether the motors run as written.
    rumble_written: Option<Instant>,
    rumble_on: bool,
    /// The light-bar colour the console asked for last; None: give the pad its own light back.
    light: Option<[u8; 3]>,
    /// A colour (or the give-back) not written yet.
    light_dirty: bool,
    /// When light-bar bytes were last written.
    light_written: Option<Instant>,
    /// This pad's light bar was taken over (the setup is written once per pad, and on each return).
    light_setup: bool,
    /// The pad shows our light, not its own: it is given back at the end.
    light_on: bool,
    /// The player number the console gave this pad (from 0); None: no player lights of ours.
    player: Option<u8>,
    /// The player lights (or turning them off) not written yet.
    player_dirty: bool,
    /// The pad shows our player lights: they are turned off at the end.
    player_on: bool,
}

const NO_EFFECTS: Effects = Effects {
    triggers: (TRIGGER_OFF, TRIGGER_OFF),
    haptics_strength: 1,
    trigger_strength: 1,
    dirty: false,
    engaged: false,
    rumble: (0, 0),
    rumble_asked: None,
    rumble_dirty: false,
    rumble_written: None,
    rumble_on: false,
    light: None,
    light_dirty: false,
    light_written: None,
    light_setup: false,
    light_on: false,
    player: None,
    player_dirty: false,
    player_on: false,
};

static EFFECTS: Mutex<Effects> = Mutex::new(NO_EFFECTS);

fn effects() -> std::sync::MutexGuard<'static, Effects> {
    EFFECTS.lock().unwrap_or_else(|e| e.into_inner())
}

/// The report to write now, if the triggers or the rumble changed (the reader calls this
/// between reads).
pub fn take_report(transport: Transport) -> Option<Output> {
    take_report_at(transport, Instant::now())
}

fn take_report_at(transport: Transport, now: Instant) -> Option<Output> {
    let mut e = effects();
    // A level held too long with nothing newer: stop.
    if e.rumble != (0, 0) && e.rumble_asked.is_some_and(|at| now - at >= RUMBLE_HOLD) {
        e.rumble = (0, 0);
        e.rumble_dirty = e.rumble_on;
    }
    let rumble_due = e.rumble_dirty && e.rumble_written.is_none_or(|at| now - at >= RUMBLE_EVERY);
    let light_due = e.light_dirty && e.light_written.is_none_or(|at| now - at >= LIGHT_EVERY);
    let player_due = e.player_dirty;
    if !e.dirty && !rumble_due && !light_due && !player_due {
        return None;
    }
    let mut st = [0u8; STATE_LEN];
    let triggers = e.dirty;
    if triggers {
        e.dirty = false;
        // The console's settings say triggers off: leave them free.
        let (l, r) = if e.trigger_strength == 0 {
            (TRIGGER_OFF, TRIGGER_OFF)
        } else {
            e.triggers
        };
        put_triggers(
            &mut st,
            l,
            r,
            strength_byte(e.haptics_strength, e.trigger_strength),
        );
    }
    if light_due {
        e.light_written = Some(now);
        match e.light {
            // A pad not taken over yet gets the setup first; the colour follows LIGHT_EVERY later.
            Some(_) if !e.light_setup => {
                put_light_setup(&mut st);
                e.light_setup = true;
            }
            Some(rgb) => {
                put_light(&mut st, rgb);
                e.light_dirty = false;
            }
            None => {
                put_light_release(&mut st);
                e.light_dirty = false;
            }
        }
        e.light_on = e.light.is_some();
    }
    if player_due {
        put_player(&mut st, e.player.map_or(0, player_leds));
        e.player_dirty = false;
        e.player_on = e.player.is_some();
    }
    // A trigger or light report sent while the motors run carries their level too: one without
    // the vibration bits hands the actuators back to the audio haptics.
    let rumble = rumble_due || e.rumble_dirty || e.rumble_on;
    if rumble {
        put_rumble(&mut st, e.rumble.0, e.rumble.1);
        e.rumble_dirty = false;
        e.rumble_written = Some(now);
        e.rumble_on = e.rumble != (0, 0);
    }
    Some(Output {
        report: wrap(transport, &st),
        triggers,
        rumble,
        light: light_due || player_due,
    })
}

/// A DualShock 4's light-bar report for a colour: USB 0x05 (32 bytes), or Bluetooth 0x11 (78
/// bytes) with `hw_control` 0xC0 and its CRC. Only `valid_flag0` 0x02 is set: the motors are left
/// as they are.
pub fn ds4_light_report(transport: Transport, rgb: [u8; 3]) -> Vec<u8> {
    let (mut r, at) = match transport {
        Transport::Usb => {
            let mut r = vec![0u8; DS4_USB_REPORT_LEN];
            r[0] = 0x05;
            (r, 1)
        }
        Transport::Bluetooth => {
            let mut r = vec![0u8; DS4_BT_REPORT_LEN];
            r[0] = 0x11;
            r[1] = 0xc0;
            (r, 3)
        }
    };
    r[at] = 0x02;
    r[at + 5..at + 8].copy_from_slice(&rgb);
    if transport == Transport::Bluetooth {
        let crc = crc32(crc32(0, &[0xa2]), &r[..DS4_BT_REPORT_LEN - 4]);
        r[DS4_BT_REPORT_LEN - 4..].copy_from_slice(&crc.to_le_bytes());
    }
    r
}

const DS4_USB_REPORT_LEN: usize = 32;
const DS4_BT_REPORT_LEN: usize = 78;

/// The report to write to a DualShock 4 now: the light-bar colour when it changed (at most once
/// per [`LIGHT_EVERY`]), or Sony's blue when the stream gave the light back. The triggers, the
/// rumble and the player lights are a DualSense's and are left as they are.
pub fn take_ds4_report(transport: Transport) -> Option<Output> {
    take_ds4_report_at(transport, Instant::now())
}

fn take_ds4_report_at(transport: Transport, now: Instant) -> Option<Output> {
    let mut e = effects();
    if !e.light_dirty || e.light_written.is_some_and(|at| now - at < LIGHT_EVERY) {
        return None;
    }
    e.light_written = Some(now);
    e.light_dirty = false;
    // No setup step: a DualShock 4 takes the colour as it comes.
    e.light_setup = true;
    e.light_on = e.light.is_some();
    Some(Output {
        report: ds4_light_report(transport, e.light.unwrap_or(LIGHT_DEFAULT)),
        triggers: false,
        rumble: false,
        light: true,
    })
}

/// A DualShock 4's reader stops for good: Sony's blue back when the pad showed the console's
/// colour, and the session forgotten.
pub fn take_ds4_reset(transport: Transport) -> Option<Vec<u8>> {
    let mut e = effects();
    let lit = e.light_on;
    *e = NO_EFFECTS;
    lit.then(|| ds4_light_report(transport, LIGHT_DEFAULT))
}

/// Forget the session's effects: a real stop (the stream ended, the reader was told to stop, the
/// app quits). Returns the report that lets the triggers go when they were set (the reader
/// writes it as it stops); None when there is nothing to undo.
pub fn take_reset(transport: Transport) -> Option<Vec<u8>> {
    let mut e = effects();
    let was = std::mem::replace(&mut *e, NO_EFFECTS);
    let_go_report(&was, transport)
}

/// The pad goes back to the system for a while (the Android app left the foreground,
/// pad_usb.rs): the report that lets it go, as [`take_reset`], but the effects are kept and
/// written again when the app has the pad back.
pub fn take_pause(transport: Transport) -> Option<Vec<u8>> {
    let mut e = effects();
    let report = let_go_report(&e, transport);
    write_again(&mut e);
    report
}

/// The triggers free and the motors stopped, for a pad left with effects nobody remembers (the
/// app's process ended while it had it, pad_usb.rs).
pub fn all_off(transport: Transport) -> Vec<u8> {
    let mut st = [0u8; STATE_LEN];
    put_triggers(&mut st, TRIGGER_OFF, TRIGGER_OFF, 0);
    put_rumble(&mut st, 0, 0);
    wrap(transport, &st)
}

/// What undoes the effects a pad was left with; None when there is nothing to undo.
fn let_go_report(e: &Effects, transport: Transport) -> Option<Vec<u8>> {
    if !e.engaged && !e.rumble_on && !e.light_on && !e.player_on {
        return None;
    }
    let mut st = [0u8; STATE_LEN];
    if e.engaged {
        put_triggers(&mut st, TRIGGER_OFF, TRIGGER_OFF, 0);
    }
    if e.rumble_on {
        put_rumble(&mut st, 0, 0);
    }
    if e.light_on {
        put_light_release(&mut st);
    }
    if e.player_on {
        put_player(&mut st, 0);
    }
    Some(wrap(transport, &st))
}

/// Forget the session's effects with no pad to write to (the reader stopped while the pad was
/// away), so the next stream does not start with this one's.
pub fn forget() {
    *effects() = NO_EFFECTS;
}

/// The reader lost the pad mid-stream and will look for it again. The effect stays: a pad
/// that comes back has free triggers, so what the console last asked for is written again by the
/// next `take_report`. True when there is something to write again.
pub fn device_lost() -> bool {
    PAD_LOST.fetch_add(1, Ordering::Relaxed);
    set_output_ok(false);
    let mut e = effects();
    write_again(&mut e);
    if e.engaged {
        TRIGGERS_REWRITTEN.fetch_add(1, Ordering::Relaxed);
    }
    e.engaged
}

/// The pad was away and comes back as if new: what the console last asked for is due again.
fn write_again(e: &mut Effects) {
    // A pad that comes back has its motors stopped; the next level the console sends plays.
    e.rumble = (0, 0);
    e.rumble_dirty = false;
    e.rumble_on = false;
    // It comes back with its own light: taken over and set again (a give-back is not needed).
    e.light_setup = false;
    e.light_on = false;
    e.light_dirty = e.light.is_some();
    e.light_written = None;
    e.player_on = false;
    e.player_dirty = e.player.is_some();
    if e.engaged {
        e.dirty = true;
    }
}

fn set_triggers(left: TriggerEffect, right: TriggerEffect) {
    let mut e = effects();
    e.triggers = (left, right);
    e.dirty = true;
    e.engaged = true;
}

fn effect(v: &[u8]) -> Option<TriggerEffect> {
    if v.len() != 11 {
        return None;
    }
    Some((v[0], v[1..].try_into().ok()?))
}

/// The console's trigger effects for the DualSense: each `[mode, 10 parameters]`.
#[tauri::command]
pub fn pad_dualsense_triggers(left: Vec<u8>, right: Vec<u8>) -> bool {
    match (effect(&left), effect(&right)) {
        (Some(l), Some(r)) => {
            TRIGGERS_SET.fetch_add(1, Ordering::Relaxed);
            set_triggers(l, r);
            true
        }
        _ => false,
    }
}

/// The console's effect strengths (0 off, 1 strong, 2 medium, 3 weak).
#[tauri::command]
pub fn pad_dualsense_intensity(haptics: u8, triggers: u8) {
    let mut e = effects();
    e.haptics_strength = haptics;
    e.trigger_strength = triggers;
    e.dirty = true;
    crate::commands::pad_haptics::set_strength(haptics);
}

/// The console's rumble for the DualSense: the strong and weak motor levels (0-255; both 0
/// stops them). True when a pad takes output reports now, so the level is written within a few
/// milliseconds; false: no DualSense is open here (or it is in its short-report mode, or its
/// last write failed), and the page plays the rumble another way.
#[tauri::command]
pub fn pad_dualsense_rumble(strong: u8, weak: u8) -> bool {
    set_rumble(
        strong,
        weak,
        OUTPUT_OK.load(Ordering::Relaxed),
        Instant::now(),
    )
}

fn set_rumble(strong: u8, weak: u8, writable: bool, now: Instant) -> bool {
    let mut e = effects();
    if !writable {
        RUMBLE_REFUSED.fetch_add(1, Ordering::Relaxed);
        // Nothing to write to: keep no level for later (a stop is still kept for a running pad).
        if e.rumble_on {
            e.rumble = (0, 0);
            e.rumble_dirty = true;
        }
        return false;
    }
    RUMBLE_SET.fetch_add(1, Ordering::Relaxed);
    // The same level again needs no write; it only keeps the motors from the hold's stop.
    if (strong, weak) != e.rumble {
        e.rumble = (strong, weak);
        e.rumble_dirty = true;
    }
    e.rumble_asked = Some(now);
    true
}

/// The motors run, or are about to or about to stop: the console's plain rumble has the actuators,
/// and the audio haptics are silent meanwhile.
pub fn motors_on() -> bool {
    let e = effects();
    e.rumble != (0, 0) || e.rumble_on
}

/// Haptics are about to be played as sound: hand the actuators to them once (the system's own driver
/// leaves them to the motors after it vibrated the pad), unless the motors run.
#[cfg(any(target_os = "android", test))]
pub fn free_actuators() {
    let mut e = effects();
    if e.rumble == (0, 0) {
        e.rumble_dirty = true;
    }
}

/// The console's light-bar colour for the DualSense (#1013). Kept whether or not a pad takes
/// output reports now, so a pad opened later (or back from a drop-out) gets it; written only
/// when it differs from the last one. True when a pad takes output reports now.
#[tauri::command]
pub fn pad_dualsense_light(r: u8, g: u8, b: u8) -> bool {
    set_light([r, g, b]);
    OUTPUT_OK.load(Ordering::Relaxed)
}

fn set_light(rgb: [u8; 3]) {
    LIGHT_SET.fetch_add(1, Ordering::Relaxed);
    let mut e = effects();
    if e.light != Some(rgb) {
        e.light = Some(rgb);
        e.light_dirty = true;
    }
}

/// The player number the console gives this pad (from 0), shown on a DualSense's player lights.
/// Kept like the colour, so a pad opened later gets it; written only when it changes.
#[tauri::command]
pub fn pad_dualsense_player(index: u8) {
    set_player(index);
}

fn set_player(index: u8) {
    let mut e = effects();
    if e.player != Some(index) {
        e.player = Some(index);
        e.player_dirty = true;
    }
}

/// Let the triggers go, stop the motors, give the pad its own light back and turn our player
/// lights off now (the stream ended); the reader writes it.
#[tauri::command]
pub fn pad_dualsense_reset() {
    let mut e = effects();
    if e.player.is_some() || e.player_on {
        e.player = None;
        e.player_dirty = e.player_on;
    }
    if e.light.is_some() || e.light_on {
        e.light = None;
        e.light_dirty = e.light_on;
    }
    if e.rumble_on || e.rumble != (0, 0) {
        e.rumble = (0, 0);
        e.rumble_dirty = true;
    }
    if e.engaged || e.triggers != (TRIGGER_OFF, TRIGGER_OFF) {
        e.triggers = (TRIGGER_OFF, TRIGGER_OFF);
        e.trigger_strength = 1;
        e.dirty = true;
    }
}

/// Whether a DualSense is attached, how, and whether its speaker-side actuators can be played.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
pub struct DualSenseInfo {
    pub connected: bool,
    pub usb: bool,
    /// Its USB audio device was found (haptics are played there).
    pub haptics: bool,
    /// This computer doesn't let the app open it (Linux with no udev rule for it).
    pub blocked: bool,
}

/// Is a DualSense attached to this computer? Desktop only; elsewhere it is never.
#[tauri::command]
pub async fn pad_dualsense_info() -> DualSenseInfo {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        tauri::async_runtime::spawn_blocking(|| {
            let f = crate::commands::pad_touchpad::find_dualsense();
            DualSenseInfo {
                connected: f.connected,
                usb: f.usb,
                blocked: f.blocked,
                haptics: f.usb && crate::commands::pad_haptics::device_present(),
            }
        })
        .await
        .unwrap_or_default()
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        DualSenseInfo::default()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn crc32_matches_the_standard_check_value() {
        assert_eq!(crc32(0, b"123456789"), 0xcbf4_3926);
        // Continuing a CRC is the CRC of the two parts together.
        assert_eq!(crc32(crc32(0, b"1234"), b"56789"), 0xcbf4_3926);
    }

    fn sample() -> (TriggerEffect, TriggerEffect) {
        let mut l = [0u8; 10];
        let mut r = [0u8; 10];
        for i in 0..10 {
            l[i] = i as u8 + 1;
            r[i] = 0x10 + i as u8;
        }
        ((0x21, l), (0x26, r))
    }

    #[test]
    fn usb_report_layout() {
        let (l, r) = sample();
        let b = trigger_report(Transport::Usb, l, r, 0x63);
        assert_eq!(b.len(), 48);
        assert_eq!(&b[..3], &[0x02, 0x0c, 0x40]);
        // Right trigger at state byte 10, left at 21 (report byte +1).
        assert_eq!(b[11], 0x26);
        assert_eq!(&b[12..22], &r.1);
        assert_eq!(b[22], 0x21);
        assert_eq!(&b[23..33], &l.1);
        assert_eq!(b[37], 0x63);
        // Rumble, audio and lights untouched.
        assert_eq!(&b[3..11], &[0; 8]);
        assert!(b[38..].iter().all(|&x| x == 0));
    }

    #[test]
    fn bluetooth_report_layout_and_crc() {
        let (l, r) = sample();
        let b = trigger_report(Transport::Bluetooth, l, r, 0);
        assert_eq!(b.len(), 78);
        assert_eq!(&b[..4], &[0x31, 0x02, 0x0c, 0x40]);
        assert_eq!(b[12], 0x26);
        assert_eq!(b[23], 0x21);
        let mut seeded = vec![0xa2];
        seeded.extend_from_slice(&b[..74]);
        assert_eq!(
            u32::from_le_bytes(b[74..].try_into().unwrap()),
            crc32(0, &seeded)
        );
        // The same state as over USB, one byte later.
        let u = trigger_report(Transport::Usb, l, r, 0);
        assert_eq!(&b[2..49], &u[1..48]);
    }

    #[test]
    fn strengths_map_from_console_settings() {
        assert_eq!(strength_byte(1, 1), 0x00);
        assert_eq!(strength_byte(2, 2), 0x62);
        assert_eq!(strength_byte(3, 3), 0x93);
        assert_eq!(strength_byte(0, 0), 0xff);
    }

    /// The effects are one process-wide state: tests that use it run one at a time.
    pub(crate) static STATE: Mutex<()> = Mutex::new(());

    fn set(effect: (TriggerEffect, TriggerEffect)) {
        let v = |e: TriggerEffect| {
            let mut v = vec![e.0];
            v.extend_from_slice(&e.1);
            v
        };
        assert!(pad_dualsense_triggers(v(effect.0), v(effect.1)));
    }

    #[test]
    fn a_pad_that_comes_back_gets_its_effect_again() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        let (l, r) = sample();
        set((l, r));
        let first = take_report(Transport::Usb).expect("written");
        assert!(take_report(Transport::Usb).is_none(), "written once");
        // The pad drops out: nothing is forgotten, and the same report is due again.
        assert!(device_lost());
        let again = take_report(Transport::Usb).expect("written again after the reopen");
        assert_eq!(again, first);
        assert_eq!((again[11], again[22]), (0x26, 0x21));
        assert!(take_report(Transport::Usb).is_none());
        // It can come back another way (USB, then Bluetooth): the effect is the same.
        assert!(device_lost());
        let bt = take_report(Transport::Bluetooth).expect("written again");
        assert_eq!(&bt[2..49], &first[1..48]);
        // The console's strengths survive too.
        pad_dualsense_intensity(1, 2);
        let _ = take_report(Transport::Usb);
        assert!(device_lost());
        assert_eq!(take_report(Transport::Usb).unwrap()[37], 0x60);
        // And the pad is still let go at the real end.
        assert!(take_reset(Transport::Usb).is_some());
    }

    /// Fine vibration is sound on the pad's actuators (#1435): a report with a vibration bit would
    /// hand them to the motors and silence it.
    #[test]
    fn triggers_and_light_leave_the_actuators_to_the_audio_haptics() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        free_actuators();
        let t0 = Instant::now();
        // Once, as it starts: the motors off and the actuators handed over (0x01 without 0x02).
        let r = take_report_at(Transport::Usb, t0).expect("handed over");
        assert_eq!((r[1] & 0x03, r[3], r[4]), (0x01, 0, 0));
        assert!(!motors_on());
        set(sample());
        set_light([1, 2, 3]);
        set_player(0);
        for ms in [10, 50, 100] {
            if let Some(r) = take_report_at(Transport::Usb, t0 + Duration::from_millis(ms)) {
                assert_eq!(r[1] & 0x03, 0, "no vibration bit");
                assert!(!r.rumble);
            }
        }
        // The console's plain rumble has them while it lasts, and gives them back.
        assert!(set_rumble(90, 40, true, t0));
        assert!(motors_on());
        // Not taken from motors that run.
        free_actuators();
        let r = take_report_at(Transport::Usb, t0 + Duration::from_millis(200)).unwrap();
        assert_eq!((r[1] & 0x03, r[3], r[4]), (0x03, 40, 90));
        assert!(set_rumble(0, 0, true, t0));
        assert!(motors_on(), "until the stop is written");
        let r = take_report_at(Transport::Usb, t0 + Duration::from_millis(300)).unwrap();
        assert_eq!(r[1] & 0x03, 0x01);
        assert!(!motors_on());
        forget();
    }

    #[test]
    fn a_real_stop_forgets_the_effect_and_a_lost_pad_does_not_bring_it_back() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        set(sample());
        let _ = take_report(Transport::Usb);
        // The stream ended: the triggers are let go and nothing is kept.
        let z = take_reset(Transport::Usb).expect("let go");
        assert_eq!((z[11], z[22]), (0x05, 0x05));
        assert!(!device_lost(), "nothing to write again after a stop");
        assert!(take_report(Transport::Usb).is_none());
        // No effect was ever set: a lost pad has nothing written to it when it is back.
        assert!(!device_lost());
        assert!(take_report(Transport::Usb).is_none());
        // Stopped while the pad was away: the next stream starts clean.
        set(sample());
        assert!(device_lost());
        forget();
        assert!(take_report(Transport::Usb).is_none());
        assert!(take_reset(Transport::Usb).is_none());
    }

    #[test]
    fn a_pad_given_back_for_a_while_is_let_go_and_gets_its_effect_again() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        assert!(take_pause(Transport::Usb).is_none(), "nothing to undo");
        let (l, r) = sample();
        set((l, r));
        let first = take_report(Transport::Usb).expect("written");
        let off = take_pause(Transport::Usb).expect("let go");
        assert_eq!((off[11], off[22]), (0x05, 0x05));
        let again = take_report(Transport::Usb).expect("written again");
        assert_eq!(again, first);
        assert!(take_reset(Transport::Usb).is_some());
        assert!(take_pause(Transport::Usb).is_none(), "the stream ended");
    }

    #[test]
    fn what_reached_the_pad_is_counted() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        stats_reset();
        assert_eq!(stats(), PadStats::default());
        count_pad_open();
        set(sample());
        count_trigger_write(true);
        count_trigger_write(false);
        assert!(device_lost());
        count_pad_open();
        count_haptics(true);
        count_haptics(false);
        assert_eq!(
            stats(),
            PadStats {
                pad_opens: 2,
                pad_lost: 1,
                triggers_set: 1,
                triggers_written: 1,
                trigger_write_errors: 1,
                triggers_rewritten: 1,
                haptics_played: 1,
                haptics_not_played: 1,
                ..PadStats::default()
            }
        );
        assert_eq!(pad_dualsense_stats(), stats());
        forget();
        stats_reset();
        assert_eq!(stats(), PadStats::default());
    }

    #[test]
    fn effects_are_written_once_and_let_go_at_the_end() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let (l, r) = sample();
        // A fresh state: nothing to write, nothing to undo.
        let _ = take_reset(Transport::Usb);
        assert!(take_report(Transport::Usb).is_none());
        assert!(take_reset(Transport::Usb).is_none());
        let mut lv = vec![l.0];
        lv.extend_from_slice(&l.1);
        let mut rv = vec![r.0];
        rv.extend_from_slice(&r.1);
        assert!(pad_dualsense_triggers(lv, rv));
        assert!(!pad_dualsense_triggers(vec![1, 2], vec![]));
        let w = take_report(Transport::Usb).expect("written");
        assert_eq!(w[22], 0x21);
        assert!(take_report(Transport::Usb).is_none());
        // The console turns triggers off in its settings: written as free.
        {
            let mut e = effects();
            e.trigger_strength = 0;
            e.dirty = true;
        }
        let w = take_report(Transport::Usb).unwrap();
        assert_eq!((w[11], w[22], w[37]), (0x05, 0x05, 0xf0));
        // The end: the reset lets both go, at full strength.
        let z = take_reset(Transport::Usb).unwrap();
        assert_eq!((z[11], z[22], z[37]), (0x05, 0x05, 0x00));
        assert!(take_reset(Transport::Usb).is_none());
    }

    #[test]
    fn rumble_report_bytes_over_usb() {
        let b = rumble_report(Transport::Usb, 0xc8, 0x40);
        assert_eq!(b.len(), 48);
        // 0x01 levels valid, 0x02 motors instead of the audio haptics; weak (right) then strong.
        assert_eq!(&b[..5], &[0x02, 0x03, 0x00, 0x40, 0xc8]);
        assert!(
            b[5..].iter().all(|&x| x == 0),
            "triggers, audio, lights untouched"
        );
        // A stop: levels valid, both 0, the actuators back to the audio haptics.
        let z = rumble_report(Transport::Usb, 0, 0);
        assert_eq!(&z[..5], &[0x02, 0x01, 0x00, 0x00, 0x00]);
        assert!(z[5..].iter().all(|&x| x == 0));
    }

    #[test]
    fn rumble_report_bytes_and_crc_over_bluetooth() {
        let b = rumble_report(Transport::Bluetooth, 0xff, 0x10);
        assert_eq!(b.len(), 78);
        assert_eq!(&b[..6], &[0x31, 0x02, 0x03, 0x00, 0x10, 0xff]);
        let mut seeded = vec![0xa2];
        seeded.extend_from_slice(&b[..74]);
        assert_eq!(
            u32::from_le_bytes(b[74..].try_into().unwrap()),
            crc32(0, &seeded)
        );
        // A CRC worked out apart (zlib's crc32 over 0xA2 and the report), so a change in the seed,
        // the order or the placement shows here.
        let z = rumble_report(Transport::Bluetooth, 0, 0);
        assert_eq!(&z[74..], &0x59ec_f2b2u32.to_le_bytes());
        let u = rumble_report(Transport::Usb, 0xff, 0x10);
        assert_eq!(&b[2..49], &u[1..48]);
    }

    #[test]
    fn rumble_is_coalesced_held_and_stopped() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        let t0 = Instant::now();
        // No pad takes output reports: refused, nothing kept.
        assert!(!set_rumble(200, 100, false, t0));
        assert!(take_report_at(Transport::Usb, t0).is_none());
        // Taken: written at once, with the levels.
        assert!(set_rumble(200, 100, true, t0));
        let w = take_report_at(Transport::Usb, t0).expect("written");
        assert!(w.rumble && !w.triggers);
        assert_eq!(&w[..5], &[0x02, 0x03, 0x00, 100, 200]);
        // Two more within RUMBLE_EVERY: nothing yet, then only the last one.
        let t1 = t0 + Duration::from_millis(3);
        assert!(set_rumble(150, 0, true, t1));
        assert!(set_rumble(90, 30, true, t1));
        assert!(take_report_at(Transport::Usb, t1).is_none(), "coalesced");
        let t2 = t0 + RUMBLE_EVERY;
        let w = take_report_at(Transport::Usb, t2).expect("the last level");
        assert_eq!(&w[3..5], &[30, 90]);
        // The same level again writes nothing.
        let t3 = t2 + Duration::from_millis(50);
        assert!(set_rumble(90, 30, true, t3));
        assert!(take_report_at(Transport::Usb, t3).is_none());
        // A trigger change while the motors run carries their level (or the pad would hand the
        // actuators back to the audio haptics).
        set(sample());
        let w = take_report_at(Transport::Usb, t3).expect("triggers");
        assert!(w.triggers && w.rumble);
        assert_eq!(&w[..5], &[0x02, 0x0f, 0x40, 30, 90]);
        // Nothing newer for RUMBLE_HOLD: stopped.
        assert!(
            take_report_at(Transport::Usb, t3 + RUMBLE_HOLD - Duration::from_millis(1)).is_none()
        );
        let w = take_report_at(Transport::Usb, t3 + RUMBLE_HOLD).expect("held too long");
        assert_eq!(&w[..5], &[0x02, 0x01, 0x00, 0, 0]);
        assert!(take_report_at(Transport::Usb, t3 + RUMBLE_HOLD * 2).is_none());
        // The end of the stream stops running motors with the triggers.
        let t4 = t3 + RUMBLE_HOLD * 3;
        assert!(set_rumble(255, 255, true, t4));
        let _ = take_report_at(Transport::Usb, t4);
        let z = take_reset(Transport::Usb).expect("let go");
        assert_eq!(&z[..5], &[0x02, 0x0d, 0x40, 0, 0]);
        assert_eq!((z[11], z[22]), (0x05, 0x05));
        assert!(take_reset(Transport::Usb).is_none());
    }

    #[test]
    fn rumble_stops_on_reset_and_on_a_lost_pad_and_is_counted() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        stats_reset();
        let t0 = Instant::now();
        assert!(set_rumble(80, 80, true, t0));
        let _ = take_report_at(Transport::Bluetooth, t0);
        // The page stops it (paused, window left): a stop report.
        assert!(set_rumble(0, 0, true, t0 + RUMBLE_EVERY));
        let z = take_report_at(Transport::Bluetooth, t0 + RUMBLE_EVERY).unwrap();
        assert_eq!(&z[..6], &[0x31, 0x02, 0x01, 0x00, 0, 0]);
        // The stream ends while it runs: pad_dualsense_reset stops it.
        let t1 = t0 + Duration::from_millis(100);
        assert!(set_rumble(80, 80, true, t1));
        let _ = take_report_at(Transport::Usb, t1);
        pad_dualsense_reset();
        let z = take_report_at(Transport::Usb, t1 + RUMBLE_EVERY).unwrap();
        assert_eq!(&z[..5], &[0x02, 0x01, 0x00, 0, 0]);
        // A pad that drops out mid-rumble comes back with nothing to write for it.
        let t2 = t1 + Duration::from_millis(100);
        assert!(set_rumble(80, 80, true, t2));
        let _ = take_report_at(Transport::Usb, t2);
        assert!(!device_lost());
        assert!(take_report_at(Transport::Usb, t2 + RUMBLE_EVERY).is_none());
        // Refused while there is no pad: counted apart.
        assert!(!set_rumble(1, 1, false, t2));
        count_rumble_write(true);
        count_rumble_write(false);
        let st = stats();
        assert_eq!(
            (
                st.rumble_set,
                st.rumble_refused,
                st.rumble_written,
                st.rumble_write_errors
            ),
            (4, 1, 1, 1)
        );
        forget();
        stats_reset();
    }

    /// A state with only a colour, as the reader writes it once the pad is taken over.
    fn light_report(transport: Transport, rgb: [u8; 3]) -> Vec<u8> {
        let mut st = [0u8; STATE_LEN];
        put_light(&mut st, rgb);
        wrap(transport, &st)
    }

    #[test]
    fn light_report_bytes_over_usb_and_bluetooth() {
        let b = light_report(Transport::Usb, [0x12, 0x34, 0x56]);
        assert_eq!(b.len(), 48);
        // valid_flag1 0x04 (report byte 2), red, green, blue at state 44-46 (report 45-47).
        assert_eq!(b[2], 0x04);
        assert_eq!(&b[45..48], &[0x12, 0x34, 0x56]);
        let untouched = |r: &[u8], skip: &[usize]| {
            r.iter()
                .enumerate()
                .filter(|(i, _)| !skip.contains(i))
                .all(|(_, &x)| x == 0)
        };
        assert!(
            untouched(&b, &[0, 2, 45, 46, 47]),
            "rumble, triggers, audio, player lights untouched"
        );
        let bt = light_report(Transport::Bluetooth, [0x12, 0x34, 0x56]);
        assert_eq!(bt.len(), 78);
        assert_eq!(&bt[..4], &[0x31, 0x02, 0x00, 0x04]);
        assert_eq!(&bt[46..49], &[0x12, 0x34, 0x56]);
        assert_eq!(&bt[2..49], &b[1..48]);
        // zlib's crc32 over 0xA2 and the report, worked out apart.
        assert_eq!(&bt[74..], &0xe35c_8abeu32.to_le_bytes());
    }

    #[test]
    fn dualshock4_light_report_bytes_over_usb_and_bluetooth() {
        let usb = ds4_light_report(Transport::Usb, [0x12, 0x34, 0x56]);
        assert_eq!(usb.len(), 32);
        // Report 0x05; valid_flag0 0x02 (light bar) at 1; motors at 4-5 left alone; colour 6-8.
        assert_eq!(&usb[..9], &[0x05, 0x02, 0, 0, 0, 0, 0x12, 0x34, 0x56]);
        assert!(usb[9..].iter().all(|&b| b == 0));
        let bt = ds4_light_report(Transport::Bluetooth, [0x12, 0x34, 0x56]);
        assert_eq!(bt.len(), 78);
        // Report 0x11, hw_control 0xC0 (HID data + CRC), audio 0, then the same common part.
        assert_eq!(&bt[..3], &[0x11, 0xc0, 0x00]);
        assert_eq!(&bt[3..14], &usb[1..12]);
        assert!(bt[14..74].iter().all(|&b| b == 0));
        // zlib's crc32 over 0xA2 and the report, worked out apart.
        assert_eq!(&bt[74..], &0x57f4_85c6u32.to_le_bytes());
    }

    #[test]
    fn a_dualshock4_gets_the_colour_coalesced_and_sonys_blue_back_at_the_end() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        let t0 = Instant::now();
        assert_eq!(
            take_ds4_report_at(Transport::Usb, t0),
            None,
            "nothing asked"
        );
        set_light([1, 2, 3]);
        // No setup step on a DualShock 4: the colour at once.
        let out = take_ds4_report_at(Transport::Usb, t0).unwrap();
        assert!(out.light && !out.rumble && !out.triggers);
        assert_eq!(&out.report[6..9], &[1, 2, 3]);
        // Rumble and triggers asked meanwhile are not a DualShock 4's to write.
        set_triggers(TRIGGER_OFF, TRIGGER_OFF);
        set_light([4, 5, 6]);
        assert_eq!(
            take_ds4_report_at(Transport::Usb, t0 + LIGHT_EVERY / 2),
            None
        );
        let out = take_ds4_report_at(Transport::Usb, t0 + LIGHT_EVERY).unwrap();
        assert_eq!(&out.report[6..9], &[4, 5, 6]);
        assert_eq!(
            take_ds4_report_at(Transport::Usb, t0 + LIGHT_EVERY * 3),
            None
        );
        let end = take_ds4_reset(Transport::Bluetooth).unwrap();
        assert_eq!(&end[8..11], &LIGHT_DEFAULT);
        assert_eq!(&end[74..], &0x413a_4a43u32.to_le_bytes());
        assert_eq!(take_ds4_reset(Transport::Usb), None, "forgotten");
        forget();
    }

    #[test]
    fn player_numbers_light_the_linux_patterns() {
        assert_eq!(player_leds(0), 0x04, "player 1: the middle light");
        assert_eq!(player_leds(1), 0x0a);
        assert_eq!(player_leds(2), 0x15);
        assert_eq!(player_leds(3), 0x1b);
        assert_eq!(player_leds(4), 0x1f);
        assert_eq!(player_leds(5), 0x04, "a sixth player starts again");
    }

    #[test]
    fn the_player_lights_are_written_on_a_change_and_turned_off_at_the_end() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        let t0 = Instant::now();
        pad_dualsense_player(1);
        let out = take_report_at(Transport::Usb, t0).unwrap();
        // valid_flag1 0x10 (report byte 2), player_leds at state 43 (report 44).
        assert_eq!(out.report[2], 0x10);
        assert_eq!(out.report[44], 0x0a);
        assert!(!out.rumble && !out.triggers);
        pad_dualsense_player(1);
        assert_eq!(
            take_report_at(Transport::Usb, t0),
            None,
            "the same number again"
        );
        // A pad that comes back gets them again.
        device_lost();
        assert_eq!(take_report_at(Transport::Usb, t0).unwrap().report[44], 0x0a);
        // The stream ends: off.
        pad_dualsense_reset();
        let out = take_report_at(Transport::Usb, t0).unwrap();
        assert_eq!((out.report[2] & 0x10, out.report[44]), (0x10, 0));
        assert_eq!(take_reset(Transport::Usb), None, "nothing left to undo");
        // A reader that stops while they show turns them off as it goes.
        pad_dualsense_player(0);
        let _ = take_report_at(Transport::Usb, t0);
        let end = take_reset(Transport::Usb).unwrap();
        assert_eq!((end[2] & 0x10, end[44]), (0x10, 0));
        forget();
        stats_reset();
    }

    #[test]
    fn the_light_bar_is_taken_over_then_set_coalesced_and_written_only_on_a_change() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        stats_reset();
        let t0 = Instant::now();
        // Kept with no pad to write to: a pad opened later gets it.
        set_output_ok(false);
        assert!(!pad_dualsense_light(0, 0, 64));
        // The first write takes the light bar over: valid_flag2 0x02 and the setup byte (fade
        // out), no colour yet.
        let w = take_report_at(Transport::Usb, t0).expect("the setup");
        assert!(w.light && !w.rumble && !w.triggers);
        assert_eq!((w[2], w[39], w[42]), (0x00, 0x02, 0x02));
        assert!(take_report_at(Transport::Usb, t0 + LIGHT_EVERY / 2).is_none());
        // The colour LIGHT_EVERY later.
        let t1 = t0 + LIGHT_EVERY;
        let w = take_report_at(Transport::Usb, t1).expect("the colour");
        assert_eq!(w.report, light_report(Transport::Usb, [0, 0, 64]));
        // The console repeats it many times a second: nothing more is written.
        for _ in 0..100 {
            set_light([0, 0, 64]);
        }
        assert!(take_report_at(Transport::Usb, t1 + LIGHT_EVERY * 5).is_none());
        // Three colours within LIGHT_EVERY: one write, the last colour.
        let t2 = t1 + LIGHT_EVERY * 10;
        set_light([255, 0, 0]);
        let w = take_report_at(Transport::Usb, t2).expect("red");
        assert_eq!(&w[45..48], &[255, 0, 0]);
        set_light([0, 255, 0]);
        set_light([0, 0, 255]);
        set_light([9, 8, 7]);
        assert!(
            take_report_at(Transport::Usb, t2 + LIGHT_EVERY - Duration::from_millis(1)).is_none(),
            "coalesced"
        );
        let w = take_report_at(Transport::Usb, t2 + LIGHT_EVERY).expect("the last colour");
        assert_eq!(&w[45..48], &[9, 8, 7]);
        assert!(take_report_at(Transport::Usb, t2 + LIGHT_EVERY * 3).is_none());
        // Back to a colour written before (not the last one): a change, written.
        set_light([255, 0, 0]);
        assert!(take_report_at(Transport::Usb, t2 + LIGHT_EVERY * 4).is_some());
        assert_eq!(stats().light_set, 106);
        forget();
        stats_reset();
    }

    #[test]
    fn the_light_bar_shares_the_report_with_rumble_and_triggers() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        let t0 = Instant::now();
        set_light([1, 2, 3]);
        // The setup, then the colour.
        let _ = take_report_at(Transport::Usb, t0);
        let _ = take_report_at(Transport::Usb, t0 + LIGHT_EVERY);
        // The motors run: a rumble report leaves the light bar alone (no 0x04: the pad keeps its
        // colour).
        let t1 = t0 + LIGHT_EVERY * 2;
        assert!(set_rumble(200, 100, true, t1));
        let w = take_report_at(Transport::Usb, t1).expect("rumble");
        assert!(w.rumble && !w.light);
        assert_eq!(&w[..5], &[0x02, 0x03, 0x00, 100, 200]);
        // A new colour carries the motors' level, so the actuators stay on the motors.
        let t2 = t1 + LIGHT_EVERY;
        set_light([40, 50, 60]);
        let w = take_report_at(Transport::Usb, t2).expect("light");
        assert!(w.light && w.rumble && !w.triggers);
        assert_eq!(&w[..5], &[0x02, 0x03, 0x04, 100, 200]);
        assert_eq!(&w[45..48], &[40, 50, 60]);
        // Triggers and a colour due together: one report with both, and the motors' level.
        let t3 = t2 + LIGHT_EVERY;
        set(sample());
        set_light([70, 80, 90]);
        let w = take_report_at(Transport::Bluetooth, t3).expect("all three");
        assert!(w.light && w.rumble && w.triggers);
        assert_eq!(&w[..6], &[0x31, 0x02, 0x0f, 0x44, 100, 200]);
        assert_eq!((w[12], w[23]), (0x26, 0x21));
        assert_eq!(&w[46..49], &[70, 80, 90]);
        // A trigger change alone leaves the light bar alone too.
        set(sample());
        let w = take_report_at(Transport::Usb, t3 + LIGHT_EVERY).expect("triggers");
        assert!(w.triggers && !w.light);
        assert_eq!(w[2] & 0x0c, 0);
        assert_eq!(&w[45..48], &[0, 0, 0]);
        forget();
    }

    #[test]
    fn the_end_gives_the_pad_its_own_light_back() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        let t0 = Instant::now();
        // Never lit: nothing to give back.
        pad_dualsense_reset();
        assert!(take_report_at(Transport::Usb, t0).is_none());
        assert!(take_reset(Transport::Usb).is_none());
        // Lit, then the page ends the stream (pad_dualsense_reset): the release, with the
        // default blue, and nothing else.
        set_light([255, 0, 0]);
        let _ = take_report_at(Transport::Usb, t0);
        let _ = take_report_at(Transport::Usb, t0 + LIGHT_EVERY);
        pad_dualsense_reset();
        let t1 = t0 + LIGHT_EVERY * 2;
        let w = take_report_at(Transport::Usb, t1).expect("given back");
        assert!(w.light && !w.rumble && !w.triggers);
        assert_eq!(w[2], 0x0c);
        assert_eq!(&w[45..48], &LIGHT_DEFAULT);
        assert!(take_report_at(Transport::Usb, t1 + LIGHT_EVERY).is_none());
        assert!(take_reset(Transport::Usb).is_none(), "already given back");
        // The reader stops while lit (and rumbling, with the triggers set): one report undoes all.
        set_light([0, 255, 0]);
        let _ = take_report_at(Transport::Usb, t1 + LIGHT_EVERY);
        let _ = take_report_at(Transport::Usb, t1 + LIGHT_EVERY * 2);
        set(sample());
        assert!(set_rumble(90, 90, true, t1 + LIGHT_EVERY * 3));
        let _ = take_report_at(Transport::Usb, t1 + LIGHT_EVERY * 3);
        let z = take_reset(Transport::Usb).expect("let go");
        assert_eq!(&z[..5], &[0x02, 0x0d, 0x4c, 0, 0]);
        assert_eq!((z[11], z[22]), (0x05, 0x05));
        assert_eq!(&z[45..48], &LIGHT_DEFAULT);
        assert!(take_reset(Transport::Usb).is_none());
        // Only the setup was written (the colour not yet): the pad's light was faded out, so it
        // is given back too.
        set_light([1, 1, 1]);
        let _ = take_report_at(Transport::Usb, t1 + LIGHT_EVERY * 4);
        let z = take_reset(Transport::Bluetooth).expect("given back");
        assert_eq!(z[3], 0x0c);
        assert_eq!(&z[46..49], &LIGHT_DEFAULT);
        forget();
    }

    #[test]
    fn a_pad_that_comes_back_is_taken_over_and_lit_again() {
        let _one = STATE.lock().unwrap_or_else(|e| e.into_inner());
        forget();
        stats_reset();
        let t0 = Instant::now();
        set_light([5, 6, 7]);
        let _ = take_report_at(Transport::Usb, t0);
        let _ = take_report_at(Transport::Usb, t0 + LIGHT_EVERY);
        assert!(!device_lost(), "no trigger effect to write again");
        // Back over Bluetooth: the setup again, then the colour.
        let t1 = t0 + Duration::from_secs(3);
        let w = take_report_at(Transport::Bluetooth, t1).expect("setup");
        assert_eq!((w[40], w[43]), (0x02, 0x02));
        let w = take_report_at(Transport::Bluetooth, t1 + LIGHT_EVERY).expect("colour");
        assert_eq!(&w[46..49], &[5, 6, 7]);
        count_light_write(true);
        count_light_write(false);
        let st = stats();
        assert_eq!(
            (st.light_set, st.light_written, st.light_write_errors),
            (1, 1, 1)
        );
        forget();
        stats_reset();
    }
}
