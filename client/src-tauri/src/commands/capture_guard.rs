//! A way out of the stream's mouse capture that does not depend on the page.
//!
//! The stream captures the mouse in the page (lib/pointerCapture.ts: the web view's pointer lock,
//! or on macOS/Linux the window's cursor grab), and the page reads the release keys (Ctrl+Alt,
//! Esc held). If the page stops getting the keys (its keyboard focus went somewhere else) or
//! stops running, the person has no way out short of ending the stream. A Windows report had
//! exactly that: the pointer held, no key reaching the picture, the mouse back only when the PS5
//! was turned off.
//!
//! So while the page holds a capture it tells this module ("armed", then a beat every 200 ms),
//! and a thread here watches from outside the page:
//!   - Windows: the keys themselves, read with `GetAsyncKeyState` (a read of the key state, no
//!     hook: nothing here sits in the system's input path, so nothing here can stall or swallow
//!     input). Ctrl+Alt pressed and let go alone, or Esc held 1.5 s, gives the mouse back.
//!     Another window in front gives it back too.
//!   - Everywhere: a page that stopped beating for a second has hung or gone; the mouse is given
//!     back here.
//!
//! Giving it back: the cursor's confinement lifted (`ClipCursor(NULL)` on Windows), the window's
//! grab off and the cursor shown, and the page told (`capture-guard-release`) so it leaves the
//! pointer lock and lets go of every key and button it holds on the PS5. Also on app exit and in
//! the panic hook. The state machine is [`Guard`]; the thread only feeds it.
//!
//! On Windows the pointer lock belongs to the web view, and only the page can leave it. A page
//! that does not say within [`ACK_TIMEOUT`] that it let go (it hung, or the event never reached
//! it) gets its window minimized: a web view whose window loses the front ends its pointer lock
//! itself, without the page.
//!
//! Esc: the web view ends its pointer lock on every Esc it sees, before the page. In the browser a
//! page can keep Esc with its own full screen and the keyboard lock; the app fills the screen with
//! its window, so a quick Esc meant for the game took the mouse away and the next one left full
//! screen (#1414). WebView2 asks its host about Esc first (`AcceleratorKeyPressed`, always raised
//! for Esc, before the web view's own handling, which a key marked handled never reaches). So while
//! the page says the picture fills the screen, Esc is taken there and handed to the page as
//! [`ESC_EVENT`]; the page sends it to the game, or leaves full screen when it is held. Only while
//! a capture is armed: a page that stopped beating gets no key kept from the web view.
//!
//! A key stuck down in the system's key state (a key-up the system never saw) must not take the
//! way out with it: a key already down when Ctrl+Alt starts does not spoil the chord, only one
//! pressed during it does; Shift or the Windows key spoil it unless they were already down for
//! [`STUCK_MOD`] when the chord started.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The event the page gets when the mouse was given back from here.
pub const RELEASE_EVENT: &str = "capture-guard-release";
/// The event the page gets for an Esc taken from the web view.
#[cfg_attr(not(windows), allow(dead_code))]
pub const ESC_EVENT: &str = "capture-guard-esc";
/// How often the keys and the front window are read.
const POLL: Duration = Duration::from_millis(20);
/// Esc held this long gives the mouse back.
pub const ESC_HOLD: Duration = Duration::from_millis(1500);
/// A page that has not beaten for this long is taken as hung or gone (it beats every 200 ms;
/// a busy page's timers can run late, so not much shorter).
pub const BEAT_TIMEOUT: Duration = Duration::from_millis(1000);
/// After a release here, beats for that capture are taken as late (already on their way) for
/// this long. Later ones are a new capture with the same number: a reloaded page counts from 1
/// again, and its first capture has to be watched too.
pub const LATE_BEAT: Duration = Duration::from_millis(2000);
/// After a release here, the page has this long to say it let go before the window is minimized
/// (Windows: the web view's own lock ends when its window leaves the front).
pub const ACK_TIMEOUT: Duration = Duration::from_millis(1500);
/// Shift or the Windows key down this long before Ctrl+Alt is taken as stuck, not part of a chord.
pub const STUCK_MOD: Duration = Duration::from_millis(2000);

/// Keys down at one moment, by virtual-key code (256 of them).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct KeySet([u64; 4]);

impl KeySet {
    /// Filled from the system's key state on Windows (and in tests).
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    pub fn insert(&mut self, vk: u8) {
        self.0[(vk / 64) as usize] |= 1u64 << (vk % 64);
    }
    #[cfg(test)]
    pub fn with(mut self, vk: u8) -> Self {
        self.insert(vk);
        self
    }
    /// A key down here that was not down in `before`.
    pub fn has_new(&self, before: &KeySet) -> bool {
        self.0
            .iter()
            .zip(before.0.iter())
            .any(|(now, was)| now & !was != 0)
    }
}

