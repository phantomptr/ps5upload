//! A DualSense's or DualShock 4's touchpad while Remote Play plays (#589; the DualShock 4's
//! click, which some systems' Gamepad API leaves out, from a Discord report).
//!
//! The webview's Gamepad API gives buttons and sticks but never the fingers on the touchpad,
//! and the Mac's WKWebView (like WebKitGTK) has no WebHID. So the desktop app reads the
//! controller's own input reports here, with hidapi, and hands the page the first finger and
//! the touchpad click as `pad-touchpad` events (lib/padTouchpad.ts feeds them into the pad the
//! console gets, next to the on-screen controller's touchpad).
//!
//! The same reports carry the motion sensors: the gyro and accelerometer, scaled with the pad's
//! own calibration as SDL does, go to the page as `pad-motion` events and on to the console's
//! state packet (engine rp_stream/feedback.rs), so gyro aiming and tilt work.
//!
//! They carry the PS button too: macOS sometimes stops passing it on to apps until the pad is
//! reconnected (seen with a DualSense Edge), so it goes with the touchpad and the page adds it to
//! what it reads itself.
//!
//! Shared access: the device is opened non-exclusively on macOS (`macos-shared-device`), so the
//! system's own controller support (GameController, the Gamepad API) keeps reading it. A pad on
//! Bluetooth that sends only its short report (no fingers) is asked once for its full report
//! ([`full_report_feature`]): the system keeps reading it there (tested with a DualShock 4 on a
//! Mac), but not on Windows, where it stays in the short report. The only writes are
//! the adaptive triggers of a DualSense-mode session (pad_dualsense.rs), and over Bluetooth only
//! while the pad already sends its full report. That also means a DualSense on Bluetooth gives
//! touches and motion only when it already sends its full report (0x31): macOS does put it in
//! that mode, other systems may leave it in the short report, which carries neither.
//!
//! Reading starts when a stream plays and stops when it ends (`pad_touchpad_set`); a
//! controller plugged in or paired later is found within a second. Desktop only: on Android
//! and iOS the command answers that it has no reader.

// The reader is desktop-only; on a phone only the commands' answers remain.
#![cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]

use serde::Serialize;

/// Sony's USB vendor id.
pub const SONY_VID: u16 = 0x054c;
/// DualSense, DualSense Edge.
pub const DUALSENSE_PIDS: [u16; 2] = [0x0ce6, 0x0df2];
/// DualShock 4 (first and second model) and Sony's wireless adapter for it.
pub const DS4_PIDS: [u16; 3] = [0x05c4, 0x09cc, 0x0ba0];
/// Sony's DualShock 4 wireless adapter: it reports even with no controller paired to it.
pub const DS4_ADAPTER_PID: u16 = 0x0ba0;

/// A controller whose touchpad the app reads: a DualSense or a DualShock 4.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn is_touchpad_pad(product: u16) -> bool {
    DUALSENSE_PIDS.contains(&product) || DS4_PIDS.contains(&product)
}

/// One finger on the touchpad: its tracking id and where it is (x 0-1919, y 0-1079).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Finger {
    pub id: u8,
    pub x: u16,
    pub y: u16,
}

/// The touchpad part of one input report (up to two fingers and the click), and the PS button.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TouchReport {
    pub fingers: [Option<Finger>; 2],
    pub click: bool,
    pub ps: bool,
}

/// The touchpad in a DualSense input report, as read with its report id first: USB report
/// 0x01 (64 bytes) or Bluetooth report 0x31 (78 bytes). None for any other report, including
/// the short Bluetooth 0x01 report, which has no touchpad.
///
/// After the report id (and, on Bluetooth, one more byte) the state is laid out the same way
/// (SDL's `PS5StatePacket_t`): byte 9 holds PS (bit 0) and the touchpad click (bit 1); bytes
/// 32-35 and 36-39 are the two fingers, each a byte with bit 7 set while the finger is up and
/// the tracking id below it, then 12-bit x and y packed into three bytes.
pub fn parse_dualsense_report(buf: &[u8]) -> Option<TouchReport> {
    let state = match buf.first()? {
        // Bluetooth's short report, which Windows pads to the pad's longest (78): no touchpad.
        0x01 if buf.len() == 78 => return None,
        0x01 if buf.len() >= 64 => &buf[1..],
        0x31 if buf.len() >= 78 => &buf[2..],
        _ => return None,
    };
    let finger = |at: usize| {
        let b = &state[at..at + 4];
        if b[0] & 0x80 != 0 {
            return None;
        }
        Some(Finger {
            id: b[0] & 0x7f,
            x: u16::from(b[1]) | (u16::from(b[2] & 0x0f) << 8),
            y: u16::from(b[2] >> 4) | (u16::from(b[3]) << 4),
        })
    };
    Some(TouchReport {
        fingers: [finger(32), finger(36)],
        click: state[9] & 0x02 != 0,
        ps: state[9] & 0x01 != 0,
    })
}

/// The touchpad in a DualShock 4 input report, report id first, in the DualSense's space
/// (x 0-1919, y 0-1079; the DualShock 4's own y runs 0-941), so the page reads both the same.
///
/// USB report 0x01 (64 bytes) and Bluetooth's full report 0x11 (78 bytes) carry the state two
/// bytes apart (SDL's `PS4StatePacket_t`): state byte 6 holds PS (bit 0) and the touchpad click
/// (bit 1); bytes 34-37 and 38-41 are the two fingers, laid out as on a DualSense. Bluetooth's
/// short report 0x01 (10 bytes, the mode a pad starts in; on Windows padded to the pad's longest
/// report, so any length but USB's 64) has the click in the same byte and no fingers. `adapter`:
/// the report comes through Sony's wireless adapter, which says so when no pad is paired to it
/// (byte 31 bit 2), and then reports nothing pressed.
pub fn parse_ds4_report(buf: &[u8], adapter: bool) -> Option<TouchReport> {
    let (state, full) = match buf.first()? {
        0x01 if buf.len() == 64 => {
            if adapter && buf[31] & 0x04 != 0 {
                return Some(TouchReport::default());
            }
            (&buf[1..], true)
        }
        0x01 if buf.len() >= 10 => (&buf[1..], false),
        0x11 if buf.len() >= 78 => (&buf[3..], true),
        _ => return None,
    };
    let finger = |at: usize| {
        if !full {
            return None;
        }
        let b = &state[at..at + 4];
        if b[0] & 0x80 != 0 {
            return None;
        }
        let y = u32::from(b[2] >> 4) | (u32::from(b[3]) << 4);
        Some(Finger {
            id: b[0] & 0x7f,
            x: u16::from(b[1]) | (u16::from(b[2] & 0x0f) << 8),
            y: ((y.min(941) * 1079 + 470) / 941) as u16,
        })
    };
    Some(TouchReport {
        fingers: [finger(34), finger(38)],
        click: state[6] & 0x02 != 0,
        ps: state[6] & 0x01 != 0,
    })
}

