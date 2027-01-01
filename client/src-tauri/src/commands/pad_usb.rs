//! A DualSense on a USB cable in the Android app, for Remote Play (#1435): its adaptive
//! triggers, light bar and rumble, its touchpad and motion, as the desktop app has them.
//!
//! Android gives an app a controller's buttons and sticks, but no way to write a trigger effect.
//! It does let an app use a USB device after the person allows it. Kotlin (`PadUsb.kt`, step 23
//! of scripts/release/android-postinit-patch.sh) finds the controller, asks with Android's own
//! dialog, opens it and hands over the file descriptor; from there everything is here, on the
//! kernel's usbfs calls (`pad_usbfs.rs`).
//!
//! **What taking it means.** usbfs refuses both the controller's endpoints and SET_REPORT with
//! EBUSY while another driver has the HID interface (drivers/usb/core/devio.c: `do_proc_bulk` and
//! `check_ctrlrecip` go through `checkintf`, which claims, and `usb_driver_claim_interface`
//! answers EBUSY when `dev->driver` is set). So there is no writing beside the system's driver:
//! it is detached, and Android has no buttons from this controller while the app holds it. This
//! reader then reads every input report and gives the page the whole controller.
//!
//! **Giving it back** is the part that matters most. [`Held`] is the only owner. Every way out
//! goes through [`Held::undo`], once: the triggers let go and the light given back, the interface
//! released, and the system's driver asked to take it again (USBDEVFS_CONNECT). It runs when the
//! stream ends, the switch goes off, the app leaves the foreground or is destroyed, the
//! controller goes silent or keeps failing, and, through `Drop`, when the thread panics. A pulled
//! cable leaves nothing to give back.
//!
//! **When the whole process dies** none of that runs. The kernel closes the descriptor, and
//! `usbdev_release` releases the interface (`releaseintf` → `usb_driver_release_interface`), but
//! nothing there calls `device_attach`: the interface is left with no driver, and the controller
//! gives Android no input until it is plugged in again, or until something asks for the driver.
//! The app asks when it is next opened ([`heal`]): Android remembers the permission for as long as
//! the controller stays plugged in.
//!
//! The controller is held only while a stream plays and the app is in front. It is never taken
//! from another app (`USBDEVFS_DISCONNECT_CLAIM_EXCEPT_DRIVER` "usbfs").

// Only the Android app runs this; elsewhere it is built for its tests.
#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use std::io;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::commands::pad_dualsense::{self, PadStats, Transport};
use crate::commands::pad_haptics::fine::FineReport;
use crate::commands::pad_native::{dualsense_standard, NativePadEvent, Standard};
use crate::commands::pad_report::model_of;
use crate::commands::pad_touchpad::{
    parse_dualsense_motion, parse_dualsense_report, Calibration, Follower, MotionEvent,
    SensorClock, TouchEvent,
};

/// The PlayStation Portal's built-in controller, on a USB bus inside it. People with a Portal read
/// a DualSense's own number (0x0ce6) from it on firmware 7.3.0 and Android 15 (#1435), and `PadUsb`
/// takes that too; this one is kept for a Portal that names itself so. Not tried by us, so it has
/// a switch of its own.
pub const PORTAL_PID: u16 = 0x0e45;

/// The controller's place in the page's list (the app's forwarded controllers count from 0).
const SLOT: u32 = 9;

/// How long one read waits: the console's effects are written between two reads.
const READ_WAIT: Duration = Duration::from_millis(20);
/// State changes closer together than this are coalesced (the newest wins; the pad reports every
/// 4 ms anyway).
const PAD_EVERY: Duration = Duration::from_millis(3);
const MOVE_EVERY: Duration = Duration::from_millis(8);
const MOTION_EVERY: Duration = Duration::from_millis(8);
/// A DualSense on a cable reports 250 times a second, moved or not. This many reads in a row
/// without a report this app knows (3 s of silence) mean that holding it does not work here: it
/// goes back to the system.
const MOST_EMPTY_READS: u32 = 150;
/// This many failed reads in a row, with the controller still there: the same.
const MOST_READ_ERRORS: u32 = 25;