/// Why the mouse was given back from here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// Ctrl+Alt pressed and let go with no other key between.
    Chord,
    /// Esc held [`ESC_HOLD`].
    EscHeld,
    /// Another window came in front.
    Background,
    /// The page stopped beating.
    PageSilent,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::Chord => "ctrl_alt",
            Reason::EscHeld => "esc_held",
            Reason::Background => "window_in_back",
            Reason::PageSilent => "page_silent",
        }
    }
}

/// The keys as read at one moment.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Keys {
    pub ctrl: bool,
    pub alt: bool,
    /// Shift or the Windows key: a different chord.
    pub other_mod: bool,
    pub esc: bool,
    /// The other keys down (not mouse buttons, modifiers or Esc).
    pub others: KeySet,
}

#[derive(Debug)]
struct Armed {
    id: u64,
    esc_hold: bool,
    last_beat: Instant,
    /// Ctrl / Alt seen down together in the chord being pressed.
    peak_ctrl: bool,
    peak_alt: bool,
    /// Something other than Ctrl and Alt went down while they were held.
    tainted: bool,
    /// The other keys and Esc at the last read: only a key newly down spoils a chord.
    prev_others: KeySet,
    prev_esc: bool,
    /// Shift / the Windows key down without a break since then.
    mod_since: Option<Instant>,
    /// Shift / the Windows key were already down [`STUCK_MOD`] when this chord started.
    mod_stuck: bool,
    /// The modifiers held at the last read.
    held: bool,
    esc_since: Option<Instant>,
    /// Keys already down when armed (the click's own modifiers) do not start a chord.
    settled: bool,
}

/// The capture as this module sees it: armed by the page, ended by the page or by a release here.
#[derive(Debug, Default)]
pub struct Guard {
    armed: Option<Armed>,
    /// The last capture given back from here, and when: its late beats do not arm it again.
    released: Option<(u64, Instant)>,
    /// A release here the page has not confirmed yet (it says so by ending that capture).
    awaiting: Option<(u64, Instant)>,
}

impl Guard {
    /// The page holds capture `id` (also its beat). True when this armed a new one.
    pub fn arm(&mut self, id: u64, esc_hold: bool, now: Instant) -> bool {
        if let Some((rid, at)) = self.released {
            if now.saturating_duration_since(at) >= LATE_BEAT {
                self.released = None;
            } else if rid == id {
                return false;
            }
        }
        if let Some(a) = self.armed.as_mut().filter(|a| a.id == id) {
            a.last_beat = now;
            a.esc_hold = esc_hold;
            return false;
        }
        // A new capture: the page is alive and running its own.
        self.awaiting = None;
        self.armed = Some(Armed {
            id,
            esc_hold,
            last_beat: now,
            peak_ctrl: false,
            peak_alt: false,
            tainted: false,
            prev_others: KeySet::default(),
            prev_esc: false,
            mod_since: None,
            mod_stuck: false,
            held: false,
            esc_since: None,
            settled: false,
        });
        true
    }

    /// The page gave capture `id` back itself (also its answer to a release here). True when it
    /// was armed.
    pub fn disarm(&mut self, id: u64) -> bool {
        if self.awaiting.is_some_and(|(aid, _)| aid == id) {
            self.awaiting = None;
        }
        if self.armed.as_ref().is_some_and(|a| a.id == id) {
            self.armed = None;
            return true;
        }
        false
    }

    pub fn is_armed(&self) -> bool {
        self.armed.is_some()
    }

    /// Still something to watch: a capture, or a release the page has not confirmed.
    pub fn is_watching(&self) -> bool {
        self.armed.is_some() || self.awaiting.is_some()
    }

    /// A release here the page has not confirmed within [`ACK_TIMEOUT`]: its capture number,
    /// once (the window is then minimized).
    pub fn overdue(&mut self, now: Instant) -> Option<u64> {
        let (id, at) = self.awaiting?;
        if now.saturating_duration_since(at) < ACK_TIMEOUT {
            return None;
        }
        self.awaiting = None;
        Some(id)
    }

    /// One read. `keys`: None where they cannot be read; `in_front`: None where unknown.
    /// Some(reason) when the mouse is to be given back now (the guard is then disarmed).
    pub fn step(
        &mut self,
        now: Instant,
        keys: Option<Keys>,
        in_front: Option<bool>,
    ) -> Option<Reason> {
        let a = self.armed.as_mut()?;
        let reason = Self::decide(a, now, keys, in_front);
        if reason.is_some() {
            self.released = Some((a.id, now));
            self.awaiting = Some((a.id, now));
            self.armed = None;
        }
        reason
    }

