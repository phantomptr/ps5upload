//! Xbox-style controllers on Windows, read with XInput, for a WebView2 that sees none.
//!
//! pad_native.rs's `hid_reader` covers Sony pads (#643). The same happens with XInput pads: on a
//! ZOTAC Gaming Zone, whose built-in controls are one, Windows and a normal browser see the
//! controller and WebView2 reports none. So the Windows app reads XInput as well and sends each
//! controller as the same `pad-native` events. The page uses them only while the browser itself
//! sees no controller (lib/nativePad.ts), or while another app is in front with "Controller keeps
//! playing when PS5Upload is not in front" on (#1078).
//!
//! XInput has four places and no names. Asking for an empty place is slow (Microsoft advises
//! against doing it every frame), so those are looked at every two seconds only. It never reports
//! the Xbox button: Windows keeps that one.

// The reader is Windows-only; elsewhere only the mapping (and its tests) remains.
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use crate::commands::pad_native::{stick, AbsRange, Standard};

/// XINPUT_GAMEPAD's button bits (Xinput.h).
pub mod button {
    pub const DPAD_UP: u16 = 0x0001;
    pub const DPAD_DOWN: u16 = 0x0002;
    pub const DPAD_LEFT: u16 = 0x0004;
    pub const DPAD_RIGHT: u16 = 0x0008;
    pub const START: u16 = 0x0010;
    pub const BACK: u16 = 0x0020;
    pub const LEFT_THUMB: u16 = 0x0040;
    pub const RIGHT_THUMB: u16 = 0x0080;
    pub const LEFT_SHOULDER: u16 = 0x0100;
    pub const RIGHT_SHOULDER: u16 = 0x0200;
    pub const A: u16 = 0x1000;
    pub const B: u16 = 0x2000;
    pub const X: u16 = 0x4000;
    pub const Y: u16 = 0x8000;
}
use button::*;

/// XINPUT_GAMEPAD.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct XinputGamepad {
    pub buttons: u16,
    pub left_trigger: u8,
    pub right_trigger: u8,
    pub lx: i16,
    pub ly: i16,
    pub rx: i16,
    pub ry: i16,
}

/// XINPUT_STATE.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct XinputState {
    pub packet: u32,
    pub gamepad: XinputGamepad,
}

/// An XInput state in the W3C standard layout. Its Y axes point up, the page's down.
pub fn xinput_standard(p: &XinputGamepad) -> Standard {
    let range = AbsRange {
        min: i32::from(i16::MIN),
        max: i32::from(i16::MAX),
        flat: 0,
    };
    let held = |mask: u16| if p.buttons & mask != 0 { 1.0 } else { 0.0 };
    let axis = |v: i16| stick(range, i32::from(v));
    Standard {
        buttons: vec![
            held(A),
            held(B),
            held(X),
            held(Y),
            held(LEFT_SHOULDER),
            held(RIGHT_SHOULDER),
            f64::from(p.left_trigger) / 255.0,
            f64::from(p.right_trigger) / 255.0,
            held(BACK),
            held(START),
            held(LEFT_THUMB),
            held(RIGHT_THUMB),
            held(DPAD_UP),
            held(DPAD_DOWN),
            held(DPAD_LEFT),
            held(DPAD_RIGHT),
            0.0, // the Xbox button, which XInput does not report
        ],
        // 0.0 - v, not -v: a centred stick stays 0, not -0.
        axes: vec![axis(p.lx), 0.0 - axis(p.ly), axis(p.rx), 0.0 - axis(p.ry)],
    }
}

#[cfg(target_os = "windows")]
pub mod reader {
    use super::*;
    use crate::commands::pad_dualsense::note;
    use crate::commands::pad_native::NativePadEvent;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    /// XUSER_MAX_COUNT.
    const PLACES: u32 = 4;
    /// Past the slots `hid_reader` gives out, which start at 0.
    const FIRST_SLOT: u32 = 8;
    const POLL_EVERY: Duration = Duration::from_millis(4);
    const RESCAN_EVERY: Duration = Duration::from_secs(2);
    /// With no controller there: the longest the reader sleeps before it looks at its flags.
    const IDLE_TICK: Duration = Duration::from_millis(100);

    /// The running reader's stop flag.
    static RUNNING: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
    /// Raised by the page (loaded or reloaded): send every controller again.
    static RESEND: AtomicBool = AtomicBool::new(false);

    // raw-dylib: no import library needed. xinput1_4.dll is part of Windows 8 and later.
    #[link(name = "xinput1_4", kind = "raw-dylib")]
    extern "system" {
        fn XInputGetState(user_index: u32, state: *mut XinputState) -> u32;
    }