/// What is asked of the USB side; a fake one in the tests.
pub trait Port {
    /// The driver that has the interface now; None: no driver has it.
    fn driver(&self) -> io::Result<Option<String>>;
    /// Take the interface from the system's driver, never from another app (EBUSY then).
    fn take(&self) -> io::Result<()>;
    fn release(&self) -> io::Result<()>;
    /// Ask the system for a driver for the interface; true: it has one again.
    fn connect(&self) -> io::Result<bool>;
    /// One input report; 0: none came in time.
    fn read(&self, buf: &mut [u8], wait: Duration) -> io::Result<usize>;
    fn write(&self, report: &[u8]) -> io::Result<()>;
    /// A feature report, `buf[0]` its id.
    fn feature(&self, buf: &mut [u8]) -> io::Result<usize>;
    /// The endpoint said "stalled": clear it.
    fn clear_halt(&self) -> io::Result<()>;
}

/// The last failure, for a bug report: which step, and the system's name for the error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Failure {
    pub step: &'static str,
    pub error: &'static str,
}

/// Where the app stands with the controller, for the page and a bug report. Counts and words
/// only: never a serial number, a device path or an address.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct UsbPadState {
    /// False: not the Android app.
    pub supported: bool,
    /// "off", "looking", "asking", "refused", "cannot_open", "busy", "held", "paused" (the app is
    /// not in front), "silent" or "failed".
    pub state: &'static str,
    pub model: Option<&'static str>,
    /// Android lists a PlayStation Portal's own controller among the USB devices.
    pub portal_here: bool,
    /// Times Android's dialog was shown, and its answers.
    pub asked: u32,
    pub allowed: u32,
    pub refused: u32,
    /// Times the controller was taken from the system, given back, and unplugged while held.
    /// `taken` = `given_back` + `unplugged` (+ 1 while held) unless something went wrong.
    pub taken: u32,
    pub given_back: u32,
    pub unplugged: u32,
    /// Whether the system's driver had it again after the last time; null before the first.
    pub system_has_it_again: Option<bool>,
    /// Why it was given back last.
    pub last_reason: Option<&'static str>,
    /// Times a controller left without a driver (the app had ended by itself) was given back at
    /// the app's next start.
    pub healed: u32,
    pub reports_read: u32,
    pub reports_unknown: u32,
    pub reports_written: u32,
    pub read_errors: u32,
    pub write_errors: u32,
    pub last_error: Option<Failure>,
    /// The effects for the stream now playing or the last one (pad_dualsense.rs).
    pub effects: PadStats,
    /// The fine vibration of a Portal's own controller (pad_haptics_fine.rs).
    pub fine: FineReport,
}

/// The state, shared by the reader, the commands and the app's activity.
#[derive(Default)]
pub struct Book(Mutex<Option<UsbPadState>>);

impl Book {
    pub const fn new() -> Self {
        Book(Mutex::new(None))
    }

    fn with<R>(&self, f: impl FnOnce(&mut UsbPadState) -> R) -> R {
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        f(s.get_or_insert_with(|| UsbPadState {
            supported: cfg!(target_os = "android"),
            state: "off",
            ..UsbPadState::default()
        }))
    }

    pub fn read(&self) -> UsbPadState {
        self.with(|s| s.clone())
    }

    /// Move to `state`: one line in the log per change. True when it changed.
    fn go(&self, state: &'static str) -> bool {
        let changed = self.with(|s| std::mem::replace(&mut s.state, state) != state);
        if changed {
            note(&format!("state: {state}"));
        }
        changed
    }

    fn failed(&self, step: &'static str, e: &io::Error) {
        let error = error_name(e);
        self.with(|s| s.last_error = Some(Failure { step, error }));
    }
}

fn note(text: &str) {
    pad_dualsense::note(&format!("[pad-usb] {text}"));
}

