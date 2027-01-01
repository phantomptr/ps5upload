//! The Android side of pad_usb.rs: Kotlin's `PadUsb` (the device, the permission, the activity's
//! comings and goings), the reader's thread and its events to the page.

use super::*;
use crate::android_jni::{app_class, app_context, vm};
use crate::commands::pad_haptics::{self, fine::Link};
use crate::commands::pad_usbfs::UsbFs;
use jni::objects::{GlobalRef, JClass, JIntArray, JString, JValue};
use jni::sys::{jboolean, jint};
use jni::JNIEnv;
use std::os::fd::{FromRawFd, OwnedFd};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread::JoinHandle;
use tauri::{AppHandle, Emitter};

/// Which controllers may be taken.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Which {
    pub dualsense: bool,
    pub portal: bool,
}

struct Running {
    stop: Arc<AtomicBool>,
    thread: JoinHandle<()>,
    which: Which,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
/// The app is in front (its activity is resumed). False until the activity says so.
static FRONT: AtomicBool = AtomicBool::new(false);
/// A reader has the controller, or is giving it back.
static HOLDING: AtomicBool = AtomicBool::new(false);
/// Readers started so far.
static RUNS: AtomicU32 = AtomicU32::new(0);
/// The longest the app's activity waits for the controller to go back as it leaves.
const LEAVING: Duration = Duration::from_millis(500);

/// The answers of `PadUsb.open` (its first number).
const NONE: jint = 0;
const ASKING: jint = 1;
const REFUSED: jint = 2;
const ALLOWED: jint = 4;

static CLASS: OnceLock<GlobalRef> = OnceLock::new();

fn with_class<R>(
    f: impl for<'a> FnOnce(&mut JNIEnv<'a>, &JClass<'a>) -> jni::errors::Result<R>,
) -> Option<R> {
    let mut env = vm().ok()?.attach_current_thread().ok()?;
    let out = (|| {
        let global = match CLASS.get() {
            Some(g) => g,
            None => {
                let context = app_context(&mut env)?;
                let class = app_class(&mut env, &context, "com.phantomptr.ps5upload.PadUsb")?;
                let g = env.new_global_ref(class).map_err(|e| e.to_string())?;
                CLASS.get_or_init(|| g)
            }
        };
        let local = env
            .new_local_ref(global.as_obj())
            .map_err(|e| e.to_string())?;
        f(&mut env, &JClass::from(local)).map_err(|e| e.to_string())
    })();
    // Never hand the thread back with a pending exception.
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
    out.map_err(|e: String| note(&format!("asking Android failed: {e}")))
        .ok()
}

/// Ask Kotlin for the controller, with Android's dialog when it has to be; `open` opens it.
/// [answer, fd, product, interface, endpoint in, endpoint out].
fn call(which: Which, open: bool) -> Option<[jint; 6]> {
    with_class(|env, class| {
        let array = env
            .call_static_method(
                class,
                "open",
                "(ZZZ)[I",
                &[
                    JValue::Bool(which.dualsense as u8),
                    JValue::Bool(which.portal as u8),
                    JValue::Bool(open as u8),
                ],
            )?
            .l()?;
        let mut v = [0 as jint; 6];
        env.get_int_array_region(JIntArray::from(array), 0, &mut v)?;
        Ok(v)
    })
}

fn look(which: Which) -> Look<UsbFs> {
    match call(which, true) {
        Some([NONE, ..]) => Look::None,
        Some([ASKING, ..]) => Look::Asking,
        Some([REFUSED, ..]) => Look::Refused,
        Some([ALLOWED, fd, product, interface, ep_in, ep_out]) if fd >= 0 => {
            // SAFETY: Kotlin detached this descriptor for us; nothing else closes it.
            let fd = unsafe { OwnedFd::from_raw_fd(fd) };
            Look::Open(
                UsbFs::new(fd, interface as u32, ep_in as u8, ep_out as u8),
                product as u16,
            )
        }
        _ => Look::CannotOpen,
    }
}

struct App(AppHandle);

impl Page for App {
    fn pad(&mut self, pad: &NativePadEvent) {
        let _ = self.0.emit("pad-usb", pad);
    }
    fn touch(&mut self, touch: TouchEvent) {
        let _ = self.0.emit("pad-touchpad", touch);
    }
    fn motion(&mut self, motion: Option<MotionEvent>) {
        let _ = self.0.emit("pad-motion", motion);
    }
    fn seen(&mut self) {
        let _ = self.0.emit("pad-dualsense-seen", ());
    }
    fn state(&mut self, state: &'static str) {
        HOLDING.store(state == "held", Ordering::SeqCst);
        pad_haptics::wake();
        let _ = self.0.emit("pad-usb-state", state);
    }
}

pub fn set(app: AppHandle, on: bool, which: Which) {
    let mut cur = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    let same = cur.as_ref().is_some_and(|r| {
        r.which == which && !r.thread.is_finished() && !r.stop.load(Ordering::SeqCst)
    });
    if on && same {
        return;
    }
    if !on {
        // Kept, so that the next one waits for it.
        if let Some(r) = cur.as_ref() {
            r.stop.store(true, Ordering::SeqCst);
        }
        return;
    }
    let before = cur.take().map(|r| {
        r.stop.store(true, Ordering::SeqCst);
        r.thread
    });
    let stop = Arc::new(AtomicBool::new(false));
    let told = stop.clone();
    let spawned = std::thread::Builder::new()
        .name("pad-usb".into())
        .spawn(move || {
            // Never two owners: the last reader gives the controller back first.
            if let Some(t) = before {
                let _ = t.join();
            }
            // From here on the state is this reader's, not the last one's.
            BOOK.go("looking");
            RUNS.fetch_add(1, Ordering::SeqCst);
            read(app, which, &told);
        });
    match spawned {
        Ok(thread) => {
            *cur = Some(Running {
                stop,
                thread,
                which,
            });
        }
        Err(e) => note(&format!("could not start: {e}")),
    }
}

fn read(app: AppHandle, which: Which, stop: &AtomicBool) {
    pad_dualsense::stats_reset();
    let go = || {
        if stop.load(Ordering::SeqCst) {
            Go::Stop
        } else if FRONT.load(Ordering::SeqCst) {
            Go::On
        } else {
            Go::Pause
        }
    };
    let nap = |d: Duration| {
        let until = Instant::now() + d;
        while Instant::now() < until && go() != Go::Stop {
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let mut page = App(app);
    let done = crate::crash_hook::optional("the controller on USB", || {
        run(&BOOK, &mut page, || look(which), &go, &nap);
    });
    if done.is_none() {
        // It panicked, and `Held` gave the controller back; the page still has to know.
        pad_dualsense::forget();
        page.touch(TouchEvent::default());
        page.motion(None);
        page.pad(&gone(String::new()));
        move_to("failed", &BOOK, &mut page);
    }
}

/// Show Android's dialog when it is needed and wait for the answer.
pub fn ask(which: Which) -> &'static str {
    // Asked for by the person: a "no" from before does not count any more.
    with_class(|env, class| env.call_static_method(class, "askAgain", "()V", &[])?.v());
    let until = Instant::now() + Duration::from_secs(60);
    loop {
        match call(which, false) {
            Some([ALLOWED, ..]) => return "ready",
            Some([NONE, ..]) => return "not_found",
            Some([REFUSED, ..]) => return "refused",
            Some([ASKING, ..]) if Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Some([ASKING, ..]) => return "waiting",
            _ => return "failed",
        }
    }
}

pub fn runs() -> u32 {
    RUNS.load(Ordering::SeqCst)
}

/// How the app stands with the controller, for its fine vibration; `before`: [`runs`] as the stream
/// started.
pub fn link(before: u32) -> Link {
    Link {
        started: runs() != before,
        front: FRONT.load(Ordering::SeqCst),
        state: BOOK.with(|s| s.state),
    }
}

/// The sound outputs on USB (`PadUsb.sound`, read by pad_haptics_fine.rs).
pub fn sound() -> Option<String> {
    with_class(|env, class| {
        let text = env
            .call_static_method(class, "sound", "()Ljava/lang/String;", &[])?
            .l()?;
        Ok(env.get_string(&JString::from(text))?.into())
    })
}

/// What Kotlin knows now, for [`pad_usb_state`]: the answers so far, and a Portal's controller.
pub fn look_again() {
    pad_haptics::look_again();
    let about = with_class(|env, class| {
        let array = env.call_static_method(class, "about", "()[I", &[])?.l()?;
        let mut v = [0 as jint; 4];
        env.get_int_array_region(JIntArray::from(array), 0, &mut v)?;
        Ok(v)
    });
    if let Some([portal, asked, allowed, refused]) = about {
        BOOK.with(|s| {
            s.portal_here = portal != 0;
            s.asked = asked as u32;
            s.allowed = allowed as u32;
            s.refused = refused as u32;
        });
    }
}

fn wait_given_back() {
    pad_haptics::wake();
    let until = Instant::now() + LEAVING;
    while (HOLDING.load(Ordering::SeqCst) || pad_haptics::sounding()) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// `PadUsb.front`: the activity came to the front, or leaves it. Leaving waits a moment for the
/// controller to go back, because Android may freeze or end the process right after.
#[no_mangle]
pub extern "system" fn Java_com_phantomptr_ps5upload_PadUsb_front(
    _env: JNIEnv,
    _class: JClass,
    on: jboolean,
) {
    FRONT.store(on != 0, Ordering::SeqCst);
    if on == 0 {
        wait_given_back();
    } else {
        pad_haptics::wake();
    }
}

/// `PadUsb.gone`: the activity is destroyed.
#[no_mangle]
pub extern "system" fn Java_com_phantomptr_ps5upload_PadUsb_gone(_env: JNIEnv, _class: JClass) {
    FRONT.store(false, Ordering::SeqCst);
    if let Some(r) = &*RUNNING.lock().unwrap_or_else(|e| e.into_inner()) {
        r.stop.store(true, Ordering::SeqCst);
    }
    wait_given_back();
}

/// `PadUsb.heal`: a controller the app may use, opened at start. Takes over the descriptor.
#[no_mangle]
pub extern "system" fn Java_com_phantomptr_ps5upload_PadUsb_heal(
    _env: JNIEnv,
    _class: JClass,
    fd: jint,
    interface: jint,
) {
    if fd < 0 {
        return;
    }
    crate::crash_hook::optional("giving a controller back", || {
        // SAFETY: Kotlin detached this descriptor for us; nothing else closes it.
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        heal(&UsbFs::new(fd, interface as u32, 0, 0), &BOOK)
    });
}