/// How output reports reach the pad that sent this input report (one the touchpad parser took):
/// a DualSense's Bluetooth full report (0x31) or anything else as USB, as before; a DualShock 4
/// over USB (0x01, 64 bytes) or in its Bluetooth full report (0x11). A DualShock 4 in its
/// Bluetooth short mode gets nothing: writing to it would switch it over, and the system's own
/// controller support would stop reading its buttons.
#[cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]
pub fn output_transport(
    dualsense: bool,
    buf: &[u8],
) -> Option<crate::commands::pad_dualsense::Transport> {
    use crate::commands::pad_dualsense::Transport;
    let first = *buf.first()?;
    if dualsense {
        return Some(if first == 0x31 {
            Transport::Bluetooth
        } else {
            Transport::Usb
        });
    }
    match first {
        0x01 if buf.len() == 64 => Some(Transport::Usb),
        0x11 if buf.len() >= 78 => Some(Transport::Bluetooth),
        _ => None,
    }
}

/// The touchpad in an input report from the controller with this product id.
pub fn parse_touch_report(product: u16, buf: &[u8]) -> Option<TouchReport> {
    if DS4_PIDS.contains(&product) {
        parse_ds4_report(buf, product == DS4_ADAPTER_PID)
    } else {
        parse_dualsense_report(buf)
    }
}

/// The feature report whose read switches a pad on Bluetooth from its short report to the full
/// one (with the fingers on the touchpad and the motion sensors), as SDL and Linux's own driver
/// do: 0x02 (a DualShock 4's calibration), 0x05 (a DualSense's). It stays switched until it
/// disconnects. Not on Windows: there the system's own reading of the pad (WebView2's Gamepad API
/// goes through the HID descriptor, which knows only the short report) would lose its buttons.
pub fn full_report_feature(product: u16) -> Option<u8> {
    if cfg!(windows) {
        return None;
    }
    if DS4_PIDS.contains(&product) {
        Some(0x02)
    } else if DUALSENSE_PIDS.contains(&product) {
        Some(0x05)
    } else {
        None
    }
}

/// Bluetooth's short report (the mode a pad starts in, and stays in on Windows): buttons and
/// sticks, but nothing about fingers on the touchpad.
pub fn is_short_report(product: u16, buf: &[u8]) -> bool {
    // USB's report has the same id and is 64 bytes; on Windows the short one comes padded to the
    // pad's longest.
    buf.first() == Some(&0x01)
        && if DS4_PIDS.contains(&product) {
            buf.len() >= 10 && buf.len() != 64
        } else {
            (10..64).contains(&buf.len()) || buf.len() == 78
        }
}

/// The motion sensors in a DualSense input report (same reports as the touchpad): gyro (pitch,
/// yaw, roll) and accelerometer (x, y, z), raw, and the sensor clock (0.33 µs ticks, wrapping).
/// At state bytes 15-26 and 27-30 (SDL `PS5StatePacket_t`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RawMotion {
    pub gyro: [i16; 3],
    pub accel: [i16; 3],
    pub ticks: u32,
}

/// The state bytes of a full report: USB 0x01 (64 bytes) or Bluetooth 0x31 (78 bytes).
fn full_state(buf: &[u8]) -> Option<&[u8]> {
    match buf.first()? {
        // Bluetooth's short report padded to 78 by Windows: no motion either.
        0x01 if buf.len() == 78 => None,
        0x01 if buf.len() >= 64 => Some(&buf[1..]),
        0x31 if buf.len() >= 78 => Some(&buf[2..]),
        _ => None,
    }
}

pub fn parse_dualsense_motion(buf: &[u8]) -> Option<RawMotion> {
    let st = full_state(buf)?;
    let w = |at: usize| i16::from_le_bytes([st[at], st[at + 1]]);
    Some(RawMotion {
        gyro: [w(15), w(17), w(19)],
        accel: [w(21), w(23), w(25)],
        ticks: u32::from_le_bytes(st[27..31].try_into().ok()?),
    })
}

/// SDL's resolutions: raw units per °/s and per g.
const GYRO_RES_PER_DEGREE: f32 = 1024.0;
const ACCEL_RES_PER_G: f32 = 8192.0;

/// One axis's factory calibration: subtract the bias, multiply by the sensitivity.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Axis {
    bias: f32,
    sensitivity: f32,
}

/// A pad's factory calibration (feature report 0x05), as SDL reads it
/// (`HIDAPI_DriverPS5_LoadCalibrationData`). Without it (or with a bad one) the raw values are
/// scaled as SDL does: the gyro ×64, the accelerometer as is.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Calibration {
    axes: [Axis; 6],
}

impl Default for Calibration {
    fn default() -> Self {
        let a = |s| Axis {
            bias: 0.0,
            sensitivity: s,
        };
        Calibration {
            axes: [a(64.0), a(64.0), a(64.0), a(1.0), a(1.0), a(1.0)],
        }
    }
}

impl Calibration {
    /// From feature report 0x05, report id first (41 bytes). None if short or implausible.
    pub fn parse(d: &[u8]) -> Option<Self> {
        if d.len() < 35 || d[0] != 0x05 {
            return None;
        }
        let w = |at: usize| f32::from(i16::from_le_bytes([d[at], d[at + 1]]));
        let speed = (w(19) + w(21)) * GYRO_RES_PER_DEGREE;
        let gyro = |bias: usize, plus: usize, minus: usize| Axis {
            bias: w(bias),
            sensitivity: speed / (w(plus) - w(minus)),
        };
        let accel = |plus: usize, minus: usize| {
            let range = w(plus) - w(minus);
            Axis {
                // SDL computes this in integers.
                bias: w(plus) - (range / 2.0).trunc(),
                sensitivity: 2.0 * ACCEL_RES_PER_G / range,
            }
        };
        let c = Calibration {
            axes: [
                gyro(1, 7, 9),
                gyro(3, 11, 13),
                gyro(5, 15, 17),
                accel(23, 25),
                accel(27, 29),
                accel(31, 33),
            ],
        };
        // Some controllers have a bad calibration (SDL): then none.
        let ok = c.axes.iter().enumerate().all(|(i, a)| {
            let divisor = if i < 3 { 64.0 } else { 1.0 };
            a.bias.abs() <= 1024.0
                && a.sensitivity.is_finite()
                && (1.0 - a.sensitivity / divisor).abs() <= 0.5
        });
        ok.then_some(c)
    }

