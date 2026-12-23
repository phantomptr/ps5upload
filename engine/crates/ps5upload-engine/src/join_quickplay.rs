//! Quick Play (13.1.12): players choose who they are on the PS5's own "Who's using this
//! controller?" picker (Quick Play, a free guest, any free profile) instead of the host giving
//! each one a user first. What keeps it safe and easy:
//!
//! * **One picker at a time.** Only one player per console is picking (their pad passes PS, the
//!   picker is theirs); the others wait their turn with a quiet pad (nothing of theirs reaches the
//!   PS5) and hear their place in line. A turn ends when they have a user, leave, are taken back,
//!   or after [`super::PICK_TURN_MAX`] with no pick (then "hasn't picked yet" until the host's
//!   Try again).
//! * **While picking only what chooses goes:** the d-pad, the left stick, ✕ and ○; PS once to
//!   bring the picker up (again after ○ closed it). Nothing else, never OPTIONS.
//! * **Users in use are protected.** The helper reads who sits in each pad about once a second
//!   (`vpad.hb` `user`, [`super::link::Event::Seen`]): a pad that lands on the host's own user or
//!   one another player's controller uses is closed at once and made again with nobody on it, so
//!   the picker shows again; the player hears "That's the host's profile. Choose Quick Play."
//!   After [`super::WRONG_PICKS_MAX`] in [`super::WRONG_PICK_WINDOW`] their controller stays off
//!   until the host gives it back. A pad made for the host's user reads that user before anyone
//!   picks, so a pick of it there is only seen when Remote Play ends ([`Party::blame_pick`]); the
//!   room then waits and the host is offered "Restart with the same settings" (13.1.13: never by
//!   itself, [`restart_route`]). Or sooner: a ✕ that reached the
//!   picker (after their PS did) with the pad still in the host's user [`HOST_PICK_CHECK`] later
//!   is taken as that pick ([`QuickPick::saw_cross`]).
//! * **Users are kept.** A user a player picked is theirs: their pad is made again in it (Give
//!   controller back, a rejoin within the return window, a helper restart) with no picker. A
//!   Quick Play guest left signed in by an earlier player is given to the next one who needs a
//!   user (the PS5 has at most 4 users signed in).
//! * **Take back.** The host takes one player's controller (they stay and can watch) or all of
//!   them, and gives it back.
//!
//! 13.1.13, after a pick of the host's profile ended Remote Play on a PS5 Pro (FW 13.60):
//!
//! * **Auto-seat first.** When a player's turn comes and a free user is signed in (a Quick Play
//!   guest left by an earlier player, or a local user with no PlayStation account, never the
//!   host's), their pad is made in it at once: no picker ([`Party::free_user`]).
//! * **The guarded picker.** Otherwise the picker's cursor is followed ([`Cursor`]) and ✕ never
//!   reaches the PS5 while it may be on the host's profile; the undo above stays as a last resort.
//!
//! The engine can also pick for a player (`PS5UPLOAD_QUICKPLAY_AUTO`, off by default): their PS
//! press starts a scripted run of presses ([`parse_script`]), logged step by step.

use super::*;

/// After a picking player's ✕ reached the picker, a pad still in the host's user (unchanged
/// since it was made) this much later is taken as a pick of the host's profile: Quick Play
/// makes a new user, a free guest is another one, so either would have changed it by now.
pub(crate) const HOST_PICK_CHECK: Duration = Duration::from_secs(3);

/// What a player picking a user has taken from their input: everything but the d-pad, ✕, ○ and
/// PS (PS goes through only as [`QuickPick::ps_pass`] says).
pub(crate) const PICK_STRIP: u32 =
    !(DPAD | vpad::button::CROSS | vpad::button::CIRCLE | vpad::button::PS);

// ── The guarded picker (13.1.13) ────────────────────────────────────────────────────────────────
//
// "Who's using this controller?" is one row: [Add User] [the host's profile] [other users…].
// Verified on a PS5 Pro, FW 13.60, 2026-12-06: the cursor STARTS ON THE HOST'S PROFILE, and ✕ on
// it moves the host's user to the player's pad, which ends Remote Play for everyone at once (too
// late for any undo). So while a player picks, the engine follows where the cursor can be and
// never lets a ✕ through while it may be on the host's profile.
//
// What reaches the PS5 is exactly what is counted: the left stick is turned into d-pad presses
// here (one step per push, until it comes back near the middle) and the stick itself is sent
// centred. The cursor is kept as a range of places it can be (the PS5 repeats a held direction;
// the row's ends stop it), relative to the host's profile.

/// Where the cursor starts, relative to the host's profile (verified FW 13.60, 2026-12-06: on it).
pub(crate) const PICKER_START: i32 = 0;
/// The left end of the row: Add User, one left of the host's profile (FW 13.60, 2026-12-06).
pub(crate) const PICKER_LEFT_END: i32 = -1;
/// Users a PS5 holds at most: the row's right end when the engine does not know the users.
pub(crate) const PICKER_USERS_MAX: i32 = 16;
/// A direction held this long is taken as repeated by the PS5 (any number of steps).
pub(crate) const PICKER_HOLD_REPEAT: Duration = Duration::from_millis(400);
/// How long the player is told a ✕ was held back.
pub(crate) const PICKER_BLOCK_SHOWN: Duration = Duration::from_secs(6);
/// The stick counts as a step past this far from the middle, and is ready for the next once back
/// within [`STICK_REARM`].
const STICK_STEP: u8 = 64;
const STICK_REARM: u8 = 32;

/// Where the picker's cursor can be, relative to the host's profile (0): somewhere in `lo..=hi`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Cursor {
    pub(crate) lo: i32,
    pub(crate) hi: i32,
    /// A ✕ went through off the host's profile: the row is left (Add User's menu, or a user
    /// picked); ✕ is free until ○ or PS brings the row back. `row` is where it was then.
    pub(crate) past_row: bool,
    row: (i32, i32),
    /// The direction (d-pad bits) held now and since when; whether its repeat was counted.
    held: u32,
    held_since: Option<Instant>,
    repeated: bool,
    /// The ✕ held now was held back (a press goes through or is held back as a whole).
    pub(crate) cross_blocked: bool,
    cross_down: bool,
    circle_down: bool,
    /// When a ✕ was last held back (the player is told for [`PICKER_BLOCK_SHOWN`]).
    pub(crate) blocked_at: Option<Instant>,
    /// The stick's direction as d-pad bits, latched until it comes back near the middle.
    stick: u32,
}

impl Default for Cursor {
    fn default() -> Self {
        Cursor {
            lo: PICKER_START,
            hi: PICKER_START,
            past_row: false,
            row: (PICKER_START, PICKER_START),
            held: 0,
            held_since: None,
            repeated: false,
            cross_blocked: false,
            cross_down: false,
            circle_down: false,
            blocked_at: None,
            stick: 0,
        }
    }
}

impl Cursor {
    /// The cursor may be on the host's profile now (a ✕ is held back).
    pub(crate) fn on_host(&self) -> bool {
        !self.past_row && self.lo <= 0 && 0 <= self.hi
    }

    /// The row shows again (○ back to it or the picker closed, PS brought it up): where it was,
    /// and the host's profile too (where a new picker starts).
    pub(crate) fn row_again(&mut self) {
        let (lo, hi) = if self.past_row {
            self.row
        } else {
            (self.lo, self.hi)
        };
        self.lo = lo.min(PICKER_START);
        self.hi = hi.max(PICKER_START);
        self.past_row = false;
    }

    /// The left stick as d-pad presses: the latched direction goes into `st.buttons` and the
    /// stick is sent centred (what the PS5 sees is what is counted).
    pub(crate) fn stick_to_dpad(&mut self, st: &mut PadState) {
        let c = vpad::STICK_CENTER;
        let dist = |v: u8| v.abs_diff(c);
        let pick = |v: u8, neg: u32, pos: u32, latched: u32| -> u32 {
            if dist(v) >= STICK_STEP {
                if v < c {
                    neg
                } else {
                    pos
                }
            } else if dist(v) > STICK_REARM {
                latched & (neg | pos)
            } else {
                0
            }
        };
        let x = pick(st.lx, vpad::button::LEFT, vpad::button::RIGHT, self.stick);
        let y = pick(st.ly, vpad::button::UP, vpad::button::DOWN, self.stick);
        self.stick = x | y;
        st.buttons |= self.stick;
        st.lx = c;
        st.ly = c;
    }

