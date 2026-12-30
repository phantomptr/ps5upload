// One guest's Play Together session (#641): the link to the host's engine (lib/joinClient), the
// picture (pad/watchPlayer, in the player's low-latency mode) and the pad this device sends.
// Shared by the /join page a friend opens in any browser and the app's own Join a friend view;
// React reads it through useJoinSession (useSyncExternalStore). The link runs over a WebSocket on
// the LAN, or over a WebRTC data channel for an internet invite (rtcTransport.ts): the same
// messages either way, so the picture, the sound, the pad and the stages are the same.

import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { useSyncExternalStore } from "react";

import { JoinClient, type JoinStage } from "../lib/joinClient";
import type { JoinStatus, ViewerInfo } from "../lib/joinProtocol";
import { gamepadsOf } from "../lib/nativePad";
import { SwipePlayer } from "../lib/padSwipe";
import { installPadTouchReceiver, padPsHeld, padTouchState, setPadTouchpad } from "../lib/padTouchpad";
import { chordKey } from "../lib/room/padChords";
import { deadzonesFor, profileFor } from "../lib/padProfiles";
import {
  IDLE_PAD,
  mergePads,
  padFromGamepads,
  PadButton,
  padFromKeys,
  playRumble,
  swipesFromKeys,
  type PadState,
} from "../lib/remotePlayStream";
import { makeWatchPlayer, type MsePlayer, type SoundReport, type WatchPlayer, type WatchProblem } from "../pad/watchPlayer";
import { rpInput } from "../state/rpInput";
import { setScreenWakeReason } from "../lib/androidScreenWake";
import { setPadForwardReason } from "../lib/androidPadBridge";
import type { NetPath } from "./netPath";
import type { JoinTransport } from "./rtcTransport";
import { TrackPlayer } from "./trackPlayer";
import { guestKeymap } from "./guestKeymap";
import { classify, RttMeter, type Tier } from "./routeTier";
import { RoomLink } from "./roomLink";
import { deviceId, friendKeys, keepPass, passFor, rememberPlayed } from "../lib/room/played";
import { ROOM_CAPS, ROOM_PROTO } from "../lib/room/rooms";

export interface JoinSnapshot {
  stage: JoinStage;
  status: JoinStatus | null;
  /** This page's own round trip, ms. */
  rttMs: number | null;
  light: [number, number, number] | null;
  problem: WatchProblem | null;
  sound: boolean;
  /** The sound cannot play in this browser (#657): said, rather than a silent game. */
  noSound: boolean;
  /** The host's name: from the link, then from the engine's status. */
  host: string | null;
  /** The controller in use sends its own PS button from here: the page needs none (#1358). */
  ownPs: boolean;
  /** The guest muted the game's sound (remembered on this device). */
  muted: boolean;
  /** Which way the connection goes while joined (join/netPath), when it is known. */
  path: NetPath | null;
  /** How good it is (join/routeTier, apps/play/docs/ROUTES.md), from this page's round trips;
   *  null before the first. */
  tier: Tier | null;
  /** Watching with no seat (engine join.rs "Viewers"): paused or not, may talk or not. Null: a
   *  player. While it is set this device's controller, keyboard and touch are not the game's. */
  viewer: ViewerInfo | null;
  /** The host moved this guest just now: to Player `player`, or to watching (0). */
  moved: { player: number; n: number } | null;
  /** This viewer's ask for a seat: sent and showing to the host, or why it was not taken
   *  (`full`: no seat is free; `slow_down`: again in `s` seconds). */
  seatAsk: { ok: boolean; why: string | null; s: number | null; n: number } | null;
}

const MUTED_KEY = "ps5upload.join.muted";
/** The controller (its id) whose PS button this page has seen pressed. */
const OWN_PS_KEY = "ps5upload.join.own_ps";
/** PS in the standard layout. */
const PS_INDEX = 16;