    /// Gyro in mrad/s and acceleration in thousandths of g, in the pad's axes (x right, y up out
    /// of its face, z toward the player: the axes the console and SDL use).
    pub fn apply(&self, m: &RawMotion) -> ([i32; 3], [i32; 3]) {
        let v =
            |i: usize, raw: i16| (f32::from(raw) - self.axes[i].bias) * self.axes[i].sensitivity;
        let gyro = |i: usize| {
            let rad = v(i, m.gyro[i]) / GYRO_RES_PER_DEGREE * std::f32::consts::PI / 180.0;
            (rad * 1000.0).round() as i32
        };
        let accel = |i: usize| (v(i + 3, m.accel[i]) / ACCEL_RES_PER_G * 1000.0).round() as i32;
        ([gyro(0), gyro(1), gyro(2)], [accel(0), accel(1), accel(2)])
    }
}

/// The sensor clock in µs, from its 0.33 µs ticks: counted up across the tick counter's wrap,
/// then wrapping at 2^32 µs as the console's state expects.
#[derive(Debug, Default)]
pub struct SensorClock {
    last: Option<u32>,
    ticks: u64,
}

impl SensorClock {
    pub fn us(&mut self, ticks: u32) -> u32 {
        if let Some(l) = self.last {
            self.ticks += u64::from(ticks.wrapping_sub(l));
        }
        self.last = Some(ticks);
        (self.ticks / 3) as u32
    }
}

/// A motion reading as the page sends it on (engine `MotionSample`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct MotionEvent {
    pub gyro: [i32; 3],
    pub accel: [i32; 3],
    pub t: u32,
}

/// What the page is told: the finger it follows (raw x 0-1919, y 0-1079), the click and the PS button.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct TouchEvent {
    pub touch: Option<[u16; 2]>,
    pub click: bool,
    pub ps: bool,
}

/// Follows one finger from the moment it lands until it lifts, so a second finger never makes
/// the point jump; once it lifts the other finger (if still down) is followed from its own
/// position, after the page has been told about the lift.
#[derive(Debug, Default)]
pub struct Follower {
    following: Option<u8>,
    /// The followed finger lifted: report the lift before taking up another finger.
    lifted: bool,
}