    /// One input state while the row may show (`buttons` with the stick as the d-pad already).
    /// `right_lo`/`right_hi`: how many places right of the host's profile the row surely has and
    /// may have. A line for the log when ✕ was pressed.
    pub(crate) fn saw(
        &mut self,
        buttons: u32,
        right_lo: i32,
        right_hi: i32,
        now: Instant,
    ) -> Option<String> {
        use vpad::button as b;
        let circle = buttons & b::CIRCLE != 0;
        if circle && !self.circle_down {
            // Back to the row (or the picker closed and comes back on the host's profile).
            self.row_again();
        }
        self.circle_down = circle;
        let dir = buttons & (b::LEFT | b::RIGHT);
        if !self.past_row {
            if dir != self.held {
                if dir == b::LEFT {
                    self.lo = (self.lo - 1).max(PICKER_LEFT_END);
                    self.hi = (self.hi - 1).max(PICKER_LEFT_END);
                } else if dir == b::RIGHT {
                    self.lo = (self.lo + 1).min(right_lo.max(PICKER_START));
                    self.hi = (self.hi + 1).min(right_hi.max(PICKER_START));
                }
                self.held = dir;
                self.held_since = (dir != 0).then_some(now);
                self.repeated = false;
            } else if dir != 0
                && !self.repeated
                && self
                    .held_since
                    .is_some_and(|t| now.saturating_duration_since(t) >= PICKER_HOLD_REPEAT)
            {
                // Held: the PS5 repeats it, any number of steps, to the row's end.
                self.repeated = true;
                if dir == b::LEFT {
                    self.lo = PICKER_LEFT_END;
                } else {
                    self.hi = right_hi.max(PICKER_START);
                }
            }
        } else {
            self.held = dir;
        }
        let cross = buttons & b::CROSS != 0;
        let new_cross = cross && !self.cross_down;
        self.cross_down = cross;
        if !cross {
            self.cross_blocked = false;
        }
        if !new_cross {
            return None;
        }
        if self.on_host() {
            self.cross_blocked = true;
            self.blocked_at = Some(now);
            return Some(format!(
                "pressed ✕ while the cursor may be on the host's profile (places {}..{} from it): held back",
                self.lo, self.hi
            ));
        }
        self.cross_blocked = false;
        if self.past_row {
            return None;
        }
        Some(format!(
            "pressed ✕ off the host's profile (places {}..{} from it, {}): not held back for it",
            self.lo,
            self.hi,
            if self.hi < 0 {
                "Add User"
            } else {
                "another user"
            }
        ))
    }

    /// A new ✕ press reached the PS5 (no rule held it back): on the row it chose a tile off the
    /// host's profile, so the row is left until ○ or PS bring it back.
    pub(crate) fn went_through(&mut self) {
        if !self.past_row && !self.on_host() {
            self.past_row = true;
            self.row = (self.lo, self.hi);
        }
    }
}

/// One guest's Quick Play state.
#[derive(Debug, Default)]
pub(crate) struct QuickPick {
    /// When their pad was made with nobody on it (their place in the picking turns).
    pub(crate) queued_at: Option<Instant>,
    /// Their turn ran out with no pick: quiet until the host's Try again.
    pub(crate) timed_out: bool,
    /// Wrong picks (a user in use) in the last [`WRONG_PICK_WINDOW`], and the last one: when,
    /// and whether it was the host's own user.
    wrong: VecDeque<Instant>,
    pub(crate) last_wrong: Option<(Instant, bool)>,
    /// Too many wrong picks: no controller until the host gives it back.
    pub(crate) stopped: bool,
    /// The host took their controller back (they stay and can watch).
    pub(crate) taken_back: bool,
    /// The user they had before a take back: Give controller back seats them in it again.
    pub(crate) had: Option<Assigned>,
    /// Their pad is being made again: still picking (the turn stays theirs).
    pub(crate) remaking: bool,
    /// PS went through once for this picker: it waits for ○ (the picker may be closed) or a new
    /// pad before it goes through again.
    ps_spent: bool,
    /// Their PS went through and the picker has not been closed since (○ on its row closes it; ○ in
    /// Add User's menu goes back to the row): the apps ask for PS until then (`needs_ps`).
    ps_done: bool,
    /// The PS press now held goes through.
    pub(crate) ps_pass: bool,
    circle_down: bool,
    /// The helper's last reading of who sits in their pad, and the user it was made for.
    pub(crate) seen: Option<u32>,
    made_for: Option<u32>,
    /// The reading showed a user other than the one the pad was made for since it was made.
    pub(crate) seen_other: bool,
    /// When the pad was last made (the log's "ms after the pad was made").
    made_at: Option<Instant>,
    /// The engine drives the picker for them now (`PS5UPLOAD_QUICKPLAY_AUTO`), and a run is due.
    pub(crate) scripted: bool,
    pub(crate) script_due: bool,
    /// Their ✕ reached the picker then, on their turn, after their PS did: the pad still in the
    /// host's user [`HOST_PICK_CHECK`] later is a pick of it ([`Party::check_host_picks`]).
    host_check_at: Option<Instant>,
    /// Where the picker's cursor can be ([`Cursor`]): ✕ is held back while it may be on the
    /// host's profile.
    pub(crate) cursor: Cursor,
}

impl QuickPick {
    /// Their pad was made (or made again) now.
    pub(crate) fn made(&mut self, now: Instant) {
        self.cursor = Cursor::default();
        self.made_at = Some(now);
        self.seen = None;
        self.made_for = None;
        self.seen_other = false;
        self.remaking = false;
        self.ps_spent = false;
        self.ps_done = false;
        self.ps_pass = false;
        self.scripted = false;
        self.script_due = false;
        self.host_check_at = None;
    }

    /// A player's input with the press already passed or held (`cross_through`: a new ✕ press
    /// that reached the PS5), `picking`: on their picking turn. A ✕ that reached the picker after
    /// their PS did starts the host-profile check; ○, or anything outside the turn, ends it.
    pub(crate) fn saw_cross(
        &mut self,
        buttons: u32,
        cross_through: bool,
        picking: bool,
        now: Instant,
    ) {
        if !picking || buttons & vpad::button::CIRCLE != 0 {
            self.host_check_at = None;
        } else if cross_through && self.ps_spent && !self.scripted {
            self.host_check_at = Some(now);
        }
    }

    /// Nothing of theirs reaches the PS5 now.
    pub(crate) fn quiet(&self) -> bool {
        self.taken_back || self.stopped || self.timed_out || self.scripted
    }

    /// Wrong picks in the window.
    pub(crate) fn wrong_count(&self, now: Instant) -> usize {
        self.wrong
            .iter()
            .filter(|t| now.saturating_duration_since(**t) < WRONG_PICK_WINDOW)
            .count()
    }

    /// One more wrong pick (`host`: of the host's own user): how many in the window now.
    pub(crate) fn count_wrong(&mut self, now: Instant, host: bool) -> usize {
        self.wrong
            .retain(|t| now.saturating_duration_since(*t) < WRONG_PICK_WINDOW);
        self.wrong.push_back(now);
        self.last_wrong = Some((now, host));
        if self.wrong.len() >= WRONG_PICKS_MAX {
            self.stopped = true;
        }
        self.wrong.len()
    }

    /// A wrong pick of that kind was counted under 10 s ago (the pad's reading and the end of
    /// Remote Play may both see one pick).
    pub(crate) fn wrong_lately(&self, now: Instant, host: bool) -> bool {
        self.last_wrong.is_some_and(|(t, h)| {
            h == host && now.saturating_duration_since(t) < Duration::from_secs(10)
        })
    }

