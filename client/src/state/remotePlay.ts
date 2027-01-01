import { create } from "zustand";

import { askToSignIn } from "../lib/signInNeeded";
import { getEngineUrl } from "./engine";
import {
  DEFAULT_KEYMAP,
  FIT_ORDER,
  IDLE_PAD,
  PadButton,
  RemotePlayStream,
  loadKeymap,
  mergePads,
  padFromGamepads,
  padFromKeys,
  swipesFromKeys,
  saveKeymap,
  type KeyAction,
  type PadState,
  type PictureFit,
  type StreamError,
  type StreamPhase,
  type StreamStats,
  type PasscodeAsk,
} from "../lib/remotePlayStream";
import { hostRoom } from "../lib/room/hostRoom";
import { chordKey } from "../lib/room/padChords";
import { backgroundPadsAvailable, dedupeAppPads, gamepadsOf, padsLive } from "../lib/nativePad";
import { deadzonesFor, padKind, profileFor } from "../lib/padProfiles";
import { describePads, padActive, padFromMessage, type PadInput } from "../lib/padFrom";
import { isMobile, isPlayStationPortal } from "../lib/platform";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { discardBody } from "../lib/discardBody";
import { setGameMode } from "../lib/gameMode";
import { setScreenWakeReason } from "../lib/androidScreenWake";
import { setPadForwardReason } from "../lib/androidPadBridge";
import "../lib/padTouchpadNative";
import { installPadTouchReceiver, padMotion, padPsHeld, padTouchState, setPadTouchpad } from "../lib/padTouchpad";
import { DualSenseEffects, dualSenseCapable, dualSenseHinted, findDualSenseAtStart, nativePadStats, onDualSenseSeen, PadLight, PadRumble } from "../lib/dualSense";
import { holdUsbPad, onUsbPadTrouble, usbPadAtStart, usbPadChoice, usbPadHeld, usbPadWanted, withUsbPad, type UsbPadChoice } from "../lib/padUsb";
import { applyControls } from "../lib/gameControls";
import { DEFAULT_PICTURE, firstPicture, readPicture, type PictureTools } from "../lib/rpPicture";
import { SwipePlayer } from "../lib/padSwipe";
import { DEFAULT_BUTTON_MAP, readButtonMap, remapPad, swipesHeld, type ButtonMap } from "../lib/rpButtonMap";
import { comboToPs } from "../lib/psButton";
import type { CodecPref } from "../lib/rpHdr";
import { nextKeyboard, type RpKeyboardState } from "../lib/rpKeyboard";
import { pushNotification } from "./notifications";
import { log } from "./logs";
import { trStatic } from "../lib/trStatic";
import { currentControls, rpControls } from "./gameControls";
import { useKbmStore } from "./kbm";
import { emitPadKbm, readKbmStatus } from "../lib/kbmInput";
import { CAPTURE_LIGHT, captureWanted } from "../lib/capturePicture";