impl Follower {
    pub fn next(&mut self, r: &TouchReport) -> TouchEvent {
        let down = |id: u8| r.fingers.iter().flatten().find(|f| f.id == id).copied();
        let mut touch = None;
        if let Some(id) = self.following {
            match down(id) {
                Some(f) => touch = Some(f),
                None => {
                    self.following = None;
                    self.lifted = true;
                }
            }
        } else if self.lifted {
            self.lifted = false;
        } else if let Some(f) = r.fingers.iter().flatten().next() {
            self.following = Some(f.id);
            touch = Some(*f);
        }
        TouchEvent {
            touch: touch.map(|f| [f.x.min(1919), f.y.min(1079)]),
            click: r.click,
            ps: r.ps,
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) mod reader {
    use super::*;
    use crate::commands::pad_dualsense::{self, Transport};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter};

    /// The running reader's stop flag, and a flag it raises once it has let go of the pad.
    static RUNNING: Mutex<Option<(Arc<AtomicBool>, Arc<AtomicBool>)>> = Mutex::new(None);

    /// Moves closer together than this are coalesced (the pad reports at 250 Hz or more; the
    /// page reads once a frame). A lift, a landing, a click or the PS button is always sent at once.
    const MOVE_EVERY: Duration = Duration::from_millis(8);
    /// Motion readings closer together than this are skipped (the page reads once a frame;
    /// each reading carries its own sensor time, so the console's orientation stays right).
    const MOTION_EVERY: Duration = Duration::from_millis(8);
    /// Nothing but short reports for this many: the pad stays in that mode (one can come first
    /// and the full ones a moment later).
    const SHORT_REPORTS: u32 = 200;

    pub fn set(app: AppHandle, on: bool) {
        let mut cur = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if on {
            if cur.is_some() {
                return;
            }
            let stop = Arc::new(AtomicBool::new(false));
            let done = Arc::new(AtomicBool::new(false));
            *cur = Some((stop.clone(), done.clone()));
            pad_dualsense::stats_reset();
            let spawned = std::thread::Builder::new()
                .name("pad-touchpad".into())
                .spawn(move || {
                    run(app, stop);
                    done.store(true, Ordering::Relaxed);
                });
            if let Err(e) = spawned {
                pad_dualsense::note(&format!("[pad-touchpad] could not start: {e}"));
                *cur = None;
            }
        } else if let Some((stop, _)) = cur.take() {
            stop.store(true, Ordering::Relaxed);
        }
    }

    /// The reader runs now (a stream plays), for a bug report (pad_report.rs).
    pub fn running() -> bool {
        RUNNING.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    /// The app is quitting: stop reading and give the reader a moment to let the triggers go.
    pub fn stop_on_exit() {
        let cur = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some((stop, done)) = cur {
            stop.store(true, Ordering::Relaxed);
            let until = Instant::now() + Duration::from_millis(300);
            while !done.load(Ordering::Relaxed) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }

    /// One thread owns hidapi for the life of the app and does every device scan and open.
    /// On macOS hidapi's HID manager is tied to the run loop of the thread that created it: made
    /// on a reader thread (which ends with each stream) or on a command thread, the next scan
    /// touched a freed run loop and the app crashed (EXC_BREAKPOINT in
    /// IOHIDDeviceScheduleWithRunLoop, 10.2.0 on a Mac with a DualSense attached).
    pub(crate) mod host {
        use std::sync::mpsc;
        use std::sync::{Mutex, OnceLock};

        type JobOn<T> = Box<dyn FnOnce(Option<&mut T>) + Send>;
        type Job = JobOn<hidapi::HidApi>;

        fn sender() -> Option<&'static Mutex<mpsc::Sender<Job>>> {
            static TX: OnceLock<Option<Mutex<mpsc::Sender<Job>>>> = OnceLock::new();
            TX.get_or_init(|| {
                let (tx, rx) = mpsc::channel::<Job>();
                std::thread::Builder::new()
                    .name("hid-host".into())
                    .spawn(move || serve(open_guarded(hidapi::HidApi::new), rx))
                    .ok()
                    .map(|_| Mutex::new(tx))
            })
            .as_ref()
        }

        /// The HID library, once. `HidApi::new` reads every HID device on the machine, and hidapi's
        /// Windows code panics on what some of them report (properties that are not terminated
        /// or of odd length, a name that fills its buffer, a path that is not UTF-16). The app
        /// asks for it on every launch on Windows, so one such device must cost the app the
        /// controllers read this way, and nothing else (#672). Not tried again: its lock stays
        /// poisoned, and the crash report need not be written every 2 s.
        fn open_guarded<T, E: std::fmt::Display>(open: impl FnOnce() -> Result<T, E>) -> Option<T> {
            match crate::crash_hook::optional("the HID device list", open)? {
                Ok(a) => Some(a),
                Err(e) => {
                    crate::commands::pad_dualsense::note(&format!(
                        "[pad-touchpad] no HID access: {e}"
                    ));
                    None
                }
            }
        }

        /// Runs the jobs. Never returns while the app runs: its run loop is the HID manager's.
        /// A job that panics answers None (its sender goes with it) and the next one still runs.
        fn serve<T>(mut api: Option<T>, jobs: mpsc::Receiver<JobOn<T>>) {
            for job in jobs {
                let _ = crate::crash_hook::optional("a HID call", || job(api.as_mut()));
            }
        }

        /// Run `f` on the HID thread and wait for its answer; None without HID access.
        pub fn with_api<R: Send + 'static>(
            f: impl FnOnce(&mut hidapi::HidApi) -> R + Send + 'static,
        ) -> Option<R> {
            let (tx, rx) = mpsc::sync_channel(1);
            let job: Job = Box::new(move |api| {
                let _ = tx.send(api.map(f));
            });
            sender()?.lock().ok()?.send(job).ok()?;
            rx.recv().ok().flatten()
        }

        #[cfg(test)]
        mod tests {
            use super::*;

            #[test]
            fn a_device_list_that_panics_means_no_hid_and_nothing_worse() {
                let none: Option<u8> = open_guarded(|| -> Result<u8, String> {
                    panic!("Slice is not null terminated")
                });
                assert_eq!(none, None);
                let failed: Option<u8> = open_guarded(|| Err("no access".to_string()));
                assert_eq!(failed, None);
                assert_eq!(open_guarded(|| Ok::<u8, String>(5)), Some(5));
            }

            #[test]
            fn a_job_that_panics_answers_nothing_and_the_next_one_runs() {
                let (tx, rx) = mpsc::channel::<JobOn<u8>>();
                let server = std::thread::spawn(move || serve(Some(9u8), rx));
                let (a_tx, a_rx) = mpsc::sync_channel::<u8>(1);
                tx.send(Box::new(move |_| {
                    let _hold = a_tx;
                    panic!("Invalid UTF-16");
                }))
                .unwrap();
                assert!(a_rx.recv().is_err(), "its answer channel closes");
                let (b_tx, b_rx) = mpsc::sync_channel::<u8>(1);
                tx.send(Box::new(move |api| {
                    b_tx.send(*api.unwrap()).unwrap();
                }))
                .unwrap();
                assert_eq!(b_rx.recv().unwrap(), 9);
                drop(tx);
                server.join().unwrap();
            }
        }
    }

    /// Is a DualSense attached, on USB, and can it be opened? On Linux `/dev/hidraw*` is root's
    /// without a udev rule: the pad lists fine and then opens for nobody, so the session must not
    /// go into DualSense mode for it. Elsewhere a look is enough, and some systems give a device
    /// to one opener at a time.
    pub fn find() -> Found {
        host::with_api(|api| {
            let _ = api.reset_devices();
            let _ = api.add_devices(SONY_VID, 0);
            let mut found = Found::default();
            for d in api
                .device_list()
                .filter(|d| DUALSENSE_PIDS.contains(&d.product_id()))
            {
                found.connected = true;
                if matches!(d.bus_type(), hidapi::BusType::Usb) {
                    found.usb = true;
                }
            }
            #[cfg(target_os = "linux")]
            if let Some(d) = api
                .device_list()
                .find(|d| DUALSENSE_PIDS.contains(&d.product_id()))
            {
                found.blocked = api.open_path(d.path()).is_err();
            }
            found
        })
        .unwrap_or_default()
    }

    /// Sleep `d` in short steps; false once stopped.
    fn wait(stop: &AtomicBool, d: Duration) -> bool {
        let until = Instant::now() + d;
        while Instant::now() < until {
            if stop.load(Ordering::Relaxed) {
                return false;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        !stop.load(Ordering::Relaxed)
    }

    /// Why `read` came back.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum ReadEnd {
        /// The reader was told to stop: the triggers were let go.
        Stopped,
        /// The controller went away (unplugged, out of range, asleep): look for it again.
        Lost,
    }

    fn run(app: AppHandle, stop: Arc<AtomicBool>) {
        scan(&app, &stop);
        // Stopped with no pad to let go of (it was away, or never sent a report): the next
        // stream must not start with this one's effects.
        pad_dualsense::forget();
    }

    fn scan(app: &AppHandle, stop: &AtomicBool) {
        let mut refused: Option<std::ffi::CString> = None;
        while !stop.load(Ordering::Relaxed) {
            // Scan and open on the HID thread (see `host`); this thread only reads and writes.
            let Some(opened) = host::with_api(|api| {
                let _ = api.reset_devices();
                let _ = api.add_devices(SONY_VID, 0);
                // The game pad collection (a platform that does not say which is which: any).
                // A DualSense first: its touchpad comes with motion and the triggers.
                let pick = |pids: &[u16]| {
                    api.device_list()
                        .find(|d| {
                            pids.contains(&d.product_id())
                                && (d.usage_page() == 0 || (d.usage_page() == 1 && d.usage() == 5))
                        })
                        .map(|d| (d.path().to_owned(), d.product_id()))
                };
                let (path, product) = pick(&DUALSENSE_PIDS).or_else(|| pick(&DS4_PIDS))?;
                let dev = api.open_path(&path).map_err(|e| e.to_string());
                Some((path, product, dev))
            }) else {
                // No HID access at all on this machine.
                return;
            };
            let Some((path, product, dev)) = opened else {
                if !wait(stop, Duration::from_secs(1)) {
                    break;
                }
                continue;
            };
            let dev = match dev {
                Ok(d) => d,
                Err(e) => {
                    // Linux without a udev rule for it, say: tell the log once per device.
                    if refused.as_ref() != Some(&path) {
                        pad_dualsense::note(&format!(
                            "[pad-touchpad] cannot open the controller: {e}"
                        ));
                        refused = Some(path);
                    }
                    if !wait(stop, Duration::from_secs(2)) {
                        break;
                    }
                    continue;
                }
            };
            refused = None;
            let ds4 = DS4_PIDS.contains(&product);
            pad_dualsense::count_pad_open();
            pad_dualsense::note(&format!(
                "[pad-touchpad] reading the {} touchpad",
                pad_model(product)
            ));
            if !ds4 {
                // A stream started without DualSense mode tells the player once (the page).
                let _ = app.emit("pad-dualsense-seen", ());
            }
            if read(app, &dev, product, stop) == ReadEnd::Lost {
                let again = pad_dualsense::device_lost();
                pad_dualsense::note(&format!(
                    "[pad-touchpad] the controller stopped answering; looking for it again{}",
                    if again {
                        " (its trigger effect is written again when it is back)"
                    } else {
                        ""
                    }
                ));
            }
        }
    }

    /// The controller's model, for the log.
    fn pad_model(product: u16) -> &'static str {
        match product {
            0x0df2 => "DualSense Edge",
            p if DUALSENSE_PIDS.contains(&p) => "DualSense",
            _ => "DualShock 4",
        }
    }

    /// The pad's factory calibration, read once its full report shows (on Bluetooth, asking
    /// for it in the short-report mode would switch the pad over).
    fn calibration(dev: &hidapi::HidDevice) -> Calibration {
        let mut f = [0u8; 64];
        f[0] = 0x05;
        match dev.get_feature_report(&mut f) {
            Ok(n) => Calibration::parse(&f[..n]).unwrap_or_default(),
            Err(_) => Calibration::default(),
        }
    }

    /// Read reports until stopped or the controller goes away; the page is left with no finger,
    /// no click and no motion either way. Stopped, the triggers are let go; a controller that
    /// went away keeps its effect for when it is back (`pad_dualsense::device_lost`).
    fn read(app: &AppHandle, dev: &hidapi::HidDevice, product: u16, stop: &AtomicBool) -> ReadEnd {
        // Motion and the triggers are a DualSense's only (a DualShock 4 gives its touchpad).
        let dualsense = DUALSENSE_PIDS.contains(&product);
        let mut buf = [0u8; 128];
        let mut follower = Follower::default();
        let mut sent = TouchEvent::default();
        let mut sent_at = Instant::now();
        let mut cal: Option<Calibration> = None;
        let mut clock = SensorClock::default();
        let mut motion_at: Option<Instant> = None;
        let mut transport: Option<Transport> = None;
        let mut end = ReadEnd::Stopped;
        let mut write_failed = false;
        let mut short_reports = 0u32;
        let mut asked_full = false;
        let mut limited = false;
        while !stop.load(Ordering::Relaxed) {
            // The console's trigger effects, rumble and light bar, between two reads
            // (pad_dualsense.rs).
            if let Some(t) = transport {
                let out = if dualsense {
                    pad_dualsense::take_report(t)
                } else {
                    pad_dualsense::take_ds4_report(t)
                };
                if let Some(out) = out {
                    let wrote = dev.write(&out.report);
                    if out.triggers {
                        pad_dualsense::count_trigger_write(wrote.is_ok());
                    }
                    if out.rumble {
                        pad_dualsense::count_rumble_write(wrote.is_ok());
                    }
                    if out.light {
                        pad_dualsense::count_light_write(wrote.is_ok());
                    }
                    // A DualShock 4 takes the light bar only: the page keeps playing its rumble.
                    if dualsense {
                        pad_dualsense::set_output_ok(wrote.is_ok());
                    }
                    match wrote {
                        Ok(_) if write_failed => {
                            write_failed = false;
                            pad_dualsense::note("[pad-touchpad] output reports go through again");
                        }
                        Ok(_) => {}
                        // Once per run of failures: an effect can change many times a second.
                        Err(e) if !write_failed => {
                            write_failed = true;
                            let what = match (out.triggers, out.rumble) {
                                (true, true) => "the triggers and rumble",
                                (false, true) => "the rumble",
                                (true, false) => "the triggers",
                                (false, false) => "the light bar",
                            };
                            pad_dualsense::note(&format!(
                                "[pad-touchpad] could not set {what}: {e}"
                            ));
                        }
                        Err(_) => {}
                    }
                }
            }
            let n = match dev.read_timeout(&mut buf, 20) {
                Ok(0) => continue,
                Ok(n) => n,
                Err(_) => {
                    end = ReadEnd::Lost;
                    break;
                }
            };
            if is_short_report(product, &buf[..n]) {
                short_reports = short_reports.saturating_add(1);
                // Ask for the full report once (#1267 swipe report: a DualShock 4 on a Mac's
                // Bluetooth sent only the short one, so no swipe ever reached the game). Tested on
                // a Mac with a DualShock 4: swipes work and the buttons and sticks still do.
                if short_reports == 1 && !asked_full {
                    asked_full = true;
                    if let Some(id) = full_report_feature(product) {
                        let mut f = [0u8; 64];
                        f[0] = id;
                        let got = dev.get_feature_report(&mut f);
                        pad_dualsense::note(&format!(
                            "[pad-touchpad] the {} sends Bluetooth's short report: asked for the full one ({})",
                            pad_model(product),
                            match got {
                                Ok(_) => "ok".to_string(),
                                Err(e) => e.to_string(),
                            }
                        ));
                    }
                }
                if short_reports == SHORT_REPORTS {
                    limited = true;
                    pad_dualsense::note(&format!(
                        "[pad-touchpad] the {} still sends Bluetooth's short report: no finger \
                         positions, so no swipes until it is on a cable",
                        pad_model(product)
                    ));
                    let _ = app.emit("pad-touchpad-limited", true);
                }
            } else if short_reports > 0 && parse_touch_report(product, &buf[..n]).is_some() {
                short_reports = 0;
                if std::mem::take(&mut limited) {
                    let _ = app.emit("pad-touchpad-limited", false);
                }
            }
            let Some(r) = parse_touch_report(product, &buf[..n]) else {
                continue;
            };
            if let Some(t) = output_transport(dualsense, &buf[..n]) {
                if transport != Some(t) {
                    // Once per pad (and per change): how output reports reach it.
                    pad_dualsense::note(&format!(
                        "[pad-touchpad] {} over {}: {} written to it",
                        pad_model(product),
                        if t == Transport::Bluetooth {
                            "Bluetooth"
                        } else {
                            "USB"
                        },
                        if dualsense {
                            "triggers, rumble, light bar and player lights are"
                        } else {
                            "the light bar is"
                        }
                    ));
                    if dualsense && !write_failed {
                        pad_dualsense::set_output_ok(true);
                    }
                }
                transport = Some(t);
            }
            if let Some(m) = dualsense
                .then(|| parse_dualsense_motion(&buf[..n]))
                .flatten()
            {
                let cal = *cal.get_or_insert_with(|| calibration(dev));
                let t = clock.us(m.ticks);
                if motion_at.is_none_or(|at| at.elapsed() >= MOTION_EVERY) {
                    let (gyro, accel) = cal.apply(&m);
                    let _ = app.emit("pad-motion", Some(MotionEvent { gyro, accel, t }));
                    motion_at = Some(Instant::now());
                }
            }
            let ev = follower.next(&r);
            if ev == sent {
                continue;
            }
            let moved_only = ev.click == sent.click
                && ev.ps == sent.ps
                && ev.touch.is_some()
                && sent.touch.is_some();
            if moved_only && sent_at.elapsed() < MOVE_EVERY {
                continue;
            }
            let _ = app.emit("pad-touchpad", ev);
            sent = ev;
            sent_at = Instant::now();
        }
        if sent != TouchEvent::default() {
            let _ = app.emit("pad-touchpad", TouchEvent::default());
        }
        if limited {
            let _ = app.emit("pad-touchpad-limited", false);
        }
        if motion_at.is_some() {
            let _ = app.emit("pad-motion", None::<MotionEvent>);
        }
        pad_dualsense::set_output_ok(false);
        if end == ReadEnd::Stopped {
            let reset = if dualsense {
                transport.and_then(pad_dualsense::take_reset)
            } else {
                transport.and_then(pad_dualsense::take_ds4_reset)
            };
            if let Some(report) = reset {
                let _ = dev.write(&report);
            }
        }
        end
    }
}

/// What a look for a DualSense found.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Found {
    pub connected: bool,
    pub usb: bool,
    /// This computer doesn't let the app open it.
    pub blocked: bool,
}