    fn decide(
        a: &mut Armed,
        now: Instant,
        keys: Option<Keys>,
        in_front: Option<bool>,
    ) -> Option<Reason> {
        if now.saturating_duration_since(a.last_beat) >= BEAT_TIMEOUT {
            return Some(Reason::PageSilent);
        }
        if in_front == Some(false) {
            return Some(Reason::Background);
        }
        let k = keys?;
        // Only a key pressed now spoils a chord: one already down (or stuck down in the system's
        // key state) does not.
        let new_key = k.others.has_new(&a.prev_others) || (k.esc && !a.prev_esc);
        a.prev_others = k.others;
        a.prev_esc = k.esc;
        if k.other_mod {
            a.mod_since.get_or_insert(now);
        } else {
            a.mod_since = None;
        }
        // Esc held.
        if k.esc {
            let since = *a.esc_since.get_or_insert(now);
            if a.esc_hold && now.saturating_duration_since(since) >= ESC_HOLD {
                return Some(Reason::EscHeld);
            }
        } else {
            a.esc_since = None;
        }
        // The chord: Ctrl and Alt down together, then both up, nothing else between.
        let mods = k.ctrl || k.alt;
        if !a.settled {
            // Wait for the Ctrl / Alt held when the capture began to be let go first.
            if !mods {
                a.settled = true;
            }
            a.held = false;
            return None;
        }
        if mods {
            if !a.held {
                a.peak_ctrl = false;
                a.peak_alt = false;
                a.tainted = false;
                a.mod_stuck = a
                    .mod_since
                    .is_some_and(|s| now.saturating_duration_since(s) >= STUCK_MOD);
            }
            a.held = true;
            a.peak_ctrl |= k.ctrl;
            a.peak_alt |= k.alt;
            if new_key || (k.other_mod && !a.mod_stuck) {
                a.tainted = true;
            }
            return None;
        }
        if a.held {
            a.held = false;
            if a.peak_ctrl && a.peak_alt && !a.tainted {
                return Some(Reason::Chord);
            }
        }
        None
    }
}

/// Which Esc is taken from the web view: decided when the key goes down, and followed to its
/// key-up, so the page never gets half a press.
#[derive(Debug, Default)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct EscKeeper {
    taken: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl EscKeeper {
    /// An Esc on its way to the web view; true when it is taken. `keep`: the picture fills the
    /// screen and has the capture; `repeat`: the key was already down.
    pub fn key(&mut self, down: bool, repeat: bool, keep: bool) -> bool {
        if down && !repeat {
            self.taken = keep;
        }
        let take = self.taken;
        if !down {
            self.taken = false;
        }
        take
    }
}

/// Esc is kept from the web view while a capture is armed.
static KEEP_ESC: AtomicBool = AtomicBool::new(false);

static GUARD: Mutex<Option<Watch>> = Mutex::new(None);
/// A capture is armed (read without a lock: the panic hook may not take one).
static ARMED: AtomicBool = AtomicBool::new(false);
static THREAD_RUNNING: AtomicBool = AtomicBool::new(false);

struct Watch {
    guard: Guard,
    /// The window that holds the capture.
    label: String,
    /// Its native handle, for "is it in front" (Windows).
    #[cfg_attr(not(windows), allow(dead_code))]
    hwnd: isize,
    /// The windows whose Esc is watched already.
    #[cfg(windows)]
    esc_watched: Vec<isize>,
}

fn lock() -> std::sync::MutexGuard<'static, Option<Watch>> {
    GUARD.lock().unwrap_or_else(|e| e.into_inner())
}

fn note(text: &str) {
    let _ = crate::crash_hook::stderr_line(&format!("[capture-guard] {text}"));
}

/// The page holds capture `id` (`on`, sent again every 200 ms as its beat) or gave it back.
/// `keep_esc`: the picture fills the screen, so Esc is the game's (Windows).
#[tauri::command]
pub fn capture_guard_set(
    window: tauri::WebviewWindow,
    id: u64,
    on: bool,
    esc_hold: bool,
    keep_esc: Option<bool>,
) {
    let now = Instant::now();
    let mut slot = lock();
    if !on {
        if let Some(w) = slot.as_mut() {
            if w.guard.disarm(id) {
                ARMED.store(false, Ordering::SeqCst);
                note(&format!("capture {id} ended by the page"));
            }
        }
        return;
    }
    let label = window.label().to_string();
    let w = slot.get_or_insert_with(|| Watch {
        guard: Guard::default(),
        label: label.clone(),
        hwnd: 0,
        #[cfg(windows)]
        esc_watched: Vec::new(),
    });
    if w.guard.arm(id, esc_hold, now) {
        w.label = label;
        w.hwnd = window_handle(&window);
        ARMED.store(true, Ordering::SeqCst);
        note(&format!(
            "capture {id} started (Esc hold {})",
            if esc_hold { "on" } else { "off" }
        ));
        #[cfg(windows)]
        if !w.esc_watched.contains(&w.hwnd) {
            w.esc_watched.push(w.hwnd);
            esc::watch(&window);
        }
        KEEP_ESC.store(keep_esc == Some(true), Ordering::SeqCst);
        drop(slot);
        use tauri::Manager;
        start_thread(window.app_handle().clone());
    } else if w.guard.is_armed() {
        KEEP_ESC.store(keep_esc == Some(true), Ordering::SeqCst);
    }
}

