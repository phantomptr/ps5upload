//! pad_usb.rs against a made-up controller: what is read and written, and that every way out
//! gives it back to the system exactly once.

use super::*;
use crate::commands::pad_dualsense::tests::STATE;
use crate::commands::pad_dualsense::{pad_dualsense_light, pad_dualsense_triggers};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

/// What happened, in order: on the USB side and on the page.
type Log = Rc<RefCell<Vec<String>>>;

/// One HID interface as the kernel sees it.
struct Usb {
    log: Log,
    /// The driver that has it: the system's, "usbfs" (ours, or another app's), or none.
    driver: RefCell<Option<&'static str>>,
    /// A driver takes it when asked.
    binds: bool,
    /// What a take answers after the system's driver is off; 0: it works.
    take_error: i32,
    reads: Cell<usize>,
    /// What each read gives, by its number.
    script: Box<dyn Fn(usize) -> io::Result<Vec<u8>>>,
}

fn os(n: i32) -> io::Error {
    io::Error::from_raw_os_error(n)
}

impl Port for Rc<Usb> {
    fn driver(&self) -> io::Result<Option<String>> {
        Ok(self.driver.borrow().map(str::to_string))
    }
    fn take(&self) -> io::Result<()> {
        if *self.driver.borrow() == Some("usbfs") {
            return Err(os(libc::EBUSY));
        }
        *self.driver.borrow_mut() = None;
        if self.take_error != 0 {
            return Err(os(self.take_error));
        }
        *self.driver.borrow_mut() = Some("usbfs");
        self.log.borrow_mut().push("take".into());
        Ok(())
    }
    fn release(&self) -> io::Result<()> {
        assert_eq!(*self.driver.borrow(), Some("usbfs"), "released what it has");
        *self.driver.borrow_mut() = None;
        self.log.borrow_mut().push("release".into());
        Ok(())
    }
    fn connect(&self) -> io::Result<bool> {
        self.log.borrow_mut().push("connect".into());
        if self.driver.borrow().is_some() {
            return Err(os(libc::EBUSY));
        }
        if self.binds {
            *self.driver.borrow_mut() = Some("usbhid");
        }
        Ok(self.binds)
    }
    fn read(&self, buf: &mut [u8], _wait: Duration) -> io::Result<usize> {
        assert_eq!(*self.driver.borrow(), Some("usbfs"), "reads what it has");
        let n = self.reads.get();
        self.reads.set(n + 1);
        let r = (self.script)(n)?;
        // Longer than the page's coalescing, so each report is told by itself.
        std::thread::sleep(Duration::from_millis(9));
        buf[..r.len()].copy_from_slice(&r);
        Ok(r.len())
    }
    fn write(&self, report: &[u8]) -> io::Result<()> {
        assert_eq!(
            *self.driver.borrow(),
            Some("usbfs"),
            "writes to what it has"
        );
        let off = report[11] == 0x05 && report[22] == 0x05 && report[1] & 0x0c == 0x0c;
        let what = if off { "write off" } else { "write" };
        self.log.borrow_mut().push(what.into());
        Ok(())
    }
    fn feature(&self, _buf: &mut [u8]) -> io::Result<usize> {
        Err(os(libc::EPIPE))
    }
    fn clear_halt(&self) -> io::Result<()> {
        self.log.borrow_mut().push("clear".into());
        Ok(())
    }
}

struct Told {
    log: Log,
    pads: Vec<NativePadEvent>,
    touches: Vec<TouchEvent>,
    motions: usize,
    states: Vec<&'static str>,
    /// Panic when the first press comes.
    panics: bool,
}

impl Page for Told {
    fn pad(&mut self, pad: &NativePadEvent) {
        assert!(!self.panics, "a bug on the way to the page");
        if !pad.connected {
            self.log.borrow_mut().push("page: gone".into());
        }
        self.pads.push(pad.clone());
    }
    fn touch(&mut self, touch: TouchEvent) {
        self.touches.push(touch);
    }
    fn motion(&mut self, motion: Option<MotionEvent>) {
        if motion.is_some() {
            self.motions += 1;
        }
    }
    fn seen(&mut self) {
        self.log.borrow_mut().push("page: seen".into());
    }
    fn state(&mut self, state: &'static str) {
        self.states.push(state);
    }
}