    fn read(place: u32) -> Option<XinputGamepad> {
        const SUCCESS: u32 = 0; // ERROR_SUCCESS
        let mut state = XinputState::default();
        // SAFETY: `state` has XINPUT_STATE's layout and outlives the call.
        let got = unsafe { XInputGetState(place, &mut state) };
        (got == SUCCESS).then_some(state.gamepad)
    }

    #[derive(Clone, Default)]
    struct Place {
        connected: bool,
        sent: Option<Standard>,
    }

    pub fn run(stop: &AtomicBool, mut emit: impl FnMut(&NativePadEvent)) {
        let mut places = vec![Place::default(); PLACES as usize];
        let mut next_scan = Instant::now();
        while !stop.load(Ordering::Relaxed) {
            let scan = Instant::now() >= next_scan;
            if scan {
                next_scan = Instant::now() + RESCAN_EVERY;
            }
            if RESEND.swap(false, Ordering::Relaxed) {
                for p in &mut places {
                    p.sent = None;
                }
            }
            for (i, p) in (0..PLACES).zip(&mut places) {
                if !p.connected && !scan {
                    continue;
                }
                let id = format!("Xbox Controller {} (XInput)", i + 1);
                match read(i) {
                    Some(gamepad) => {
                        if !p.connected {
                            p.connected = true;
                            note(&format!("[pad-native] reading {id}"));
                        }
                        let st = xinput_standard(&gamepad);
                        if p.sent.as_ref() != Some(&st) {
                            emit(&NativePadEvent {
                                slot: FIRST_SLOT + i,
                                id,
                                connected: true,
                                buttons: st.buttons.clone(),
                                axes: st.axes.clone(),
                            });
                            p.sent = Some(st);
                        }
                    }
                    None if p.connected => {
                        *p = Place::default();
                        note(&format!("[pad-native] {id} gone"));
                        emit(&NativePadEvent {
                            slot: FIRST_SLOT + i,
                            id,
                            connected: false,
                            buttons: Vec::new(),
                            axes: Vec::new(),
                        });
                    }
                    None => {}
                }
            }
            let any = places.iter().any(|p| p.connected);
            std::thread::sleep(if any { POLL_EVERY } else { IDLE_TICK });
        }
    }

    pub fn start(app: tauri::AppHandle) {
        use tauri::Emitter;
        RESEND.store(true, Ordering::Relaxed);
        let mut cur = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if cur.is_some() {
            return;
        }
        let stop = Arc::new(AtomicBool::new(false));
        *cur = Some(stop.clone());
        let spawned = std::thread::Builder::new()
            .name("pad-xinput".into())
            .spawn(move || run(&stop, |ev| drop(app.emit("pad-native", ev))));
        if let Err(e) = spawned {
            note(&format!("[pad-native] could not start XInput: {e}"));
            *cur = None;
        }
    }

    pub fn stop() {
        if let Some(stop) = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).take() {
            stop.store(true, Ordering::Relaxed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_structs_have_windows_layout() {
        assert_eq!(std::mem::size_of::<XinputGamepad>(), 12);
        assert_eq!(std::mem::size_of::<XinputState>(), 16);
    }

    #[test]
    fn each_button_goes_to_its_standard_place_alone() {
        let places = [
            (A, 0),
            (B, 1),
            (X, 2),
            (Y, 3),
            (LEFT_SHOULDER, 4),
            (RIGHT_SHOULDER, 5),
            (BACK, 8),
            (START, 9),
            (LEFT_THUMB, 10),
            (RIGHT_THUMB, 11),
            (DPAD_UP, 12),
            (DPAD_DOWN, 13),
            (DPAD_LEFT, 14),
            (DPAD_RIGHT, 15),
        ];
        for (mask, at) in places {
            let st = xinput_standard(&XinputGamepad {
                buttons: mask,
                ..Default::default()
            });
            let mut want = vec![0.0; 17];
            want[at] = 1.0;
            assert_eq!(st.buttons, want, "button {mask:#06x}");
            assert_eq!(st.axes, vec![0.0; 4]);
        }
    }

    #[test]
    fn triggers_are_analog() {
        let st = xinput_standard(&XinputGamepad {
            left_trigger: 255,
            right_trigger: 51,
            ..Default::default()
        });
        assert_eq!((st.buttons[6], st.buttons[7]), (1.0, 0.2));
    }

    #[test]
    fn a_stick_pushed_up_reads_negative() {
        let st = xinput_standard(&XinputGamepad {
            lx: i16::MAX,
            ly: i16::MAX,
            rx: i16::MIN,
            ry: i16::MIN,
            ..Default::default()
        });
        assert_eq!(st.axes, vec![1.0, -1.0, -1.0, 1.0]);
    }

    #[test]
    fn a_resting_stick_off_centre_reads_zero() {
        let st = xinput_standard(&XinputGamepad {
            lx: 900,
            ly: -900,
            ..Default::default()
        });
        assert_eq!(st.axes, vec![0.0; 4]);
    }
}