    /// Wrong picks, take back and turns forgotten (the host gave the controller back).
    pub(crate) fn fresh(&mut self) {
        self.wrong.clear();
        self.last_wrong = None;
        self.stopped = false;
        self.taken_back = false;
        self.timed_out = false;
        self.queued_at = None;
    }

    /// A picking player's input (`buttons` with the stick as the d-pad): PS goes through once per
    /// picker, on their turn; ○ lets it go through again (the picker may be closed). A line for
    /// the log when PS was pressed.
    pub(crate) fn saw_pick_input(
        &mut self,
        buttons: u32,
        new_ps: bool,
        my_turn: bool,
        auto: bool,
        now: Instant,
    ) -> Option<String> {
        let circle = buttons & vpad::button::CIRCLE != 0;
        if circle && !self.circle_down {
            self.ps_spent = false;
            // (Read before the cursor sees this ○, [`Party::saw_picker`].)
            if !self.cursor.past_row {
                self.ps_done = false;
            }
        }
        self.circle_down = circle;
        if buttons & vpad::button::PS == 0 {
            self.ps_pass = false;
        }
        if !new_ps {
            return None;
        }
        let at = self
            .made_at
            .map(|t| {
                format!(
                    " ({} ms after their pad was made)",
                    now.saturating_duration_since(t).as_millis()
                )
            })
            .unwrap_or_default();
        if !my_turn {
            return Some(format!(
                "pressed PS while waiting their turn to pick: taken{at}"
            ));
        }
        if self.ps_spent {
            return Some(format!(
                "pressed PS while picking: taken (the picker is up; ○ first to press it again){at}"
            ));
        }
        self.ps_spent = true;
        self.ps_done = true;
        if auto {
            self.scripted = true;
            self.script_due = true;
            return Some(format!(
                "pressed PS: PS5Upload picks Quick Play for them (PS5UPLOAD_QUICKPLAY_AUTO){at}"
            ));
        }
        self.ps_pass = true;
        // A picker brought up: it starts on the host's profile.
        self.cursor.row_again();
        Some(format!(
            "pressed PS while picking: sent to the PS5 (the picker shows){at}"
        ))
    }
}

/// One console's picking turns.
#[derive(Debug, Default)]
pub(crate) struct Turns {
    /// Whose turn it is, and since when.
    turn: Option<u64>,
    since: Option<Instant>,
    /// The queue as last logged.
    logged: Vec<u64>,
    /// A player last took the host's own user then: the host is told how to get it back.
    pub(crate) host_fix_at: Option<Instant>,
    /// The user in front's id, as last read (the host's, when the host chose none).
    pub(crate) front_id: Option<u32>,
}

impl Turns {
    /// Whose turn it is now on `p` (the first in [`Party::pick_queue`]).
    pub(crate) fn holder(&self, p: &Party, now: Instant) -> Option<u64> {
        p.pick_queue(now).first().copied()
    }

    /// The turn stays (or goes) to `id`, afresh: their pick was undone, they try again first.
    pub(crate) fn keep_turn(&mut self, id: u64) {
        self.turn = Some(id);
        self.since = Some(Instant::now());
    }

    /// The name of a free Quick Play guest `g` could choose on the picker, while they pick.
    pub(crate) fn free_guest_for(&self, p: &Party, g: &Guest) -> Option<String> {
        if !g.needs_pick(Instant::now()) {
            return None;
        }
        p.free_leftover(g.id).map(|(_, name)| name)
    }
}

/// Quick Play guests seen made on each console (by [`host_key`]): users a player's pick signed in
/// that were not signed in before. One still signed in and on no pad is free for the next player.
static GUEST_USERS: Mutex<Option<HashMap<String, std::collections::HashSet<u32>>>> =
    Mutex::new(None);

fn is_guest_user(console: &str, user: u32) -> bool {
    GUEST_USERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|m| m.get(&host_key(console)))
        .is_some_and(|s| s.contains(&user))
}

/// A Quick Play guest: one a player picked here (remembered until the engine restarts), or a
/// user signed in that is none of the PS5's saved accounts (a guest the PS5 made, whoever made
/// it; the saved list read, else not known).
fn is_temporary(console: &str, user: u32, stored: &[u32]) -> bool {
    is_guest_user(console, user) || (!stored.is_empty() && !stored.contains(&user))
}

pub(crate) fn note_guest_user(console: &str, user: u32) {
    GUEST_USERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .entry(host_key(console))
        .or_default()
        .insert(user);
}

impl Guest {
    /// Still to pick a user on the TV: a player on a pad of their own with nobody chosen for it,
    /// in the room, not taken back or stopped or timed out, and no pick seen yet (a ✕ that may
    /// have picked counts once the pad's reading says so, or after [`PICK_SETTLE`]).
    pub(crate) fn needs_pick(&self, now: Instant) -> bool {
        self.active()
            && !self.viewer()
            && self.player != STREAM_SEAT
            && self.seat_move == SeatMove::No
            && (self.slot_open || self.qp.remaking)
            && self.plays_as.is_none()
            && !self.qp.taken_back
            && !self.qp.stopped
            && !self.qp.timed_out
            && !self.awaits_seat
            && !self.user_gone
            && !(self.playing
                && (self.qp.seen_other
                    || self
                        .picked_at
                        .is_none_or(|t| now.saturating_duration_since(t) >= PICK_SETTLE)))
    }
}

impl Party {
    /// The host's own user's id: the one the host chose, else the one in front.
    pub(crate) fn host_id(&self) -> Option<u32> {
        host_user(&self.console)
            .map(|(id, _)| id)
            .or(self.picks.front_id)
    }

    /// `g`'s own "Who's using this controller?" may be up now: their turn to pick, on a pad of
    /// their own with nobody on it (the guarded picker follows its cursor, [`Cursor`]).
    pub(crate) fn picker_up(&self, g: &Guest, now: Instant) -> bool {
        g.slot_open
            && !g.qp.quiet()
            && !g.qp.remaking
            && g.needs_pick(now)
            && self.picks.holder(self, now) == Some(g.id)
    }

    /// How many places right of the host's profile the picker's row surely has (the other users
    /// signed in) and may have (every other user on the PS5, or [`PICKER_USERS_MAX`] when they
    /// were not read).
    pub(crate) fn picker_right(&self) -> (i32, i32) {
        let host = self.host_id();
        let (signed, stored) = with_seen(&self.console, |s| {
            (
                s.signed_in.iter().map(|u| u.id).collect::<Vec<u32>>(),
                s.stored.iter().map(|(u, _)| *u).collect::<Vec<u32>>(),
            )
        });
        let lo = signed.iter().filter(|u| Some(**u) != host).count() as i32;
        let hi = if stored.is_empty() {
            PICKER_USERS_MAX
        } else {
            let mut all: Vec<u32> = signed.iter().chain(stored.iter()).copied().collect();
            all.sort_unstable();
            all.dedup();
            all.iter().filter(|u| Some(**u) != host).count() as i32
        };
        (lo, hi.max(lo))
    }

    /// The guarded picker's part of a picking player's input (`buttons` with the stick as the
    /// d-pad): where the cursor can be, and whether their ✕ is held back. A line for the log.
    pub(crate) fn saw_picker(&mut self, id: u64, buttons: u32, now: Instant) -> Option<String> {
        let up = self
            .guests
            .iter()
            .find(|g| g.id == id && g.active() && !g.viewer())
            .is_some_and(|g| self.picker_up(g, now));
        let (lo, hi) = self.picker_right();
        let console = self.console.clone();
        let g = self.guest_mut(id)?;
        if !up {
            g.qp.cursor.cross_blocked = false;
            return None;
        }
        let player = g.player;
        let line = g.qp.cursor.saw(buttons, lo, hi, now)?;
        if g.qp.cursor.cross_blocked {
            // A player mashing ✕ there: one line a second at most.
            return g.cross_log.pass(now).map(|skipped| {
                format!(
                    "join: Player {player} on {console} {line}{}",
                    LogGate::more(skipped)
                )
            });
        }
        Some(format!("join: Player {player} on {console} {line}"))
    }