/// A USB report: the left stick's x, the face buttons and hat, and the PS / touchpad byte.
fn report(lx: u8, face: u8, ps: u8) -> Vec<u8> {
    let mut v = vec![0u8; 64];
    v[0] = 0x01;
    v[1..5].copy_from_slice(&[lx, 128, 128, 128]);
    v[8] = face;
    v[10] = ps;
    // Both fingers up.
    v[33] = 0x80;
    v[37] = 0x80;
    v
}

struct Case {
    usb: Rc<Usb>,
    page: Told,
    book: Book,
    log: Log,
}

fn case(script: impl Fn(usize) -> io::Result<Vec<u8>> + 'static) -> Case {
    let log = Log::default();
    Case {
        usb: Rc::new(Usb {
            log: log.clone(),
            driver: RefCell::new(Some("usbhid")),
            binds: true,
            take_error: 0,
            reads: Cell::new(0),
            script: Box::new(script),
        }),
        page: Told {
            log: log.clone(),
            pads: Vec::new(),
            touches: Vec::new(),
            motions: 0,
            states: Vec::new(),
            panics: false,
        },
        book: Book::new(),
        log,
    }
}

impl Case {
    /// Run with `go` told how many reads there were; the controller stays plugged in.
    fn run(&mut self, go: impl Fn(usize) -> Go) {
        let usb = self.usb.clone();
        run(
            &self.book,
            &mut self.page,
            || Look::Open(usb.clone(), 0x0ce6),
            &|| go(usb.reads.get()),
            &|_| {},
        );
    }
    fn count(&self, what: &str) -> usize {
        self.log.borrow().iter().filter(|l| *l == what).count()
    }
    /// The controller is the system's again, given back `times` times, and each time the page had
    /// let go of it first and the triggers were off before the release.
    fn given_back(&self, times: u32) {
        let s = self.book.read();
        assert_eq!((s.taken, s.given_back), (times, times), "{s:?}");
        assert_eq!(s.system_has_it_again, Some(true));
        assert_eq!(*self.usb.driver.borrow(), Some("usbhid"));
        for once in ["take", "release", "connect"] {
            assert_eq!(self.count(once), times as usize, "{once}: {:?}", self.log);
        }
        let log = self.log.borrow();
        let end: Vec<&str> = log.iter().rev().take(4).rev().map(String::as_str).collect();
        assert_eq!(end, ["page: gone", "write off", "release", "connect"]);
    }
}

fn triggers_on() {
    let mut e = vec![0x21u8];
    e.extend([3u8; 10]);
    assert!(pad_dualsense_triggers(e.clone(), e));
}

/// The effects are one state for the whole process: one test at a time.
fn alone() -> std::sync::MutexGuard<'static, ()> {
    let one = STATE.lock().unwrap_or_else(|e| e.into_inner());
    pad_dualsense::forget();
    one
}

fn stop_after(n: usize) -> impl Fn(usize) -> Go {
    move |reads| if reads >= n { Go::Stop } else { Go::On }
}

#[test]
fn the_page_gets_the_whole_controller_and_the_controller_the_effects() {
    let _one = alone();
    triggers_on();
    pad_dualsense_light(10, 20, 30);
    let mut c = case(|n| {
        Ok(match n {
            0 => report(128, 8, 0),
            1 => report(255, 0x20 | 8, 0x01),
            _ => {
                // A finger at 960, 540.
                let mut r = report(255, 0x20 | 8, 0x03);
                r[33..37].copy_from_slice(&[0x05, 0xc0, 0xc3, 0x21]);
                r
            }
        })
    });
    // Long enough for the light bar's two writes (LIGHT_EVERY apart).
    c.run(stop_after(8));
    let pads = &c.page.pads;
    assert_eq!(pads.len(), 4, "three states and the end: {pads:?}");
    assert!(pads[0].buttons.iter().all(|&b| b == 0.0));
    assert_eq!(pads[1].axes[0], 1.0);
    assert_eq!((pads[1].buttons[0], pads[1].buttons[16]), (1.0, 1.0));
    assert_eq!(pads[2].buttons[17], 1.0, "the touchpad's click");
    assert!(pads.iter().all(|p| p.slot == SLOT && p.id.contains("0ce6")));
    assert!(!pads[3].connected && pads[3].buttons.is_empty());
    let touched = c.page.touches.iter().find_map(|t| t.touch);
    assert_eq!(touched, Some([960, 540]));
    assert_eq!(c.page.touches.last(), Some(&TouchEvent::default()));
    assert!(c.page.motions > 0);
    let s = c.book.read();
    assert!(s.reports_written >= 2, "triggers and light: {s:?}");
    assert_eq!((s.reports_read, s.reports_unknown), (8, 0));
    assert_eq!(s.model, Some("DualSense"));
    assert_eq!(c.page.states, ["held", "off"]);
    c.given_back(1);
}