/// The system's own name for an error, which says more in a report than its text.
pub fn error_name(e: &io::Error) -> &'static str {
    #[cfg(unix)]
    if let Some(n) = e.raw_os_error() {
        return match n {
            libc::EPERM => "EPERM",
            libc::ENOENT => "ENOENT",
            libc::EINTR => "EINTR",
            libc::EIO => "EIO",
            libc::EBADF => "EBADF",
            libc::ENOMEM => "ENOMEM",
            libc::EACCES => "EACCES",
            libc::EBUSY => "EBUSY",
            libc::ENODEV => "ENODEV",
            libc::EINVAL => "EINVAL",
            libc::EMFILE => "EMFILE",
            libc::ENOTTY => "ENOTTY",
            libc::EPIPE => "EPIPE",
            libc::EPROTO => "EPROTO",
            libc::EOVERFLOW => "EOVERFLOW",
            libc::EILSEQ => "EILSEQ",
            libc::ESHUTDOWN => "ESHUTDOWN",
            libc::ETIMEDOUT => "ETIMEDOUT",
            libc::EHOSTUNREACH => "EHOSTUNREACH",
            libc::ECONNRESET => "ECONNRESET",
            _ => "other",
        };
    }
    let _ = e;
    "other"
}

/// The controller is not there any more (a pulled cable).
fn is_gone(e: &io::Error) -> bool {
    matches!(error_name(e), "ENODEV" | "ESHUTDOWN" | "EHOSTUNREACH")
}

/// What to do with the console's effects as the controller goes back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Leave {
    /// For good: forgotten.
    Forget,
    /// The app is only out of the foreground: written again when it has the controller back.
    Keep,
}

/// Why the controller could not be taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Another app has it.
    Busy,
    /// It was unplugged meanwhile.
    Gone,
    Failed,
}

/// The controller, taken from the system. There is one way to get one ([`Held::take`]) and it is
/// given back exactly once, whatever happens: by [`Held::give_back`], or when it is dropped.
pub struct Held<'a, P: Port> {
    port: P,
    book: &'a Book,
    ours: bool,
}

impl<'a, P: Port> Held<'a, P> {
    pub fn take(port: P, book: &'a Book) -> Result<Self, Refusal> {
        if let Err(e) = port.take() {
            book.failed("take", &e);
            if is_gone(&e) {
                return Err(Refusal::Gone);
            }
            // The kernel detaches the system's driver before it claims: a claim that failed after
            // that leaves the controller with neither.
            if matches!(port.driver(), Ok(None)) {
                let back = has_driver_again(&port, book);
                note(&format!(
                    "could not take the controller ({}); the system has it: {back}",
                    error_name(&e)
                ));
            }
            return Err(if error_name(&e) == "EBUSY" {
                Refusal::Busy
            } else {
                Refusal::Failed
            });
        }
        book.with(|s| s.taken += 1);
        Ok(Held {
            port,
            book,
            ours: true,
        })
    }

    pub fn give_back(mut self, why: &'static str, leave: Leave) {
        self.undo(why, leave);
    }

    /// The cable was pulled: there is nothing to give back, and the effects are kept for when the
    /// controller is there again.
    pub fn unplugged(mut self) {
        self.ours = false;
        pad_dualsense::device_lost();
        self.book.with(|s| {
            s.unplugged += 1;
            s.last_reason = Some("unplugged");
        });
        note("the controller was unplugged");
    }

    fn undo(&mut self, why: &'static str, leave: Leave) {
        if !std::mem::take(&mut self.ours) {
            return;
        }
        pad_dualsense::set_output_ok(false);
        let last = match leave {
            Leave::Forget => pad_dualsense::take_reset(Transport::Usb),
            Leave::Keep => pad_dualsense::take_pause(Transport::Usb),
        };
        if let Some(report) = last {
            if let Err(e) = self.port.write(&report) {
                self.book.failed("let_go", &e);
            }
        }
        if let Err(e) = self.port.release() {
            self.book.failed("release", &e);
        }
        let back = has_driver_again(&self.port, self.book);
        self.book.with(|s| {
            s.given_back += 1;
            s.system_has_it_again = Some(back);
            s.last_reason = Some(why);
        });
        note(&format!(
            "gave the controller back ({why}); the system has it: {back}"
        ));
    }
}

