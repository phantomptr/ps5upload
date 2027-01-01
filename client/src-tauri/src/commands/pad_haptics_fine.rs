//! When the fine vibration of a PlayStation Portal's own controller may play (#1435), and what a
//! bug report says about it. Only decisions and counts: the sound is pad_haptics_sles.rs, the
//! Android side pad_haptics_android.rs.
//!
//! The way in was found by someone with a Portal (firmware 7.3.0, Android 13): sound with the
//! channel mask 0x30000003 (left, right, haptic B, haptic A) is split by the system, the first two
//! to the speaker, the haptic two to the controller. Nobody here has a Portal.
//!
//! **A player that was created is no proof by itself**, and haptics must never be heard from a
//! speaker. An app cannot ask where its sound went, so all of this has to be true first:
//!  - the device calls itself a PlayStation ([`Sound::portal`]), the only one with this route;
//!  - Android says it can play haptic channels at all;
//!  - Android lists the controller's own sound card, as a bug report from a Portal shows it: on
//!    USB, "USB-Audio - Wireless Controller", 2 channels (a DualSense bought by itself has 4 and
//!    another name, and is no way to these actuators);
//!  - the kernel's list of sound cards does not say otherwise. Android's own rules keep that list
//!    from apps (sepolicy's `proc_asound`), so not being allowed to read it decides nothing;
//!  - OpenSL ES takes the mask. Android's own refuses it with 4 channels: it knows 2 of the 4 bits
//!    (frameworks/wilhelm, `sles_channel_count_from_mask`), so one that takes it knows haptics.
//!
//! The speaker's two channels are silence in any case. While it plays, the card is looked at four
//! times a second; gone, or the controller not ours any more, and the player is closed.
//!
//! Whether the card stays while the app holds the controller's buttons over USB (pad_usb.rs) is not
//! known. So nothing plays before the app holds it: a card that goes then is seen as missing, and
//! the page makes plain vibration of the haptics for the rest of the stream.

#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

/// How long the system gets to settle after the app took the controller, before its sound card is
/// looked for.
pub const SETTLE: Duration = Duration::from_millis(500);
/// How often the card is looked at.
pub const LOOK_EVERY: Duration = Duration::from_millis(250);
/// How long a controller may be away before the stream goes on without fine vibration.
const AWAY: Duration = Duration::from_secs(5);

/// A sound output on USB, as Android lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsbSound {
    pub channels: Vec<u32>,
    pub rates: Vec<u32>,
    pub name: String,
}

/// What Kotlin says (`PadUsb.sound`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Sound {
    /// Android's brand for the device is "playstation".
    pub portal: bool,
    /// A DualSense (the Portal's own counts as one) is on USB.
    pub pad: bool,
    /// Android can play haptic channels.
    pub haptics: bool,
    pub outputs: Vec<UsbSound>,
}

impl Sound {
    /// The first line: three times 0 or 1. Then a line per output: its channel counts and its
    /// rates (each with commas), and its name, with tabs between.
    pub fn parse(text: &str) -> Sound {
        let mut lines = text.lines();
        let head: Vec<bool> = lines
            .next()
            .unwrap_or_default()
            .split(' ')
            .map(|w| w == "1")
            .collect();
        let flag = |i: usize| head.get(i).copied().unwrap_or(false);
        let numbers = |s: &str| s.split(',').filter_map(|n| n.parse().ok()).collect();
        Sound {
            portal: flag(0),
            pad: flag(1),
            haptics: flag(2),
            outputs: lines
                .filter_map(|l| {
                    let mut f = l.splitn(3, '\t');
                    Some(UsbSound {
                        channels: numbers(f.next()?),
                        rates: numbers(f.next()?),
                        name: f.next()?.to_string(),
                    })
                })
                .collect(),
        }
    }

    /// The switch is worth showing: a Portal with its controller there.
    pub fn offered(&self) -> bool {
        self.portal && self.pad
    }

    fn cards(&self) -> impl Iterator<Item = &UsbSound> {
        self.outputs.iter().filter(|o| is_portal_card(&o.name))
    }
}

/// The controller inside the Portal. One bought by itself is a "DualSense Wireless Controller".
fn is_portal_card(name: &str) -> bool {
    name.trim_end().ends_with("Wireless Controller") && !name.contains("DualSense")
}