export interface JoinSessionOptions {
  /** The page shows the game now (the app: its Play screen). Absent: always. */
  keysLive?: () => boolean;
  /** The guest socket (direct, or through this app's engine). */
  url: string;
  /** What carries the session: the WebSocket to `url` (the LAN, the default), or an internet
   *  invite's WebRTC data channel (`rtcTransport`, which ignores `url`). */
  transport?: JoinTransport;
  invite: string | null;
  code?: string | null;
  name: string;
  host: string | null;
  /** Ask to watch, not to play (only for a host whose engine lists `"viewers"`). */
  role?: "viewer";
  /** "Play as me" (`&me=1` in the link): the host's own private link. The engine decides the
   *  role from the link's key alone; this only says how the page talks about it before then. */
  owner?: boolean;
  /** "Play from another device" (join/PlayPages.tsx): what goes in each hello (`self`), and the
   *  engine's `self` messages. */
  selfPlay?: { hello: () => Record<string, unknown>; onMessage: (m: Record<string, unknown>) => void };
  /** The way a plain socket goes (the host's page on their Wi-Fi: join/netPath hostPath). An
   *  internet invite's transport says it itself once joined. */
  path?: NetPath | null;
  /** An internet invite (its words for a dropped connection are the internet's); absent: it is
   *  one when it has a transport. A Wi-Fi link's WebRTC join is not. */
  internet?: boolean;
  /** Play Rooms: how this guest found the room, for a knock in the hello on the home network or
   *  Tailscale (the internet's knock goes through the hub first, join/rtcTransport). */
  knock?: { via: string; sealed?: string } | null;
  /** The host's device tag when the room card gave it. */
  hostTag?: string;
  /** What the host is known by before this join (lib/room/played `friendKeys`: its lobby, its
   *  engine's certificate, its address at home): the friend pass it gave this device is kept
   *  under them, and shown in the hello so the host sees "Played with you before". */
  friendKeys?: string[];
}

/** What a 13.0 guest adds to its hello (design 10.2, 10.5): its device id (the tag hosts see),
 *  the room protocol and what it can do. Older engines ignore all of it. */
export function roomHello(knock: JoinSessionOptions["knock"] = null, keys: readonly string[] = []): Record<string, unknown> {
  let device: string | null = null;
  let pass: string | null = null;
  try {
    device = deviceId();
    pass = passFor(keys);
  } catch {
    // No storage or no crypto here: no tag, the host sees the name only.
  }
  return {
    ...(device ? { device } : {}),
    proto: ROOM_PROTO,
    caps: [...ROOM_CAPS],
    // Friend passes (13.0.2): ask for one once the host lets this device in, and show the one it
    // holds for this host. It only says who this is; the host is asked as for anyone.
    remember: true,
    ...(pass ? { pass } : {}),
    ...(knock ? { knock } : {}),
  };
}

/** How often the way is read again while joined (ICE may move to another pair). */
export const PATH_EVERY_MS = 5000;

/** A guest's keyboard (#654): guestKeymap.ts (Remote Play's keys, changeable on this device;
 *  never Escape, which stays the browser's, nor the push-to-talk key). */
export { GUEST_KEYMAP } from "./guestKeymap";

/** The keys held on this device (KeyboardEvent.code), while a session listens. */
export const guestHeld = new Set<string>();

/** Whether a key event is the guest's pad: a mapped key, not typed into a field. */
export function isPadKey(
  e: Pick<KeyboardEvent, "code" | "target" | "ctrlKey" | "metaKey" | "altKey"> & { shiftKey?: boolean },
): boolean {
  if (!(e.code in guestKeymap()) || e.ctrlKey || e.metaKey || e.altKey) return false;
  const t = e.target as (HTMLElement & { isContentEditable?: boolean }) | null;
  // Tab is the game's Options: Shift+Tab is how a keyboard reaches the page's own buttons (Leave),
  // and from there Tab moves between them.
  if (e.code === "Tab" && (e.shiftKey || isControl(t))) return false;
  const tag = t?.tagName;
  return !(tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable || isControl(t));
}

/** A button or a link with the focus: Enter and Space are its own. */
function isControl(t: HTMLElement | null): boolean {
  const tag = t?.tagName;
  if (tag === "BUTTON" || tag === "A") return true;
  const role = t?.getAttribute?.("role");
  return role === "button" || role === "link" || role === "menuitem" || role === "tab" || role === "switch";
}