    /// The users controllers in this room use, but `except`'s: the host's, and each player's
    /// (the one they were given or picked, or read on their pad).
    pub(crate) fn users_in_use(&self, except: u64) -> Vec<u32> {
        let mut v: Vec<u32> = self.host_id().into_iter().collect();
        for g in self
            .guests
            .iter()
            .filter(|g| g.active() && !g.viewer() && g.id != except)
        {
            if let Some((u, _)) = &g.plays_as {
                v.push(*u);
            }
            if let Some(a) = &g.assigned {
                v.push(a.user);
            }
            if let Some(u) = g.qp.seen.filter(|u| *u != 0 && g.qp.seen_other) {
                v.push(u);
            }
        }
        v
    }

    /// A Quick Play guest left signed in by an earlier player and on no pad now (never the
    /// host's, never the one in front): `(id, name)`.
    pub(crate) fn free_leftover(&self, except: u64) -> Option<(u32, String)> {
        let (signed, stored) = with_seen(&self.console, |s| {
            (
                s.signed_in.clone(),
                s.stored.iter().map(|(u, _)| *u).collect::<Vec<u32>>(),
            )
        });
        let used = self.users_in_use(except);
        let host = self.host_id();
        signed
            .iter()
            .filter(|u| {
                !u.foreground
                    && Some(u.id) != host
                    && !used.contains(&u.id)
                    && is_temporary(&self.console, u.id, &stored)
            })
            .map(|u| (u.id, clean_name(Some(&u.name))))
            .next()
    }