/// The kernel's own list of sound cards (/proc/asound/cards).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kernel {
    Card,
    NoCard,
    /// This app may not read it.
    Hidden,
}

impl Kernel {
    pub fn of(cards: Option<&str>) -> Kernel {
        // " 3 [Controller     ]: USB-Audio - Wireless Controller", then a line with more.
        let mut heads = cards
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.split_once("]: "))
            .peekable();
        // The device's own speaker is a card too: an empty list is one that was not shown.
        if heads.peek().is_none() {
            Kernel::Hidden
        } else if heads.any(|(_, name)| is_portal_card(name)) {
            Kernel::Card
        } else {
            Kernel::NoCard
        }
    }

    fn name(self) -> &'static str {
        match self {
            Kernel::Card => "yes",
            Kernel::NoCard => "no",
            Kernel::Hidden => "not readable",
        }
    }
}

/// Everything known about the way to the controller, at one moment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Facts {
    pub sound: Sound,
    pub kernel: Kernel,
}

/// Whether a player may be made; if not, why.
pub fn may_play(f: &Facts) -> Result<(), &'static str> {
    if !f.sound.portal {
        return Err("not a Portal");
    }
    if !f.sound.haptics {
        return Err("Android plays no haptic channels here");
    }
    still_there(f)?;
    let right = |o: &UsbSound| {
        !o.channels.is_empty() && o.channels.iter().all(|&c| c == 2) && o.rates.contains(&48000)
    };
    if !f.sound.cards().any(right) {
        return Err("the sound card is not as on a Portal");
    }
    Ok(())
}

/// Whether the card is still there. Less is asked than before the start: Android may describe a
/// card in use differently.
pub fn still_there(f: &Facts) -> Result<(), &'static str> {
    if f.sound.cards().next().is_none() {
        return Err("no sound card of the controller");
    }
    if f.kernel == Kernel::NoCard {
        return Err("the kernel has no sound card of the controller");
    }
    Ok(())
}

/// How the app stands with the controller (pad_usb.rs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Link {
    /// The reader was started for this stream. Before that, `state` is the last stream's.
    pub started: bool,
    /// The app is in front.
    pub front: bool,
    /// `UsbPadState::state`.
    pub state: &'static str,
}

/// What the haptics do now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// Nothing plays, and nothing else should: the controller is not ours yet, or for a while.
    Waiting,
    Playing,
    /// Plain vibration for the rest of the stream, and why.
    Over(&'static str),
}

/// A player that can fail while it plays.
pub trait Plays {
    fn failed(&self) -> bool;
}

/// One stream's fine vibration: at most one player, which is closed (dropped) as soon as it may
/// not play.
pub struct Session<P> {
    player: Option<P>,
    held_since: Option<Instant>,
    away_since: Option<Instant>,
}

impl<P: Plays> Session<P> {
    pub fn new() -> Self {
        Session {
            player: None,
            held_since: None,
            away_since: None,
        }
    }

    /// Look at where things stand and do what follows from it.
    pub fn tick(
        &mut self,
        now: Instant,
        link: Link,
        look: impl FnOnce() -> Facts,
        open: impl FnOnce() -> Result<P, u32>,
    ) -> Phase {
        let phase = self.next(now, link, look, open);
        if phase != Phase::Playing {
            self.player = None;
        }
        phase
    }

    fn next(
        &mut self,
        now: Instant,
        link: Link,
        look: impl FnOnce() -> Facts,
        open: impl FnOnce() -> Result<P, u32>,
    ) -> Phase {
        if !link.started {
            return Phase::Waiting;
        }
        if !link.front || link.state == "paused" {
            (self.held_since, self.away_since) = (None, None);
            return Phase::Waiting;
        }
        match link.state {
            "held" => self.away_since = None,
            "looking" | "asking" => {
                self.held_since = None;
                let since = *self.away_since.get_or_insert(now);
                return if now - since < AWAY {
                    Phase::Waiting
                } else {
                    Phase::Over("the controller is gone")
                };
            }
            "off" => return Phase::Over("the app gave the controller back"),
            _ => return Phase::Over("the app could not hold the controller"),
        }
        let since = *self.held_since.get_or_insert(now);
        if let Some(p) = &self.player {
            return if let Err(why) = still_there(&look()) {
                Phase::Over(why)
            } else if p.failed() {
                Phase::Over("the sound stopped")
            } else {
                Phase::Playing
            };
        }
        if now - since < SETTLE {
            return Phase::Waiting;
        }
        if let Err(why) = may_play(&look()) {
            return Phase::Over(why);
        }
        match open() {
            Ok(p) => {
                count(|r| r.players_created += 1);
                self.player = Some(p);
                Phase::Playing
            }
            Err(code) => {
                count(|r| r.player_error = Some(code));
                Phase::Over("Android refused the player")
            }
        }
    }
}