/** How Remote Play looks and behaves on this device. */
export interface RpPrefs {
  res: "1920x1080" | "1280x720";
  fps: 60 | 30;
  /** How the picture fills its place: whole with black bars, cropped, or stretched. */
  fit: PictureFit;
  /** fps, bitrate and delay over the picture. */
  showStats: boolean;
  volume: number;
  muted: boolean;
  /** Sound kept ready, ms: lower is less delay, higher rides out a busy network. */
  audioBufferMs: number;
  /** How long a session waits for the app to come back after it left, s. */
  keepAliveS: number;
  /** Clicking the picture takes the keyboard and hides the pointer. */
  capturePointer: boolean;
  rumble: boolean;
  /** The controller drawn over the picture: on touch screens (auto), always, or never. */
  touchControls: "auto" | "on" | "off";
  /** Full screen on a phone or tablet with the on-screen controller hidden: the whole screen
   *  (or each half of it) is the controller's touchpad (#1267). */
  screenTouchpad: "off" | "whole" | "halves";
  /** How solid the on-screen controller is drawn, 0.25 (faint) to 1. */
  touchOpacity: number;
  /** The on-screen controller's size. */
  touchSize: "s" | "m" | "l";
  /** A phone's motion sensors as the controller's (gyro aiming, tilt). */
  motion: boolean;
  /** A DualSense on this computer gets the console's adaptive triggers and haptics (sessions
   *  start in DualSense mode, lib/dualSense.ts). Off, sessions start as before. */
  dualSense: boolean;
  /** Android app: take a DualSense on a USB cable for its triggers, light bar, touchpad and motion
   *  (lib/padUsb.ts). Android gets it back when the stream ends or the app leaves the front. */
  padUsb: boolean;
  /** The same with the controller inside a PlayStation Portal: never tried on one. */
  padUsbPortal: boolean;
  /** Fine vibration on the Portal's own controller instead of plain (lib/padUsb.ts
   *  `fineVibrationHere`): never tried by us. */
  padUsbFine: boolean;
  /** Least delay: the smallest sound buffer and short picture queues (more dropped frames on a
   *  busy network). */
  lowLatency: boolean;
  /** Offer 720p when a 1080p stream keeps losing frames. */
  autoQuality: boolean;
  /** Microphone for voice chat (experimental): sessions are set up for it and the mic button
   *  shows. Off, a session starts exactly as it did before the mic existed. */
  mic: boolean;
  /** Instant replay: the engine keeps the last this-many seconds (15, 30 or 60) to save with
   *  Save replay; 0 = off. */
  replayS: number;
  /** Picture tools: sharpen, colour, 21:9 crop, sharp pixels (lib/rpPicture.ts). */
  picture: PictureTools;
  /** On a phone, screenshots and clips go to the photo library (lib/rpCapture.ts saveCapture). */
  toPhotos: boolean;
  /** Decode on the graphics card when there is one (auto), or always in software: a way out
   *  of a graphics driver's decoder bug (Windows' hardware HEVC, #538/#575), or the system's
   *  media player (MSE) with WebCodecs never tried ("mse": an older Mac whose WebCodecs says yes
   *  and decodes nothing, #720). */
  decoding: "auto" | "software" | "mse";
  /** The video format asked of the console: HEVC where this device decodes it (auto), always
   *  H.264, or HDR (HEVC Main10) where this device can show it in HDR (lib/rpHdr.ts). */
  codec: CodecPref;
  /** The video bitrate asked of the console, kbit/s; 0 = Auto (15 Mbps at 1080p, 10 at 720p).
   *  Go live sends the console's video on as it is, so this is what a streaming site gets. */
  bitrateKbps: number;
  /** What each controller button sends (lib/rpButtonMap.ts); empty = each sends itself. */
  buttonMap: ButtonMap;
  /** Create + Options held together send PS (for a controller whose own home button the system
   *  takes). Off: games may use the two together. */
  psCombo: boolean;
  /** The controller keeps driving the console while another app is in front (#1078), in the
   *  desktop apps that read controllers themselves (lib/nativePad.ts backgroundPadsAvailable).
   *  The keyboard and mouse still need the app in front. */
  padInBackground: boolean;
  /** While the PS5 has the keyboard and mouse, a small "⌃ ⌥ to release" over the picture. */
  kbmChip: boolean;
  /** Holding Esc gives the keyboard and mouse back too (besides the release shortcut). */
  escHoldRelease: boolean;
  /** On a touch screen: the on-screen controller, or the screen as the PS5 mouse's touchpad. */
  touchMode: "controller" | "touchpad";
  /** Full screen: the Controller/Touchpad switch over the picture (it hides with the stream's
   *  controls and a tap brings it back). Off, it shows only outside full screen (#722). */
  touchModeSwitchFull: boolean;
  /** How far the PS5's pointer moves for a finger's movement on the touchpad. */
  touchpadSpeed: number;
  /** Two fingers on the touchpad scroll the other way (off: the content follows the fingers). */
  touchpadReverseScroll: boolean;
  /** The touchpad was last used with the keyboard open: it opens again with the first tap. */
  touchpadKeyboard: boolean;
  /** On other screens of the app, the picture in a small floating window (layout/RemotePlayMini). */
  miniPlayer: boolean;
  /** Android app: leaving the app while playing keeps the picture floating over other apps
   *  (Android's picture in picture, lib/androidPip.ts). */
  systemPip: boolean;
  /** Desktop app: the picture-in-picture window stays on top of other windows (lib/pipOnTop.ts). */
  pipOnTop: boolean;
  /** Desktop app: resizing the picture-in-picture window keeps the picture's shape, no black
   *  bars (lib/pipShape.ts). */
  pipKeepShape: boolean;
  /** What a new session starts with: the picture, sound and controller on this device, or none
   *  of them (Go live and Play Together keep getting the stream; #670, #649). */
  pictureHere: boolean;
}

export const DEFAULT_RP_PREFS: RpPrefs = {
  res: "1920x1080",
  fps: 60,
  fit: "fit",
  showStats: false,
  volume: 1,
  muted: false,
  audioBufferMs: 60,
  keepAliveS: 60,
  capturePointer: true,
  rumble: true,
  touchControls: "auto",
  screenTouchpad: "off",
  touchOpacity: 1,
  touchSize: "m",
  motion: false,
  dualSense: true,
  padUsb: false,
  padUsbPortal: false,
  padUsbFine: false,
  lowLatency: false,
  autoQuality: true,
  mic: false,
  replayS: 0,
  picture: firstPicture(isMobile()),
  toPhotos: true,
  decoding: "auto",
  codec: "auto",
  bitrateKbps: 0,
  buttonMap: DEFAULT_BUTTON_MAP,
  psCombo: false,
  padInBackground: false,
  kbmChip: true,
  escHoldRelease: true,
  touchMode: "controller",
  touchModeSwitchFull: true,
  touchpadSpeed: 1.5,
  touchpadReverseScroll: false,
  touchpadKeyboard: false,
  miniPlayer: true,
  systemPip: true,
  pipOnTop: true,
  pipKeepShape: true,
  pictureHere: true,
};

/** The smallest sound buffer the Sound buffer setting offers. */
export const LOWEST_AUDIO_BUFFER_MS = 40;

/** The sound buffer in use: the smallest one in low-latency mode, else the one chosen. */
export function audioBufferFor(p: Pick<RpPrefs, "lowLatency" | "audioBufferMs">): number {
  return p.lowLatency ? Math.min(LOWEST_AUDIO_BUFFER_MS, p.audioBufferMs) : p.audioBufferMs;
}

/** What the Mute / Sound on button changes. It reads muted the way the button shows it (muted, or
 *  the volume at 0): at volume 0 one press is Sound on, not a "mute" that leaves it silent. */
export function soundToggle(p: Pick<RpPrefs, "muted" | "volume">): Partial<RpPrefs> {
  return p.muted || p.volume === 0 ? { muted: false, volume: p.volume || 1 } : { muted: true };
}