    /// Every user signed in, and why each is or isn't free for guest `except` (the log, when a
    /// player gets the picker instead of a user).
    pub(crate) fn free_users_why(&self, except: u64) -> String {
        let (signed, stored) = with_seen(&self.console, |s| {
            (
                s.signed_in.clone(),
                s.stored.iter().map(|(u, _)| *u).collect::<Vec<u32>>(),
            )
        });
        let used = self.users_in_use(except);
        let host = self.host_id();
        if signed.is_empty() {
            return "no signed-in users read yet".into();
        }
        signed
            .iter()
            .map(|u| {
                let why = if Some(u.id) == host {
                    "the host's"
                } else if u.foreground {
                    "in front"
                } else if used.contains(&u.id) {
                    "in use by a player"
                } else if is_temporary(&self.console, u.id, &stored) {
                    "free guest"
                } else if stored.is_empty() {
                    "saved accounts not read"
                } else {
                    "a saved account"
                };
                format!("{:#010x} {why}", u.id)
            })
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// A free user for guest `except`, seated with no picker (13.1.13: auto-seat first): a Quick
    /// Play guest an earlier player left ([`Party::free_leftover`]), else a local user (no
    /// PlayStation account: [`local_users`]) signed in now, never the host's (nor any user when the
    /// host's is not known), never the one in front, never one a controller in this room uses or a
    /// taken-back player keeps. `(id, name, how)`.
    pub(crate) fn free_user(&self, except: u64) -> Option<(u32, String, By)> {
        if let Some((u, name)) = self.free_leftover(except) {
            return Some((u, name, By::Leftover));
        }
        let host = self.host_id()?;
        let local = local_users(&self.console)?;
        let signed = with_seen(&self.console, |s| s.signed_in.clone());
        let mut used = self.users_in_use(except);
        used.extend(
            self.guests
                .iter()
                .filter(|g| g.active() && g.id != except)
                .filter_map(|g| g.qp.had.as_ref().map(|a| a.user)),
        );
        signed
            .iter()
            .filter(|u| {
                !u.foreground && u.id != host && !used.contains(&u.id) && local.contains(&u.id)
            })
            .map(|u| (u.id, clean_name(Some(&u.name)), By::Auto))
            .next()
    }

    /// The players still to pick, in turn: the one whose turn it is first, then by when their
    /// pad was made.
    pub(crate) fn pick_queue(&self, now: Instant) -> Vec<u64> {
        let mut v: Vec<&Guest> = self.guests.iter().filter(|g| g.needs_pick(now)).collect();
        v.sort_by_key(|g| (Some(g.id) != self.picks.turn, g.qp.queued_at, g.id));
        v.into_iter().map(|g| g.id).collect()
    }

    /// Time passes for the turns: one that ran out ends (quiet until Try again), the next player
    /// gets the picker (or a free Quick Play guest at once), queue changes are logged.
    pub(crate) fn tick_turns(&mut self, now: Instant) -> Vec<Effect> {
        let mut fx = self.check_host_picks(now);
        let console = self.console.clone();
        // A turn runs out only while someone else waits for it (alone, they keep it: #720).
        let waiting = self.pick_queue(now).len() > 1;
        if let (Some(id), Some(since), true) = (self.picks.turn, self.picks.since, waiting) {
            if now.saturating_duration_since(since) >= PICK_TURN_MAX {
                if let Some(g) = self
                    .guests
                    .iter_mut()
                    .find(|g| g.id == id && g.needs_pick(now) && !g.qp.remaking && !g.qp.scripted)
                {
                    g.qp.timed_out = true;
                    fx.push(Effect::Log(format!(
                        "join: Player {} on {console} did not pick a user within {} s: their controller is quiet until the host gives them another try",
                        g.player,
                        PICK_TURN_MAX.as_secs()
                    )));
                }
            }
        }
        let queue = self.pick_queue(now);
        let holder = queue.first().copied();
        if holder != self.picks.turn {
            self.picks.turn = holder;
            self.picks.since = holder.map(|_| now);
            if let Some(id) = holder {
                let free = self.free_user(id);
                if let Some(g) = self.guest_mut(id) {
                    g.qp.ps_spent = false;
                    g.qp.ps_done = false;
                    if let (Some((user, name, by)), false) = (free, g.qp.remaking) {
                        // A free user (a Quick Play guest an earlier player left, or a local
                        // user): theirs at once, no picker, nothing passed to the PS5.
                        let a = Assigned {
                            user,
                            name: name.clone(),
                            owner: false,
                            by,
                        };
                        let seat = a.seat(g.player);
                        g.assigned = Some(a);
                        g.qp.remaking = true;
                        if g.slot_open {
                            g.slot_open = false;
                            fx.push(Effect::Link(link::Cmd::Close {
                                slot: g.player,
                                token: g.pad_token.clone(),
                            }));
                        }
                        fx.push(Effect::Remake(id, Some(seat)));
                        fx.push(Effect::Log(format!(
                            "join: Player {} on {console} is given {name} ({user:#010x}), {} (given automatically, no picker)",
                            g.player,
                            given_what(by)
                        )));
                    }
                }
            }
        }
        if queue != self.picks.logged {
            let who = |id: &u64| {
                self.guests
                    .iter()
                    .find(|g| g.id == *id)
                    .map(|g| format!("Player {}", g.player))
                    .unwrap_or_default()
            };
            let rest: Vec<String> = queue.iter().skip(1).map(who).collect();
            fx.push(Effect::Log(format!(
                "join: picking turn on {console}: {} (waiting: {})",
                queue.first().map(who).unwrap_or_else(|| "nobody".into()),
                if rest.is_empty() {
                    "nobody".to_string()
                } else {
                    rest.join(", ")
                }
            )));
            self.picks.logged = queue;
        }
        fx
    }

    /// A pad made in the host's user reads it before anyone picks, so a pick of it changes
    /// nothing there: a picking player whose ✕ reached the picker [`HOST_PICK_CHECK`] ago and
    /// whose pad still sits in the host's user (unchanged since it was made) is taken to have
    /// picked it, and that is undone like a pick seen on the pad. A changed user, ○, leaving or
    /// the turn passing ends the check.
    pub(crate) fn check_host_picks(&mut self, now: Instant) -> Vec<Effect> {
        let mut fx = Vec::new();
        let host = self.host_id();
        let turn = self.picks.turn;
        let console = self.console.clone();
        for i in 0..self.guests.len() {
            let g = &mut self.guests[i];
            let Some(at) = g.qp.host_check_at else {
                continue;
            };
            let still = host.is_some()
                && g.active()
                && !g.viewer()
                && g.slot_open
                && turn == Some(g.id)
                && !g.qp.quiet()
                && !g.qp.seen_other
                && g.qp.seen.is_some()
                && g.qp.seen == host
                && g.plays_as.is_none();
            if !still {
                g.qp.host_check_at = None;
                continue;
            }
            if now.saturating_duration_since(at) < HOST_PICK_CHECK {
                continue;
            }
            g.qp.host_check_at = None;
            let player = g.player;
            let user = g.qp.seen.unwrap_or_default();
            fx.push(Effect::Log(format!(
                "join: Player {player} on {console} pressed ✕ while picking and still sits in the host's user after {} s: taken as the host's profile",
                HOST_PICK_CHECK.as_secs()
            )));
            fx.extend(self.undo_pick(i, user, true, now, None));
        }
        fx
    }

    /// The helper read `user` on Player `slot`'s pad (it was made for `made_for`; the reading was
    /// `seen_ms` old). A pick of a user in use is undone; another pick is theirs from now on.
    pub(crate) fn seen_on_pad(
        &mut self,
        slot: u8,
        user: u32,
        made_for: Option<u32>,
        seen_ms: Option<i64>,
        now: Instant,
    ) -> Vec<Effect> {
        let console = self.console.clone();
        let Some(i) = self
            .guests
            .iter()
            .position(|g| g.active() && !g.viewer() && g.player == slot && g.slot_open)
        else {
            return Vec::new();
        };
        let id = self.guests[i].id;
        let used = self.users_in_use(id);
        let host = self.host_id();
        let signed = with_seen(&console, |s| s.signed_in.clone());
        let stored = with_seen(&console, |s| s.stored.clone());
        let g = &mut self.guests[i];
        let was = g.qp.seen.replace(user);
        g.qp.made_for = made_for;
        let ms = |v: Option<u128>| v.map_or_else(|| "?".to_string(), |v| v.to_string());
        let since =
            g.qp.made_at
                .map(|t| now.saturating_duration_since(t).as_millis());
        let read = seen_ms.filter(|m| *m >= 0).map(|m| m as u128);
        let mut fx = vec![Effect::Log(format!(
            "join: Player {slot}'s pad on {console} sits in user {user:#010x} now (was {}; made for {}; the helper read it {} ms before the engine saw it; {} ms after the pad was made)",
            was.map_or_else(|| "not read".into(), |u| format!("{u:#010x}")),
            made_for.map_or_else(|| "?".into(), |u| format!("{u:#010x}")),
            ms(read),
            ms(since),
        ))];
        if user == 0 {
            return fx;
        }
        let expected = g.plays_as.as_ref().map(|(u, _)| *u);
        if expected == Some(user) {
            return fx;
        }
        let had_other = g.qp.seen_other;
        if made_for != Some(user) {
            g.qp.seen_other = true;
        }
        if was.is_some_and(|w| w != user) || made_for != Some(user) {
            g.qp.host_check_at = None;
        }
        // A pad made for a user reads that user before anyone picks: nothing to tell yet.
        if expected.is_none() && made_for == Some(user) && !had_other {
            return fx;
        }
        let is_host = host == Some(user);
        if is_host || used.contains(&user) {
            fx.extend(self.undo_pick(i, user, is_host, now, read));
            return fx;
        }
        // A fine pick: theirs from now on (a pad made again is seated in it, no picker).
        let known = signed.iter().find(|u| u.id == user);
        let guest = known.is_none() && !stored.iter().any(|(u, _)| *u == user);
        if guest && !signed.is_empty() {
            note_guest_user(&console, user);
        }
        let name = known.map(|u| clean_name(Some(&u.name))).unwrap_or_default();
        g.playing = true;
        g.picked_at.get_or_insert(now);
        g.cross_guard = false;
        if g.assigned.as_ref().is_none_or(|a| a.by != By::Host) {
            let a = Assigned {
                user,
                name: name.clone(),
                owner: false,
                by: By::Picked,
            };
            g.seat = Some(a.seat(g.player));
            g.assigned = Some(a);
            g.plays_as = Some((user, name.clone()));
            fx.push(Effect::Link(link::Cmd::Want {
                slot,
                token: g.pad_token.clone(),
                bind: Some(vpad::Bind { user, owner: false }),
            }));
        }
        fx.push(Effect::Log(format!(
            "join: Player {slot} on {console} picked {} on the TV, {} ms after their pad was made",
            if guest {
                "a Quick Play guest".to_string()
            } else {
                format!("user {user:#010x}")
            },
            ms(since)
        )));
        fx
    }

    /// Guest `i` picked `user`, which the host (`host`) or another player uses: their pad goes at
    /// once and is made again with nobody on it (the picker shows again), unless that was one
    /// wrong pick too many. `read`: how old the helper's reading was when the engine saw it.
    pub(crate) fn undo_pick(
        &mut self,
        i: usize,
        user: u32,
        host: bool,
        now: Instant,
        read: Option<u128>,
    ) -> Vec<Effect> {
        let console = self.console.clone();
        let g = &mut self.guests[i];
        let id = g.id;
        let slot = g.player;
        let n = g.qp.count_wrong(now, host);
        let mut fx = vec![Effect::Link(link::Cmd::Close {
            slot,
            token: g.pad_token.clone(),
        })];
        let close_ms = now.elapsed().as_millis();
        g.slot_open = false;
        g.playing = false;
        g.plays_as = None;
        g.picked_at = None;
        g.cross_guard = true;
        if g.assigned.as_ref().is_some_and(|a| a.by != By::Host) {
            g.assigned = None;
            g.seat = None;
        }
        let whose = if host {
            "the host's own user"
        } else {
            "a user another player's controller uses"
        };
        let timing = format!(
            "the pick was read by the helper {} ms before the engine saw it, the close sent {close_ms} ms after that",
            read.map_or_else(|| "?".into(), |v| v.to_string())
        );
        if g.qp.stopped {
            fx.push(Effect::Log(format!(
                "join: Player {slot} on {console} picked {whose} ({user:#010x}): their pad is closed ({n} wrong picks in 10 min: it stays off until the host gives it back; {timing})"
            )));
        } else {
            g.qp.remaking = true;
            fx.push(Effect::Remake(id, None));
            fx.push(Effect::Log(format!(
                "join: Player {slot} on {console} picked {whose} ({user:#010x}): their pad is closed at once and made again so the picker shows (wrong pick {n} of {WRONG_PICKS_MAX} in 10 min; {timing})"
            )));
        }
        if host {
            self.picks.host_fix_at = Some(now);
        }
        self.picks.keep_turn(id);
        fx
    }

    /// What `g` does now in one word, and what goes with it (GET /api/join's player rows, PS5Upload
    /// Play's, the guest's own status): `pick`, `queue_pos`, `host_picks`, `picked_user`,
    /// `leftover`. A viewer's `pick` is null.
    pub(crate) fn pick_json(&self, g: &Guest, now: Instant) -> serde_json::Value {
        if g.viewer() {
            return serde_json::json!({"pick": null, "queue_pos": null, "host_picks": 0});
        }
        let queue = self.pick_queue(now);
        let pos = queue.iter().position(|x| *x == g.id);
        let wrong =
            g.qp.last_wrong
                .filter(|(t, _)| now.saturating_duration_since(*t) < WRONG_PICK_SHOWN);
        let by = g.assigned.as_ref().map(|a| a.by);
        let word = if g.player == STREAM_SEAT {
            "stream_seat"
        } else if g.qp.taken_back {
            "taken_back"
        } else if g.qp.stopped {
            "stopped"
        } else if g.qp.timed_out {
            "timed_out"
        } else if g.awaits_seat || g.user_gone {
            "waiting_user"
        } else if g.plays_as.is_some() {
            if by == Some(By::Picked) {
                "playing"
            } else {
                "user"
            }
        } else if let Some((_, host)) = wrong {
            if host {
                "host_pick"
            } else {
                "taken_user"
            }
        } else if pos.is_some_and(|p| p > 0) {
            "queued"
        } else if pos == Some(0) || !g.playing {
            "picking"
        } else {
            "playing"
        };
        let picked = g
            .plays_as
            .as_ref()
            .filter(|_| by == Some(By::Picked))
            .map(|(id, name)| {
                let guest = is_guest_user(&self.console, *id) || name.is_empty();
                serde_json::json!({"id": id, "name": if guest { None } else { Some(name) }})
            });
        let user = g
            .plays_as
            .as_ref()
            .map(|(id, name)| serde_json::json!({"id": id, "name": name}));
        // The guarded picker (13.1.13): their picker may be up (`picker`; the apps show the
        // rule at the top and never draw over it), and whether the cursor may be on the host's
        // profile now / a ✕ was just held back for it.
        let picker = self.picker_up(g, now);
        let guard = picker.then(|| {
            let host = host_user(&self.console)
                .map(|(_, n)| n)
                .or_else(|| self.front_user.clone());
            serde_json::json!({
                "on_host": g.qp.cursor.on_host(),
                "blocked": g.qp.cursor.blocked_at.is_some_and(|t| now.saturating_duration_since(t) < PICKER_BLOCK_SHOWN),
                "host": host,
            })
        });
        serde_json::json!({
            "pick": word,
            "queue_pos": (word == "queued").then_some(pos),
            "host_picks": g.qp.wrong_count(now),
            "picked_user": picked,
            "plays_user": user,
            "leftover": by == Some(By::Leftover),
            "auto_given": matches!(by, Some(By::Leftover | By::Auto)) && g.plays_as.is_some(),
            "picker": picker,
            // The PS button brings the picker up and theirs has not gone through yet: the apps say
            // "Press PS" instead of only what never to pick.
            "needs_ps": picker && !g.qp.ps_done,
            "pick_guard": guard,
        })
    }

    /// The room's Quick Play notes for the host: `host_fix` (`{user}` for [`HOST_FIX_SHOWN`] after a
    /// player took the host's own user: at the PS5 or in Remote Play, press PS and pick it) and
    /// `users_full` (the PS5 has 4 users signed in and no free guest while a player needs one).
    pub(crate) fn room_pick_json(&self, now: Instant) -> serde_json::Value {
        let fix = self
            .picks
            .host_fix_at
            .filter(|t| now.saturating_duration_since(*t) < HOST_FIX_SHOWN)
            .map(|_| {
                let name = host_user(&self.console)
                    .map(|(_, n)| n)
                    .or_else(|| self.front_user.clone());
                serde_json::json!({"user": name})
            });
        let signed = with_seen(&self.console, |s| s.signed_in.len());
        let wants = self
            .guests
            .iter()
            .any(|g| g.needs_pick(now) || (g.active() && g.qp.timed_out));
        let full = wants && signed >= USERS_SIGNED_IN_MAX && self.free_user(0).is_none();
        serde_json::json!({"host_fix": fix, "users_full": full})
    }
}

/// `extra`'s fields into `v` (both objects).
pub(crate) fn merge(v: &mut serde_json::Value, extra: serde_json::Value) {
    if let (Some(v), serde_json::Value::Object(e)) = (v.as_object_mut(), extra) {
        v.extend(e);
    }
}

/// A free Quick Play guest for guest `id` (Player `player`) about to get a pad: theirs (logged),
/// as the seat to make the pad in. None: there is none.
pub(crate) fn give_leftover(key: &str, console: &str, id: u64, player: u8) -> Option<SeatProfile> {
    let (seat, by) = with_party(key, |p| {
        let Some((user, name, by)) = p.free_user(id) else {
            crate::log_at!(
                Info,
                "together",
                "join: Player {player} on {console} picks on the TV: no free user ({})",
                p.free_users_why(id)
            );
            return None;
        };
        let g = p.guest_mut(id)?;
        let a = Assigned {
            user,
            name,
            owner: false,
            by,
        };
        let seat = a.seat(player);
        g.assigned = Some(a);
        Some((seat, by))
    })
    .flatten()?;
    crate::log_at!(
        Info,
        "together",
        "join: Player {player} on {console} is given {} ({:#010x}), {} (given automatically, no picker)",
        seat.name,
        seat.user,
        given_what(by)
    );
    Some(seat)
}

/// What a user given with no picker was, for the log.
pub(crate) fn given_what(by: By) -> &'static str {
    match by {
        By::Leftover => "a Quick Play guest an earlier player left signed in",
        By::Auto => "a free local user signed in on the PS5",
        By::Host | By::Picked => "a user",
    }
}