/// Esc before the web view sees it.
#[cfg(windows)]
mod esc {
    use super::{note, EscKeeper, ARMED, ESC_EVENT, KEEP_ESC};
    use std::sync::atomic::Ordering;
    use std::sync::Mutex;
    use tauri::Emitter;
    use webview2_com::AcceleratorKeyPressedEventHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
        COREWEBVIEW2_PHYSICAL_KEY_STATUS,
    };

    const VK_ESCAPE: u32 = 0x1B;

    /// Asks this window's web view for its Esc, for as long as the window lives.
    pub(super) fn watch(window: &tauri::WebviewWindow) {
        let to = window.clone();
        let asked = window.with_webview(move |wv| {
            let keeper = Mutex::new(EscKeeper::default());
            let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut vk = 0u32;
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                // SAFETY: plain reads into locals, on the web view's own thread.
                unsafe {
                    args.VirtualKey(&mut vk)?;
                    if vk != VK_ESCAPE {
                        return Ok(());
                    }
                    args.KeyEventKind(&mut kind)?;
                    args.PhysicalKeyStatus(&mut status)?;
                }
                // Alt+Esc is the system's.
                let system = kind == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN;
                let down = system || kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                let repeat = down && status.WasKeyDown.as_bool();
                let keep =
                    !system && ARMED.load(Ordering::SeqCst) && KEEP_ESC.load(Ordering::SeqCst);
                let taken = keeper
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .key(down, repeat, keep);
                if taken {
                    // SAFETY: as above.
                    unsafe { args.SetHandled(true)? };
                    let _ = to.emit(
                        ESC_EVENT,
                        serde_json::json!({ "down": down, "repeat": repeat }),
                    );
                }
                Ok(())
            }));
            // SAFETY: the controller is live for this call; the handler is kept by the web view.
            let added = unsafe {
                let mut token = Default::default();
                wv.controller()
                    .add_AcceleratorKeyPressed(&handler, &mut token)
            };
            note(&match added {
                Ok(()) => "watching Esc before the web view".to_string(),
                Err(e) => format!("could not watch Esc before the web view: {e}"),
            });
        });
        if let Err(e) = asked {
            note(&format!("could not reach the web view to watch Esc: {e}"));
        }
    }
}

#[cfg(windows)]
fn window_handle(window: &tauri::WebviewWindow) -> isize {
    window.hwnd().map(|h| h.0 as isize).unwrap_or(0)
}
#[cfg(not(windows))]
fn window_handle(_window: &tauri::WebviewWindow) -> isize {
    0
}

/// The watching thread: one at a time, ends when nothing is armed.
fn start_thread(app: tauri::AppHandle) {
    if THREAD_RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("capture-guard".into())
        .spawn(move || {
            // Whatever ends this thread (a panic too) gives the cursor back on the way out.
            struct OnExit;
            impl Drop for OnExit {
                fn drop(&mut self) {
                    // A normal end cleared the flag itself, under the lock (watch).
                    if std::thread::panicking() {
                        THREAD_RUNNING.store(false, Ordering::SeqCst);
                        release_now();
                    }
                }
            }
            let _on_exit = OnExit;
            watch(&app);
        });
    if spawned.is_err() {
        THREAD_RUNNING.store(false, Ordering::SeqCst);
        note("could not start the watching thread");
    }
}

fn watch(app: &tauri::AppHandle) {
    loop {
        std::thread::sleep(POLL);
        let hwnd = {
            let slot = lock();
            match slot.as_ref() {
                Some(w) if w.guard.is_watching() => w.hwnd,
                _ => {
                    // Under the lock: a capture armed after this starts a new thread.
                    THREAD_RUNNING.store(false, Ordering::SeqCst);
                    return;
                }
            }
        };
        let (keys, in_front) = os::read(hwnd);
        let (fired, overdue) = {
            let mut slot = lock();
            let Some(w) = slot.as_mut() else { continue };
            let now = Instant::now();
            let fired = w
                .guard
                .step(now, keys, in_front)
                .map(|r| (r, w.label.clone()));
            let overdue = w.guard.overdue(now).map(|id| (id, w.label.clone()));
            (fired, overdue)
        };
        if let Some((id, label)) = overdue {
            note(&format!(
                "capture {id}: the page did not let go within {} ms; minimizing the window",
                ACK_TIMEOUT.as_millis()
            ));
            force_out(app, &label);
        }
        if let Some((reason, label)) = fired {
            ARMED.store(false, Ordering::SeqCst);
            note(&format!(
                "mouse and keyboard given back: {}",
                reason.as_str()
            ));
            give_back(app, &label, reason);
        }
    }
}