#[test]
fn nothing_is_written_before_the_controller_has_spoken() {
    let _one = alone();
    triggers_on();
    let mut c = case(|_| Ok(Vec::new()));
    c.run(stop_after(3));
    assert_eq!(c.count("write"), 0);
    assert!(c.page.pads.is_empty());
    assert_eq!(c.book.read().given_back, 1);
    assert_eq!(*c.usb.driver.borrow(), Some("usbhid"));
}

#[test]
fn leaving_the_foreground_gives_it_back_and_coming_back_takes_it_again_with_its_effect() {
    let _one = alone();
    triggers_on();
    let mut c = case(|_| Ok(report(128, 8, 0)));
    let paused = Cell::new(0);
    c.run(|reads| match reads {
        3 if paused.get() < 5 => {
            paused.set(paused.get() + 1);
            Go::Pause
        }
        r if r >= 6 => Go::Stop,
        _ => Go::On,
    });
    assert_eq!(c.page.states, ["held", "paused", "held", "off"]);
    assert_eq!(c.count("write"), 2, "the effect again: {:?}", c.log);
    assert_eq!(c.count("write off"), 2);
    c.given_back(2);
}

#[test]
fn a_pulled_cable_gives_nothing_back_and_the_controller_is_taken_again_when_it_returns() {
    let _one = alone();
    triggers_on();
    let mut c = case(|n| match n {
        3 => Err(os(libc::ENODEV)),
        _ => Ok(report(128, 8, 0)),
    });
    let usb = c.usb.clone();
    let looks = Cell::new(0);
    run(
        &c.book,
        &mut c.page,
        || {
            looks.set(looks.get() + 1);
            match looks.get() {
                2 => {
                    // Not there for a moment; then the kernel's driver has the new device.
                    *usb.driver.borrow_mut() = Some("usbhid");
                    Look::None
                }
                _ => Look::Open(usb.clone(), 0x0df2),
            }
        },
        &|| stop_after(8)(usb.reads.get()),
        &|_| {},
    );
    let s = c.book.read();
    assert_eq!((s.taken, s.unplugged, s.given_back), (2, 1, 1));
    assert_eq!(s.last_error.unwrap().error, "ENODEV");
    assert_eq!(c.count("release"), 1);
    assert_eq!(c.count("page: gone"), 2);
    assert_eq!(c.count("write"), 2, "the effect was written again");
    assert_eq!(*c.usb.driver.borrow(), Some("usbhid"));
}

#[test]
fn a_panic_in_the_reader_still_gives_it_back() {
    let _one = alone();
    triggers_on();
    let mut c = case(|_| Ok(report(128, 8, 0)));
    c.page.panics = true;
    let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        c.run(|_| Go::On);
    }));
    assert!(done.is_err());
    let s = c.book.read();
    assert_eq!((s.taken, s.given_back), (1, 1));
    assert_eq!(s.last_reason, Some("the reader stopped by itself"));
    assert_eq!((c.count("release"), c.count("connect")), (1, 1));
    assert_eq!(*c.usb.driver.borrow(), Some("usbhid"));
}

#[test]
fn a_silent_controller_goes_back_and_is_not_taken_again() {
    let _one = alone();
    let mut c = case(|n| {
        Ok(if n == 0 {
            report(128, 8, 0)
        } else {
            Vec::new()
        })
    });
    c.run(|_| Go::On);
    assert_eq!(c.page.states, ["held", "silent"]);
    let s = c.book.read();
    assert_eq!((s.taken, s.given_back), (1, 1));
    assert_eq!(*c.usb.driver.borrow(), Some("usbhid"));
}