impl<P: Port> Drop for Held<'_, P> {
    /// Only a panic gets here with the controller still ours.
    fn drop(&mut self) {
        self.undo("the reader stopped by itself", Leave::Forget);
    }
}

/// Ask the system for the controller's driver, and look whether it has one.
fn has_driver_again(port: &impl Port, book: &Book) -> bool {
    match port.connect() {
        Ok(true) => return true,
        Ok(false) => {}
        // Something else asked first.
        Err(e) if error_name(&e) == "EBUSY" => {}
        Err(e) => book.failed("connect", &e),
    }
    matches!(port.driver(), Ok(Some(_)))
}

/// A controller with no driver at all: the app had it and its process ended. Let its triggers go (a
/// game may have left them stiff) and give it back. One the system or another app has is left
/// alone. True when it was given back now.
pub fn heal(port: &impl Port, book: &Book) -> bool {
    if !matches!(port.driver(), Ok(None)) {
        return false;
    }
    if let Err(e) = port.take() {
        book.failed("heal", &e);
    } else {
        if let Err(e) = port.write(&pad_dualsense::all_off(Transport::Usb)) {
            book.failed("let_go", &e);
        }
        if let Err(e) = port.release() {
            book.failed("release", &e);
        }
    }
    let back = has_driver_again(port, book);
    if back {
        book.with(|s| s.healed += 1);
    }
    note(&format!(
        "found the controller without a driver; the system has it: {back}"
    ));
    back
}

/// What the page is told.
pub trait Page {
    fn pad(&mut self, pad: &NativePadEvent);
    fn touch(&mut self, touch: TouchEvent);
    fn motion(&mut self, motion: Option<MotionEvent>);
    /// The first report came: a DualSense is there for the effects.
    fn seen(&mut self);
    fn state(&mut self, state: &'static str);
}

/// Whether the reader may hold the controller now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Go {
    On,
    /// The app is not in front.
    Pause,
    /// The stream ended, or the switch went off.
    Stop,
}

/// What looking for the controller found.
pub enum Look<P> {
    None,
    /// Android's dialog is up.
    Asking,
    Refused,
    CannotOpen,
    Open(P, u16),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    Stopped,
    Paused,
    Unplugged,
    Silent,
    Failing,
}

/// The reader: looks for the controller, holds it while `go` says so, and gives it back. Returns
/// when told to stop, or when holding it turned out not to work (the controller plays on as
/// Android's own then, until the next stream).
pub fn run<P: Port>(
    book: &Book,
    page: &mut impl Page,
    mut look: impl FnMut() -> Look<P>,
    go: &dyn Fn() -> Go,
    nap: &dyn Fn(Duration),
) {
    let mut failures = 0;
    let end = loop {
        let (state, wait) = match go() {
            Go::Stop => break "off",
            Go::Pause => ("paused", 100),
            Go::On => match look() {
                Look::None => ("looking", 1000),
                Look::Asking => ("asking", 200),
                Look::Refused => ("refused", 1000),
                Look::CannotOpen => ("cannot_open", 2000),
                Look::Open(port, product) => match Held::take(port, book) {
                    Err(Refusal::Busy) => ("busy", 2000),
                    Err(Refusal::Gone) => ("looking", 1000),
                    Err(Refusal::Failed) => {
                        failures += 1;
                        if failures == 3 {
                            break "failed";
                        }
                        ("looking", 1000)
                    }
                    Ok(held) => {
                        let model = model_of(product);
                        book.with(|s| s.model = Some(model));
                        pad_dualsense::count_pad_open();
                        note(&format!("took the {model} from the system"));
                        move_to("held", book, page);
                        match play(&held, page, product, go) {
                            End::Stopped => {
                                held.give_back("the stream or the switch ended", Leave::Forget);
                                break "off";
                            }
                            End::Paused => {
                                held.give_back("the app left the foreground", Leave::Keep);
                                ("paused", 0)
                            }
                            End::Unplugged => {
                                held.unplugged();
                                ("looking", 500)
                            }
                            End::Silent => {
                                held.give_back("it sent no reports", Leave::Forget);
                                break "silent";
                            }
                            End::Failing => {
                                held.give_back("reading it kept failing", Leave::Forget);
                                break "failed";
                            }
                        }
                    }
                },
            },
        };
        move_to(state, book, page);
        nap(Duration::from_millis(wait));
    };
    // Stopped with no controller to let go of: the next stream starts without this one's effects.
    pad_dualsense::forget();
    move_to(end, book, page);
}