/// The cursor freed in the OS and the window, and the page told.
fn give_back(app: &tauri::AppHandle, label: &str, reason: Reason) {
    use tauri::{Emitter, Manager};
    os::free_cursor();
    if let Some(w) = app.get_webview_window(label) {
        #[cfg(desktop)]
        {
            let _ = w.set_cursor_grab(false);
            let _ = w.set_cursor_visible(true);
        }
        let _ = w.emit(RELEASE_EVENT, reason.as_str());
    }
}

/// The page did not let go after a release here: its window leaves the front, which ends the
/// web view's pointer lock (Windows) without the page. macOS and Linux free the cursor here
/// already (the window's grab, not the web view's lock), so the window stays.
fn force_out(app: &tauri::AppHandle, label: &str) {
    os::free_cursor();
    #[cfg(desktop)]
    {
        use tauri::Manager;
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.set_cursor_grab(false);
            let _ = w.set_cursor_visible(true);
            #[cfg(windows)]
            let _ = w.minimize();
        }
    }
    #[cfg(not(desktop))]
    let _ = (app, label);
}

/// App exit or a panic: the cursor freed if a capture was held. No lock (the panic hook calls it).
pub fn release_now() {
    if ARMED.swap(false, Ordering::SeqCst) {
        os::free_cursor();
    }
}

#[cfg(windows)]
mod os {
    use super::{KeySet, Keys};
    use std::ffi::c_void;

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetAsyncKeyState(vkey: i32) -> i16;
        fn GetForegroundWindow() -> *mut c_void;
        fn GetAncestor(hwnd: *mut c_void, flags: u32) -> *mut c_void;
        fn ClipCursor(rect: *const Rect) -> i32;
    }

    const GA_ROOT: u32 = 2;
    const VK_CONTROL: i32 = 0x11;
    const VK_MENU: i32 = 0x12;
    const VK_SHIFT: i32 = 0x10;
    const VK_ESCAPE: i32 = 0x1B;
    const VK_LWIN: i32 = 0x5B;
    const VK_RWIN: i32 = 0x5C;

    fn down(vk: i32) -> bool {
        // SAFETY: a plain read of the key state; any virtual-key code is accepted.
        (unsafe { GetAsyncKeyState(vk) } as u16 & 0x8000) != 0
    }

    /// A key that is neither a mouse button nor a modifier (nor Esc, read on its own).
    pub(super) fn is_plain_key(vk: i32) -> bool {
        // VK_PACKET (0xE7) is a typed character, never a key held down.
        !matches!(vk, 0x01..=0x06 | 0x10..=0x12 | 0x1B | 0x5B | 0x5C | 0xA0..=0xA5 | 0xE7)
    }

    fn plain_keys_down() -> KeySet {
        let mut set = KeySet::default();
        for vk in 0x07..=0xFEu8 {
            if is_plain_key(i32::from(vk)) && down(i32::from(vk)) {
                set.insert(vk);
            }
        }
        set
    }

    pub(super) fn read(hwnd: isize) -> (Option<Keys>, Option<bool>) {
        let keys = Keys {
            ctrl: down(VK_CONTROL),
            alt: down(VK_MENU),
            other_mod: down(VK_SHIFT) || down(VK_LWIN) || down(VK_RWIN),
            esc: down(VK_ESCAPE),
            others: plain_keys_down(),
        };
        let in_front = if hwnd == 0 {
            None
        } else {
            // SAFETY: plain window queries; a null or stale handle gives null back.
            let fg = unsafe { GetForegroundWindow() };
            let root = if fg.is_null() {
                fg
            } else {
                unsafe { GetAncestor(fg, GA_ROOT) }
            };
            Some(root as isize == hwnd || fg as isize == hwnd)
        };
        (Some(keys), in_front)
    }

    pub(super) fn free_cursor() {
        // SAFETY: a null rectangle lifts any confinement of the cursor.
        unsafe {
            ClipCursor(std::ptr::null());
        }
    }
}

#[cfg(not(windows))]
mod os {
    use super::Keys;

    /// The keys are not read here (macOS and Linux use the window's grab, which the window
    /// manager ends when the app loses the front): only the page's beat is watched.
    pub(super) fn read(_hwnd: isize) -> (Option<Keys>, Option<bool>) {
        (None, None)
    }