/// Guest `id` plays as a user the host gave them (only that waits when it can't be seated).
pub(crate) fn host_given(key: &str, id: u64) -> bool {
    with_party(key, |p| {
        p.guests
            .iter()
            .any(|g| g.id == id && g.assigned.as_ref().is_some_and(|a| a.by == By::Host))
    })
    .unwrap_or(false)
}

/// Guest `id` has no pad until the host gives it back (taken back, or stopped after wrong picks).
pub(crate) fn no_pad(key: &str, id: u64) -> bool {
    with_party(key, |p| {
        p.guests
            .iter()
            .any(|g| g.id == id && g.active() && !g.viewer() && (g.qp.taken_back || g.qp.stopped))
    })
    .unwrap_or(false)
}

/// Makes guest `id`'s pad again (its close was sent): seated in `seat`, else with nobody on it
/// (the TV's picker shows). Logged with how long the helper took.
pub(crate) async fn remake_pad(console: String, id: u64, seat: Option<SeatProfile>) {
    let key = host_key(&console);
    let Some((player, token)) = with_party(&key, |p| {
        p.guest_mut(id)
            .filter(|g| g.active() && !g.viewer())
            .map(|g| (g.player, g.pad_token.clone()))
    })
    .flatten() else {
        return;
    };
    let t0 = Instant::now();
    let r = open_slot(&console, player, &token, seat.as_ref()).await;
    let ms = t0.elapsed().as_millis();
    if !r.is_ok() {
        let now = Instant::now();
        let fx = with_party(&key, |p| {
            if let Some(g) = p.guest_mut(id) {
                g.qp.remaking = false;
            }
            p.leave(id, "lost", now)
        })
        .unwrap_or_default();
        apply(&console, fx);
        crate::log_at!(
            Info,
            "together",
            "join: Player {player}'s pad on {console} could not be made again ({r:?}) after {ms} ms: let go"
        );
        return;
    }
    let ok = with_party(&key, |p| {
        let g = p
            .guest_mut(id)
            .filter(|g| g.active() && !g.viewer() && !g.qp.taken_back && !g.qp.stopped)?;
        g.slot_open = true;
        g.qp.remaking = false;
        g.pad_made(&r, Some(seat.clone()));
        Some(())
    })
    .flatten()
    .is_some();
    if !ok {
        // Taken back or gone meanwhile: nobody will close it later.
        link::send(
            &console,
            link::Cmd::Close {
                slot: player,
                token,
            },
        );
        return;
    }
    crate::log_at!(
        Info,
        "together",
        "join: Player {player}'s pad on {console} made again in {ms} ms: {}",
        match r {
            link::OpenResult::Seated(u) => format!("seated in user {u:#010x}, no picker"),
            _ => "nobody on it, the TV's picker shows".to_string(),
        }
    );
}

// ── Take back, give back, try again ─────────────────────────────────────────────────────────────

/// The host takes guest `id`'s controller back: their pad goes at once; they stay (and can
/// watch); the user they had is kept for Give controller back. Effects and their player.
fn take_back_one(p: &mut Party, id: u64) -> Result<(Vec<Effect>, u8), &'static str> {
    let console = p.console.clone();
    let g = p.guest_mut(id).filter(|g| g.active()).ok_or("no_guest")?;
    if g.viewer() || g.player == STREAM_SEAT {
        return Err("not_player");
    }
    let mut fx = Vec::new();
    if g.slot_open {
        fx.push(Effect::Link(link::Cmd::Close {
            slot: g.player,
            token: g.pad_token.clone(),
        }));
        g.slot_open = false;
    }
    if g.assigned.is_some() {
        g.qp.had = g.assigned.clone();
    }
    if g.assigned.as_ref().is_some_and(|a| a.by != By::Host) {
        g.assigned = None;
    }
    g.qp.taken_back = true;
    g.qp.scripted = false;
    g.qp.remaking = false;
    g.playing = false;
    g.plays_as = None;
    g.seat = None;
    g.awaits_seat = false;
    fx.push(Effect::Log(format!(
        "join: the host took Player {}'s controller back on {console} (they stay and can watch)",
        g.player
    )));
    Ok((fx, g.player))
}