const PREFS_KEY = "ps5upload.rp_prefs.v1";
/** Set once a PlayStation Portal's old "on" was looked at ([dropOldPortalPad]). */
const PORTAL_PAD_KEY = "ps5upload.rp_portal_pad.v1";

/** Older versions saved the on-screen controller as on, on a PlayStation Portal too, and that came
 *  before its default (off) after an update (#1358). Such an "on" is dropped once; one chosen
 *  after that stays. */
function dropOldPortalPad(): void {
  if (!isPlayStationPortal() || safeGetItem(PORTAL_PAD_KEY)) return;
  safeSetItem(PORTAL_PAD_KEY, "1");
  const saved = JSON.parse(safeGetItem(PREFS_KEY) ?? "{}") as Partial<RpPrefs>;
  if (saved.touchControls === "on")
    safeSetItem(PREFS_KEY, JSON.stringify({ ...saved, touchControls: "auto" }));
}

/** The bitrates Settings › Picture offers (kbit/s; 0 = Auto), highest first. The engine takes
 *  2000..=100000 (rp_stream_api.rs MAX_BITRATE_KBPS). A PS5 Pro (13.60) took 30000 and 50000; 75000 and
 *  100000 were not tried on one yet. */
export const RP_BITRATES: readonly number[] = [0, 100000, 75000, 50000, 40000, 30000, 20000, 15000, 12000, 10000, 8000, 6000, 4500, 3000];

/** The most Auto asks for (1080p); above it a session is one the PS5 may never have been asked
 *  for by its own app. */
export const AUTO_MAX_KBPS = 15000;

/** The highest bitrate a real PS5 is known to have taken. */
const PROVEN_KBPS = 50000;
/** A stream above that which ends so soon after its first picture ended because of it, most likely:
 *  an encoder that is asked for too much starts, then stops. */
const STOPPED_SOON_MS = 15_000;

/** A session asked above Auto ended before its first picture (`playedMs` null), or above what is
 *  proven soon after it, with an error that can be the PS5 not taking that bitrate (the video side
 *  would not start, or the console just ended it): worth one more try at Auto. Errors that say what
 *  else went wrong (busy, asleep, keys, …) are not. */
export function refusedAtBitrate(code: string, askedKbps: number, playedMs: number | null): boolean {
  return (
    (playedMs === null || (askedKbps > PROVEN_KBPS && playedMs < STOPPED_SOON_MS)) &&
    askedKbps > AUTO_MAX_KBPS &&
    ["video_refused", "console_ended", "lost", "other"].includes(code)
  );
}

export function loadRpPrefs(): RpPrefs {
  try {
    dropOldPortalPad();
    const raw = safeGetItem(PREFS_KEY);
    const p = { ...DEFAULT_RP_PREFS, ...(raw ? (JSON.parse(raw) as Partial<RpPrefs>) : {}) };
    const codec: CodecPref = p.codec === "h264" || p.codec === "hdr" ? p.codec : "auto";
    const touchMode = p.touchMode === "touchpad" ? "touchpad" : "controller";
    const touchpadSpeed = Number.isFinite(p.touchpadSpeed) ? Math.min(4, Math.max(0.5, p.touchpadSpeed)) : 1.5;
    const bitrateKbps = RP_BITRATES.includes(p.bitrateKbps) ? p.bitrateKbps : 0;
    // A value this version has no use for (hand-edited, a restored backup) falls back: `res` is
    // split into numbers for the session, so a bad one would fail every stream.
    const one = <T,>(v: T, allowed: readonly T[], fallback: T): T => (allowed.includes(v) ? v : fallback);
    return {
      ...p,
      res: one(p.res, ["1920x1080", "1280x720"], DEFAULT_RP_PREFS.res),
      fps: one(p.fps, [60, 30], DEFAULT_RP_PREFS.fps),
      fit: one(p.fit, FIT_ORDER, DEFAULT_RP_PREFS.fit),
      touchSize: one(p.touchSize, ["s", "m", "l"], DEFAULT_RP_PREFS.touchSize),
      screenTouchpad: one(p.screenTouchpad, ["off", "whole", "halves"], DEFAULT_RP_PREFS.screenTouchpad),
      decoding: one(p.decoding, ["auto", "software", "mse"], DEFAULT_RP_PREFS.decoding),
      codec,
      bitrateKbps,
      touchMode,
      touchModeSwitchFull: p.touchModeSwitchFull !== false,
      touchpadSpeed,
      touchpadReverseScroll: p.touchpadReverseScroll === true,
      touchpadKeyboard: p.touchpadKeyboard === true,
      // Saved before there were picture tools: as the PS5 sends it, as then.
      picture: raw && !(JSON.parse(raw) as Partial<RpPrefs>).picture ? DEFAULT_PICTURE : readPicture(p.picture),
      buttonMap: readButtonMap(p.buttonMap),
      psCombo: p.psCombo === true,
      padInBackground: p.padInBackground === true,
      padUsb: p.padUsb === true,
      padUsbPortal: p.padUsbPortal === true,
      padUsbFine: p.padUsbFine === true,
      pipOnTop: p.pipOnTop !== false,
      pipKeepShape: p.pipKeepShape !== false,
    };
  } catch {
    return DEFAULT_RP_PREFS;
  }
}

