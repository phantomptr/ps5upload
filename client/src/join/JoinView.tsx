import { useCallback, useEffect, useRef, useState } from "react";
import { Expand, Eye, EyeOff, Gamepad2, LogOut, Minimize, MoreHorizontal, RotateCw, Users, Volume2, VolumeX } from "lucide-react";

import type { JoinStage } from "../lib/joinClient";
import { playerColor, type JoinStatus } from "../lib/joinProtocol";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import {
  HomeScreenTip,
  hasFullscreenApi,
  showsFullButton,
  turnStep,
  useCollapseBars,
  useHomeScreenTip,
  useTurns,
} from "../lib/pageFill";
import { registerBackDismiss } from "../lib/focusTrap";
import { isTesla, noteTried, teslaFullscreen, teslaTripWanted } from "./tesla";
import { TeslaSteps, useTeslaFull } from "./TeslaFull";
import { tvNavActive } from "../lib/tvNav";
import { gamepadsOf } from "../lib/nativePad";
import { isPlayStationPortal } from "../lib/platform";
import { isWeak8BitDo, padPlatform, type PadKind } from "../lib/padMappings";
import { padKind } from "../lib/padProfiles";
import { EightBitDoHint } from "../screens/Play/PadHint";
import { TouchControls } from "../screens/Play/TouchControls";
import { PsButton } from "../screens/Play/PsButton";
import { PS_GLYPH } from "../lib/psButton";
import { useTr } from "../state/lang";
import { devicePad, useJoinSession, type JoinSession, type JoinSnapshot } from "./session";
import { useAutoHide, usePickHint } from "./autoHide";
import { PadCheck } from "./PadCheck";
import { OpenOnWifi } from "./OpenOnWifi";
import type { NetPath } from "./netPath";
import { tierLabel, tierOfMs, toneOfTier } from "./routeTier";
import { clock } from "../lib/clockText";
import { ROOM_STRIP_W } from "./roomStrip";

type Tr = ReturnType<typeof useTr>;

/** Set once the guide card ("press PS, pick Quick Play") was dismissed. */
const GUIDED_KEY = "ps5upload.join.guided";
/** The host's stream's own controller (the engine's `STREAM_SEAT`). */
const STREAM_SEAT = 1;

/** The first-time guide ("press PS, pick a user"): never on the stream's controller, which plays
 *  as the host's user; again after moving off it onto a controller of their own. */
export function showsGuide(o: { player: number; guided: boolean; movedOff: boolean; reconnecting: boolean }): boolean {
  return o.player !== STREAM_SEAT && (!o.guided || o.movedOff) && !o.reconnecting;
}

/** A player with no controller for now: waiting their turn to pick, for the user the host gave,
 *  or their controller is off (the host's profile picked 3 times, taken back by the host, their
 *  turn ran out). A calm line, not an error; null otherwise. */
export function waitProfileText(
  tr: Tr,
  s: (Pick<JoinStatus, "waitProfile"> & Partial<Pick<JoinStatus, "pick" | "queuePos">>) | null,
  viewer = false,
): string | null {
  if (viewer || !s) return null;
  switch (s.pick) {
    case "queued":
      return s.queuePos && s.queuePos > 1
        ? tr("join_queue_n", { n: s.queuePos }, `You're number ${s.queuePos} in line.`)
        : tr("join_queue_next", undefined, "You're next: getting you ready to play…");
    case "stopped":
      return tr(
        "join_pick_stopped",
        undefined,
        "You picked the host's profile 3 times, so your controller is off. You can still watch, and the host can give it back.",
      );
    case "taken_back":
      return tr("join_taken_back", undefined, "The host took your controller back. You can still watch, and they can give it back.");
    case "timed_out":
      return tr("join_pick_timed_out", undefined, "Your turn to pick ran out. The host can give you another turn.");
    case "waiting_user":
      return tr("join_wait_controller", undefined, "The host is setting up your controller…");
    case null:
    case undefined:
      // An engine before Quick Play rooms: waiting for the user the host gives.
      return s.waitProfile ? tr("join_wait_controller", undefined, "The host is setting up your controller…") : null;
    default:
      return null;
  }
}

/** The player chooses on the PS5's picker now (an older engine: the TV asks who they are). */
export function isPicking(s: Pick<JoinStatus, "state" | "waitProfile" | "pick"> | null): boolean {
  if (!s) return false;
  if (s.pick) return s.pick === "picking" || s.pick === "host_pick" || s.pick === "taken_user";
  return s.state === "picking_user" && !s.waitProfile;
}

/** What to do on the picker, in one line: Quick Play (after a wrong pick, why first). `touch`: the
 *  page's own controller is on screen, its PS button at the bottom. */
export function pickText(tr: Tr, s: Pick<JoinStatus, "pick" | "hostPick"> | null, touch: boolean): string {
  if (s?.pick === "host_pick" || s?.hostPick) return tr("join_pick_host_add", undefined, "That's the host's profile. Choose Add User › Play quickly.");
  if (s?.pick === "taken_user") return tr("join_pick_taken_add", undefined, "That user is taken. Choose Add User › Play quickly.");
  return touch
    ? tr("join_pick_quick_touch_add", undefined, "Tap the PS button at the bottom of the screen, then choose Add User › Play quickly.")
    : tr("join_pick_quick_add", undefined, "Press PS and choose Add User › Play quickly.");
}

/** 42 → "0:42". */
export { clock };

/** While the TV may ask who is using their controller: the PS5 offers the host's own user first,
 *  and picking it (even with a plain ✕ on the first question) ends the host's game. What to do
 *  instead, said more firmly once it happened; null when nothing is being picked. */
export function pickWarning(
  tr: Tr,
  s: (Pick<JoinStatus, "state" | "moveFirst" | "hostUser" | "tookHost"> & { waitProfile?: boolean; pick?: JoinStatus["pick"] }) | null,
  host: string,
): string | null {
  if (!s || s.waitProfile || !(s.state === "picking_user" || s.moveFirst)) return null;
  // Not on the picker now (waiting their turn, controller off): nothing to warn about.
  if (s.pick && s.pick !== "picking" && s.pick !== "host_pick" && s.pick !== "taken_user") return null;
  if (s.tookHost)
    return tr(
      "join_took_host",
      { host },
      `${host}'s game stopped because their PS5 user was picked on your controller. This time, move to Quick Play first, then press ✕.`,
    );
  return s.hostUser
    ? tr(
        "join_not_host_user",
        { user: s.hostUser, host },
        `Move to Quick Play before pressing ✕. Don't pick ${s.hostUser}: that's ${host}'s user, and it ends their game.`,
      )
    : tr(
        "join_not_host_user_unnamed",
        { host },
        `Move to Quick Play before pressing ✕. Don't pick ${host}'s PS5 user: it ends their game.`,
      );
}

/** The banner at the top while this player's PS5 picker may be up (an engine that says `picker`):
 *  press PS first, while theirs has not gone through (nothing on the TV asks them anything until
 *  then); then never the host's profile, Add User › Play quickly instead; firmer once a ✕ on the
 *  host's profile was held back. Null when nothing is being picked. */
export function pickerBanner(tr: Tr, s: (Pick<JoinStatus, "picker" | "pickGuard" | "host"> & { needsPs?: boolean }) | null, fallback: string | null): string | null {
  if (!s?.picker) return null;
  const host = s.pickGuard?.host ?? s.host ?? fallback ?? tr("join_the_host", undefined, "the host");
  if (s.needsPs && !s.pickGuard?.blocked)
    return tr(
      "join_picker_press_ps",
      { host },
      `Press PS to choose who you are, then pick Add User › Play quickly. Never pick ${host}'s profile: it ends the game for everyone.`,
    );
  return s.pickGuard?.blocked
    ? tr(
        "join_picker_blocked_v2",
        { host },
        `✕ was held back: you may be on ${host}'s profile, and picking it ends the game for everyone. Press left a few times to reach Add User, then press ✕.`,
      )
    : tr("join_picker_never_host", { host }, `Never pick ${host}'s profile: it ends the game for everyone. Choose Add User › Play quickly.`);
}

/** Which way the connection goes, beside the delay: the home network, Tailscale, the internet. */
export function pathLabel(tr: Tr, path: NetPath): string {
  switch (path) {
    case "lan":
      return tr("join_path_lan", undefined, "Home network");
    case "tailscale":
      return tr("join_path_tailscale", undefined, "Tailscale");
    default:
      return tr("join_path_internet", undefined, "Internet");
  }
}

/** Off the host's stream's controller (they needed it back) with no other controller free. */
function seatTakenText(tr: Tr, host: string): string {
  return tr(
    "join_seat_taken",
    { host },
    `${host} needed their controller back and no other controller was free on the PS5, so you're out of the game. Ask ${host} to let you in again.`,
  );
}

/** The message for a guest who is not (or no longer) in the game. `internet`: an internet invite
 *  (WebRTC), where "the same network" is not the advice. */