/// `POST /api/join/take_back` once checked: their player.
pub(crate) fn take_back_sel(addr: &str, who: room_api::Sel) -> Result<u8, &'static str> {
    let r = with_party(&host_key(addr), |p| {
        let id = who.pick(p).ok_or("no_guest")?.id;
        take_back_one(p, id)
    })
    .ok_or("no_guest")?;
    let (fx, player) = r?;
    apply(addr, fx);
    Ok(player)
}

/// `POST /api/join/take_back_all` once checked: how many controllers were taken.
pub(crate) fn take_back_all(addr: &str) -> usize {
    let fx = with_party(&host_key(addr), |p| {
        let ids: Vec<u64> = p
            .guests
            .iter()
            .filter(|g| g.active() && !g.viewer() && g.player != STREAM_SEAT && !g.qp.taken_back)
            .map(|g| g.id)
            .collect();
        let mut fx = Vec::new();
        for id in ids {
            if let Ok((f, _)) = take_back_one(p, id) {
                fx.extend(f);
            }
        }
        fx
    })
    .unwrap_or_default();
    let n = fx.iter().filter(|e| matches!(e, Effect::Log(_))).count();
    apply(addr, fx);
    crate::log_at!(
        Info,
        "together",
        "join: the host took back all controllers on {addr} ({n})"
    );
    n
}

/// `POST /api/join/give_back` once checked: their pad is made again, seated in the user they had
/// (the host's choice, or the one they picked while it is still signed in and free), else with
/// nobody on it (they pick in turn). Wrong picks and turns are forgotten.
pub(crate) fn give_back_sel(addr: &str, who: room_api::Sel) -> Result<u8, &'static str> {
    let r = with_party(&host_key(addr), |p| {
        let id = who.pick(p).ok_or("no_guest")?.id;
        let signed = with_seen(&p.console, |s| s.signed_in.clone());
        let used = p.users_in_use(id);
        let console = p.console.clone();
        let g = p.guest_mut(id).filter(|g| g.active()).ok_or("no_guest")?;
        if g.viewer() || g.player == STREAM_SEAT {
            return Err("not_player");
        }
        let mut fx = Vec::new();
        if g.slot_open {
            fx.push(Effect::Link(link::Cmd::Close {
                slot: g.player,
                token: g.pad_token.clone(),
            }));
            g.slot_open = false;
        }
        g.qp.fresh();
        let had = g.qp.had.take();
        if g.assigned.is_none() {
            g.assigned = had.filter(|a| {
                a.by == By::Host
                    || (signed.iter().any(|u| u.id == a.user) && !used.contains(&a.user))
            });
        }
        let seat = g.assigned.as_ref().map(|a| a.seat(g.player));
        g.qp.remaking = true;
        g.playing = false;
        fx.push(Effect::Remake(id, seat.clone()));
        fx.push(Effect::Log(format!(
            "join: the host gave Player {} on {console} their controller back ({})",
            g.player,
            match &seat {
                Some(s) => format!(
                    "seated in {} again",
                    if s.name.is_empty() {
                        "the user they had"
                    } else {
                        &s.name
                    }
                ),
                None => "they pick on the TV in turn".to_string(),
            }
        )));
        Ok((fx, g.player))
    })
    .ok_or("no_guest")?;
    let (fx, player) = r?;
    apply(addr, fx);
    Ok(player)
}

/// `POST /api/join/retry_pick` once checked: a player whose turn ran out gets another, at the end
/// of the line.
pub(crate) fn retry_pick_sel(addr: &str, who: room_api::Sel) -> Result<u8, &'static str> {
    let r = with_party(&host_key(addr), |p| {
        let id = who.pick(p).ok_or("no_guest")?.id;
        let console = p.console.clone();
        let g = p.guest_mut(id).filter(|g| g.active()).ok_or("no_guest")?;
        if g.viewer() || g.player == STREAM_SEAT {
            return Err("not_player");
        }
        if !g.qp.timed_out {
            return Err("not_waiting");
        }
        g.qp.timed_out = false;
        g.qp.queued_at = Some(Instant::now());
        let line = format!(
            "join: the host gave Player {} on {console} another try at picking",
            g.player
        );
        Ok((vec![Effect::Log(line)], g.player))
    })
    .ok_or("no_guest")?;
    let (fx, player) = r?;
    apply(addr, fx);
    Ok(player)
}

#[derive(serde::Deserialize)]
pub struct WhoBody {
    #[serde(alias = "console", alias = "host")]
    pub(crate) addr: String,
    #[serde(default)]
    pub(crate) player: Option<u8>,
    #[serde(default)]
    pub(crate) id: Option<u64>,
}

fn answer(r: Result<u8, &'static str>) -> Response {
    match r {
        Ok(player) => Json(serde_json::json!({"ok": true, "player": player})).into_response(),
        Err("no_guest") => bad(StatusCode::NOT_FOUND, "no_guest"),
        Err(why) => bad(StatusCode::CONFLICT, why),
    }
}

/// `POST /api/join/take_back {addr, player | id}` → `{ok, player}`: the host takes that player's
/// controller back at once (their pad goes; they stay in the room and can watch). 404
/// `no_guest`, 409 `not_player` (a viewer, or the stream's own controller).
pub async fn take_back(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<WhoBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let Some(who) = room_api::Sel::from(b.id, b.player) else {
        return bad(StatusCode::BAD_REQUEST, "player");
    };
    answer(take_back_sel(&b.addr, who))
}

/// `POST /api/join/give_back {addr, player | id}` → `{ok, player}`: their controller comes back,
/// seated in the user they had (still signed in and free), else they pick on the TV in turn.
/// Wrong picks are forgotten. 404 `no_guest`, 409 `not_player`.
pub async fn give_back(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<WhoBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let Some(who) = room_api::Sel::from(b.id, b.player) else {
        return bad(StatusCode::BAD_REQUEST, "player");
    };
    answer(give_back_sel(&b.addr, who))
}

/// `POST /api/join/retry_pick {addr, player | id}` → `{ok, player}`: a player who did not pick
/// within their turn gets another (end of the line). 409 `not_waiting` when their turn did not
/// run out, `not_player`; 404 `no_guest`.
pub async fn retry_pick(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<WhoBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let Some(who) = room_api::Sel::from(b.id, b.player) else {
        return bad(StatusCode::BAD_REQUEST, "player");
    };
    answer(retry_pick_sel(&b.addr, who))
}

#[derive(serde::Deserialize)]
pub struct AddrBody {
    #[serde(alias = "console", alias = "host")]
    pub(crate) addr: String,
}

/// `POST /api/join/take_back_all {addr}` → `{ok, n}`: every player's controller, at once.
pub async fn take_back_all_route(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<AddrBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let n = take_back_all(&b.addr);
    Json(serde_json::json!({"ok": true, "n": n})).into_response()
}

/// `POST /api/join/restart {addr}` → `{ok, session}`: the host's "Restart with the same settings"
/// after the stream ended while the room was open (`stream_end` in GET /api/join). Starts the
/// stream again as the last session there was (size, rate, codec, the same PS5 user); the room
/// waits for it, or opens again with the same code. The engine never does this by itself. 409
/// `too_many` (6 in 10 min), `running` (a stream runs), `no_start` (none started here), `no_keys`.
pub async fn restart_route(
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<AddrBody>,
) -> Response {
    if let Some(r) = guard(&peer, &headers) {
        return r;
    }
    let addr = b.addr.clone();
    let r = tokio::task::spawn_blocking(move || restart_host(&addr, Instant::now()))
        .await
        .unwrap_or(Err("failed"));
    match r {
        Ok(s) => Json(serde_json::json!({"ok": true, "session": s})).into_response(),
        Err(why) => bad(StatusCode::CONFLICT, why),
    }
}