let padChecking = false;

/** While the guest checks their controller, the game gets an idle pad. */
export function setPadChecking(on: boolean): void {
  padChecking = on;
}

/** What the page tells the host about its picture: none before the first picture, unless the
 *  picture fails, which the host then hears about with the decoder and codec (#720: an iPhone
 *  that never drew a picture sent nothing, so the host could not say which decoder failed). The
 *  sound's path and counters go with it once the sound started (#720: an iPhone guest's sound
 *  stuttered and the host's log said nothing about it). */
export function pageStats(
  stats: { frames: number; snapshot(): Record<string, number | string> | null } | null,
  problem: WatchProblem | null,
  sound: SoundReport | null = null,
): Record<string, number | string> | null {
  if (!stats || (stats.frames === 0 && !problem)) return null;
  const s = stats.snapshot();
  if (!s) return s;
  return { ...s, ...(problem ? { problem } : {}), ...(sound ?? {}) };
}

/** The page's report with the way it plays over and how good that is (engine join.rs PageReport
 *  `route`, `tier`, `route_rtt_ms`, `route_jitter_ms`; apps/play/docs/ROUTES.md), when known. */
export function withRoute(
  stats: Record<string, number | string> | null,
  path: NetPath | null,
  meter: RttMeter,
): Record<string, number | string> | null {
  if (!stats) return stats;
  const r = meter.reading();
  const tier = classify(r);
  return {
    ...stats,
    ...(path ? { route: path } : {}),
    ...(tier ? { tier } : {}),
    ...(r.rttMs != null ? { route_rtt_ms: r.rttMs } : {}),
    ...(r.jitterMs != null ? { route_jitter_ms: r.jitterMs } : {}),
  };
}

/** The swipes of the guest's own keys. */
const guestSwipes = new SwipePlayer();

/** The pad this device is: connected controllers (each through its profile), the keyboard and the
 *  on-screen one, merged. */
export function devicePad(): PadState {
  // Checking the controller (PadCheck): its presses are not the game's.
  if (padChecking) return { ...IDLE_PAD };
  const pads = padFromGamepads(gamepadsOf(typeof navigator === "undefined" ? undefined : navigator), profileFor, deadzonesFor);
  const touch = rpInput.touchPad;
  const keymap = guestKeymap();
  const merged = mergePads(mergePads(pads, padFromKeys(guestHeld, keymap)), touch);
  // The controller's own touchpad, which the Gamepad API never gives (lib/padTouchpad.ts), then a
  // key set to swipe.
  const pt = padTouchState();
  const swipe = guestSwipes.read(swipesFromKeys(guestHeld, keymap), performance.now());
  // The page's own PS button (the bar's, the guide's), or the controller's as the app reads it.
  const buttons = merged.buttons | (rpInput.ps || padPsHeld() ? PadButton.PS : 0) | (pt.click ? PadButton.TOUCHPAD : 0);
  return { ...merged, buttons, touch: pt.touch ?? touch.touch ?? swipe, motion: rpInput.motion ?? null };
}

export class JoinSession {
  readonly client: JoinClient;
  private player: WatchPlayer | MsePlayer | TrackPlayer | null = null;
  private snap: JoinSnapshot;
  private listeners = new Set<() => void>();
  private cleanups: Array<() => void> = [];
  private meter = new RttMeter();
  /** The room as this guest sees it (Play Rooms: seats, pings, chat, voice). */
  readonly room = new RoomLink();
  private notedPlayed = false;
  private notedLobby = false;
  /** The friend pass the host gave in this session, if any. */
  private pass: string | null = null;
  private notes = 0;