#[test]
fn reading_that_keeps_failing_gives_it_back_and_one_failure_does_not() {
    let _one = alone();
    let mut c = case(|n| match n {
        1 | 2 => Err(os(libc::EPIPE)),
        n if n < 5 => Ok(report(128, 8, 0)),
        _ => Err(os(libc::EPROTO)),
    });
    c.run(|_| Go::On);
    assert_eq!(c.page.states, ["held", "failed"]);
    assert_eq!(c.count("clear"), 2);
    let s = c.book.read();
    assert_eq!(s.read_errors, 2 + MOST_READ_ERRORS);
    assert_eq!(s.last_error.unwrap().error, "EPROTO");
    assert_eq!((s.taken, s.given_back), (1, 1));
}

#[test]
fn another_apps_controller_is_left_alone() {
    let _one = alone();
    let mut c = case(|_| Ok(report(128, 8, 0)));
    *c.usb.driver.borrow_mut() = Some("usbfs");
    let asked = Cell::new(0);
    c.run(|_| {
        asked.set(asked.get() + 1);
        if asked.get() > 3 {
            Go::Stop
        } else {
            Go::On
        }
    });
    assert_eq!(c.page.states, ["busy", "off"]);
    assert!(c.log.borrow().is_empty(), "{:?}", c.log);
    assert_eq!(c.book.read().taken, 0);
}

/// The kernel takes the system's driver off first; a claim that then fails must not leave the
/// controller with no driver.
#[test]
fn a_take_that_fails_half_way_gives_the_system_its_driver_back() {
    let _one = alone();
    let mut c = case(|_| Ok(report(128, 8, 0)));
    Rc::get_mut(&mut c.usb).unwrap().take_error = libc::EACCES;
    c.run(|_| Go::On);
    assert_eq!(c.page.states, ["looking", "failed"]);
    let s = c.book.read();
    assert_eq!((s.taken, s.given_back), (0, 0));
    assert_eq!(s.last_error.unwrap().step, "take");
    assert_eq!(*c.usb.driver.borrow(), Some("usbhid"));
}

#[test]
fn a_refusal_and_an_open_question_never_take_it() {
    let _one = alone();
    let mut c = case(|_| Ok(report(128, 8, 0)));
    let looks = Cell::new(0);
    run(
        &c.book,
        &mut c.page,
        || {
            looks.set(looks.get() + 1);
            if looks.get() < 3 {
                Look::<Rc<Usb>>::Asking
            } else {
                Look::Refused
            }
        },
        &|| if looks.get() > 5 { Go::Stop } else { Go::On },
        &|_| {},
    );
    assert_eq!(c.page.states, ["asking", "refused", "off"]);
    assert_eq!(c.book.read().taken, 0);
}

#[test]
fn a_controller_the_system_does_not_take_back_is_said_to_be_lost_to_it() {
    let _one = alone();
    let mut c = case(|_| Ok(report(128, 8, 0)));
    Rc::get_mut(&mut c.usb).unwrap().binds = false;
    c.run(stop_after(2));
    let s = c.book.read();
    assert_eq!((s.given_back, s.system_has_it_again), (1, Some(false)));
}

#[test]
fn a_controller_left_without_a_driver_is_healed_and_no_other_is_touched() {
    let c = case(|_| Ok(Vec::new()));
    for theirs in ["usbhid", "usbfs"] {
        *c.usb.driver.borrow_mut() = Some(theirs);
        assert!(!heal(&c.usb, &c.book));
        assert_eq!(*c.usb.driver.borrow(), Some(theirs));
    }
    assert!(c.log.borrow().is_empty(), "{:?}", c.log);
    *c.usb.driver.borrow_mut() = None;
    assert!(heal(&c.usb, &c.book));
    assert_eq!(*c.usb.driver.borrow(), Some("usbhid"));
    // The triggers a game left stiff are free before the system has it.
    assert_eq!(*c.log.borrow(), ["take", "write off", "release", "connect"]);
    assert_eq!(c.book.read().healed, 1);
}

/// A bug report carries this: words and counts, nothing that names the controller or its owner.
#[test]
fn the_state_names_no_one() {
    let mut s = Book::new().read();
    s.model = Some("DualSense");
    s.last_error = Some(Failure {
        step: "read",
        error: error_name(&os(libc::ESHUTDOWN)),
    });
    let text = serde_json::to_string(&s).unwrap();
    assert!(text.contains("\"error\":\"ESHUTDOWN\""));
    assert!(text.contains("\"state\":\"off\""));
    for word in ["serial", "path", "address", "mac", "/dev"] {
        assert!(!text.contains(word), "{word} in {text}");
    }
}