/** The console, with the Wake & sign in keys a stream starts with. */
export interface RpTarget {
  host: string;
  name: string;
  registKey: string;
  rpKey: string;
  /** The PS5 user this pairing is for, when known (#1041): its PSN account id (base64), for the
   *  engine to compare with the user in front on the PS5, and its name, for the end message. */
  accountId?: string;
  userName?: string;
}

/** The controllers on USB the running stream may take, as its start had them (Android app). */
let usbAtStart: UsbPadChoice = { dualsense: false, portal: false };

/** The capture device's sound plays in place of Remote Play's (state/capturePicture.ts). */
let captureSound = false;

/** Remote Play's volume: none while muted or while a capture device's sound plays instead. */
function rpVolume(p: Pick<RpPrefs, "muted" | "volume">): number {
  return p.muted || captureSound ? 0 : p.volume;
}

/** The capture device's sound took over from Remote Play's (on) or gave it back (off). */
export function setCaptureSound(on: boolean): void {
  captureSound = on;
  const s = useRemotePlayStore.getState();
  s.stream?.setVolume(rpVolume(s.prefs));
}

/** The fixed-for-a-session settings a restart may change for that session alone. */
export type SessionQuality = Partial<Pick<RpPrefs, "res" | "codec" | "bitrateKbps" | "pictureHere">>;

interface RpState {
  stream: RemotePlayStream | null;
  target: RpTarget | null;
  phase: StreamPhase | null;
  error: StreamError | null;
  stats: StreamStats | null;
  light: [number, number, number] | null;
  /** The console's on-screen keyboard is open (lib/rpKeyboard.ts); the stream shows a text box. */
  keyboard: RpKeyboardState | null;
  /** The text box is closed here (done or cancelled) before the console says so. */
  closeKeyboard: () => void;
  /** The console waits for the user's sign-in passcode (`seq` changes with each ask). Only
   *  whether it asks lives here: the digits are sent straight on and never kept. */
  passcode: (PasscodeAsk & { seq: number }) | null;
  answerPasscode: (digits: string) => void;
  cancelPasscode: () => void;
  prefs: RpPrefs;
  keymap: Record<string, KeyAction>;
  /** The Remote Play screen is on show: only then do controllers drive the console. */
  onScreen: boolean;
  /** The picture is in picture in picture, and how: a window of its own (desktop app popup or
   *  the browser's Document Picture-in-Picture), or the browser's video picture in picture. */
  pip: PipKind | null;
  /** The picture-in-picture window, when the picture is in one (not for "video"). */
  pipWindow: Window | null;
  /** What this session runs at instead of the saved prefs ("Switch to 720p", Go live's restart).
   *  Ends with the session: the saved settings are what the next one starts with. */
  sessionQuality: SessionQuality | null;
  /** What the last start asked for (kept after it ends): "Restart with the same settings". */
  lastQuality: SessionQuality | null;
  /** Compare (Settings › Picture tools): left of this part of the picture (0-1) it shows as the PS5
   *  sent it. Null: not comparing. Never saved, and over with the session. */
  compare: number | null;
  setCompare: (at: number | null) => void;
  /** This session's picture on this device: off, nothing is decoded or played here. */
  pictureHere: boolean;
  /** Turn it off or back on for this session (Settings keep what the next one starts with). */
  setPictureHere: (on: boolean) => void;
  start: (t: RpTarget, opts?: { attach?: boolean; quality?: SessionQuality | null }) => Promise<void>;
  stop: () => void;
  /** Stop to start again at once (Play Together stays open). */
  stopForRestart: () => void;
  setPrefs: (p: Partial<RpPrefs>) => void;
  setKeymap: (k: Record<string, KeyAction> | null) => void;
  setOnScreen: (v: boolean) => void;
  setPip: (kind: PipKind | null, win?: Window | null) => void;
}

/** popup: the desktop app's always-on-top window; document: the browser's Document
 *  Picture-in-Picture; video: the browser's video picture in picture (picture only). */
export type PipKind = "popup" | "document" | "video";

// rpInput and pauseRpInput live in ./rpInput (kept small: the friend's and the phone's pages
// read rpInput, and importing this store would carry all of Remote Play into them).
export { isShortcutKey, pauseRpInput, releaseForCommand, rpInput } from "./rpInput";
import { chosenMotion, rpInput } from "./rpInput";

/** Controllers as every window showing the stream sees them. A hidden page's list can be a
 *  stale snapshot (buttons stuck down), so only visible ones count. Read once each: the same
 *  pad seen by two windows counts once (padFromGamepads takes the strongest). */
export function rpGamepads(): Array<Gamepad | null> {
  const out: Array<Gamepad | null> = [];
  const pip = useRemotePlayStore.getState().pipWindow;
  const opts = { background: padsInBackground(), focused: appFocused() };
  const add = (w: Window | null | undefined) => {
    try {
      if (!w || w.closed || w.document.visibilityState !== "visible") return;
      out.push(...gamepadsOf(w.navigator, opts));
    } catch {
      // A window being torn down.
    }
  };
  if (typeof window !== "undefined") add(window);
  add(pip);
  return withUsbPad(dedupeAppPads(out));
}

/** Settings › Controls › "Controller keeps playing when PS5Upload is not in front" is on, where
 *  it can work (#1078). */
function padsInBackground(): boolean {
  return useRemotePlayStore.getState().prefs.padInBackground && backgroundPadsAvailable();
}

/** A window of the app (its own or its picture-in-picture one) has the focus. */
function appFocused(): boolean {
  const has = (w: Window | null | undefined) => {
    try {
      return !!w && !w.closed && w.document.hasFocus();
    } catch {
      return false;
    }
  };
  return typeof window !== "undefined" && (has(window) || has(useRemotePlayStore.getState().pipWindow));
}