  constructor(readonly opts: JoinSessionOptions) {
    this.snap = {
      stage: { kind: "connecting" },
      status: null,
      rttMs: null,
      light: null,
      problem: null,
      sound: false,
      noSound: false,
      host: opts.host,
      muted: readMuted(),
      ownPs: false,
      path: null,
      tier: null,
      viewer: null,
      moved: null,
      seatAsk: null,
    };
    this.client = new JoinClient({
      url: opts.url,
      invite: opts.invite,
      code: opts.code ?? null,
      name: opts.name,
      helloExtra: roomHello(opts.knock ?? null, opts.friendKeys ?? []),
      ...(opts.selfPlay ? { helloMore: opts.selfPlay.hello, onSelf: opts.selfPlay.onMessage } : {}),
      ...(opts.role ? { role: opts.role } : {}),
      onViewer: (viewer) => {
        // No controller while watching: let go of whatever was held.
        if (viewer) this.dropInput();
        this.room.onViewer(viewer);
        this.set({ viewer, ...(viewer?.askedSeat === false && this.snap.seatAsk?.ok ? { seatAsk: null } : {}) });
      },
      onMoved: (player) => this.set({ moved: { player, n: ++this.notes }, seatAsk: null }),
      onSeatAsk: (a) => this.set({ seatAsk: { ok: a.ok, why: a.why, s: a.retryS, n: ++this.notes } }),
      onFriendPass: (pass) => {
        try {
          keepPass(opts.friendKeys ?? [], pass);
        } catch {
          // No storage here: the host sees a new player next time.
        }
        this.pass = pass;
      },
      onRoom: (r) => {
        this.room.onRoom(r);
        // The pass also under the room's lobby (how "Your friends' rooms" finds this host).
        if (r.lobby && !this.notedLobby && this.snap.stage.kind === "joined") {
          this.notedLobby = true;
          try {
            keepPass([...(opts.friendKeys ?? []), ...friendKeys({ lobby: r.lobby })], this.pass);
          } catch {
            // No storage here.
          }
        }
        // Played with this host: their lobby id for "Alex's room is open", the round trip for
        // "last time" (this device only, lib/room/played).
        if (!this.notedPlayed && r.lobby && this.snap.stage.kind === "joined") {
          this.notedPlayed = true;
          try {
            rememberPlayed({ lobby: r.lobby, host: this.snap.host ?? r.name, tag: this.opts.hostTag ?? "", rttMs: r.you?.rttMs ?? this.snap.rttMs });
          } catch {
            // No storage here: nothing remembered.
          }
        }
      },
      onChat: (m) => this.room.onChat(m),
      onChatHistory: (l) => this.room.onChatHistory(l),
      onComms: (c) => this.room.onComms(c),
      onCommsRefused: (r) => this.room.onRefused(r),
      onVoiceState: (m) => this.room.onVoiceState(m),
      onMuted: (m) => this.room.onMuted(m),
      onReady: (left) => this.room.onReady(left),
      onVoice: (d) => this.room.onVoice?.(d),
      WebSocketImpl: opts.transport,
      // The room's controller shortcuts (TOUCHPAD + L1 / R1 / △) are this page's, not the game's.
      readPad: () => {
        const pads = gamepadsOf(typeof navigator === "undefined" ? undefined : navigator);
        this.noteOwnPs(pads);
        return this.room.padThroughChords(devicePad(), chordKey(pads), performance.now());
      },
      onStage: (stage) => {
        this.set({ stage });
        if (stage.kind === "joined") void this.readPath();
        if (stage.kind === "refused" || stage.kind === "ended") this.teardown();
      },
      onStatus: (status) => this.set({ status, host: status.host ?? this.snap.host }),
      onRtt: (rttMs) => {
        this.meter.add(rttMs);
        this.set({ rttMs, tier: classify(this.meter.reading()) });
      },
      onFrame: (d) => this.picture().onMessage(d),
      // How the picture looks here, for the host's panel and log: none before the first picture,
      // unless the picture fails, which the host then hears about (#720).
      readStats: () => withRoute(pageStats(this.player?.stats ?? null, this.snap.problem, this.player?.soundReport() ?? null), this.snap.path, this.meter),
      onCodec: (h, track, audio) => {
        const p = this.picture();
        p.setHevc(h);
        if (p instanceof TrackPlayer) {
          p.setTrack(track, !!audio);
          // The pictures come on the track now: a problem the channel's decoder had is not on show.
          if (track && this.snap.problem) this.set({ problem: null });
        }
      },
      onRumble: (strong, weak) => {
        const pads = gamepadsOf(typeof navigator === "undefined" ? undefined : navigator);
        playRumble(pads, strong, weak);
        // A phone playing on its screen has one motor.
        if (!pads.some((g) => g?.connected)) navigator.vibrate?.(strong || weak ? 200 : 0);
      },
      onLight: (light) => this.set({ light }),
    });
    this.room.sendJson = (m) => this.client.sendJson(m);
    this.room.sendBinary = (b) => this.client.sendBinary(b);
  }