    pub(super) fn free_cursor() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t0() -> Instant {
        Instant::now()
    }
    fn ms(base: Instant, n: u64) -> Instant {
        base + Duration::from_millis(n)
    }

    #[test]
    fn esc_is_taken_whole_or_not_at_all() {
        let mut e = EscKeeper::default();
        // The picture fills the screen: the press, its repeats and the key-up.
        assert!(e.key(true, false, true));
        assert!(e.key(true, true, true));
        // Holding it left full screen meanwhile: the rest of that press still is.
        assert!(e.key(true, true, false));
        assert!(e.key(false, false, false));
        // Nothing captured: the web view's, also when a capture starts during the press.
        assert!(!e.key(true, false, false));
        assert!(!e.key(true, true, true));
        assert!(!e.key(false, false, true));
        // A key-up that never came (the window lost the focus) does not take the next press.
        assert!(e.key(true, false, true));
        assert!(!e.key(true, false, false));
        assert!(!e.key(false, false, false));
    }

    const NONE: Keys = Keys {
        ctrl: false,
        alt: false,
        other_mod: false,
        esc: false,
        others: KeySet([0; 4]),
    };
    fn k(ctrl: bool, alt: bool) -> Keys {
        Keys { ctrl, alt, ..NONE }
    }

    /// Armed at `base` and settled (nothing held), beating every step.
    fn armed(base: Instant) -> Guard {
        let mut g = Guard::default();
        assert!(g.arm(1, true, base));
        assert_eq!(g.step(base, Some(NONE), Some(true)), None);
        g
    }

    #[test]
    fn ctrl_alt_pressed_and_let_go_gives_back() {
        let b = t0();
        let mut g = armed(b);
        assert_eq!(g.step(ms(b, 20), Some(k(true, false)), Some(true)), None);
        assert_eq!(g.step(ms(b, 40), Some(k(true, true)), Some(true)), None);
        assert_eq!(g.step(ms(b, 60), Some(k(false, true)), Some(true)), None);
        assert_eq!(
            g.step(ms(b, 80), Some(NONE), Some(true)),
            Some(Reason::Chord)
        );
        assert!(!g.is_armed());
    }

    #[test]
    fn ctrl_alt_with_another_key_is_the_games() {
        let b = t0();
        let mut g = armed(b);
        g.step(ms(b, 20), Some(k(true, true)), Some(true));
        let with_key = Keys {
            others: KeySet::default().with(0x41),
            ..k(true, true)
        };
        g.step(ms(b, 40), Some(with_key), Some(true));
        assert_eq!(g.step(ms(b, 60), Some(NONE), Some(true)), None);
        assert!(g.is_armed());
        // The next clean chord still works.
        g.step(ms(b, 80), Some(k(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 100), Some(NONE), Some(true)),
            Some(Reason::Chord)
        );
    }

    #[test]
    fn ctrl_alone_or_ctrl_shift_alt_is_not_the_chord() {
        let b = t0();
        let mut g = armed(b);
        g.step(ms(b, 20), Some(k(true, false)), Some(true));
        assert_eq!(g.step(ms(b, 40), Some(NONE), Some(true)), None);
        let shift = Keys {
            other_mod: true,
            ..k(true, true)
        };
        g.step(ms(b, 60), Some(shift), Some(true));
        assert_eq!(g.step(ms(b, 80), Some(NONE), Some(true)), None);
        assert!(g.is_armed());
    }

    #[test]
    fn modifiers_held_at_the_start_do_not_count() {
        let b = t0();
        let mut g = Guard::default();
        g.arm(1, true, b);
        // Ctrl+Alt already down when the capture began, then let go: not a release.
        g.step(ms(b, 20), Some(k(true, true)), Some(true));
        assert_eq!(g.step(ms(b, 40), Some(NONE), Some(true)), None);
        g.step(ms(b, 60), Some(k(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 80), Some(NONE), Some(true)),
            Some(Reason::Chord)
        );
    }

    #[test]
    fn esc_held_gives_back_after_the_hold_only() {
        let b = t0();
        let mut g = armed(b);
        let esc = Keys { esc: true, ..NONE };
        g.arm(1, true, ms(b, 0));
        assert_eq!(g.step(ms(b, 10), Some(esc), Some(true)), None);
        g.arm(1, true, ms(b, 800));
        assert_eq!(g.step(ms(b, 900), Some(esc), Some(true)), None);
        // A quick let go starts over.
        assert_eq!(g.step(ms(b, 920), Some(NONE), Some(true)), None);
        g.arm(1, true, ms(b, 1000));
        assert_eq!(g.step(ms(b, 1000), Some(esc), Some(true)), None);
        g.arm(1, true, ms(b, 1800));
        assert_eq!(g.step(ms(b, 1800), Some(esc), Some(true)), None);
        g.arm(1, true, ms(b, 2500));
        assert_eq!(
            g.step(ms(b, 2500), Some(esc), Some(true)),
            Some(Reason::EscHeld)
        );
    }

