//! The Android side of pad_haptics.rs: the thread that looks after the Portal controller's fine
//! vibration while a stream has it on. It sleeps between looks and is woken when the controller or
//! the app comes or goes; with the switch off there is no thread.

use super::fine::{self, Facts, Kernel, Phase, Session, Sound};
use super::sles::Player;
use super::*;
use crate::commands::{pad_dualsense, pad_usb};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Condvar};
use std::thread::JoinHandle;
use std::time::Instant;

struct Running {
    stop: Arc<AtomicBool>,
    thread: JoinHandle<()>,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
/// A player exists.
static SOUNDING: AtomicBool = AtomicBool::new(false);
/// Something changed since the thread last looked.
static CHANGED: Mutex<bool> = Mutex::new(false);
static WAKE: Condvar = Condvar::new();

fn note(text: &str) {
    pad_dualsense::note(&format!("[pad-haptics] {text}"));
}

/// The controller or the app came or went: look again now.
pub fn wake() {
    *CHANGED.lock().unwrap_or_else(|e| e.into_inner()) = true;
    WAKE.notify_all();
}

pub fn sounding() -> bool {
    SOUNDING.load(Ordering::SeqCst)
}

fn facts() -> Facts {
    let cards = std::fs::read_to_string("/proc/asound/cards").ok();
    Facts {
        sound: Sound::parse(&pad_usb::sound().unwrap_or_default()),
        kernel: Kernel::of(cards.as_deref()),
    }
}

fn look() -> Facts {
    let f = facts();
    fine::saw(&f);
    f
}

/// A stream with a controller on USB starts. True: its haptics can be played finely.
pub fn look_at_start(on: bool) -> bool {
    fine::begin(on);
    if !on {
        return false;
    }
    match fine::may_play(&look()) {
        Ok(()) => true,
        Err(why) => {
            over(why);
            false
        }
    }
}

/// For the switch in Settings and a bug report. What a stream saw of the card stays.
pub fn look_again() {
    let f = facts();
    if fine::count(|r| {
        r.offered = f.sound.offered();
        r.card.is_none()
    }) {
        fine::saw(&f);
    }
}

fn over(why: &'static str) {
    note(&format!("plain vibration instead of fine: {why}"));
    fine::count(|r| {
        r.state = "plain";
        r.why = Some(why);
    });
}

pub fn set(on: bool) {
    let mut cur = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    if !on {
        // Kept, so that the next one waits for it.
        if let Some(r) = cur.as_ref() {
            r.stop.store(true, Ordering::SeqCst);
            wake();
        }
        return;
    }
    let before = cur.take().map(|r| {
        r.stop.store(true, Ordering::SeqCst);
        wake();
        r.thread
    });
    let stop = Arc::new(AtomicBool::new(false));
    let told = stop.clone();
    // Before the thread runs: what the page sends from now on is this stream's.
    let runs = pad_usb::runs();
    let spawned = std::thread::Builder::new()
        .name("pad-haptics".into())
        .spawn(move || {
            // Never two players.
            if let Some(t) = before {
                let _ = t.join();
            }
            if told.load(Ordering::SeqCst) {
                return;
            }
            STATE.store(OPENING, Ordering::Relaxed);
            let ended = crate::crash_hook::optional("fine vibration", || run(&told, runs));
            SOUNDING.store(false, Ordering::SeqCst);
            STATE.store(CLOSED, Ordering::Relaxed);
            *QUEUE.lock().unwrap_or_else(|e| e.into_inner()) = None;
            if ended.is_none() {
                over("it failed");
            }
        });
    match spawned {
        Ok(thread) => *cur = Some(Running { stop, thread }),
        Err(e) => note(&format!("could not start: {e}")),
    }
}

fn run(stop: &AtomicBool, runs: u32) {
    let mut session = Session::<Player>::new();
    let mut last = Phase::Waiting;
    fine::count(|r| r.state = "waiting");
    while !stop.load(Ordering::SeqCst) {
        let open = || {
            *QUEUE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Queue::new(FINE_LIMITS));
            SOUNDING.store(true, Ordering::SeqCst);
            // The system's own driver may have left the actuators to the motors.
            pad_dualsense::free_actuators();
            Player::open()
        };
        let phase = session.tick(Instant::now(), pad_usb::link(runs), look, open);
        if phase != Phase::Playing {
            SOUNDING.store(false, Ordering::SeqCst);
        }
        if phase != last {
            last = phase;
            match phase {
                Phase::Waiting => {
                    STATE.store(OPENING, Ordering::Relaxed);
                    fine::count(|r| r.state = "waiting");
                    note("fine vibration waits for the controller");
                }
                Phase::Playing => {
                    STATE.store(PLAYING, Ordering::Relaxed);
                    fine::count(|r| r.state = "playing");
                    note("fine vibration plays on the controller's sound card");
                }
                Phase::Over(why) => {
                    STATE.store(CLOSED, Ordering::Relaxed);
                    over(why);
                    return;
                }
            }
        }
        let changed = CHANGED.lock().unwrap_or_else(|e| e.into_inner());
        let (mut changed, _) = WAKE
            .wait_timeout_while(changed, fine::LOOK_EVERY, |c| !*c)
            .unwrap_or_else(|e| e.into_inner());
        *changed = false;
    }
    drop(session);
    fine::count(|r| r.state = "off");
}