export function endText(tr: Tr, stage: JoinStage, host: string, internet = false, watch = false, room = false, owner = false): string {
  // "Play as me": the host's own link, so the advice is the host's own to follow.
  if (owner && stage.kind === "refused" && stage.why === "key")
    return tr("join_owner_key", undefined, "This link no longer works, or another device already uses it. Make a new one in PS5Upload.");
  if (stage.kind === "ended" && stage.why === "taken")
    return tr("me_taken", undefined, "Play moved to your other device.");
  if (stage.kind === "ended" && stage.why === "ended" && owner && internet && !room)
    return tr("me_ended", undefined, "Playing here was ended in PS5Upload at home.");
  if (stage.kind === "ended" && stage.why === "ended")
    return tr("join_owner_ended", undefined, "Play as me was ended in PS5Upload. Make a new link there to play again.");
  if (stage.kind === "refused") {
    // Asked to watch: "full" is about the viewers' places.
    if (watch && stage.why === "full") return tr("join_watch_full", undefined, "No more viewers fit in this room right now.");
    switch (stage.why) {
      case "no_viewers":
        return tr("join_no_viewers", undefined, "This room doesn't take viewers.");
      case "expired":
        // An invite's link or code the room gave out before and doesn't take any more (New link,
        // or a room left open with nobody there). Only a room joined without one says "expired" of
        // a place that was lost: with an invite the engine asks the host again instead.
        if (room) return tr("join_refused_expired", { host }, `Your place in the game was lost. Ask ${host} to let you in again.`);
        return tr("join_refused_key", { host }, `This invite has expired. Ask ${host} for a new link.`);
      case "key":
        return tr("join_refused_key", { host }, `This invite has expired. Ask ${host} for a new link.`);
      case "full":
        // The room's own size, when the engine says it (a room can take 2 to 4).
        return stage.allowed && stage.allowed > 1
          ? tr("join_refused_full_n", { n: stage.allowed }, `The game is full: ${stage.allowed} players already.`)
          : tr("join_refused_full_now", undefined, "The game is full.");
      case "denied":
        return tr("join_refused_denied", { host }, `${host} didn't let you in this time.`);
      case "no_answer":
        return tr("join_refused_no_answer", { host }, `${host} didn't answer in time. Tell ${host}, then try again.`);
      case "closed":
        return tr("join_refused_closed", { host }, `${host} isn't hosting a Play Room right now.`);
      case "old_helper":
        return tr("join_refused_old_helper", { host }, `${host}'s PS5 needs an updated helper for Play Rooms.`);
      case "not_playing":
        return tr("join_refused_not_playing", { host }, `${host} isn't playing right now. Ask ${host} to start Play first.`);
      case "unreachable":
        return tr("join_refused_unreachable", { host }, `${host}'s computer couldn't reach their PS5. Try again in a moment.`);
      case "slow_down":
        return tr("join_refused_slow_down", undefined, "Too many wrong room codes. Wait a minute, then try again.");
      case "busy":
        return tr("join_refused_busy", undefined, "Too many people are asking to join this room right now. Try again in a moment.");
      case "already_asking":
        return tr("join_refused_already_asking", { host }, `You're already asking ${host} from this device. Wait for their answer.`);
      case "code":
        return tr("room_no_code", undefined, "That room code didn't work.");
      case "address":
        return tr(
          "join_refused_address",
          { host },
          `This link's address is outside your home network, so the app will not use it. Ask ${host} for a link with their computer's IP address.`,
        );
      case "seat_taken":
        return seatTakenText(tr, host);
      // Play Rooms (design 8): the same words on every surface.
      case "locked":
        return tr("room_no_locked", undefined, "The room isn't taking players right now.");
      case "host_away":
        return tr("room_no_host_away", undefined, "Your host isn't there to answer right now.");
      case "password":
        return stage.triesLeft != null
          ? tr("room_no_password_left", { n: stage.triesLeft }, `Wrong password. ${stage.triesLeft} tries left.`)
          : tr("room_no_password", undefined, "Wrong password.");
      case "locked_out":
        return tr("room_no_locked_out", undefined, "Too many tries. Try again in 10 minutes.");
      case "not_listed":
        return tr("room_no_closed", undefined, "This room is closed.");
      case "old":
        return tr("room_no_old", undefined, "Update to join (needs PS5Upload 13.0.0 or newer).");
      case "name_taken":
        return stage.suggest
          ? tr("room_name_taken_suggest", { name: stage.suggest }, `Someone in this room already has your name. Join as ${stage.suggest}?`)
          : tr("room_no_name_taken", undefined, "Someone in this room already has that name.");
      default:
        return tr("join_refused_other", { host }, `${host} didn't let you in.`);
    }
  }
  if (stage.kind === "ended") {
    switch (stage.why) {
      case "kicked":
        return tr("join_ended_kicked", { host }, `${host} took you out of the game.`);
      case "closed":
        return tr("room_ended_closed", { host }, `${host} closed the room.`);
      case "removed":
        return tr("room_ended_removed", { host }, `${host} removed you from the room.`);
      case "host_stopped":
        return tr("join_ended_host_stopped", undefined, "The host stopped playing.");
      case "replaced":
        return tr("join_ended_replaced", undefined, "This game was opened in another tab or on another device, so it stopped here.");
      case "pad_lost":
        return tr("join_ended_pad_lost", { host }, `The PS5 lost your controller, so you're out of the game. Ask ${host} to let you in again.`);
      case "gave_up":
        return tr("join_ended_gave_up", { host }, `The connection to ${host} didn't come back in time.`);
      case "lost":
        if (internet)
          return tr("join_net_lost", { host }, `The connection to ${host} dropped. Check your internet connection, then ask again.`);
        return tr("join_ended_lost", { host }, `Couldn't reach ${host}. Check that you're on the same network.`);
      case "left":
        return tr("join_ended_left", undefined, "You left the game.");
      case "seat_taken":
        return seatTakenText(tr, host);
      // An internet invite's connection (join/rtcTransport).
      case "mismatch":
        return tr("join_net_mismatch", undefined, "This link doesn't match the host; ask them for a new one.");
      case "no_direct":
        return tr(
          "join_net_no_direct",
          undefined,
          "A direct connection isn't possible from this network (both sides' routers are strict). Try Wi-Fi instead of mobile data, or ask the host to turn on UPnP.",
        );
      // The same, with the reason both ends worked out (lib/room/netWhy).
      case "nd_guest_udp":
        return tr(
          "join_net_nd_guest_udp",
          undefined,
          "This network blocks the kind of connection games need (UDP). Office, school, hotel and some mobile networks do. Try another Wi-Fi, or mobile data.",
        );
      case "nd_host_udp":
        return tr(
          "join_net_nd_host_udp",
          { host },
          `${host}'s network blocks the kind of connection games need (UDP). Ask them to try another network.`,
        );
      case "nd_both_strict":
        return tr(
          "join_net_nd_both_strict",
          { host },
          `Your router and ${host}'s are both strict, so they can't reach each other. One side needs an open port: turn on UPnP on either router, or ask ${host} to forward their port. Tailscale on both sides works too.`,
        );
      case "nd_host_firewall":
        return tr(
          "join_net_nd_host_firewall",
          { host },
          `${host}'s router is open, but nothing reached their computer. Its firewall or security software is probably blocking PS5Upload. Ask ${host} to allow it.`,
        );
      case "nd_guest_firewall":
        return tr(
          "join_net_nd_guest_firewall",
          undefined,
          "Your router is open, but nothing reached this device. A firewall or security software here is probably blocking PS5Upload. Allow it, then try again.",
        );
      case "nd_host_strict":
        return tr(
          "join_net_nd_host_strict",
          { host },
          `${host}'s router is strict, so friends can't get through unless one side has an open port. Ask ${host} to turn on UPnP on their router or forward their port. Tailscale on both sides works too.`,
        );
      case "nd_guest_strict":
        return tr(
          "join_net_nd_guest_strict",
          { host },
          `Your router is strict, so you can only join a host with an open port. Ask ${host} to turn on UPnP on their router or forward their port, or try another network. Tailscale on both sides works too.`,
        );
      case "no_room":
        // A room knocked on (no invite): there is no link to ask for; the room closed.
        if (room) return tr("room_no_closed", undefined, "This room is closed.");
        return tr("join_net_no_room", { host }, `This invite isn't open any more. Ask ${host} for a new link.`);
      case "net_full":
        return tr("join_net_full", { host }, `${host}'s game has no room for another friend right now. Try again in a moment.`);
      case "too_many_seats":
        return tr(
          "join_too_many_seats",
          undefined,
          "Too many people from your network are already in this room. Ask one of them to leave, or join from another network.",
        );
      case "no_hub":
        return tr("join_net_no_hub", undefined, "Couldn't reach the PS5Upload invite service. Check your internet connection, then try again.");
      case "offer":
        return tr("join_net_offer", { host }, `${host}'s computer couldn't connect to this browser. Try another browser.`);
      case "no_webrtc":
        return tr("join_net_no_webrtc", undefined, "This browser can't make direct connections. Try a recent Chrome, Safari or Firefox.");
    }
  }
  return "";
}

/** A room's refusal that one more try can fix (design 3.5, 4.3): the suggested name, or the
 *  password typed again. */
function AgainWith({
  stage,
  onAgainWith,
}: {
  stage: Extract<JoinStage, { kind: "refused" }>;
  onAgainWith: (o: { name?: string; password?: string }) => void;
}) {
  const tr = useTr();
  const [pw, setPw] = useState("");
  if (stage.why === "name_taken" && stage.suggest) {
    return (
      <button
        type="button"
        onClick={() => onAgainWith({ name: stage.suggest ?? undefined })}
        className="rounded-full bg-white px-4 py-2 text-sm font-medium text-black"
        data-testid="join-as-suggested"
      >
        {tr("room_join_as", { name: stage.suggest }, `Join as ${stage.suggest}`)}
      </button>
    );
  }
  if (stage.why === "password") {
    return (
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (pw.length >= 4) onAgainWith({ password: pw });
        }}
      >
        <input
          type="password"
          value={pw}
          maxLength={64}
          autoComplete="one-time-code"
          name="room-word"
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          data-form-type="other"
          onChange={(e) => setPw(e.target.value)}
          aria-label={tr("room_password", undefined, "Password")}
          placeholder={tr("room_password", undefined, "Password")}
          className="rounded-lg border border-white/15 bg-black px-3 py-2 text-sm text-white outline-none focus:border-white/50"
          data-testid="join-password-again"
        />
        <button
          type="submit"
          disabled={pw.length < 4}
          className="rounded-full bg-white px-4 py-2 text-sm font-medium text-black disabled:opacity-40"
          data-testid="join-password-again-go"
        >
          {tr("room_ask_again", undefined, "Ask again")}
        </button>
      </form>
    );
  }
  return null;
}

/** Asking again the same way can't work: the link is not the room's any more, the room takes no
 *  viewers, or this app is too old for it. `room`: joined without an invite. */