    #[test]
    fn esc_hold_off_in_settings_keeps_esc_the_games() {
        let b = t0();
        let mut g = Guard::default();
        g.arm(1, false, b);
        g.step(b, Some(NONE), Some(true));
        let esc = Keys { esc: true, ..NONE };
        for n in (0..3000).step_by(200) {
            g.arm(1, false, ms(b, n));
            assert_eq!(g.step(ms(b, n), Some(esc), Some(true)), None);
        }
        // Ctrl+Alt still works.
        g.arm(1, false, ms(b, 3000));
        g.step(ms(b, 3000), Some(NONE), Some(true));
        g.step(ms(b, 3020), Some(k(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 3040), Some(NONE), Some(true)),
            Some(Reason::Chord)
        );
    }

    #[test]
    fn another_window_in_front_gives_back() {
        let b = t0();
        let mut g = armed(b);
        assert_eq!(
            g.step(ms(b, 20), Some(NONE), Some(false)),
            Some(Reason::Background)
        );
    }

    #[test]
    fn a_silent_page_gives_back_even_where_keys_cannot_be_read() {
        let b = t0();
        let mut g = Guard::default();
        g.arm(1, true, b);
        assert_eq!(g.step(ms(b, 900), None, None), None);
        assert_eq!(g.step(ms(b, 1000), None, None), Some(Reason::PageSilent));
    }

    #[test]
    fn beats_keep_it_armed_and_a_late_beat_does_not_rearm_a_release() {
        let b = t0();
        let mut g = Guard::default();
        g.arm(7, true, b);
        for n in (200..3000).step_by(200) {
            assert!(!g.arm(7, true, ms(b, n)));
            assert_eq!(g.step(ms(b, n), None, None), None);
        }
        assert_eq!(g.step(ms(b, 4000), None, None), Some(Reason::PageSilent));
        // The page's beat that was already on its way: ignored.
        assert!(!g.arm(7, true, ms(b, 4010)));
        assert!(!g.is_armed());
        // A new capture arms.
        assert!(g.arm(8, true, ms(b, 4020)));
        // A late beat of the released one after it does not take its place.
        assert!(!g.arm(7, true, ms(b, 4030)));
        assert!(g.disarm(8));
    }

    #[test]
    fn a_reloaded_page_reusing_the_released_number_is_watched_again() {
        // The page hung, the mouse was given back from here, the page was reloaded: its
        // numbering starts over, so its first capture has the released number again.
        let b = t0();
        let mut g = Guard::default();
        g.arm(1, true, b);
        assert_eq!(g.step(ms(b, 1000), None, None), Some(Reason::PageSilent));
        // A beat still on its way right after the release: ignored.
        assert!(!g.arm(1, true, ms(b, 1100)));
        // The reloaded page's capture, later: watched.
        assert!(g.arm(1, true, ms(b, 6000)));
        assert!(g.is_armed());
        g.step(ms(b, 6000), Some(NONE), Some(true));
        g.arm(1, true, ms(b, 6020));
        g.step(ms(b, 6020), Some(k(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 6040), Some(NONE), Some(true)),
            Some(Reason::Chord)
        );
    }

    #[test]
    fn the_page_ending_it_disarms_only_its_own() {
        let b = t0();
        let mut g = Guard::default();
        g.arm(2, true, b);
        assert!(!g.disarm(1));
        assert!(g.is_armed());
        assert!(g.disarm(2));
        assert_eq!(g.step(ms(b, 5000), None, None), None);
    }

    #[test]
    fn a_key_stuck_down_does_not_spoil_ctrl_alt() {
        // The system's key state says W is down for good (its key-up was lost): Ctrl+Alt still
        // gives back. A key pressed during the chord still spoils it.
        let b = t0();
        let mut g = Guard::default();
        g.arm(1, true, b);
        let w = KeySet::default().with(0x57);
        let stuck = |ctrl, alt| Keys {
            others: w,
            ..k(ctrl, alt)
        };
        g.step(b, Some(stuck(false, false)), Some(true));
        g.step(ms(b, 20), Some(stuck(true, false)), Some(true));
        g.step(ms(b, 40), Some(stuck(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 60), Some(stuck(false, false)), Some(true)),
            Some(Reason::Chord)
        );
        // A new capture, and this time A goes down during the chord: not the release.
        assert!(g.arm(2, true, ms(b, 100)));
        g.step(ms(b, 100), Some(stuck(false, false)), Some(true));
        g.step(ms(b, 120), Some(stuck(true, true)), Some(true));
        let more = Keys {
            others: w.with(0x41),
            ..k(true, true)
        };
        g.step(ms(b, 140), Some(more), Some(true));
        assert_eq!(
            g.step(ms(b, 160), Some(stuck(false, false)), Some(true)),
            None
        );
        assert!(g.is_armed());
    }