// ── The engine picks for them (opt-in) ──────────────────────────────────────────────────────────

/// One step of the picking script: these buttons held `hold_ms`, then nothing for `wait_ms`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Step {
    pub label: String,
    pub buttons: u32,
    pub hold_ms: u64,
    pub wait_ms: u64,
}

/// A first guess at reaching Quick Play on "Who's using this controller?" (not measured on a PS5
/// yet): PS brings the picker up, right to the end of the row (Add User), ✕, then down to the
/// Quick Play choice and ✕. Calibrate with `PS5UPLOAD_QUICKPLAY_AUTO=@file`.
pub(crate) const DEFAULT_SCRIPT: &str =
    "PS:150/2500, RIGHT*6:80/300, CROSS:80/2500, DOWN:80/400, CROSS:80/1500";

/// Tests: the script for one console (others see none).
#[cfg(test)]
pub(crate) static TEST_SCRIPT: Mutex<Option<(String, String)>> = Mutex::new(None);

/// The script in use, or None (off, the default). `PS5UPLOAD_QUICKPLAY_AUTO`: unset, empty, `0`,
/// `off` → off; `1`, `on`, `default` → [`DEFAULT_SCRIPT`]; `@/path/file` → that file's text (read
/// each time, so it can be changed while the engine runs; `#` starts a comment); else the value.
pub(crate) fn script_text(console: &str) -> Option<String> {
    #[cfg(test)]
    {
        return TEST_SCRIPT
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .filter(|(c, _)| c == console)
            .map(|(_, s)| s);
    }
    #[cfg(not(test))]
    let _ = console;
    #[allow(unreachable_code)]
    {
        let v = std::env::var("PS5UPLOAD_QUICKPLAY_AUTO").ok()?;
        let v = v.trim();
        match v.to_ascii_lowercase().as_str() {
            "" | "0" | "off" | "false" | "no" => None,
            "1" | "on" | "true" | "yes" | "default" => Some(DEFAULT_SCRIPT.to_string()),
            _ => match v.strip_prefix('@') {
                Some(path) => match std::fs::read_to_string(path) {
                    Ok(t) => Some(t),
                    Err(e) => {
                        crate::log_at!(
                            Warn,
                            "together",
                            "join: PS5UPLOAD_QUICKPLAY_AUTO file {path}: {e}"
                        );
                        None
                    }
                },
                None => Some(v.to_string()),
            },
        }
    }
}

pub(crate) fn script_on(console: &str) -> bool {
    script_text(console).is_some()
}

fn button_named(n: &str) -> Option<u32> {
    use vpad::button as b;
    Some(match n.to_ascii_uppercase().as_str() {
        "PS" => b::PS,
        "CROSS" | "X" => b::CROSS,
        "CIRCLE" | "O" => b::CIRCLE,
        "SQUARE" => b::SQUARE,
        "TRIANGLE" => b::TRIANGLE,
        "UP" => b::UP,
        "DOWN" => b::DOWN,
        "LEFT" => b::LEFT,
        "RIGHT" => b::RIGHT,
        "OPTIONS" => b::OPTIONS,
        "L1" => b::L1,
        "R1" => b::R1,
        "WAIT" | "NONE" => 0,
        _ => return None,
    })
}

/// The script's steps. Steps are separated by commas or new lines; each is
/// `BUTTON[+BUTTON…][*N][:hold_ms][/wait_ms]` (hold 100 ms and wait 500 ms when left out; `*N`
/// repeats it; `WAIT/2000` waits). `#` to the end of a line is a comment.
pub(crate) fn parse_script(text: &str) -> Result<Vec<Step>, String> {
    let mut out = Vec::new();
    for raw in text
        .lines()
        .map(|l| l.split('#').next().unwrap_or(""))
        .flat_map(|l| l.split(','))
    {
        let part = raw.trim();
        if part.is_empty() {
            continue;
        }
        let (head, wait) = match part.split_once('/') {
            Some((h, w)) => (
                h,
                w.trim()
                    .parse::<u64>()
                    .map_err(|_| format!("wait in {part:?}"))?,
            ),
            None => (part, 500),
        };
        let (head, hold) = match head.split_once(':') {
            Some((h, d)) => (
                h,
                d.trim()
                    .parse::<u64>()
                    .map_err(|_| format!("hold in {part:?}"))?,
            ),
            None => (head, 100),
        };
        let (names, times) = match head.split_once('*') {
            Some((h, n)) => (
                h,
                n.trim()
                    .parse::<u32>()
                    .map_err(|_| format!("repeat in {part:?}"))?,
            ),
            None => (head, 1),
        };
        let mut buttons = 0;
        for n in names.split('+') {
            buttons |= button_named(n.trim()).ok_or_else(|| format!("button {:?}", n.trim()))?;
        }
        if times == 0 || times > 20 || hold > 5000 || wait > 20000 {
            return Err(format!("out of range in {part:?}"));
        }
        for _ in 0..times {
            out.push(Step {
                label: names.trim().to_ascii_uppercase(),
                buttons,
                hold_ms: if buttons == 0 { 0 } else { hold },
                wait_ms: wait,
            });
        }
    }
    if out.is_empty() || out.len() > 60 {
        return Err("no steps, or more than 60".into());
    }
    Ok(out)
}

/// Runs the picking script on guest `id`'s pad (their own input is held back meanwhile), each
/// step logged with its time from the start. Stops when they leave, are taken back, or the pad
/// goes.
#[cfg(test)]
#[path = "join_quickplay_tests.rs"]
mod tests;

pub(crate) async fn run_script(console: String, id: u64) {
    let key = host_key(&console);
    let stop = |why: &str| {
        with_party(&key, |p| {
            if let Some(g) = p.guest_mut(id) {
                g.qp.scripted = false;
            }
        });
        crate::log_at!(
            Info,
            "together",
            "join: PS5Upload's Quick Play pick for guest {id} on {console} ended: {why}"
        );
    };
    let steps = match script_text(&console).map(|t| parse_script(&t)) {
        Some(Ok(s)) => s,
        Some(Err(e)) => return stop(&format!("the script is not right ({e})")),
        None => return stop("switched off"),
    };
    let t0 = Instant::now();
    let n = steps.len();
    crate::log_at!(
        Info,
        "together",
        "join: PS5Upload picks Quick Play for guest {id} on {console}: {n} steps"
    );
    for (k, st) in steps.into_iter().enumerate() {
        let target = with_party(&key, |p| {
            p.guests
                .iter()
                .find(|g| g.id == id && g.active() && g.slot_open && g.qp.scripted)
                .map(|g| (g.player, g.pad_token.clone()))
        })
        .flatten();
        let Some((slot, token)) = target else {
            return stop("the player left, was taken back, or their pad went");
        };
        crate::log_at!(
            Info,
            "together",
            "join: auto pick step {}/{n} for Player {slot} on {console} at +{} ms: {} held {} ms, then {} ms",
            k + 1,
            t0.elapsed().as_millis(),
            if st.buttons == 0 { "nothing" } else { &st.label },
            st.hold_ms,
            st.wait_ms
        );
        if st.buttons != 0 {
            link::send(
                &console,
                link::Cmd::State {
                    slot,
                    token: token.clone(),
                    state: PadState {
                        buttons: st.buttons,
                        ..PadState::NEUTRAL
                    },
                },
            );
            tokio::time::sleep(Duration::from_millis(st.hold_ms)).await;
            link::send(
                &console,
                link::Cmd::State {
                    slot,
                    token,
                    state: PadState::NEUTRAL,
                },
            );
        }
        tokio::time::sleep(Duration::from_millis(st.wait_ms)).await;
    }
    stop(&format!(
        "all steps sent in {} ms",
        t0.elapsed().as_millis()
    ));
}