fn move_to(state: &'static str, book: &Book, page: &mut impl Page) {
    if book.go(state) {
        page.state(state);
    }
}

/// Read and write until something ends it. The page is left with no controller, no finger and no
/// motion before the controller goes back, so nothing is ever read twice.
fn play<P: Port>(
    held: &Held<'_, P>,
    page: &mut impl Page,
    product: u16,
    go: &dyn Fn() -> Go,
) -> End {
    let (port, book) = (&held.port, held.book);
    // The name a browser gives a DualSense, so its button mapping and its name in the app match.
    let id = format!(
        "{} Wireless Controller (Vendor: 054c Product: {product:04x})",
        if product == 0x0df2 {
            "DualSense Edge"
        } else {
            "DualSense"
        }
    );
    let mut buf = [0u8; 64];
    let mut empty = 0;
    let mut errors = 0;
    let mut write_failed = false;
    let mut ready = false;
    let mut pad_sent: Option<Standard> = None;
    let mut pad_at: Option<Instant> = None;
    let mut follower = Follower::default();
    let mut touch_sent = TouchEvent::default();
    let mut touch_at = Instant::now();
    let mut calibration = Calibration::default();
    let mut clock = SensorClock::default();
    let mut motion_at: Option<Instant> = None;
    let end = loop {
        match go() {
            Go::On => {}
            Go::Pause => break End::Paused,
            Go::Stop => break End::Stopped,
        }
        // The console's trigger effects, rumble and light bar, between two reads.
        if let Some(out) = ready
            .then(|| pad_dualsense::take_report(Transport::Usb))
            .flatten()
        {
            let wrote = port.write(&out.report);
            let ok = wrote.is_ok();
            if out.triggers {
                pad_dualsense::count_trigger_write(ok);
            }
            if out.rumble {
                pad_dualsense::count_rumble_write(ok);
            }
            if out.light {
                pad_dualsense::count_light_write(ok);
            }
            pad_dualsense::set_output_ok(ok);
            match wrote {
                Ok(()) => {
                    book.with(|s| s.reports_written = s.reports_written.saturating_add(1));
                    if std::mem::take(&mut write_failed) {
                        note("output reports go through again");
                    }
                }
                Err(e) => {
                    book.with(|s| s.write_errors = s.write_errors.saturating_add(1));
                    book.failed("write", &e);
                    if !std::mem::replace(&mut write_failed, true) {
                        note(&format!("could not write a report: {}", error_name(&e)));
                    }
                }
            }
        }
        let n = match port.read(&mut buf, READ_WAIT) {
            Ok(n) => {
                errors = 0;
                n
            }
            Err(e) => {
                book.with(|s| s.read_errors = s.read_errors.saturating_add(1));
                book.failed("read", &e);
                if is_gone(&e) {
                    break End::Unplugged;
                }
                errors += 1;
                if errors == MOST_READ_ERRORS {
                    note(&format!("reading kept failing: {}", error_name(&e)));
                    break End::Failing;
                }
                if error_name(&e) == "EPIPE" {
                    let _ = port.clear_halt();
                }
                0
            }
        };
        let report = &buf[..n];
        let (Some(state), Some(touch)) =
            (dualsense_standard(report), parse_dualsense_report(report))
        else {
            if n > 0 {
                book.with(|s| s.reports_unknown = s.reports_unknown.saturating_add(1));
            }
            empty += 1;
            if empty == MOST_EMPTY_READS {
                break End::Silent;
            }
            continue;
        };
        empty = 0;
        let now = Instant::now();
        book.with(|s| s.reports_read = s.reports_read.saturating_add(1));
        if !ready {
            ready = true;
            pad_dualsense::set_output_ok(true);
            let mut f = [0u8; 64];
            f[0] = 0x05;
            if let Ok(n) = port.feature(&mut f) {
                calibration = Calibration::parse(&f[..n.min(64)]).unwrap_or_default();
            }
            page.seen();
        }
        if pad_sent.as_ref() != Some(&state) && pad_at.is_none_or(|t| now - t >= PAD_EVERY) {
            page.pad(&NativePadEvent {
                slot: SLOT,
                id: id.clone(),
                connected: true,
                buttons: state.buttons.clone(),
                axes: state.axes.clone(),
            });
            pad_sent = Some(state);
            pad_at = Some(now);
        }
        if motion_at.is_none_or(|t| now - t >= MOTION_EVERY) {
            if let Some(m) = parse_dualsense_motion(report) {
                let t = clock.us(m.ticks);
                let (gyro, accel) = calibration.apply(&m);
                page.motion(Some(MotionEvent { gyro, accel, t }));
                motion_at = Some(now);
            }
        }
        let ev = follower.next(&touch);
        let moved_only = ev.click == touch_sent.click
            && ev.ps == touch_sent.ps
            && ev.touch.is_some()
            && touch_sent.touch.is_some();
        if ev != touch_sent && !(moved_only && now - touch_at < MOVE_EVERY) {
            page.touch(ev);
            touch_sent = ev;
            touch_at = now;
        }
    };
    pad_dualsense::set_output_ok(false);
    if touch_sent != TouchEvent::default() {
        page.touch(TouchEvent::default());
    }
    if motion_at.is_some() {
        page.motion(None);
    }
    if pad_sent.is_some() {
        page.pad(&gone(id));
    }
    end
}