/// Is a DualSense attached, and how? Desktop only.
pub fn find_dualsense() -> Found {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        reader::find()
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Found::default()
    }
}

/// The app is quitting: let the triggers go (desktop).
pub fn pad_touchpad_stop_on_exit() {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    reader::stop_on_exit();
}

/// Read the DualSense touchpad (on) or stop (off). True where the app has a reader (desktop).
#[tauri::command]
pub fn pad_touchpad_set(app: tauri::AppHandle, on: bool) -> bool {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        reader::set(app, on);
        true
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, on);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pad_on_bluetooth_is_asked_for_its_full_report_except_on_windows() {
        let ds4 = DS4_PIDS[0];
        let ds = DUALSENSE_PIDS[0];
        if cfg!(windows) {
            assert_eq!(full_report_feature(ds4), None);
            assert_eq!(full_report_feature(ds), None);
        } else {
            assert_eq!(full_report_feature(ds4), Some(0x02));
            assert_eq!(full_report_feature(ds), Some(0x05));
        }
        assert_eq!(full_report_feature(0x1234), None);
    }

    #[test]
    fn a_short_bluetooth_report_is_told_from_a_full_one() {
        let b = |id: u8, len: usize| {
            let mut v = vec![0u8; len];
            v[0] = id;
            v
        };
        for (pid, full_bt) in [
            (0x09cc, 0x11),
            (0x05c4, 0x11),
            (0x0ce6, 0x31),
            (0x0df2, 0x31),
        ] {
            assert!(is_short_report(pid, &b(0x01, 10)), "{pid:x}");
            assert!(
                is_short_report(pid, &b(0x01, 78)),
                "{pid:x} padded by Windows"
            );
            assert!(!is_short_report(pid, &b(0x01, 64)), "{pid:x} USB");
            assert!(!is_short_report(pid, &b(full_bt, 78)), "{pid:x} full");
            assert!(!is_short_report(pid, &[]), "{pid:x} nothing");
        }
    }

    #[test]
    fn output_reports_go_to_a_dualshock4_only_on_usb_or_in_its_full_bluetooth_report() {
        use crate::commands::pad_dualsense::Transport;
        assert_eq!(output_transport(false, &[0x01; 64]), Some(Transport::Usb));
        assert_eq!(
            output_transport(false, &[0x11; 78]),
            Some(Transport::Bluetooth)
        );
        // Bluetooth's short report, plain or padded by Windows: nothing is written.
        assert_eq!(output_transport(false, &[0x01; 10]), None);
        assert_eq!(output_transport(false, &[0x01; 78]), None);
        assert_eq!(output_transport(false, &[]), None);
        // A DualSense as before.
        assert_eq!(
            output_transport(true, &[0x31; 78]),
            Some(Transport::Bluetooth)
        );
        assert_eq!(output_transport(true, &[0x01; 64]), Some(Transport::Usb));
    }

    /// A finger's four bytes: up flag + id, then 12-bit x and y.
    fn finger(down: bool, id: u8, x: u16, y: u16) -> [u8; 4] {
        [
            (if down { 0 } else { 0x80 }) | (id & 0x7f),
            x as u8,
            ((x >> 8) as u8 & 0x0f) | ((y as u8 & 0x0f) << 4),
            (y >> 4) as u8,
        ]
    }

    /// A report with the state at `off`: `state` is the 40+ state bytes after the header.
    fn report(id: u8, len: usize, off: usize, click: bool, f1: [u8; 4], f2: [u8; 4]) -> Vec<u8> {
        let mut b = vec![0u8; len];
        b[0] = id;
        if click {
            b[off + 9] |= 0x02;
        }
        b[off + 9] |= 0x01; // PS held too: only bit 1 is the click
        b[off + 32..off + 36].copy_from_slice(&f1);
        b[off + 36..off + 40].copy_from_slice(&f2);
        b
    }

    fn usb(click: bool, f1: [u8; 4], f2: [u8; 4]) -> Vec<u8> {
        report(0x01, 64, 1, click, f1, f2)
    }

    fn bt(click: bool, f1: [u8; 4], f2: [u8; 4]) -> Vec<u8> {
        report(0x31, 78, 2, click, f1, f2)
    }

    const UP: [u8; 4] = [0x80, 0, 0, 0];

    #[test]
    fn usb_report_with_two_fingers() {
        let r = parse_dualsense_report(&usb(
            false,
            finger(true, 5, 1919, 1079),
            finger(true, 6, 0, 1),
        ))
        .unwrap();
        assert_eq!(
            r.fingers,
            [
                Some(Finger {
                    id: 5,
                    x: 1919,
                    y: 1079
                }),
                Some(Finger { id: 6, x: 0, y: 1 })
            ]
        );
        assert!(!r.click);
    }

    #[test]
    fn bluetooth_report_with_one_finger_and_the_click() {
        let r = parse_dualsense_report(&bt(true, finger(true, 9, 960, 540), UP)).unwrap();
        assert_eq!(
            r.fingers,
            [
                Some(Finger {
                    id: 9,
                    x: 960,
                    y: 540
                }),
                None
            ]
        );
        assert!(r.click);
    }

    #[test]
    fn a_lifted_finger_keeps_its_last_position_but_is_up() {
        let r = parse_dualsense_report(&usb(false, finger(false, 5, 700, 300), UP)).unwrap();
        assert_eq!(r.fingers, [None, None]);
    }

    #[test]
    fn known_bytes_decode() {
        // x = 0x345, y = 0x2a1: bytes 0x45, (0x1 << 4) | 0x3, 0x2a.
        let mut b = vec![0u8; 64];
        b[0] = 0x01;
        b[33..37].copy_from_slice(&[0x03, 0x45, 0x13, 0x2a]);
        b[37] = 0x80;
        let r = parse_dualsense_report(&b).unwrap();
        assert_eq!(
            r.fingers[0],
            Some(Finger {
                id: 3,
                x: 0x345,
                y: 0x2a1
            })
        );
    }

    #[test]
    fn other_reports_are_not_touchpads() {
        // The short Bluetooth report (no touchpad), a truncated report, other ids, nothing.
        assert_eq!(parse_dualsense_report(&[0x01; 10]), None);
        assert_eq!(parse_dualsense_report(&[0x31; 40]), None);
        // Windows pads Bluetooth's short report to 78 bytes: still no touchpad, no motion.
        let mut padded = vec![0u8; 78];
        padded[0] = 0x01;
        assert_eq!(parse_dualsense_report(&padded), None);
        assert!(parse_dualsense_motion(&padded).is_none());
        assert_eq!(parse_dualsense_report(&[0x02; 64]), None);
        assert_eq!(parse_dualsense_report(&[]), None);
    }

    fn ev(f: &mut Follower, b: Vec<u8>) -> TouchEvent {
        f.next(&parse_dualsense_report(&b).unwrap())
    }

    #[test]
    fn the_first_finger_is_followed_until_it_lifts() {
        let mut f = Follower::default();
        assert_eq!(
            ev(&mut f, usb(false, finger(true, 1, 100, 200), UP)).touch,
            Some([100, 200])
        );
        // A second finger lands in slot 0's place; the first moved to slot 1.
        let two = usb(false, finger(true, 2, 1500, 900), finger(true, 1, 110, 210));
        assert_eq!(ev(&mut f, two).touch, Some([110, 210]));
        // The first lifts: the page hears the lift before the other finger is taken up.
        let one = usb(
            false,
            finger(true, 2, 1500, 900),
            finger(false, 1, 110, 210),
        );
        assert_eq!(ev(&mut f, one.clone()).touch, None);
        assert_eq!(ev(&mut f, one.clone()).touch, None);
        assert_eq!(ev(&mut f, one).touch, Some([1500, 900]));
        // All up.
        // (The made-up reports hold PS.)
        assert_eq!(
            ev(&mut f, usb(false, UP, UP)),
            TouchEvent {
                ps: true,
                ..Default::default()
            }
        );
    }

    /// macOS can stop passing the PS button on to the web view: it comes from here.
    #[test]
    fn the_ps_button_is_reported_on_every_controller_and_let_go() {
        let cases = [
            (0x0df2, usb(false, UP, UP), 10),
            (0x0ce6, bt(false, UP, UP), 11),
            (0x09cc, ds4(0x01, 64, 1, false, UP, UP), 7),
            (0x05c4, ds4(0x11, 78, 3, false, UP, UP), 9),
        ];
        for (pid, mut b, at) in cases {
            for held in [false, true, false] {
                b[at] = u8::from(held);
                let mut f = Follower::default();
                let e = f.next(&parse_touch_report(pid, &b).unwrap());
                assert_eq!((e.ps, e.click), (held, false), "{pid:#x}");
            }
        }
    }

    #[test]
    fn the_click_is_reported_with_or_without_a_finger() {
        let mut f = Follower::default();
        let e = ev(&mut f, bt(true, finger(true, 4, 10, 20), UP));
        assert_eq!(
            e,
            TouchEvent {
                touch: Some([10, 20]),
                click: true,
                ps: true
            }
        );
        assert!(ev(&mut f, bt(true, UP, UP)).click);
        assert!(!ev(&mut f, bt(false, UP, UP)).click);
    }

    /// A USB report with motion: gyro, accel and the sensor clock at state bytes 15-30.
    fn motion_report(gyro: [i16; 3], accel: [i16; 3], ticks: u32) -> Vec<u8> {
        let mut b = usb(false, UP, UP);
        for i in 0..3 {
            b[1 + 15 + i * 2..1 + 17 + i * 2].copy_from_slice(&gyro[i].to_le_bytes());
            b[1 + 21 + i * 2..1 + 23 + i * 2].copy_from_slice(&accel[i].to_le_bytes());
        }
        b[1 + 27..1 + 31].copy_from_slice(&ticks.to_le_bytes());
        b
    }

    #[test]
    fn motion_is_read_from_usb_and_bluetooth_reports() {
        let b = motion_report([1, -2, 300], [0, 8192, -8192], 0xdead_beef);
        let m = parse_dualsense_motion(&b).unwrap();
        assert_eq!(m.gyro, [1, -2, 300]);
        assert_eq!(m.accel, [0, 8192, -8192]);
        assert_eq!(m.ticks, 0xdead_beef);
        // Bluetooth: the same state one byte later.
        let mut bt = vec![0u8; 78];
        bt[0] = 0x31;
        bt[2..65].copy_from_slice(&b[1..64]);
        assert_eq!(parse_dualsense_motion(&bt), Some(m));
        assert_eq!(parse_dualsense_motion(&[0x01; 10]), None);
    }

    #[test]
    fn uncalibrated_scaling_is_sdls() {
        // SDL without calibration: gyro raw × 64 / 1024 °/s, accel raw / 8192 g.
        let c = Calibration::default();
        let m = parse_dualsense_motion(&motion_report([16, 0, -160], [0, 8192, -4096], 0)).unwrap();
        let (g, a) = c.apply(&m);
        // 16 raw = 1 °/s = 17.45 mrad/s.
        assert_eq!(g, [17, 0, -175]);
        assert_eq!(a, [0, 1000, -500]);
    }

    /// A calibration report as a DualSense sends it (feature 0x05): biases, ±ranges, speeds.
    fn calibration_report() -> Vec<u8> {
        let mut d = vec![0u8; 41];
        d[0] = 0x05;
        let mut put = |at: usize, v: i16| d[at..at + 2].copy_from_slice(&v.to_le_bytes());
        put(1, 2); // pitch bias
        put(3, -3); // yaw bias
        put(5, 0); // roll bias
        for (plus, minus) in [(7, 9), (11, 13), (15, 17)] {
            put(plus, 8640);
            put(minus, -8640);
        }
        put(19, 540); // speed +
        put(21, 540); // speed -
        for (plus, minus) in [(23, 25), (27, 29), (31, 33)] {
            put(plus, 8200);
            put(minus, -8184);
        }
        d
    }

    #[test]
    fn calibration_is_read_and_applied_like_sdl() {
        let c = Calibration::parse(&calibration_report()).expect("plausible");
        // Gyro sensitivity (540 + 540) × 1024 / 17280 = 64: the bias comes off, then as before.
        let m = parse_dualsense_motion(&motion_report([18, -3, 0], [8, 8200, -8184], 0)).unwrap();
        let (g, a) = c.apply(&m);
        assert_eq!(g, [17, 0, 0]);
        // Accel: range 16384 = 2 g, bias 8200 - 8192 = 8.
        assert_eq!(a, [0, 1000, -1000]);
        // A bad calibration (zero range) is ignored.
        let mut bad = calibration_report();
        bad[7..9].copy_from_slice(&0i16.to_le_bytes());
        bad[9..11].copy_from_slice(&0i16.to_le_bytes());
        assert_eq!(Calibration::parse(&bad), None);
        assert_eq!(Calibration::parse(&[0x05; 10]), None);
    }

    #[test]
    fn the_sensor_clock_counts_across_its_wrap() {
        let mut c = SensorClock::default();
        assert_eq!(c.us(u32::MAX - 2), 0);
        // 6 ticks later, across the wrap: 2 µs.
        assert_eq!(c.us(3), 2);
        assert_eq!(c.us(3 + 3000), 1002);
    }

    /// A DualShock 4 report with the state at `off` (USB 1, Bluetooth 0x11 3).
    fn ds4(id: u8, len: usize, off: usize, click: bool, f1: [u8; 4], f2: [u8; 4]) -> Vec<u8> {
        let mut b = vec![0u8; len];
        b[0] = id;
        b[off + 6] = 0x01 | if click { 0x02 } else { 0 }; // PS held too
        b[off + 34..off + 38].copy_from_slice(&f1);
        b[off + 38..off + 42].copy_from_slice(&f2);
        b
    }

    #[test]
    fn a_dualshock4_usb_report_gives_the_click_and_fingers_in_dualsense_space() {
        let b = ds4(
            0x01,
            64,
            1,
            true,
            finger(true, 4, 1919, 941),
            finger(true, 5, 0, 0),
        );
        let r = parse_touch_report(0x09cc, &b).unwrap();
        assert!(r.click);
        assert_eq!(
            r.fingers[0],
            Some(Finger {
                id: 4,
                x: 1919,
                y: 1079
            })
        );
        assert_eq!(r.fingers[1], Some(Finger { id: 5, x: 0, y: 0 }));
        // Halfway down is halfway down.
        let b = ds4(0x01, 64, 1, false, finger(true, 1, 960, 470), UP);
        let r = parse_touch_report(0x05c4, &b).unwrap();
        assert!(!r.click);
        assert_eq!(
            r.fingers,
            [
                Some(Finger {
                    id: 1,
                    x: 960,
                    y: 539
                }),
                None
            ]
        );
    }

    #[test]
    fn a_dualshock4_bluetooth_report_reads_three_bytes_in() {
        let b = ds4(0x11, 78, 3, true, finger(true, 2, 100, 200), UP);
        let r = parse_touch_report(0x09cc, &b).unwrap();
        assert!(r.click);
        assert_eq!(r.fingers[0].map(|f| (f.id, f.x)), Some((2, 100)));
        // Not read as a DualSense's: report 0x11 is no DualSense report.
        assert_eq!(parse_dualsense_report(&b), None);
    }

    #[test]
    fn a_dualshock4_short_report_gives_the_click_and_no_phantom_finger() {
        // Bluetooth's start-up report: 10 bytes, or padded by Windows to the pad's longest.
        for len in [10, 78, 128] {
            let mut b = vec![0u8; len];
            b[0] = 0x01;
            b[7] = 0x02;
            let r = parse_touch_report(0x05c4, &b).unwrap();
            assert!(r.click, "{len}");
            assert_eq!(r.fingers, [None, None], "{len}");
            b[7] = 0x01; // PS only
            assert!(!parse_touch_report(0x05c4, &b).unwrap().click, "{len}");
        }
        assert_eq!(parse_touch_report(0x05c4, &[0x01, 0, 0]), None);
    }

    #[test]
    fn the_dualshock4_adapter_with_no_pad_reports_nothing() {
        let mut b = ds4(0x01, 64, 1, true, finger(true, 0, 10, 10), UP);
        b[31] |= 0x04;
        assert_eq!(
            parse_touch_report(DS4_ADAPTER_PID, &b),
            Some(TouchReport::default())
        );
        b[31] &= !0x04;
        assert!(parse_touch_report(DS4_ADAPTER_PID, &b).unwrap().click);
    }

    #[test]
    fn both_controllers_have_their_touchpad_read() {
        for pid in [0x0ce6, 0x0df2, 0x05c4, 0x09cc, 0x0ba0] {
            assert!(is_touchpad_pad(pid));
        }
        assert!(!is_touchpad_pad(0x0268)); // DualShock 3: no touchpad
                                           // A DualSense report still reads as one.
        let r = parse_touch_report(0x0ce6, &usb(true, UP, UP)).unwrap();
        assert!(r.click);
    }
}