  /** The picture's player, made on first use (needs a document). An internet invite's may take
   *  the pictures as a video track (trackPlayer.ts). */
  picture(): WatchPlayer | MsePlayer | TrackPlayer {
    if (!this.player) {
      const p = makeWatchPlayer(
        (problem) => this.set({ problem }),
        "player",
        () => this.client.askKeyframe(),
      );
      this.player = this.opts.transport ? new TrackPlayer(p) : p;
      this.player.onSoundFail = () => this.set({ noSound: true });
      this.player.setMuted(this.snap.muted);
    }
    return this.player;
  }

  /** Which way the connection goes now: the transport's own word (an internet invite's selected
   *  pair), else what the plain socket's address says. */
  async readPath(): Promise<void> {
    const s = this.client.socket as { netPath?: () => Promise<NetPath | null> } | null;
    let path: NetPath | null = this.opts.path ?? null;
    if (s?.netPath) {
      try {
        path = (await s.netPath()) ?? this.opts.path ?? null;
      } catch {
        path = null;
      }
    }
    if (path !== this.snap.path) this.set({ path });
  }

  /** The element the picture is drawn in (moved into whichever view shows it). */
  get element(): HTMLElement {
    return this.picture().element;
  }

  start(): void {
    // Hidden or out of focus: let go of everything (no stuck stick while the friend is away).
    // Keys held then are let go too (their keyup goes to whatever has the focus next).
    const vis = () => {
      if (document.visibilityState === "hidden") guestHeld.clear();
      // Back: sound the browser stopped while away plays again.
      else this.player?.resumeSound();
      this.client.setNeutral(document.visibilityState === "hidden");
    };
    const blur = () => {
      guestHeld.clear();
      this.client.setNeutral(true);
    };
    // The keyboard plays (#654) while joined; a key typed into a field stays the field's.
    const keyDown = (e: KeyboardEvent) => {
      // Command (macOS): the browser sends no key-up for a key let go while it is down, so a
      // held key would stay held in the game. Let go of everything, as on blur.
      if (e.code === "MetaLeft" || e.code === "MetaRight") return guestHeld.clear();
      // A viewer's keyboard is not a controller: every key stays the page's.
      if (this.client.current.kind !== "joined" || this.client.viewer || !isPadKey(e)) return;
      // The app's other screens are the user's own: the keyboard plays only on the game's.
      if (this.opts.keysLive && !this.opts.keysLive()) return;
      e.preventDefault();
      guestHeld.add(e.code);
    };
    const keyUp = (e: KeyboardEvent) => {
      if (!guestHeld.delete(e.code)) return;
      if (isPadKey(e)) e.preventDefault();
    };
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    const focus = () => {
      this.client.setNeutral(document.visibilityState === "hidden");
      if (document.visibilityState !== "hidden") this.player?.resumeSound();
    };
    document.addEventListener("visibilitychange", vis);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    const pathTimer = setInterval(() => {
      if (this.client.current.kind === "joined") void this.readPath();
    }, PATH_EVERY_MS);
    this.cleanups.push(() => {
      clearInterval(pathTimer);
      document.removeEventListener("visibilitychange", vis);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      guestHeld.clear();
    });
    this.client.start();
  }

  /** Mute or unmute the game's sound; remembered for the next game. */
  setMuted(m: boolean): void {
    this.player?.setMuted(m);
    try {
      localStorage.setItem(MUTED_KEY, m ? "1" : "0");
    } catch {
      // Private mode: this game only.
    }
    this.set({ muted: m });
  }