fn gone(id: String) -> NativePadEvent {
    NativePadEvent {
        slot: SLOT,
        id,
        connected: false,
        buttons: Vec::new(),
        axes: Vec::new(),
    }
}

static BOOK: Book = Book::new();

#[cfg(target_os = "android")]
#[path = "pad_usb_android.rs"]
mod android;
#[cfg(target_os = "android")]
pub(crate) use android::{link, runs, sound};

/// Ask the person, through Android, to let the app use the controller, and wait for the answer:
/// "ready", "not_found", "refused", "waiting" or "failed". "unsupported" outside the Android app.
#[tauri::command]
pub async fn pad_usb_ask(dualsense: bool, portal: bool) -> &'static str {
    #[cfg(target_os = "android")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            android::ask(android::Which { dualsense, portal })
        })
        .await
        .unwrap_or("failed")
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (dualsense, portal);
        "unsupported"
    }
}

/// Hold the controller for the stream (on), or give it back (off). True in the Android app.
#[tauri::command]
pub fn pad_usb_set(app: tauri::AppHandle, on: bool, dualsense: bool, portal: bool) -> bool {
    #[cfg(target_os = "android")]
    {
        let which = android::Which { dualsense, portal };
        android::set(app, on && (dualsense || portal), which);
        true
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, on, dualsense, portal);
        false
    }
}

/// Where the app stands with the controller, for a bug report.
#[tauri::command]
pub fn pad_usb_state() -> UsbPadState {
    #[cfg(target_os = "android")]
    android::look_again();
    UsbPadState {
        effects: pad_dualsense::stats(),
        fine: crate::commands::pad_haptics::fine::report(),
        ..BOOK.read()
    }
}

#[cfg(all(test, unix))]
#[path = "pad_usb_tests.rs"]
mod tests;