/** A controller is connected, and neither it nor anything the browser sees has motors to run. */
export function padsCannotVibrate(
  pads: ReadonlyArray<Gamepad | null> = rpGamepads(),
  browserPads: ReadonlyArray<Gamepad | null> = globalThis.navigator?.getGamepads?.() ?? [],
): boolean {
  // The app itself writes the rumble to a controller it has on USB.
  if (usbPadHeld()) return false;
  const motors = (g: Gamepad | null) => !!(g as (Gamepad & { vibrationActuator?: unknown }) | null)?.vibrationActuator;
  return pads.some((g) => !!g?.connected) && !pads.some(motors) && !browserPads.some(motors);
}

function readPad(): PadState {
  if (rpInput.paused) return IDLE_PAD;
  const s = useRemotePlayStore.getState();
  if (!s.pictureHere) return IDLE_PAD;
  const controls = currentControls();
  // A macro's key plays the macro, not whatever button the key map gives it.
  const macroKeys = controls?.macros.length ? new Set(controls.macros.map((m) => m.key)) : null;
  const held = macroKeys ? new Set([...rpInput.held].filter((k) => !macroKeys.has(k))) : rpInput.held;
  const keys = padFromKeys(held, s.keymap);
  // A controller drives the console while you are looking at the stream, not while you use
  // another screen or another app. A picture-in-picture window is the stream on show whatever
  // has the focus: there the controller plays it while you use another app, where the system
  // gives a background window controller input at all (Chromium does; WebKit gives it only to
  // the window in front). Settings can keep it playing while another app is in front, where the
  // app reads the controller itself (#1078): rpGamepads then reads only that.
  const pip = !!s.pipWindow && !s.pipWindow.closed;
  const live = padsLive({
    mapping: rpInput.mapping,
    pip,
    onScreen: s.onScreen,
    focused: typeof document !== "undefined" && document.hasFocus(),
    background: padsInBackground(),
  });
  const read = live ? padFromGamepads(rpGamepads(), profileFor, deadzonesFor) : IDLE_PAD;
  // A DualSense's touchpad, which the Gamepad API never gives (lib/padTouchpad.ts): the same
  // rule as its buttons, and the click is the touchpad button whatever the browser reports.
  const pt = live ? padTouchState() : null;
  // Controller buttons sent as Settings › Controller buttons says (the keyboard has its own map).
  // The PS button too, where the app reads it itself (the Mac's web view can lose it).
  const own = (pt?.click ? PadButton.TOUCHPAD : 0) | (live && padPsHeld() ? PadButton.PS : 0);
  const asRead = own ? { ...read, buttons: read.buttons | own } : read;
  const mapped = remapPad(asRead, s.prefs.buttonMap);
  // Create + Options together as PS, when turned on (a controller whose own home button never
  // gets here: lib/psButton.ts).
  const pads = s.prefs.psCombo ? { ...mapped, buttons: comboToPs(mapped.buttons, true) } : mapped;
  const both = mergePads(mergePads(keys, pads), rpInput.touchPad);
  // Swipes sent by a button or a key (a controller with no touchpad). A real finger comes first.
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const swipe = rpSwipes.read([...swipesHeld(asRead, s.prefs.buttonMap), ...swipesFromKeys(held, s.keymap)], now);
  const merged = {
    ...both,
    // The page's own PS button (the bar's, the menu's).
    buttons: rpInput.ps ? both.buttons | PadButton.PS : both.buttons,
    touch: rpInput.touch ?? pt?.touch ?? rpInput.touchPad.touch ?? swipe,
    // A phone's motion, else a DualSense's (read with its touchpad, same rule).
    motion: chosenMotion(live ? padMotion() : null),
  };
  // The running game's turbo, mouse aim and macros (Game panel › Controls).
  const out = applyControls(merged, controls, rpInput.held, rpControls, now);
  // Which inputs fed the pad this session, for the engine's controller check (lib/padFrom.ts).
  if (padActive(read) || own & PadButton.PS) padInputs.add("controller");
  if (padActive(keys)) padInputs.add("keys");
  if (padActive(rpInput.touchPad) || rpInput.touch) padInputs.add("touch");
  if (pt?.click || pt?.touch) padInputs.add("touchpad");
  if (out !== merged) padInputs.add("controls");
  // The host's room shortcuts (TOUCHPAD + L1 / R1 / △) while their Play Room's view is up.
  return hostRoom.padThroughChords(out, chordKey(rpGamepads()), now);
}

/** The swipes of Settings › Controller buttons and Keyboard controls. */
const rpSwipes = new SwipePlayer();

/** The inputs that fed the pad since the stream started (lib/padFrom.ts). */
const padInputs = new Set<PadInput>();

/** What feeds the pad, read by the stream only when the pad changed. */
function readPadFrom(): { key: string; value: unknown } {
  return padFromMessage(padInputs, describePads(rpGamepads(), padKind));
}