export function retryIsUseless(stage: JoinStage, room: boolean): boolean {
  if (stage.kind === "ended") return stage.why === "left" || stage.why === "mismatch";
  return stage.kind === "refused" && (stage.why === "key" || stage.why === "no_viewers" || stage.why === "old" || (stage.why === "expired" && !room));
}

/** The link is the problem: another one, or the room's code, is the way in. */
export function linkIsDead(stage: JoinStage, room: boolean): boolean {
  if (room) return false;
  return (stage.kind === "refused" && (stage.why === "key" || stage.why === "expired")) || (stage.kind === "ended" && (stage.why === "no_room" || stage.why === "mismatch"));
}

/** What a viewer or a moved guest is told in a line, read out by a screen reader: the host gave
 *  them a seat or moved them to watching, and what became of their ask for a seat. The newest of
 *  the two; null: nothing to say. */
export function roleNote(tr: Tr, snap: Pick<JoinSnapshot, "moved" | "seatAsk">): string | null {
  const { moved, seatAsk: ask } = snap;
  if (moved && (!ask || moved.n > ask.n)) {
    return moved.player > 0
      ? tr("join_seat_now", { n: moved.player }, `You have a seat now: Player ${moved.player}`)
      : tr("join_watch_now", undefined, "You're watching now. Your controller is off.");
  }
  if (!ask) return null;
  if (ask.ok) return tr("join_seat_asked_short", undefined, "Asked for a seat");
  if (ask.why === "full") return tr("join_seat_full", undefined, "No seat is free right now.");
  // The host's "not now": the ask is over; another may be made after a while (slow_down says when).
  if (ask.why === "not_now") return tr("join_seat_not_now", undefined, "The host said not now.");
  if (ask.why === "slow_down") {
    const s = Math.max(1, ask.s ?? 1);
    return tr("room_refused_slow", { s }, `Slow down. Try again in ${s} s.`);
  }
  return tr("room_err_engine", undefined, "That didn't work. Try again.");
}

/** How long a line of [`roleNote`] stays on show. */
export const ROLE_NOTE_MS = 6000;

/** A ticking clock while `on` (for countdowns). */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [on]);
  return now;
}

interface PadReady {
  ready: boolean;
  pressed: boolean;
  /** The first controller: its id, how it plays, and whether it is an 8BitDo in a weak mode. */
  id: string | null;
  kind: PadKind | null;
  weak8BitDo: boolean;
}

/** A controller connected to this device, and whether a button is held (the test press). Not
 *  while `on` is false (a viewer): no controller is looked for or read. */
function usePadReady(on: boolean): PadReady {
  const [state, setState] = useState<PadReady>(NO_PAD);
  useEffect(() => {
    if (!on) return setState(NO_PAD);
    const read = () => {
      const first = gamepadsOf(typeof navigator === "undefined" ? undefined : navigator).find((g): g is Gamepad => !!g?.connected);
      const ready = !!first;
      const p = ready ? devicePad() : null;
      const pressed = !!p && (p.buttons !== 0 || p.l2 > 30 || p.r2 > 30);
      const id = first?.id ?? null;
      const kind = first ? padKind(first) : null;
      const weak8BitDo = !!first && isWeak8BitDo(first);
      setState((s) =>
        s.ready === ready && s.pressed === pressed && s.id === id && s.kind === kind && s.weak8BitDo === weak8BitDo
          ? s
          : { ready, pressed, id, kind, weak8BitDo },
      );
    };
    read();
    const t = window.setInterval(read, 120);
    window.addEventListener("gamepadconnected", read);
    window.addEventListener("gamepaddisconnected", read);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("gamepadconnected", read);
      window.removeEventListener("gamepaddisconnected", read);
    };
  }, [on]);
  return state;
}

const NO_PAD: PadReady = { ready: false, pressed: false, id: null, kind: null, weak8BitDo: false };

/** A press on the on-screen controller (its buttons, sticks, touchpad, menu), not the picture. */
function onController(t: EventTarget | null): boolean {
  return !!(t as Element | null)?.closest?.('[data-testid="rp-touch"]');
}

/** How long a finger rests on the picture to show or hide the buttons (touch). */
export const HOLD_MS = 450;
/** A finger that moves further than this (px) is not holding. */
const HOLD_SLOP = 14;

/** A touch screen. Never on a TV (#926): it has a remote, and a TV's WebView may still say coarse. */
export const coarsePointer = () =>
  typeof window !== "undefined" && !tvNavActive() && !!window.matchMedia?.("(pointer: coarse)").matches;

/** Where the focus is, for Back and Esc (#926): on the game (the picture's own focus spot, or
 *  nothing at all, where keys play), on the view's own buttons, or elsewhere on the page. */
export type FocusWhere = "game" | "controls" | "page";

type FocusNode = { closest?(sel: string): unknown } | null;

export function focusWhere(
  active: FocusNode,
  body: unknown,
  view: { contains(n: never): boolean } | null,
): FocusWhere {
  if (!active || active === body || active.closest?.("[data-join-game]")) return "game";
  return view?.contains(active as never) ? "controls" : "page";
}

/** What one press of Back does while in the game (#926), the first that applies: close the
 *  controller check, then the first-time guide; from the game, show the buttons and put the focus
 *  on them; from the buttons, leave full screen. Null: nothing here, Back goes on as usual (the
 *  app's previous screen, the browser's previous page). */
export type BackStep = "close-check" | "close-guide" | "show-controls" | "leave-full" | null;

export function backStep(o: { checking: boolean; guide: boolean; where: FocusWhere; full: boolean }): BackStep {
  if (o.checking) return "close-check";
  if (o.guide) return "close-guide";
  if (o.where === "game") return "show-controls";
  if (o.full) return "leave-full";
  return null;
}

const TONE_COLOR = {
  good: "var(--color-good,#32d074)",
  fair: "var(--color-warn,#ffb340)",
  slow: "var(--color-bad,#ff6961)",
  none: "rgba(255,255,255,.5)",
} as const;

/** In a Tesla (join/tesla.ts): Full screen before the game starts (its trip reloads the page, so
 *  it is best taken here), and with `tip`, how to get a controller seen. */
export function TeslaBar({ onFull, tip }: { onFull: () => void; tip: boolean }) {
  const tr = useTr();
  // Its address bar stays over a page's own full screen: out through YouTube and back, once.
  const trip = teslaTripWanted();
  const go = () => {
    if (!trip) return onFull();
    noteTried("youtube");
    teslaFullscreen();
  };
  return (
    <div className="flex max-w-sm flex-col items-center gap-2 text-center" data-testid="join-tesla">
      {trip && <TeslaSteps className="text-start text-sm text-white/75" />}
      <button
        type="button"
        onClick={go}
        className="flex items-center gap-1.5 rounded-full bg-white/15 px-4 py-2 text-sm hover:bg-white/25"
        data-testid="join-tesla-full"
      >
        <Expand size={15} />
        {tr("pad_fill", undefined, "Full screen")}
      </button>
      {tip && (
        <p className="text-xs text-white/60" data-testid="join-tesla-pad-tip">
          {tr(
            "join_tesla_pad_tip",
            undefined,
            "Pair a controller in the car's Bluetooth settings (or plug it in by USB), then press a button so the page sees it.",
          )}
        </p>
      )}
    </div>
  );
}

/** "Waiting for {host} to let you in", calmly. */
function Waiting({ text, body, onCancel }: { text: string; body?: string; onCancel: () => void }) {
  const tr = useTr();
  return (
    <div className="flex flex-col items-center gap-5 px-6 py-10 text-center" data-testid="join-waiting">
      <div className="relative flex h-24 w-24 items-center justify-center" aria-hidden>
        <span className="absolute inset-0 animate-ping rounded-full bg-white/10 [animation-duration:2.4s]" />
        <span className="absolute inset-3 animate-pulse rounded-full bg-white/10 [animation-duration:2.4s]" />
        <span className="relative flex h-14 w-14 items-center justify-center rounded-full bg-white/15">
          <Users size={26} />
        </span>
      </div>
      <p className="max-w-sm text-base font-medium" data-testid="join-stage">
        {text}
      </p>
      {body && <p className="max-w-sm text-sm text-white/60">{body}</p>}
      {/* The one thing to press here: a TV's remote is on it at once (#926). */}
      <button
        type="button"
        onClick={onCancel}
        autoFocus
        className="rounded-full bg-white/15 px-4 py-2 text-sm hover:bg-white/25"
        data-testid="join-cancel"
      >
        {tr("join_cancel", undefined, "Cancel")}
      </button>
    </div>
  );
}

/**
 * A friend's game (Play Together, #641), joined as Player 2, 3 or 4: the picture, this device's
 * controller (a connected one, else the on-screen one on a touch screen), the delay and the way
 * out. The /join page shows it full window; the app shows it in the Play screen's picture box.
 */