  startSound(): void {
    // Once: the first touch anywhere and the "Tap for sound" button both call this (#657).
    if (this.snap.sound) return;
    this.picture().startSound();
    this.set({ sound: true });
  }

  leave(): void {
    this.client.leave();
    this.teardown();
  }

  /** The page is going away: keep the place for a reload (the token stays). */
  stop(): void {
    this.client.stop();
    this.teardown();
  }

  private teardown(): void {
    for (const c of this.cleanups.splice(0)) c();
    this.dropInput();
    const p = this.player;
    this.player = null;
    if (p) {
      p.stop();
      p.element.remove();
    }
  }

  /** A viewer asks the host for a seat. */
  askSeat(): void {
    this.client.askSeat();
  }

  /** A picture has been drawn in this session (a viewer may wait a few seconds for the first). */
  get pictured(): boolean {
    const p = this.player;
    if (!p) return false;
    // a video track's frames are counted only when its stats are read (the player's reports):
    // whether its picture shows is asked of the video itself
    return p.stats.frames > 0 || (p instanceof TrackPlayer && p.showing);
  }

  private dropInput(): void {
    guestHeld.clear();
    rpInput.touchPad = { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 };
    rpInput.ps = false;
  }

  /** What the on-screen controller calls on every touch. */
  sendPad(): void {
    this.client.sendPad(false);
  }

  get snapshot(): JoinSnapshot {
    return this.snap;
  }

  /** Many systems keep a controller's PS button for themselves, and nothing says so beforehand.
   *  One that was seen pressed here gets through, and is sent to the game like any other. */
  private noteOwnPs(pads: ReadonlyArray<Gamepad | null>): void {
    const pressed = pads.find((g) => g?.connected && g.mapping === "standard" && g.buttons[PS_INDEX]?.pressed);
    if (pressed && pressed.id !== this.psPad) {
      this.psPad = pressed.id;
      safeSetItem(OWN_PS_KEY, pressed.id);
    }
    const ownPs = !!this.psPad && pads.some((g) => g?.connected && g.id === this.psPad);
    if (ownPs !== this.snap.ownPs) this.set({ ownPs });
  }
  private psPad = safeGetItem(OWN_PS_KEY);

  private set(p: Partial<JoinSnapshot>): void {
    this.snap = { ...this.snap, ...p };
    for (const l of this.listeners) l();
  }

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
}

export function useJoinSession(s: JoinSession): JoinSnapshot {
  return useSyncExternalStore(s.subscribe, () => s.snapshot);
}

function readMuted(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(MUTED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Whether a page the browser brought back as it was (Back or Forward: `pageshow` with
 *  `persisted`) joins again: its session was stopped when the page was left, so one that was
 *  still going (not refused, not over) would otherwise show a game that never moves. */
export function restartsAfterCache(persisted: boolean, kind: JoinStage["kind"]): boolean {
  return persisted && kind !== "refused" && kind !== "ended";
}

/** While `session` is alive (connecting, asking, playing or reconnecting): the screen stays on (a
 *  controller does not count as touching the phone; when it sleeps the page hides, the pad goes
 *  neutral and the game drops to Reconnecting) and controllers are the page's. Returns the undo. */
export function holdWhileJoined(session: JoinSession): () => void {
  const apply = () => {
    const k = session.snapshot.stage.kind;
    const on = k !== "refused" && k !== "ended";
    setScreenWakeReason("play-together", on);
    // A viewer has no controller: the device's own are left alone.
    const plays = on && !session.snapshot.viewer;
    setPadForwardReason("play-together", plays);
    // …and a DualSense's or DualShock 4's touchpad with them.
    setPadTouchpad(plays, undefined, "guest");
  };
  installPadTouchReceiver();
  apply();
  const off = session.subscribe(apply);
  return () => {
    off();
    setScreenWakeReason("play-together", false);
    setPadForwardReason("play-together", false);
    setPadTouchpad(false, undefined, "guest");
  };
}