export const useRemotePlayStore = create<RpState>((set, get) => ({
  stream: null,
  target: null,
  phase: null,
  error: null,
  stats: null,
  light: null,
  keyboard: null,
  closeKeyboard: () => set({ keyboard: null }),
  passcode: null,
  answerPasscode: (digits) => {
    const st = get();
    if (st.stream?.sendPasscode(digits)) set({ passcode: null });
  },
  cancelPasscode: () => {
    get().stream?.cancelPasscode();
    set({ passcode: null });
  },
  prefs: loadRpPrefs(),
  keymap: loadKeymap(),
  onScreen: false,
  pip: null,
  pipWindow: null,
  sessionQuality: null,
  lastQuality: null,
  compare: null,
  setCompare(at) {
    set({ compare: at });
    get().stream?.setCompare(at);
  },
  pictureHere: true,
  setPictureHere(on) {
    const stream = get().stream;
    if (!on) {
      rpInput.held.clear();
      rpInput.touch = null;
      rpInput.touchPad = IDLE_PAD;
    }
    if (stream) stream.setPictureHere(on);
    else set({ pictureHere: on });
  },

  async start(t, opts) {
    const cur = get().stream;
    if (cur && cur.currentPhase !== "ended") return;
    const { prefs } = get();
    // The picture from a capture device (#893, state/capturePicture.ts): the console is asked
    // for the lightest stream, which carries the controls and a picture to fall back to. A page
    // joining a running session asks for nothing, as always.
    const light = !opts?.attach && captureWanted(t.host);
    const quality: SessionQuality | null = light
      ? { ...(opts?.quality ?? {}), res: CAPTURE_LIGHT.res, bitrateKbps: CAPTURE_LIGHT.bitrateKbps }
      : (opts?.quality ?? null);
    if (light) {
      log.info("remote-play", "picture from a capture device: Remote Play at 720p, 30 fps, 3 Mbps");
      void import("./capturePicture").catch(() => {});
    }
    const [width, height] = (quality?.res ?? prefs.res).split("x").map(Number);
    // A DualSense here: the session starts in DualSense mode (triggers and haptics). Only the
    // desktop app looks (and only it waits for the answer), and the Android app for one on USB when
    // Settings says so: Android may ask the person first.
    const onUsb = usbPadChoice(prefs);
    const wantsUsb = usbPadWanted(onUsb);
    const wantsDs = wantsUsb || (prefs.dualSense && dualSenseCapable());
    const found = wantsUsb ? await usbPadAtStart(onUsb, prefs.padUsbFine) : wantsDs ? await findDualSenseAtStart(() => dualSenseHinted(rpGamepads())) : null;
    const ds = found?.info ?? null;
    // Why a session has controller effects or has none is the first thing a report about them
    // needs (#1009, #1013).
    if (found) log.info("remote-play", found.line);
    else if (dualSenseCapable()) log.info("remote-play", "controller effects: no DualSense mode, turned off in Settings");
    // Started meanwhile (a second tap while the controller was looked for).
    const now = get().stream;
    if (now && now.currentPhase !== "ended") return;
    usbAtStart = onUsb;
    /** The app writes to a DualSense itself in this stream. */
    const writes = wantsUsb || dualSenseCapable();
    const dualSense = ds
      ? new DualSenseEffects(
          ds,
          (strong, weak) => get().stream?.vibrate(strong, weak),
          // The Portal's own switches work at once, in case it feels or sounds wrong there.
          wantsUsb ? () => (!get().prefs.rumble ? "none" : get().prefs.padUsbFine ? "fine" : "plain") : undefined,
        )
      : undefined;
    // Without DualSense mode the desktop app still writes the console's rumble to a DualSense it
    // has open (#1009): one found only after the start (the session began with none, so the PS5
    // was told the controller is a plain one) vibrates without a stop and a new start.
    const padRumble = !dualSense && writes ? new PadRumble() : undefined;
    // The console's light-bar colour goes to a DualSense the app has open in every desktop
    // stream (#1013); the pad gets its own light back with the reset `dualSense.stop()` or
    // `padRumble.stop()` sends at the end.
    const padLight = writes ? new PadLight() : undefined;
    // A page joining a running session takes what the session has (the engine says).
    const pictureHere = opts?.attach ? undefined : (quality?.pictureHere ?? prefs.pictureHere);
    // A page joining a running session asks for nothing: the session has its bitrate.
    const askedKbps = opts?.attach ? 0 : (quality?.bitrateKbps ?? prefs.bitrateKbps) || 0;
    // When the first picture came.
    let playedAt: number | null = null;
    let fellBack = false;
    // A DualSense that shows up after a start without DualSense mode: the console was told the
    // controller is a plain one when the session began and cannot be told otherwise now. Its
    // rumble goes to it from now on (`padRumble`); the player is told, once, that its trigger
    // effects and haptics need a new start.
    let stopSeen: (() => void) | null = null;
    let seenEnded = false;
    if (wantsDs && !ds) {
      let told = false;
      void onDualSenseSeen(() => {
        if (told || get().stream !== stream || stream.currentPhase === "ended") return;
        told = true;
        log.info(
          "remote-play",
          "controller effects: a DualSense appeared after the start; rumble is written to it now, triggers and haptics need a stop and a new start",
        );
        pushNotification(
          "info",
          trStatic(
            "rp_dualsense_late",
            "Your DualSense was found after the stream started. To get its trigger effects and haptics, stop the stream and start it again.",
          ),
        );
      }).then((stop) => {
        if (seenEnded) stop();
        else stopSeen = stop;
      });
    }
    const stream: RemotePlayStream = new RemotePlayStream({
      pictureHere,
      onPictureHere: (on) => {
        if (get().stream === stream) set({ pictureHere: on });
      },
      host: t.host,
      registKey: t.registKey,
      rpKey: t.rpKey,
      accountId: t.accountId,
      width,
      height,
      fps: light ? CAPTURE_LIGHT.fps : prefs.fps,
      keepAliveS: prefs.keepAliveS,
      audioBufferMs: audioBufferFor(prefs),
      lowLatency: prefs.lowLatency,
      attach: opts?.attach,
      fit: prefs.fit,
      mic: prefs.mic,
      dualSense,
      padRumble,
      padLight,
      replayS: prefs.replayS,
      picture: prefs.picture,
      decoding: prefs.decoding,
      codec: quality?.codec ?? prefs.codec,
      bitrateKbps: (quality?.bitrateKbps ?? prefs.bitrateKbps) || undefined,
      onPictureOff: (why) =>
        // Nobody chose what a new install starts with: nothing to tell when a device has no time for it.
        get().prefs.picture.auto ||
        pushNotification(
          why === "lighter" ? "info" : "warning",
          why === "lighter"
            ? trStatic("rp_picture_off_lighter", "Smart upscaling takes too long on this device, so the picture uses the lighter one (FSR 1).")
            : why === "slow"
            ? trStatic("rp_picture_off_slow", "Picture tools turned off: this device could not keep up.")
            : why === "device"
            ? trStatic("rp_picture_off_device", "Picture tools turned off: they don't work with this device's own video decoder.")
            : why === "linux"
              ? trStatic(
                  "rp_picture_off_linux",
                  "Sharpen and upscaling are off: with the Linux app's safe graphics, drawing them makes the stream lag. Chrome on Linux has them.",
                )
              : trStatic("rp_picture_off_failed", "Picture tools turned off: this device has no WebGL 2."),
        ),
      onHdrOff: (_why, started) => {
        // HDR did not work here: back to Auto so the next start is plain HEVC (the reason is in
        // the logs).
        if (get().prefs.codec === "hdr") get().setPrefs({ codec: "auto" });
        pushNotification(
          "warning",
          started
            ? trStatic(
                "rp_hdr_off_started",
                "HDR could not be shown on this device, so the picture is shown in SDR. Video format is back to Auto for the next start.",
              )
            : trStatic(
                "rp_hdr_off",
                "HDR does not work on this device, so this stream is SDR. Video format is back to Auto.",
              ),
        );
      },
      onHevcFailed: () => {
        get().setPrefs({ codec: "h264" });
        pushNotification(
          "warning",
          trStatic(
            "rp_codec_now_h264",
            "This device showed no picture in the video format it tried, so Video format is now H.264. Press Start to play again.",
          ),
        );
      },
      rumble: () => get().prefs.rumble,
      padStats: writes
        ? async () => {
            const st = await nativePadStats();
            if (st) log.info("remote-play", `controller effects at the end: ${JSON.stringify(st)}`);
            return st as Record<string, number> | null;
          }
        : undefined,
      onPhase: (p) => {
        if (get().stream !== stream) return;
        if (p === "playing") playedAt ??= Date.now();
        set({ phase: p });
        if (p === "ended") {
          seenEnded = true;
          stopSeen?.();
          stopSeen = null;
          dualSense?.stop();
          padRumble?.stop();
          rpInput.held.clear();
          set({ stream: null, compare: null, light: null, keyboard: null, passcode: null, sessionQuality: null });
        }
      },
      onStats: (st) => get().stream === stream && set({ stats: st }),
      onError: (e) => {
        if (get().stream !== stream) return;
        // Someone who took this PS5 user on a controller ended it: that says nothing about the rate.
        // A user who was in front all along is no sign of that: with one user on the PS5 it always is.
        const taken =
          playedAt !== null &&
          (!!e.guestPicked || e.sameUser === "picked" || (e.sameUser === "in_front" && !e.frontFromStart));
        if (!fellBack && !taken && refusedAtBitrate(e.code, askedKbps, playedAt === null ? null : Date.now() - playedAt)) {
          // Once: the next try is at Auto, which never comes back here.
          fellBack = true;
          if (get().prefs.bitrateKbps === askedKbps) get().setPrefs({ bitrateKbps: 0 });
          pushNotification(
            "warning",
            trStatic(
              "rp_bitrate_fell_back",
              "The PS5 did not start the stream at {mbps} Mbps, so Bitrate is back to Auto and the stream starts again.",
              { mbps: String(askedKbps / 1000) },
            ),
          );
          log.warn("remote-play", `no picture at ${askedKbps} kbit/s (${e.code}: ${e.detail}); starting again at Auto`);
          void import("./rpQuality")
            .then(({ useRpQualityStore }) => useRpQualityStore.getState().startAgain(t, { ...(quality ?? {}), bitrateKbps: 0 }))
            .catch(() => {});
          return;
        }
        // A friend who picked this stream's PS5 user ended it: never started again by itself (a
        // restart under a room's players picked the same profile again). The Play screen offers
        // "Restart with the same settings" from the engine's `stream_end`.
        set({ error: e });
      },
      onLight: (rgb) => get().stream === stream && set({ light: rgb }),
      onHidden: () => {
        if (get().stream !== stream) return;
        // Picture in picture is the stream on show: its window has its own keys and focus.
        const pip = get().pipWindow;
        if (pip && !pip.closed) return;
        rpInput.held.clear();
        rpInput.touch = null;
        rpInput.touchPad = IDLE_PAD;
      },
      onKbm: (v) => {
        if (get().stream !== stream) return;
        const kbm = useKbmStore.getState();
        const next = readKbmStatus(v);
        // Nobody signed in: the PS5 has no user to give a keyboard to. Said once per change.
        if (next?.err === "vinput_no_user" && kbm.status?.err !== "vinput_no_user") askToSignIn(t.host);
        kbm.setStatus(next);
      },
      onPadKbm: (v) => get().stream === stream && emitPadKbm(v),
      onKeyboard: (m) => get().stream === stream && set({ keyboard: nextKeyboard(get().keyboard, m) }),
      onPasscode: (ask) => {
        if (get().stream !== stream) return;
        set({ passcode: ask ? { ...ask, seq: (get().passcode?.seq ?? 0) + 1 } : null });
      },
      readPad,
      padFrom: readPadFrom,
      gamepads: rpGamepads,
    });
    padInputs.clear();
    stream.setVolume(rpVolume(prefs));
    set({ stream, target: t, phase: "connecting", error: null, stats: null, light: null, keyboard: null, passcode: null, sessionQuality: quality, lastQuality: opts?.attach ? get().lastQuality : quality, pictureHere: pictureHere !== false });
    await stream.start();
  },

  stopForRestart() {
    // A restart with other settings: the engine keeps friends' places through it.
    get().stream?.stop();
  },

  stop() {
    // A stop someone asked for (Stop, the banner, the mini player): Play Together on that
    // console ends with it, so friends are told at once instead of waiting out the window the
    // engine keeps for a host whose stream dropped by itself.
    const host = get().stream ? get().target?.host : undefined;
    if (host) {
      void import("../screens/Play/playTogetherState")
        .then(({ joinApi }) => joinApi.close(host))
        .catch(() => {});
    }
    get().stream?.stop();
  },

  setPrefs(p) {
    const prefs = { ...get().prefs, ...p };
    safeSetItem(PREFS_KEY, JSON.stringify(prefs));
    set({ prefs });
    const s = get().stream;
    if (s) {
      s.setVolume(rpVolume(prefs));
      s.setAudioBuffer(audioBufferFor(prefs));
      s.setFit(prefs.fit);
      s.setReplay(prefs.replayS);
      s.setPicture(prefs.picture);
    }
  },

  setKeymap(k) {
    saveKeymap(k);
    set({ keymap: k ?? DEFAULT_KEYMAP });
  },

  setOnScreen(v) {
    set({ onScreen: v });
  },

  setPip(kind, win = null) {
    set({ pip: kind, pipWindow: kind ? win : null });
    get().stream?.setFrameWindow(kind ? win : null);
  },
}));