/// For a bug report: counts and words, for the stream now playing or the last one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct FineReport {
    /// A Portal with its controller there: the switch shows.
    pub offered: bool,
    /// The switch as the last stream with a controller on USB started; null before one.
    pub switch_on: Option<bool>,
    /// "off", "waiting", "playing" or "plain" (fell back to plain vibration).
    pub state: &'static str,
    /// Android lists the controller's sound card, and the kernel does ("yes", "no", "not readable");
    /// null: not looked at.
    pub card: Option<bool>,
    pub kernel_card: Option<&'static str>,
    pub players_created: u32,
    /// What OpenSL ES answered when it refused (`SLresult`; 2000 and up: our own, see
    /// pad_haptics_sles.rs).
    pub player_error: Option<u32>,
    /// The console's 10 ms frames: played, dropped because too many had come, and left out because
    /// the plain motors ran or the controller was not ours at that moment.
    pub frames_played: u64,
    pub frames_dropped: u64,
    pub frames_left_out: u64,
    /// Why there is plain vibration instead.
    pub why: Option<&'static str>,
}

static REPORT: Mutex<Option<FineReport>> = Mutex::new(None);
/// Counted at 48 kHz, where they are played and dropped.
static PLAYED: AtomicU64 = AtomicU64::new(0);
static DROPPED: AtomicU64 = AtomicU64::new(0);
static LEFT_OUT: AtomicU64 = AtomicU64::new(0);
/// Played samples (a side) in one of the console's frames: 10 ms.
const PER_FRAME: u64 = super::OUT_RATE as u64 / 100;

pub fn count<R>(f: impl FnOnce(&mut FineReport) -> R) -> R {
    let mut r = REPORT.lock().unwrap_or_else(|e| e.into_inner());
    f(r.get_or_insert_with(|| FineReport {
        state: "off",
        ..FineReport::default()
    }))
}

pub fn count_played(samples: usize) {
    PLAYED.fetch_add(samples as u64, Ordering::Relaxed);
}

pub fn count_dropped(samples: usize) {
    DROPPED.fetch_add(samples as u64, Ordering::Relaxed);
}

pub fn count_left_out() {
    LEFT_OUT.fetch_add(1, Ordering::Relaxed);
}

/// A stream with a controller on USB starts: count from nothing.
pub fn begin(switch_on: bool) {
    for c in [&PLAYED, &DROPPED, &LEFT_OUT] {
        c.store(0, Ordering::Relaxed);
    }
    count(|r| {
        *r = FineReport {
            offered: r.offered,
            switch_on: Some(switch_on),
            state: "off",
            ..FineReport::default()
        }
    });
}

/// Write down what was seen of the card.
pub fn saw(f: &Facts) {
    count(|r| {
        r.offered = f.sound.offered();
        r.card = Some(f.sound.cards().next().is_some());
        r.kernel_card = Some(f.kernel.name());
    });
}