export function JoinView({
  session,
  inApp = false,
  onLeave,
  onAgain,
  onAgainWith,
  onFullscreen,
  lanUrl = null,
  hubDown = false,
  roomExtras = null,
  onScreenAlways = false,
  ownPs5 = null,
  codeBox = null,
}: {
  session: JoinSession;
  inApp?: boolean;
  /** An internet invite's page on the host's Wi-Fi ("Open on this Wi-Fi", join/lanHint), offered
   *  when the invite service can't be reached; null: none. */
  lanUrl?: string | null;
  /** The invite service did not answer this page's check (OpenOnWifi useHubDown). */
  hubDown?: boolean;
  /** After Leave or Cancel. */
  onLeave: () => void;
  /** Ask to join again (a new ask, no saved place). */
  onAgain: () => void;
  /** Play Rooms: ask again with another name (the room's suggestion) or a password typed again. */
  onAgainWith?: (o: { name?: string; password?: string }) => void;
  /** Play Rooms: the room strip, chat and voice drawn over the game (RoomOverlay), or null. */
  roomExtras?: React.ReactNode;
  /** The app's Play setting "On-screen controller" is Always: it shows on a PlayStation Portal too. */
  onScreenAlways?: boolean;
  /** Where a room code can be typed instead, shown when the link is what doesn't work. */
  codeBox?: React.ReactNode;
  /** The person plays their own PS5 from another device: its name, instead of who they play as. */
  ownPs5?: string | null;
  /** Full screen on or off; the page asks the browser, the app its window. */
  onFullscreen?: (on: boolean) => Promise<void> | void;
}) {
  const tr = useTr();
  const snap = useJoinSession(session);
  const { stage, status } = snap;
  const host = snap.host ?? tr("join_host_fallback", undefined, "your friend");
  const screen = useRef<HTMLDivElement>(null);
  // The whole view (its buttons), and the game's own focus spot: there the keys play (#926).
  const view = useRef<HTMLDivElement>(null);
  const game = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const homeTip = useHomeScreenTip();
  const [guided, setGuided] = useState(() => safeGetItem(GUIDED_KEY) === "1");
  const [portrait, setPortrait] = useState(() => typeof window !== "undefined" && window.innerHeight > window.innerWidth);
  // Watching (no seat): no controller of any kind, here or on the screen.
  const viewer = snap.viewer;
  const pad = usePadReady(!viewer);
  // The on-screen controller asked for on a device that has its own controls (offerPad).
  const [padAsked, setPadAsked] = useState(false);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (viewer) setChecking(false);
  }, [viewer]);
  // A viewer may wait a few seconds for the first picture (the next keyframe).
  const [pictured, setPictured] = useState(false);
  useEffect(() => {
    if (!viewer || pictured) return;
    const t = window.setInterval(() => session.pictured && setPictured(true), 300);
    return () => window.clearInterval(t);
  }, [viewer, pictured, session]);
  // The host moved them, or their ask for a seat was answered: said for a few seconds.
  const noteText = roleNote(tr, snap);
  const noteKey = Math.max(snap.moved?.n ?? 0, snap.seatAsk?.n ?? 0);
  const [noteShown, setNoteShown] = useState(0);
  useEffect(() => {
    if (!noteKey) return;
    setNoteShown(noteKey);
    const t = window.setTimeout(() => setNoteShown(0), ROLE_NOTE_MS);
    return () => window.clearTimeout(t);
  }, [noteKey]);
  const reconnecting = stage.kind === "reconnecting";
  // "Play as me": this device plays as the host (the stream's own controller): nothing to pick on
  // the TV, no guide, PS as on their own controller.
  const owner = !!session.opts.owner || (stage.kind === "joined" && !!stage.owner);
  const now = useNow(reconnecting);
  const live = stage.kind === "joined" || reconnecting;
  // Waiting for the host to choose their profile: no controller yet, nothing to pick on the TV.
  const picking = isPicking(status);
  // Player 1 is the host's stream's own controller (#687): signed in as the host's PS5 user, so
  // there is no user to pick. Moved off it (the host needed it back, #720), the guide comes back.
  const livePlayer = stage.kind === "joined" || stage.kind === "reconnecting" ? stage.player : 0;
  const [movedOff, setMovedOff] = useState(false);
  const lastPlayer = useRef(livePlayer);
  useEffect(() => {
    if (lastPlayer.current === STREAM_SEAT && livePlayer > STREAM_SEAT) setMovedOff(true);
    if (livePlayer) lastPlayer.current = livePlayer;
  }, [livePlayer]);
  // The buttons over the picture hide after a quiet moment where the picture is the screen
  // (full screen; the /join page always), like a streaming app's. A touch on the picture, a
  // mouse move, Esc or the handle brings them back. Never while the guest must see them
  // (reconnecting, picking a user on the TV) or a mouse or keyboard is on them.
  const [barHover, setBarHover] = useState(false);
  const [barFocus, setBarFocus] = useState(false);
  const autoHide = live && (full || !inApp);
  // Touch: a tap is the game's, so the buttons come and go only on a long press on the picture
  // (away from the controller), the controller's menu button or Hide; full screen starts
  // without them. A mouse or keyboard keeps the quiet-moment hiding.
  const touch = coarsePointer();
  // Picking a user on the TV holds the buttons up for a mouse. On touch they're a card in the
  // middle of the picture, right over the console's user menu (#649), so they stay away and a
  // small note at the top says what to do.
  // Only for a while (#916): when the console never tells us the pick happened (a pick made
  // some other way than PS then ✕), the hint would otherwise sit over the game for good.
  const pickHint = usePickHint(picking);
  // An engine that says `picker` (13.1.13): one banner at the top while the picker may be up, in
  // place of the older hints (which held the buttons up and sat in the middle on touch).
  const pickerSaid = status?.picker != null;
  // A viewer's touch screen has no controller on it: a tap shows the buttons, a quiet moment
  // hides them, as with a mouse.
  const touchPlay = touch && !viewer;
  const chrome = useAutoHide(autoHide, reconnecting || (pickHint && !touch && !pickerSaid) || barHover || barFocus, touchPlay);
  const { poke } = chrome;
  const hold = useRef<{ id: number; x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const endHold = () => {
    if (hold.current) clearTimeout(hold.current.timer);
    hold.current = null;
  };
  useEffect(() => endHold, []);
  // The first time they go on touch, a hint says how to get them back (once per game).
  const [holdHint, setHoldHint] = useState(false);
  const hinted = useRef(false);
  useEffect(() => {
    // After the first-time guide card, which sits over the same spot.
    if (!autoHide || !touchPlay || chrome.shown || !guided || hinted.current) return;
    hinted.current = true;
    setHoldHint(true);
  }, [autoHide, touchPlay, chrome.shown, guided]);
  // Its own timer: the buttons shown within the 6 s (a long press, as the hint says) must not
  // cancel it, or the hint came back every time they were hidden, for the rest of the game.
  useEffect(() => {
    if (!holdHint) return;
    const t = setTimeout(() => setHoldHint(false), 6000);
    return () => clearTimeout(t);
  }, [holdHint]);

  useEffect(() => {
    if (!live) return;
    const el = session.element;
    screen.current?.appendChild(el);
    return () => el.remove();
  }, [live, session]);

  // Sound needs a tap (#657): the first touch, click or key anywhere in the game starts it, as
  // the "Tap for sound" button does. Captured, so the on-screen controller's touches count too;
  // these are the events a browser lets start sound (a touch's pointerdown is not one).
  useEffect(() => {
    if (!live || snap.sound) return;
    const unlock = () => session.startSound();
    const evs = ["pointerup", "touchend", "click", "keydown"] as const;
    for (const e of evs) window.addEventListener(e, unlock, true);
    return () => {
      for (const e of evs) window.removeEventListener(e, unlock, true);
    };
  }, [live, snap.sound, session]);

  useEffect(() => {
    const update = () => setPortrait(window.innerHeight > window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  // The window's full screen, one ask at a time. Leaving it is not instant: Back and then OK on a
  // TV's remote asked for it again while leaving was still under way, the ask was skipped (the
  // page was still full screen), and the late fullscreenchange of leaving turned the game's full
  // screen off again (below). An ask waits for the one before it; one with nothing before it goes
  // at once, inside the key press or tap that a browser wants for full screen.
  const fsAsks = useRef<{ busy: number; last: Promise<void> }>({ busy: 0, last: Promise.resolve() });
  const askFullscreen = useCallback(
    (next: boolean): Promise<void> => {
      const q = fsAsks.current;
      const ask = async () => {
        try {
          await onFullscreen?.(next);
        } catch {
          // Not allowed here: the picture still fills the window.
        }
      };
      const run = (q.busy === 0 ? ask() : q.last.then(ask)).finally(() => {
        q.busy--;
      });
      q.busy++;
      q.last = run;
      return run;
    },
    [onFullscreen],
  );

  // Leaving the view leaves full screen.
  useEffect(() => {
    if (!full) return;
    return () => void askFullscreen(false);
  }, [full, askFullscreen]);

  // Full screen in a Tesla: tried, measured, and only then the way through YouTube.
  const tesla = useTeslaFull({ picture: () => session.element, ask: askFullscreen, onFull: setFull });

  // A phone in the app turned sideways (or already sideways when the game starts): full screen,
  // as the host's player. Only on a turn: leaving full screen sideways stays left.
  const fullNow = useRef(full);
  useEffect(() => {
    fullNow.current = full;
  }, [full]);
  useEffect(() => {
    if (!inApp || !live || !coarsePointer() || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(orientation: landscape)");
    const turn = () => {
      if (!mq.matches || fullNow.current) return;
      setFull(true);
      void askFullscreen(true);
    };
    turn();
    mq.addEventListener?.("change", turn);
    return () => mq.removeEventListener?.("change", turn);
  }, [inApp, live, askFullscreen]);

  // A phone in a browser turned sideways: the page's full layout, and the real full screen where
  // the browser has one (Android Chrome lets the page ask inside the turn itself); upright again
  // leaves it. An iPhone browser has no full screen to ask for: the bars fold away where Safari
  // lets them (useCollapseBars).
  // (Not a car's: its screen is always sideways, and its Full screen is another way out, so the
  // button must offer it rather than say it is on already.)
  useTurns(!inApp && live && touch && !isTesla(), (sideways) => {
    const step = turnStep(sideways, fullNow.current);
    if (!step) return;
    const next = step === "enter";
    fullNow.current = next;
    setFull(next);
    void askFullscreen(next);
  });
  useCollapseBars(!inApp && live && full && touch && !hasFullscreenApi());

  // The app on a TV (#926): the game fills the screen from the start, as a TV app's does. Back
  // shows the buttons, Back again leaves full screen; Full screen is among the buttons.
  useEffect(() => {
    if (!inApp || !live || !tvNavActive() || fullNow.current) return;
    setFull(true);
    void askFullscreen(true);
  }, [inApp, live, askFullscreen]);

  // Esc shows the buttons and leaves full screen (the desktop app's window has no Esc of its
  // own; a browser that kept Esc for the page gets it here). A guest's Esc is never the pad's.
  // Without full screen it moves between the game and its buttons (#926), and it closes the
  // controller check first.
  useEffect(() => {
    if (!live) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (checking) return void latestBack.current();
      poke();
      if (full) return setFull(false);
      const at = focusWhere(document.activeElement, document.body, view.current);
      if (at === "game") latestBack.current();
      else if (at === "controls") game.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [live, full, poke, checking]);

  // System Back on a phone in full screen: back to the picture's place, still playing, as the
  // host's player does (StreamPanel). Same state as the page's own entry: the router sees no
  // navigation.
  useEffect(() => {
    if (!full || !coarsePointer()) return;
    window.history.pushState(window.history.state, "");
    const entry = window.location.href;
    let popped = false;
    const onPop = () => {
      popped = true;
      setFull(false);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (!popped && window.location.href === entry) window.history.back();
    };
  }, [full]);

  // The browser left full screen itself (Esc): back to the picture's place. Not on a touch
  // screen, where Android drops it on a system gesture mid-game and the picture keeps filling.
  // Not while the page's own ask is under way: that change is the page's (leaving, then asking
  // again), not the browser's.
  useEffect(() => {
    if (!full || typeof document === "undefined") return;
    const onChange = () => {
      if (document.fullscreenElement || coarsePointer() || fsAsks.current.busy > 0) return;
      setFull(false);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [full]);

  // ── A TV's remote, a keyboard (#926) ──────────────────────────────────────────────────────
  // The game has a focus spot of its own (data-join-game, over the picture): there, and with
  // nothing focused, the arrows and Enter play. Back (the remote's, the app's system Back, the
  // browser's) works through backStep; Esc as before, and between the game and its buttons.
  const tv = tvNavActive();
  const guideOpen = live && !viewer && !owner && showsGuide({ player: livePlayer, guided, movedOff, reconnecting }) && !status?.playsAs;
  const setFullscreen = async (next: boolean) => {
    setFull(next);
    await askFullscreen(next);
  };
  const focusGame = () => game.current?.focus({ preventScroll: true });
  const dismissGuide = () => {
    safeSetItem(GUIDED_KEY, "1");
    setGuided(true);
    setMovedOff(false);
  };
  /** The buttons over the picture, the focus on the first (Reconnecting's Leave while that shows). */
  const showControls = () => {
    poke();
    const sel = reconnecting ? '[data-testid="join-reconnecting-leave"]' : '[data-testid="join-bar"] button';
    view.current?.querySelector<HTMLElement>(sel)?.focus({ preventScroll: true });
  };
  const closeCheck = () => {
    // Back on the button it was opened from, else the game.
    const opener = view.current?.querySelector<HTMLElement>('[data-testid="join-check-open"]');
    if (opener) opener.focus({ preventScroll: true });
    else focusGame();
    setChecking(false);
  };
  const whereNow = () => focusWhere(document.activeElement, document.body, view.current);
  const [where, setWhere] = useState<FocusWhere>("game");
  useEffect(() => {
    if (!live) return;
    const read = () => setWhere(whereNow());
    // On focusout the next element has the focus only a moment later.
    const later = () => window.setTimeout(read, 0);
    read();
    document.addEventListener("focusin", read);
    document.addEventListener("focusout", later);
    return () => {
      document.removeEventListener("focusin", read);
      document.removeEventListener("focusout", later);
    };
  }, [live]);
  const runBack = (): boolean => {
    const step = live ? backStep({ checking, guide: guideOpen, where: whereNow(), full }) : null;
    switch (step) {
      case "close-check":
        closeCheck();
        return true;
      case "close-guide":
        dismissGuide();
        focusGame();
        return true;
      case "show-controls":
        showControls();
        return true;
      case "leave-full":
        void setFullscreen(false);
        return true;
      default:
        return false;
    }
  };
  const latestBack = useRef(runBack);
  useEffect(() => {
    latestBack.current = runBack;
  });
  // The app's system Back (lib/systemBack) comes here while a step applies. Not on a phone: there
  // Back leaves full screen at once (below), and the buttons come with a long press.
  const backHere = inApp && !touch && live && backStep({ checking, guide: guideOpen, where, full }) !== null;
  useEffect(() => {
    if (!backHere) return;
    return registerBackDismiss(() => void latestBack.current());
  }, [backHere]);
  // The /join page: the browser's Back (a TV's remote) comes here first, through an extra entry
  // in its history; when no step applies it goes on back, out of the page.
  const guardHistory = !inApp && live && !touch;
  useEffect(() => {
    if (!guardHistory) return;
    const entry = window.location.href;
    window.history.pushState(window.history.state, "");
    let held = true;
    const onPop = () => {
      held = false;
      if (!latestBack.current()) return window.history.back();
      window.history.pushState(window.history.state, "");
      held = true;
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (held && window.location.href === entry) window.history.back();
    };
  }, [guardHistory]);
  // In the game, the focus starts on it (so the remote's arrows play), or on the guide's Got it on a
  // TV (its OK would press the cross button in the game). Never away from a control the guest is on.
  const joinedNow = stage.kind === "joined";
  useEffect(() => {
    if (!joinedNow) return;
    const a = document.activeElement;
    if (a && a !== document.body) return;
    const ok = tv && guideOpen ? view.current?.querySelector<HTMLElement>('[data-testid="join-guide-ok"]') : null;
    if (ok) ok.focus({ preventScroll: true });
    else focusGame();
    // When the game starts, not as the guide comes and goes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joinedNow]);
  // A press on the controller is the game's: off the buttons, which then hide again.
  useEffect(() => {
    if (pad.pressed && live && !checking && whereNow() === "controls") focusGame();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pad.pressed]);

  const leave = () => {
    session.leave();
    onLeave();
  };

  if (stage.kind === "connecting" || stage.kind === "asking") {
    return (
      <div
        className={inApp ? "rounded-[var(--radius-card)] bg-neutral-900 text-white" : "flex min-h-[100dvh] flex-col items-center justify-center gap-4 bg-black py-6 text-white"}
        data-join-ui=""
      >
        {stage.kind === "connecting" && hubDown && lanUrl && <OpenOnWifi href={lanUrl} />}
        <Waiting
          text={
            stage.kind === "connecting"
              ? tr("join_connecting", { host }, `Connecting to ${host}…`)
              : session.opts.role
                ? tr("join_watch_waiting", { host }, `You asked to watch. Waiting for ${host} to let you in`)
                : tr("join_waiting", { host }, `Waiting for ${host} to let you in`)
          }
          body={stage.kind === "asking" ? tr("room_waiting_body", { host }, `${host} sees your name on their screen and taps Let in.`) : undefined}
          onCancel={leave}
        />
        {!inApp && isTesla() && <TeslaBar onFull={() => void onFullscreen?.(true)} tip={!session.opts.role} />}
      </div>
    );
  }

  if (stage.kind === "refused" || stage.kind === "ended") {
    const byRoom = !session.opts.invite && !!session.opts.internet && !session.opts.selfPlay;
    // A link that is not the host's (any more) never works: no asking again with it.
    const again = !retryIsUseless(stage, byRoom);
    return (
      <div
        className={
          inApp
            ? "flex flex-col items-center gap-4 rounded-[var(--radius-card)] bg-neutral-900 px-6 py-10 text-center text-white"
            : "flex min-h-[100dvh] flex-col items-center justify-center gap-4 bg-black px-6 py-6 text-center text-white"
        }
        data-testid="join-ended"
        data-why={stage.why}
        data-join-ui=""
      >
        <Users size={28} className="text-white/60" />
        <p className="max-w-sm text-base" data-testid="join-ended-text">
          {endText(
            tr,
            stage,
            host,
            session.opts.internet ?? !!session.opts.transport,
            !!session.opts.role,
            byRoom,
            !!session.opts.owner,
          )}
        </p>
        {/* The invite service can't be reached: on the host's Wi-Fi, their own page still works. */}
        {lanUrl && stage.why === "no_hub" && <OpenOnWifi href={lanUrl} />}
        {/* The code a friend can read out is quicker than another link. */}
        {codeBox && !session.opts.owner && linkIsDead(stage, byRoom) && (
          <div className="w-full max-w-sm text-start" data-testid="join-ended-code">
            {codeBox}
          </div>
        )}
        {stage.kind === "refused" && onAgainWith && <AgainWith stage={stage} onAgainWith={onAgainWith} />}
        <div className="flex flex-wrap justify-center gap-2">
          {again && (
            <button
              type="button"
              onClick={onAgain}
              autoFocus
              className="rounded-full bg-white px-4 py-2 text-sm font-medium text-black"
              data-testid="join-again"
            >
              {session.opts.selfPlay || (stage.kind === "refused" && stage.why === "not_playing")
                ? tr("join_retry", undefined, "Try again")
                : session.opts.role
                  ? tr("rooms_watch_ask", undefined, "Ask to watch")
                  : tr("join_again", undefined, "Ask to join again")}
            </button>
          )}
          <button
            type="button"
            onClick={onLeave}
            autoFocus={!again}
            className="rounded-full bg-white/15 px-4 py-2 text-sm"
            data-testid="join-done"
          >
            {tr("join_done", undefined, "Done")}
          </button>
        </div>
      </div>
    );
  }

  const player = stage.player;
  const light = snap.light ?? playerColor(player);
  const delay = snap.rttMs ?? status?.rttMs ?? null;
  const tone = toneOfTier(snap.tier ?? tierOfMs(delay));
  const coarse = coarsePointer();
  // A PlayStation Portal has its own controls: no on-screen controller by itself (#1358). Where they
  // are not reported the guest would have nothing to play with, so there the hint offers it.
  const onScreenPad = coarse && (!isPlayStationPortal() || onScreenAlways || padAsked);
  const offerPad = coarse && !onScreenPad && !pad.ready;
  const showTouch = live && !viewer && !reconnecting && !pad.ready && onScreenPad && (!inApp || full);
  const showGuide = !viewer && !owner && showsGuide({ player, guided, movedOff, reconnecting });
  const onSeat = !viewer && (player === STREAM_SEAT || owner);
  // Seated in the profile the host chose: nothing to pick on the TV.
  const playsAs = status?.playsAs ?? null;
  // Picking a user on the TV: never the host's own (it ends their game).
  // The PS5 keeps refusing their controller (#1079): never "ready", and nothing to pick.
  const padRefused = !viewer && !!status?.padRefused;
  const waiting = waitProfileText(tr, status, !!viewer);
  const warn = !viewer && !onSeat && !playsAs && !padRefused && !pickerSaid ? pickWarning(tr, status, host) : null;
  // The picker may be up on the TV now: the banner at the top says what never to pick, and
  // nothing else draws over the middle of the picture (where the PS5's row of users is).
  const banner = !viewer && !onSeat && !playsAs && !padRefused && !reconnecting ? pickerBanner(tr, status, snap.host) : null;
  // The page's own PS button: players only (a viewer sends nothing), and not once the host took PS
  // from them (they keep it while they pick a user on the TV, which needs it).
  // Nor for a controller whose own PS button gets through.
  const canPs = !viewer && !reconnecting && !snap.ownPs && !(status?.blockSystem && status.state === "playing");
  const askedSeat = !!viewer && (viewer.askedSeat || !!snap.seatAsk?.ok);
  const leftS = reconnecting ? (stage.deadline - now) / 1000 : 0;
  const toggleFull = () => setFullscreen(!full);
  // A phone in the app, the game in its small box: the buttons go in a bar under the picture
  // (big, nothing over the game) and turning the phone sideways goes full screen, as the host's
  // player does. Full screen keeps them over the picture, hidden until asked for.
  const below = inApp && !full && coarse && live;

  const info = (
    <>
      {viewer ? (
        // No player number, no colour: a clear word for what this is.
        <span className="flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 font-medium" data-testid="join-watching">
          <Eye size={13} aria-hidden />
          {tr("join_watching", undefined, "Watching")}
          {inApp && <span className="text-white/80"> · {host}</span>}
        </span>
      ) : (
        <span
          className="flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 font-medium"
          data-testid="join-player"
        >
          <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: `rgb(${light[0]},${light[1]},${light[2]})` }} />
          <span className="min-w-0 truncate">
            {inApp && !ownPs5 && (
              <span className="text-white/80">
                {tr("join_playing_at", { host }, `Playing at ${host}'s`)}
                {" · "}
              </span>
            )}
            {owner ? (
              <span data-testid="join-owner">{ownPs5 ?? tr("join_owner_playing_as", { host }, `Playing as ${host}`)}</span>
            ) : (
              tr("join_you_are", { n: player }, `You are Player ${player}`)
            )}
          </span>
        </span>
      )}
      {owner && !pad.ready && !reconnecting && (
        <span className="rounded-full bg-black/60 px-2.5 py-1 text-white/80" data-testid="join-owner-tip">
          {tr("join_owner_tip", undefined, "Connect a controller and press a button. It works as your own, PS button included.")}
        </span>
      )}
      {delay != null && (
        <span
          className="rounded-full bg-black/60 px-2 py-1 tabular-nums"
          style={{ color: TONE_COLOR[tone] }}
          data-testid="join-delay"
          data-tone={tone}
          data-path={snap.path ?? undefined}
        >
          {snap.path && <span className="text-white/80">{pathLabel(tr, snap.path)} · </span>}
          {snap.tier && (
            <span className="text-white/80" data-testid="join-tier" data-tier={snap.tier}>
              {tierLabel(tr, snap.tier)} ·{" "}
            </span>
          )}
          {Math.round(delay)} ms
        </span>
      )}
      {/* (The host on their own device reads "Playing as …" already.) */}
      {onSeat && !owner && (
        <span className="rounded-full bg-black/60 px-2.5 py-1 text-white/85" data-testid="join-seat-stream">
          {tr("join_seat_stream", { host }, `You're playing as ${host}'s PS5 user. No need to pick one.`)}
        </span>
      )}
      {playsAs && !onSeat && (
        <span className="rounded-full bg-black/60 px-2.5 py-1 text-white/85" data-testid="join-plays-as">
          {tr("join_plays_as", { profile: playsAs }, `You're playing as ${playsAs}. No need to pick one.`)}
        </span>
      )}
      {waiting && (
        <span className="rounded-2xl bg-black/60 px-2.5 py-1 text-white/85" role="status" data-testid="join-wait-profile">
          {waiting}
        </span>
      )}
      {picking && !viewer && !onSeat && status?.seatNote && (
        <span className="rounded-full bg-black/60 px-2.5 py-1 text-white/85" data-testid="join-seat-note">
          {tr("join_seat_tv_asks", { host }, `${host} chose a profile for you, but it couldn't be used. The TV will ask who you are.`)}
        </span>
      )}
      {picking && !viewer && !onSeat && !padRefused && !pickerSaid && (
        <span className="rounded-2xl bg-white/90 px-2.5 py-1 font-medium text-black" data-testid="join-picking" data-pick={status?.pick ?? ""}>
          {pickText(tr, status, showTouch)}
        </span>
      )}
      {picking && !viewer && !onSeat && !padRefused && status?.freeGuest && (
        <span className="rounded-2xl bg-black/60 px-2.5 py-1 text-white/85" data-testid="join-free-guest">
          {tr("join_free_guest_add", { name: status.freeGuest }, `Choose ${status.freeGuest} on the PS5 (a free guest), or Add User › Play quickly.`)}
        </span>
      )}
      {warn && (
        <span className="rounded-full bg-amber-300 px-2.5 py-1 font-medium text-black" data-testid="join-not-host-user">
          {warn}
        </span>
      )}
      {padRefused && (
        <span className="rounded-2xl bg-amber-300 px-2.5 py-1 font-medium text-black" role="alert" data-testid="join-pad-refused">
          {tr(
            "join_pad_refused",
            { host },
            `${host}'s PS5 isn't taking your controller: nothing you press reaches the TV. Older PS5 firmware may not support extra controllers.`,
          )}
        </span>
      )}
    </>
  );
  const actions = (
    <>
      {autoHide && touchPlay && chrome.shown && !reconnecting && (
        <button
          type="button"
          onClick={chrome.hide}
          className="flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 font-medium"
          data-testid="join-hide-controls"
        >
          <EyeOff size={13} />
          {tr("join_hide_controls", undefined, "Hide")}
        </button>
      )}
      {!snap.sound && (
        <button
          type="button"
          onClick={() => session.startSound()}
          className="flex items-center gap-1 rounded-full bg-white/90 px-2.5 py-1 font-medium text-black"
          data-testid="join-sound"
        >
          <Volume2 size={13} />
          {tr("join_sound", undefined, "Tap for sound")}
        </button>
      )}
      {snap.sound && !snap.noSound && (
        <button
          type="button"
          onClick={() => session.setMuted(!snap.muted)}
          aria-pressed={snap.muted}
          className="flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 hover:bg-white/25"
          data-testid="join-mute"
        >
          {snap.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
          {snap.muted ? tr("rp_unmute", undefined, "Sound on") : tr("rp_mute", undefined, "Mute")}
        </button>
      )}
      {snap.noSound && (
        <span className="flex items-center gap-1 rounded-full bg-black/60 px-2.5 py-1 text-white/80" data-testid="join-no-sound">
          <VolumeX size={13} />
          {tr("join_no_sound", undefined, "No sound in this browser")}
        </span>
      )}
      {showsFullButton(inApp, full) && (
        <button
          type="button"
          onClick={() => {
            // A Tesla's address bar stays over a page's own full screen (join/TeslaFull.tsx).
            if (!inApp && !full && teslaTripWanted()) return void tesla.go();
            // No Fullscreen API (every iPhone browser): the page's full layout, and once the tip.
            if (!inApp && !hasFullscreenApi() && !full) homeTip.showIfNeeded();
            void toggleFull();
          }}
          aria-label={full ? tr("join_exit_fullscreen", undefined, "Leave full screen") : tr("pad_fill", undefined, "Full screen")}
          className="flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 hover:bg-white/25"
          data-testid="join-full"
        >
          {full ? <Minimize size={13} /> : <Expand size={13} />}
        </button>
      )}
      {canPs && (
        <PsButton
          send={() => session.sendPad()}
          label={tr("rp_ps_what", undefined, "PS button. Tap: control center. Hold: home screen.") + " (H)"}
          testId="join-ps"
          className="flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 font-bold hover:bg-white/25"
        >
          {PS_GLYPH}
        </PsButton>
      )}
      {viewer ? (
        // The one thing a viewer may ask of the host: a seat. The host answers by giving one.
        <button
          type="button"
          onClick={() => session.askSeat()}
          disabled={askedSeat}
          className="flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 hover:bg-white/25 disabled:opacity-60"
          data-testid="join-seat-ask"
        >
          <Gamepad2 size={13} aria-hidden />
          {askedSeat ? tr("join_seat_asked_short", undefined, "Asked for a seat") : tr("join_seat_ask", undefined, "Ask for a seat")}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setChecking(true)}
          aria-label={tr("join_check_title", undefined, "Check your controller")}
          title={tr("join_check_title", undefined, "Check your controller")}
          className="flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 hover:bg-white/25"
          data-testid="join-check-open"
        >
          <Gamepad2 size={13} />
        </button>
      )}
      <button
        type="button"
        onClick={leave}
        className="flex items-center gap-1 rounded-full bg-[var(--color-danger,#dc2626)] px-3 py-1 font-medium"
        data-testid="join-leave"
      >
        <LogOut size={13} />
        {tr("join_leave", undefined, "Leave")}
      </button>
    </>
  );
  // Hidden buttons stay in the page and focusable: a keyboard reaching one shows them all.
  const fade = chrome.shown ? "opacity-100" : "pointer-events-none opacity-0";
  const barProps = {
    "data-testid": "join-bar",
    "data-shown": chrome.shown ? "1" : "0",
    onFocus: (e: React.FocusEvent<HTMLDivElement>) => {
      // On a TV any focus is the remote's (#926).
      if (tv || (e.target as Element).matches?.(":focus-visible")) setBarFocus(true);
    },
    onBlur: (e: React.FocusEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setBarFocus(false);
    },
    onPointerEnter: (e: React.PointerEvent) => {
      if (e.pointerType === "mouse") setBarHover(true);
    },
    onPointerLeave: () => setBarHover(false),
  };

  // In the app's Play screen the box is 16:9 and no taller than the window leaves under the
  // page's header (#929: a 1080p window had the picture's bottom below the window), as the host's
  // own picture box (StreamPanel), never under 20rem wide.
  const box =
    full || !inApp
      ? "fixed inset-0 z-[200] bg-black"
      : "relative mx-auto aspect-video w-full max-w-[max(20rem,calc((100dvh_-_22rem)*16/9))] overflow-hidden rounded-[var(--radius-card)] bg-black shadow-[var(--shadow-2)]";

  // Full screen in the app covers the app: the remote's arrows stay inside, as in a dialog.
  const fullInApp = inApp && full;
  return (
    <div className="space-y-2" ref={view} data-join-ui="">
      {homeTip.tip && <HomeScreenTip onClose={homeTip.hide} />}
      <div
        className={`${box} select-none text-white [-webkit-touch-callout:none]`}
        style={{ touchAction: "none" }}
        role={fullInApp ? "dialog" : undefined}
        aria-modal={fullInApp ? true : undefined}
        aria-label={fullInApp ? tr("pad_fill", undefined, "Full screen") : undefined}
        onPointerMove={(e) => {
          if (e.pointerType === "mouse") return poke();
          const h = hold.current;
          if (h && h.id === e.pointerId && Math.hypot(e.clientX - h.x, e.clientY - h.y) > HOLD_SLOP) endHold();
        }}
        onPointerDown={(e) => {
          if (onController(e.target)) return;
          if (e.pointerType === "mouse" || !touchPlay) return poke();
          // A press on a button (the bar's, the guide's, Tap for sound) is that button's.
          if ((e.target as Element).closest?.('[data-testid="join-bar"], button, a, input, [role="button"]')) return;
          endHold();
          const { pointerId: id, clientX: x, clientY: y } = e;
          hold.current = {
            id,
            x,
            y,
            timer: setTimeout(() => {
              hold.current = null;
              navigator.vibrate?.(15);
              chrome.toggle();
            }, HOLD_MS),
          };
        }}
        onPointerUp={endHold}
        onPointerCancel={endHold}
        onPointerLeave={endHold}
        data-testid="join-stage-view"
        data-room-strip-host=""
        data-role={viewer ? "viewer" : "player"}
      >
        <div ref={screen} className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center" aria-hidden />
        {/* Play Rooms: pings, chat and voice over the game (never over the touch controls). */}
        {live && roomExtras}

        {/* The buttons are hidden, and the delay with them: a small reading stays in the corner. */}
        {autoHide && !chrome.shown && !reconnecting && delay != null && (
          <span
            className="pointer-events-none absolute z-10 rounded-full bg-black/40 px-1.5 py-0.5 text-[10px] leading-none tabular-nums"
            style={{
              color: TONE_COLOR[tone],
              top: "max(0.5rem, env(safe-area-inset-top))",
              right: `calc(max(0.5rem, env(safe-area-inset-right)) + var(${ROOM_STRIP_W}, 0px))`,
            }}
            data-testid="join-delay-corner"
          >
            {Math.round(delay)} ms
          </span>
        )}

        {showTouch && !banner ? (
          // Over the on-screen controller: a card in the middle of the picture, which the
          // controller keeps clear (its top row is the shoulders and the touchpad).
          <div
            className={`absolute left-1/2 top-1/2 z-20 flex w-max max-w-[min(24rem,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-2 rounded-2xl bg-black/70 p-3 text-xs backdrop-blur-sm transition-opacity duration-300 ${fade}`}
            {...barProps}
          >
            <div className="flex flex-wrap items-center justify-center gap-2">{info}</div>
            <div className="flex flex-wrap items-center justify-center gap-2">{actions}</div>
          </div>
        ) : below ? null : (
          <div
            className={`absolute inset-x-0 top-0 z-20 flex flex-wrap items-center gap-2 bg-gradient-to-b from-black/70 to-transparent ps-3 pb-5 pt-[max(8px,env(safe-area-inset-top))] text-xs transition-opacity duration-300 ${fade}`}
            style={{ paddingInlineEnd: `calc(0.75rem + var(${ROOM_STRIP_W}, 0px))` }}
            {...barProps}
          >
            {info}
            <span className="flex-1" />
            {actions}
          </div>
        )}

        {/* The buttons hidden: a faint handle, top middle, brings them back (the controller has
            its own, bottom middle). */}
        {!chrome.shown && !showTouch && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              poke();
            }}
            aria-label={tr("join_show_controls", undefined, "Show controls")}
            className="absolute left-1/2 top-[max(6px,env(safe-area-inset-top))] z-20 flex h-7 w-11 -translate-x-1/2 items-center justify-center rounded-full bg-black/40 text-white/70 opacity-60 hover:opacity-100 focus-visible:opacity-100"
            data-testid="join-show-controls"
          >
            <MoreHorizontal size={16} aria-hidden />
          </button>
        )}

        {holdHint && touchPlay && !chrome.shown && (
          <p
            className="pointer-events-none absolute left-1/2 top-[max(10px,env(safe-area-inset-top))] z-20 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-xs text-white/85"
            data-testid="join-hold-hint"
          >
            {tr("join_hold_hint", undefined, "Press and hold the picture to show the buttons")}
          </p>
        )}

        {/* A viewer's picture is held back: the last one stays, dimmed, under the reason. */}
        {viewer?.paused && !reconnecting && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/65 px-6 text-center" data-testid="join-watch-paused" data-why={viewer.why ?? ""}>
            <p className="max-w-sm text-sm font-medium" role="status">
              {viewer.why === "host"
                ? tr("join_watch_paused_host", { host }, `${host} paused your picture.`)
                : tr("join_watch_paused", undefined, "Paused to keep the game smooth for the players. It resumes by itself.")}
            </p>
          </div>
        )}
        {viewer && !viewer.paused && !pictured && !snap.problem && !reconnecting && (
          <p className="pointer-events-none absolute inset-x-4 top-1/2 z-10 -translate-y-1/2 text-center text-sm text-white/85" role="status" data-testid="join-watch-wait">
            {tr("join_watch_wait", undefined, "Waiting for the picture…")}
          </p>
        )}
        {/* Always in the page while in the game, so a screen reader says a line when it comes. */}
        <p
          role="status"
          aria-live="polite"
          className={
            noteShown && noteText
              ? "pointer-events-none absolute left-1/2 top-14 z-30 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-2xl bg-white/90 px-3 py-1.5 text-center text-sm font-medium text-black"
              : "sr-only"
          }
          data-testid="join-role-note"
        >
          {noteShown ? noteText : ""}
        </p>

        {snap.problem && (
          <p className="absolute inset-x-4 top-1/2 z-10 -translate-y-1/2 text-center text-sm text-white/85" data-testid="join-problem">
            {snap.problem === "no_hevc"
              ? tr("pad_watch_no_hevc", undefined, "This device can't play this stream's picture: the computer streams HEVC, and this device plays only H.264.")
              : tr("pad_watch_decode", undefined, "The picture could not be played here.")}
          </p>
        )}

        {!inApp && tesla.card}
        {checking && !viewer && <PadCheck onClose={closeCheck} />}

        {showTouch && <TouchControls stream={session} layout="overlay" room onMenu={() => (chrome.shown ? chrome.hide() : poke())} />}

        {/* (Not under "Remember this computer?", which lies at the same place.) */}
        {!showTouch && !reconnecting && !viewer && !(ownPs5 && roomExtras) && (
          <div
            className={`absolute bottom-3 left-3 z-20 flex items-center gap-2 rounded-2xl bg-black/70 px-3 py-1.5 text-xs transition-opacity duration-300 ${offerPad ? "" : fade}`}
            data-testid="join-pad"
          >
            <Gamepad2 size={14} style={{ color: pad.pressed ? `rgb(${light[0]},${light[1]},${light[2]})` : undefined }} />
            {padRefused && pad.ready
              ? <span data-testid="join-pad-not-taken">{tr("join_pad_not_taken", undefined, "Connected here, but the PS5 isn't taking it")}</span>
              : pad.ready
              ? (
                <span className="flex flex-col items-start gap-1">
                  <span>{tr("join_pad_ready", undefined, "Your controller is ready")}</span>
                  {pad.weak8BitDo && pad.id && <EightBitDoHint id={pad.id} className="text-amber-200/90" />}
                  {pad.kind === "guess" && padPlatform() && (
                    <span className="flex flex-wrap items-center gap-2 text-white/75" data-testid="join-pad-unknown">
                      {tr("join_check_unknown_short", undefined, "Not on our list: buttons may be mixed up.")}
                      <button
                        type="button"
                        onClick={() => setChecking(true)}
                        className="rounded-full bg-white px-2.5 py-0.5 font-medium text-black"
                        data-testid="join-pad-unknown-check"
                      >
                        {tr("join_check_title", undefined, "Check your controller")}
                      </button>
                    </span>
                  )}
                </span>
              )
              : onScreenPad && inApp && !full
                ? tr("join_full_to_play", undefined, "Tap full screen to play with the on-screen controller.")
                : (
                  <span className="flex flex-col">
                    {/* Only a PlayStation Portal is offered the on-screen one, and it has a controller to
                        play with already: reported once a button is pressed (#1358). */}
                    {offerPad ? (
                      <button
                        type="button"
                        onClick={() => {
                          setPadAsked(true);
                          // In the app the controller is over the full-screen picture only.
                          if (inApp && !full) void toggleFull();
                        }}
                        className="min-h-11 self-start rounded-full bg-white px-3 font-medium text-black"
                        data-testid="join-pad-on-screen"
                      >
                        {tr("rp_touch_show", undefined, "Show the on-screen controller")}
                      </button>
                    ) : (
                      <>
                        <span>{tr("join_pad_none", undefined, "Connect a controller (USB or Bluetooth) and press any button.")}</span>
                        <span className="text-white/60" data-testid="join-pad-keys">
                          {tr("join_pad_keys", undefined, "Or use the keyboard: WASD move, arrows D-pad, Enter ✕, Backspace ○, Q □, E △, Tab Options.")}
                        </span>
                      </>
                    )}
                  </span>
                )}
            {/* A TV's remote has no pointer: Back is how the buttons come (#926). */}
            {tv && (
              <span className="max-w-[14rem] border-l border-white/20 pl-2 text-white/70" data-testid="join-tv-back">
                {tr("join_tv_back_hint", undefined, "Press Back on the remote for the buttons.")}
              </span>
            )}
          </div>
        )}

        {status?.blockSystem && !owner && status.state === "playing" && !showTouch && (
          <p
            className={`absolute bottom-3 right-3 z-20 rounded-full bg-black/60 px-3 py-1 text-[11px] text-white/70 transition-opacity duration-300 ${fade}`}
            data-testid="join-blocked"
          >
            {tr("join_block_note", { host }, `${host} turned off PS and Create for friends.`)}
          </p>
        )}

        {banner && (
          <div
            role="status"
            className={`pointer-events-none absolute left-1/2 z-40 flex w-max max-w-[min(36rem,calc(100%-2rem))] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-2xl bg-amber-300 px-3 py-1.5 text-center text-xs font-medium text-black ${
              chrome.shown && !below ? "top-14" : "top-[max(0.5rem,env(safe-area-inset-top))]"
            }`}
            data-testid="join-picker-banner"
            data-blocked={status?.pickGuard?.blocked ? "1" : undefined}
          >
            <span className="min-w-0 flex-1 basis-[12rem]">{banner}</span>
            {/* PS right here while it is the next thing to press: the buttons above hide, and a
                controller's own home button may be this computer's. */}
            {status?.needsPs && canPs && (
              <PsButton
                send={() => session.sendPad()}
                label={tr("join_press_ps", undefined, "Press PS")}
                testId="join-picker-ps"
                className="pointer-events-auto shrink-0 rounded-full bg-black px-3 py-1.5 text-xs font-bold text-white hover:bg-black/80"
              >
                {tr("join_press_ps", undefined, "Press PS")}
              </PsButton>
            )}
          </div>
        )}
        {pickHint && !pickerSaid && !onSeat && touch && !chrome.shown && !reconnecting && (
          <p
            className="pointer-events-none absolute left-1/2 top-2 z-20 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-2xl bg-white/90 px-2.5 py-1 text-center text-xs font-medium text-black"
            data-testid="join-picking-note"
          >
            {pickText(tr, status, showTouch)}
          </p>
        )}
        {warn && pickHint && touch && !chrome.shown && !reconnecting && (
          <p
            className="pointer-events-none absolute left-1/2 top-10 z-20 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-2xl bg-amber-300 px-2.5 py-1 text-center text-xs font-medium text-black"
            data-testid="join-not-host-user-note"
          >
            {warn}
          </p>
        )}

        {showGuide && !playsAs && !waiting && !banner && (
          <div
            className={`absolute left-1/2 z-30 -translate-x-1/2 rounded-2xl border border-white/10 bg-neutral-900/90 shadow-2xl backdrop-blur-md ${
              showTouch
                ? // Between the D-pad and the face buttons, under the touchpad strip, above PS and the
                  // menu button: the controller stays usable while it shows.
                  "top-[4.5rem] max-h-[calc(100%-11rem)] w-[min(20rem,calc(100%-24rem),calc(100%-2rem))] min-w-[min(14rem,calc(100%-2rem))] touch-pan-y overflow-y-auto p-3 text-xs"
                : "bottom-14 w-[min(22rem,calc(100%-2rem))] p-4 text-sm"
            }`}
            data-testid="join-guide"
            data-place={showTouch ? "middle" : "bottom"}
          >
            <p className="font-semibold">{tr("join_guide_title", undefined, "One more step on the TV")}</p>
            <p className="mt-1 text-white/75">
              {tr(
                "join_guide_body_add",
                undefined,
                'On your controller, press PS once. The TV asks "Who\'s using this controller?". Pick Add User › Play quickly or your own user. The host doesn\'t need to do anything.',
              )}
            </p>
            {warn && <p className="mt-1 font-medium text-amber-300">{warn}</p>}
            <div className="my-3 flex flex-wrap items-center gap-2">
              {/* PS right here: whatever this device does with a controller's own home button. */}
              {canPs && (
                <PsButton
                  send={() => session.sendPad()}
                  label={tr("join_press_ps", undefined, "Press PS")}
                  testId="join-guide-ps"
                  className="rounded-full bg-white/15 px-3 py-1 text-xs font-bold hover:bg-white/25"
                >
                  {tr("join_press_ps", undefined, "Press PS")}
                </PsButton>
              )}
              <button
                type="button"
                onClick={() => {
                  dismissGuide();
                  focusGame();
                }}
                className="rounded-full bg-white px-3 py-1 text-xs font-medium text-black"
                data-testid="join-guide-ok"
              >
                {tr("join_guide_ok", undefined, "Got it")}
              </button>
            </div>
            <p className="mt-1 text-white/60">
              {tr(
                "join_guide_menus",
                undefined,
                "On the PS5's home screen only the host controls the menus; your controller plays inside games.",
              )}
            </p>
            <p className="mt-1 text-white/60" data-testid="join-guide-stuck">
              {tr(
                "join_guide_stuck",
                undefined,
                "Nothing moves on that screen? Ask the host to send a bug report from PS5Upload: it shows whether their PS5 takes your controller.",
              )}
            </p>
          </div>
        )}

        {reconnecting && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/70 px-6 text-center" data-testid="join-reconnecting">
            {/* Never stuck waiting: Leave is here too (the buttons above sit under this). */}
            <button
              type="button"
              onClick={leave}
              className="absolute right-3 top-[max(10px,env(safe-area-inset-top))] flex items-center gap-1 rounded-full bg-white/15 px-3 py-1.5 text-sm font-medium hover:bg-white/25"
              data-testid="join-reconnecting-leave"
            >
              <LogOut size={14} />
              {tr("join_leave", undefined, "Leave")}
            </button>
            <span className="h-7 w-7 animate-spin rounded-full border-2 border-white/30 border-t-white" aria-hidden />
            {stage.hostStopped ? (
              <>
                <p className="max-w-sm text-base font-medium" data-testid="join-host-away">
                  {owner
                    ? tr("join_owner_waiting", { host }, `Waiting for ${host} to start Play`)
                    : tr("join_host_stream_stopped", undefined, "The host's stream stopped. Waiting for the host…")}
                </p>
                <p className="text-sm text-white/70" data-testid="join-host-away-left">
                  {tr("join_reconnecting_left", { time: clock(leftS) }, `Your place is kept for ${clock(leftS)}.`)}
                </p>
                {status?.tookHost && (
                  <p className="max-w-sm text-sm text-amber-300" data-testid="join-took-host">
                    {tr(
                      "join_took_host_away",
                      { host },
                      `${host}'s PS5 user was picked on your controller, which ends their game. When it's back and the TV asks who you are, move to Quick Play first, then press ✕.`,
                    )}
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="text-base font-medium">{tr("join_reconnecting", undefined, "Reconnecting…")}</p>
                <p className="text-sm text-white/70" data-testid="join-reconnecting-left">
                  {tr("join_reconnecting_left", { time: clock(leftS) }, `Your place is kept for ${clock(leftS)}.`)}
                </p>
              </>
            )}
          </div>
        )}

        {!inApp && live && portrait && coarse && (
          <div className="pointer-events-none absolute inset-x-0 bottom-16 z-20 flex justify-center">
            <span className="flex items-center gap-2 rounded-full bg-black/70 px-3 py-1.5 text-xs text-white/85">
              <RotateCw size={14} />
              {tr("pad_turn", undefined, "Turn the phone sideways")}
            </span>
          </div>
        )}

        {/* The game's own focus spot (#926): with the focus here the arrows and Enter play, as with
            none. Last, so Shift+Tab goes back to the buttons; it takes no touches or clicks. */}
        <div
          ref={game}
          tabIndex={0}
          data-own-arrows=""
          data-join-game=""
          aria-label={tr("join_game_label", { host }, `${host}'s game`)}
          className="pointer-events-none absolute inset-0 outline-none"
          data-testid="join-game"
        />
      </div>
      {below && (
        // Under the picture on a phone: big, easy to hit, nothing over the game.
        <div
          className="flex flex-wrap items-center gap-2 rounded-[var(--radius-card)] bg-neutral-900 px-3 py-2 text-xs text-white"
          data-testid="join-bar"
          data-shown="1"
          data-below="1"
        >
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2">{info}</div>
          <button
            type="button"
            onClick={() => void toggleFull()}
            className="flex h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full bg-white/15 px-3 text-sm font-medium hover:bg-white/25"
            data-testid="join-fullscreen-below"
          >
            <Expand size={15} />
            {tr("pad_fill", undefined, "Full screen")}
          </button>
          {snap.sound && !snap.noSound ? (
            <button
              type="button"
              onClick={() => session.setMuted(!snap.muted)}
              aria-pressed={snap.muted}
              aria-label={snap.muted ? tr("rp_unmute", undefined, "Sound on") : tr("rp_mute", undefined, "Mute")}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-white/15 hover:bg-white/25"
            >
              {snap.muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
            </button>
          ) : !snap.sound ? (
            <button
              type="button"
              onClick={() => session.startSound()}
              className="flex h-11 items-center justify-center gap-1.5 rounded-full bg-white px-3 text-sm font-medium text-black"
            >
              <Volume2 size={15} />
              {tr("join_sound", undefined, "Tap for sound")}
            </button>
          ) : null}
          <button
            type="button"
            onClick={leave}
            className="flex h-11 items-center justify-center gap-1.5 rounded-full bg-[var(--color-danger,#dc2626)] px-4 text-sm font-medium"
            data-testid="join-leave-below"
          >
            <LogOut size={15} />
            {tr("join_leave", undefined, "Leave")}
          </button>
        </div>
      )}
    </div>
  );
}