    #[test]
    fn esc_stuck_down_does_not_spoil_ctrl_alt() {
        let b = t0();
        let mut g = Guard::default();
        // Esc hold off, so a stuck Esc only matters to the chord.
        g.arm(1, false, b);
        let esc = |ctrl, alt| Keys {
            esc: true,
            ..k(ctrl, alt)
        };
        g.step(b, Some(esc(false, false)), Some(true));
        g.step(ms(b, 20), Some(esc(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 40), Some(esc(false, false)), Some(true)),
            Some(Reason::Chord)
        );
    }

    #[test]
    fn shift_stuck_for_a_while_does_not_spoil_ctrl_alt_but_a_pressed_one_does() {
        let b = t0();
        let mut g = Guard::default();
        g.arm(1, true, b);
        let shift = |ctrl, alt| Keys {
            other_mod: true,
            ..k(ctrl, alt)
        };
        // Shift down (stuck) since the start, which no longer blocks the capture settling.
        g.step(b, Some(shift(false, false)), Some(true));
        // Ctrl+Alt within STUCK_MOD of Shift going down: taken as Ctrl+Shift+Alt.
        g.arm(1, true, ms(b, 500));
        g.step(ms(b, 500), Some(shift(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 520), Some(shift(false, false)), Some(true)),
            None
        );
        // Shift still down 2 s on: Ctrl+Alt is the release.
        for n in (700..=2100).step_by(200) {
            g.arm(1, true, ms(b, n));
            g.step(ms(b, n), Some(shift(false, false)), Some(true));
        }
        g.step(ms(b, 2120), Some(shift(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 2140), Some(shift(false, false)), Some(true)),
            Some(Reason::Chord)
        );
    }

    #[test]
    fn a_release_the_page_confirms_is_not_escalated() {
        let b = t0();
        let mut g = armed(b);
        g.step(ms(b, 20), Some(k(true, true)), Some(true));
        assert_eq!(
            g.step(ms(b, 40), Some(NONE), Some(true)),
            Some(Reason::Chord)
        );
        assert!(g.is_watching());
        assert_eq!(g.overdue(ms(b, 100)), None);
        // The page let go of capture 1.
        assert!(!g.disarm(1));
        assert!(!g.is_watching());
        assert_eq!(g.overdue(ms(b, 5000)), None);
    }

    #[test]
    fn a_release_the_page_never_confirms_minimizes_once() {
        let b = t0();
        let mut g = Guard::default();
        g.arm(3, true, b);
        // The page hung: silent, then no answer to the release.
        assert_eq!(g.step(ms(b, 1000), None, None), Some(Reason::PageSilent));
        assert_eq!(
            g.overdue(ms(b, 1000) + ACK_TIMEOUT - Duration::from_millis(1)),
            None
        );
        assert_eq!(g.overdue(ms(b, 1000) + ACK_TIMEOUT), Some(3));
        assert_eq!(g.overdue(ms(b, 9000)), None);
        assert!(!g.is_watching());
    }

    #[test]
    fn a_new_capture_counts_as_the_pages_answer() {
        let b = t0();
        let mut g = armed(b);
        g.step(ms(b, 20), Some(k(true, true)), Some(true));
        g.step(ms(b, 40), Some(NONE), Some(true));
        assert!(g.arm(2, true, ms(b, 300)));
        assert_eq!(g.overdue(ms(b, 5000)), None);
        // Another page's ending (another number) is not an answer.
        g.step(ms(b, 5000), Some(NONE), Some(true));
        g.step(ms(b, 5020), Some(k(true, true)), Some(true));
        g.arm(2, true, ms(b, 5030));
        g.step(ms(b, 5040), Some(NONE), Some(true));
        assert!(!g.disarm(1));
        assert_eq!(g.overdue(ms(b, 5040) + ACK_TIMEOUT), Some(2));
    }

    #[test]
    fn release_now_without_a_capture_does_nothing() {
        ARMED.store(false, Ordering::SeqCst);
        release_now();
        assert!(!ARMED.load(Ordering::SeqCst));
    }

    #[cfg(windows)]
    #[test]
    fn windows_reads_keys_and_frees_the_cursor_without_failing() {
        // Mouse buttons and modifiers are not "other" keys.
        assert!(!os::is_plain_key(0x01));
        assert!(!os::is_plain_key(0x11));
        assert!(!os::is_plain_key(0xA2));
        assert!(os::is_plain_key(0x41));
        let (keys, front) = os::read(0);
        assert!(keys.is_some());
        assert_eq!(front, None);
        os::free_cursor();
    }
}