pub fn report() -> FineReport {
    let mut r = count(|r| r.clone());
    r.frames_played = PLAYED.load(Ordering::Relaxed) / PER_FRAME;
    r.frames_dropped = DROPPED.load(Ordering::Relaxed) / PER_FRAME;
    r.frames_left_out = LEFT_OUT.load(Ordering::Relaxed);
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    /// As the bug report from a Portal on firmware 7.3.0 lists it (#1435), the other output being
    /// its wireless adapter.
    const PORTAL: &str = "1 1 1\n2\t48000\tUSB-Audio - Wireless Controller\n\t\tUSB-Audio - PlayStation Link Adapter\n";
    const CARDS: &str = " 0 [bengalqrdsndcar]: bengal-qrd-snd- - bengal-qrd-snd-card\n                      bengal-qrd-snd-card\n 3 [Controller     ]: USB-Audio - Wireless Controller\n                      Sony Interactive Entertainment Wireless Controller at usb-1.1, full speed\n";

    fn facts(text: &str, kernel: Kernel) -> Facts {
        Facts {
            sound: Sound::parse(text),
            kernel,
        }
    }

    #[test]
    fn a_portals_sound_is_read_and_may_play() {
        let s = Sound::parse(PORTAL);
        assert!(s.portal && s.pad && s.haptics && s.offered());
        assert_eq!(s.outputs.len(), 2);
        assert_eq!(
            (&s.outputs[0].channels, &s.outputs[0].rates),
            (&vec![2], &vec![48000])
        );
        assert!(s.outputs[1].channels.is_empty());
        assert_eq!(may_play(&facts(PORTAL, Kernel::Card)), Ok(()));
        // Android's own rules keep the kernel's list from apps.
        assert_eq!(may_play(&facts(PORTAL, Kernel::Hidden)), Ok(()));
    }

    #[test]
    fn anything_else_stays_with_plain_vibration() {
        let no = |text: &str| may_play(&facts(text, Kernel::Hidden)).unwrap_err();
        assert_eq!(no(""), "not a Portal");
        // A phone with a DualSense on a cable, whose own sound would go to the phone's speaker.
        let phone = "0 1 1\n4\t48000\tUSB-Audio - DualSense Wireless Controller\n";
        assert_eq!(no(phone), "not a Portal");
        assert!(!Sound::parse(phone).offered());
        // A DualSense bought by itself, on the Portal's own USB port.
        assert_eq!(
            no(&phone.replacen('0', "1", 1)),
            "no sound card of the controller"
        );
        assert_eq!(
            no(&PORTAL.replacen("1 1 1", "1 1 0", 1)),
            "Android plays no haptic channels here"
        );
        // Asleep, the controller and its card are gone.
        assert_eq!(no("1 0 1\n"), "no sound card of the controller");
        for other in ["4", "2,4", ""] {
            assert_eq!(
                no(&PORTAL.replacen("\n2\t", &format!("\n{other}\t"), 1)),
                "the sound card is not as on a Portal",
                "{other:?}"
            );
        }
        assert_eq!(
            may_play(&facts(PORTAL, Kernel::NoCard)),
            Err("the kernel has no sound card of the controller")
        );
    }

    #[test]
    fn the_kernels_cards() {
        assert_eq!(Kernel::of(Some(CARDS)), Kernel::Card);
        let without = CARDS.split(" 3 [").next();
        assert_eq!(Kernel::of(without), Kernel::NoCard);
        for hidden in [None, Some(""), Some("--- no soundcards ---\n")] {
            assert_eq!(Kernel::of(hidden), Kernel::Hidden, "{hidden:?}");
        }
    }

    /// A player that says when it is closed.
    struct Fake {
        open: Rc<Cell<u32>>,
        broken: Rc<Cell<bool>>,
    }
    impl Plays for Fake {
        fn failed(&self) -> bool {
            self.broken.get()
        }
    }
    impl Drop for Fake {
        fn drop(&mut self) {
            self.open.set(self.open.get() - 1);
        }
    }

    struct Bench {
        session: Session<Fake>,
        open: Rc<Cell<u32>>,
        broken: Rc<Cell<bool>>,
        made: u32,
        now: Instant,
        facts: Facts,
    }

    impl Bench {
        fn new() -> Self {
            Bench {
                session: Session::new(),
                open: Rc::default(),
                broken: Rc::default(),
                made: 0,
                now: Instant::now(),
                facts: facts(PORTAL, Kernel::Hidden),
            }
        }
        /// One look `ms` later.
        fn at(&mut self, ms: u64, front: bool, state: &'static str) -> Phase {
            self.now += Duration::from_millis(ms);
            let (open, broken, made) = (&self.open, &self.broken, &mut self.made);
            let link = Link {
                started: true,
                front,
                state,
            };
            let phase = self.session.tick(
                self.now,
                link,
                || self.facts.clone(),
                || {
                    *made += 1;
                    open.set(open.get() + 1);
                    Ok(Fake {
                        open: open.clone(),
                        broken: broken.clone(),
                    })
                },
            );
            // The one rule: a player exists exactly while it plays.
            assert_eq!(self.open.get(), u32::from(phase == Phase::Playing));
            phase
        }
        fn playing() -> Self {
            let mut b = Bench::new();
            assert_eq!(b.at(0, true, "held"), Phase::Waiting);
            assert_eq!(b.at(600, true, "held"), Phase::Playing);
            b
        }
    }

    #[test]
    fn plays_only_while_the_app_holds_the_controller() {
        let mut b = Bench::new();
        assert_eq!(b.at(0, true, "looking"), Phase::Waiting);
        assert_eq!(b.at(1000, true, "held"), Phase::Waiting, "settling");
        assert_eq!(b.at(250, true, "held"), Phase::Waiting);
        assert_eq!(b.at(250, true, "held"), Phase::Playing);
        assert_eq!(b.at(250, true, "held"), Phase::Playing);
        assert_eq!(b.made, 1, "one player, not one a look");
    }

    #[test]
    fn the_last_streams_state_says_nothing_about_this_one() {
        let mut b = Bench::new();
        let link = Link {
            started: false,
            front: true,
            state: "failed",
        };
        let phase = b.session.tick(
            b.now + Duration::from_secs(60),
            link,
            || unreachable!(),
            || unreachable!(),
        );
        assert_eq!(phase, Phase::Waiting);
    }

    #[test]
    fn a_card_that_goes_ends_it_at_once() {
        let mut b = Bench::playing();
        b.facts = facts("1 1 1\n", Kernel::Hidden);
        assert_eq!(
            b.at(250, true, "held"),
            Phase::Over("no sound card of the controller")
        );
        let mut b = Bench::playing();
        b.facts.kernel = Kernel::NoCard;
        assert!(matches!(b.at(250, true, "held"), Phase::Over(_)));
        let mut b = Bench::playing();
        b.broken.set(true);
        assert_eq!(b.at(250, true, "held"), Phase::Over("the sound stopped"));
        // A card in use that Android no longer describes in full is still there.
        let mut b = Bench::playing();
        b.facts = facts(&PORTAL.replacen("2\t48000", "\t", 1), Kernel::Hidden);
        assert_eq!(b.at(250, true, "held"), Phase::Playing);
    }

    #[test]
    fn a_card_that_goes_as_the_controller_is_taken_never_plays() {
        let mut b = Bench::new();
        b.facts = facts("1 1 1\n", Kernel::Hidden);
        assert_eq!(b.at(0, true, "held"), Phase::Waiting);
        assert!(matches!(b.at(600, true, "held"), Phase::Over(_)));
        assert_eq!(b.made, 0);
    }

    #[test]
    fn stops_in_the_background_and_plays_again_in_front() {
        let mut b = Bench::playing();
        // The app leaves: before the controller is even given back.
        assert_eq!(b.at(1, false, "held"), Phase::Waiting);
        assert_eq!(b.at(1, false, "paused"), Phase::Waiting);
        assert_eq!(b.at(3_600_000, false, "paused"), Phase::Waiting);
        assert_eq!(b.at(1, true, "paused"), Phase::Waiting);
        assert_eq!(b.at(100, true, "held"), Phase::Waiting, "settling again");
        assert_eq!(b.at(500, true, "held"), Phase::Playing);
        assert_eq!(b.made, 2);
    }

    #[test]
    fn a_controller_that_is_gone_or_not_ours_ends_it() {
        let mut b = Bench::playing();
        assert_eq!(b.at(1, true, "looking"), Phase::Waiting);
        assert_eq!(b.at(4000, true, "looking"), Phase::Waiting);
        assert_eq!(
            b.at(1500, true, "looking"),
            Phase::Over("the controller is gone")
        );
        for state in ["off", "refused", "cannot_open", "busy", "silent", "failed"] {
            let mut b = Bench::playing();
            assert!(matches!(b.at(1, true, state), Phase::Over(_)), "{state}");
        }
    }

    #[test]
    fn a_refused_player_is_written_down() {
        let mut b = Bench::new();
        let link = Link {
            started: true,
            front: true,
            state: "held",
        };
        let f = b.facts.clone();
        b.session.tick(b.now, link, || f.clone(), || Err(2));
        let phase = b
            .session
            .tick(b.now + SETTLE, link, || f.clone(), || Err(2));
        assert_eq!(phase, Phase::Over("Android refused the player"));
        assert_eq!(report().player_error, Some(2));
    }

    #[test]
    fn the_report_names_no_device() {
        let v = serde_json::to_value(FineReport::default()).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "card",
                "frames_dropped",
                "frames_left_out",
                "frames_played",
                "kernel_card",
                "offered",
                "player_error",
                "players_created",
                "state",
                "switch_on",
                "why"
            ]
        );
    }
}