// The OS's game mode (lib/gameMode.ts) while a stream plays, on any screen. Off at start-up:
// nothing plays yet, and a hold a reloaded page left on is let go.
setGameMode(false);
useRemotePlayStore.subscribe((s) => setGameMode(!!s.stream && s.phase === "playing" && s.pictureHere));

// Keep the screen on while playing (a controller does not count as touching the phone). From the
// store, not a screen: the stream keeps playing in the mini player on other screens.
useRemotePlayStore.subscribe((s) => setScreenWakeReason("remote-play", !!s.stream && s.phase === "playing"));

// Controllers are the page's while there is a stream (lib/androidPadBridge).
useRemotePlayStore.subscribe((s) => setPadForwardReason("remote-play", !!s.stream && s.pictureHere));

// A DualSense's or DualShock 4's touchpad (lib/padTouchpad.ts) is read while a stream plays; each
// change sends the pad at once, like a key, so a quick tap is not lost between two frames. The
// Android app sends the touchpad's press itself.
setPadTouchpad(false, () => useRemotePlayStore.getState().stream?.sendPad());
installPadTouchReceiver();
useRemotePlayStore.subscribe((s) => setPadTouchpad(!!s.stream && s.phase === "playing" && s.pictureHere));

// The Android app's DualSense on a USB cable (lib/padUsb.ts): the app's while the stream plays,
// Android's again at its end or when the setting goes off (and whenever the app leaves the front:
// the app itself sees to that). What a stream did not start with waits for the next one.
useRemotePlayStore.subscribe((s) => {
  const now = usbPadChoice(s.prefs);
  holdUsbPad(!!s.stream && s.phase === "playing" && s.pictureHere, {
    dualsense: now.dualsense && usbAtStart.dualsense,
    portal: now.portal && usbAtStart.portal,
  });
});
holdUsbPad(false, usbAtStart);
onUsbPadTrouble((state) =>
  pushNotification(
    "warning",
    state === "refused"
      ? trStatic("rp_usb_pad_refused", "Android did not let the app use the controller, so it plays without trigger effects.")
      : state === "busy"
        ? trStatic("rp_usb_pad_busy", "Another app is using the controller. Close that app, then start the stream again.")
        : trStatic("rp_usb_pad_failed", "The controller could not be used over USB, so it plays without trigger effects."),
  ),
);

/** The session the engine is running, if any (it outlives a reload of this page). */
export async function fetchRunningSession(): Promise<{
  host: string | null;
  playing?: boolean;
  attached?: boolean;
  /** It was told to stop and is finishing (a wake or handshake it can't cut short at once). */
  stopping?: boolean;
  /** False: the picture is off on this device for that session. */
  picture?: boolean;
}> {
  try {
    const r = await fetch(`${getEngineUrl()}/api/ps5/rp/session?passive=1`);
    if (!r.ok) {
      await discardBody(r);
      return { host: null };
    }
    return await r.json();
  } catch {
    return { host: null };
  }
}
