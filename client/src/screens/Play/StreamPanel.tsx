import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { friendsConfirmed } from "../../lib/friendsGuard";
import { selfLine } from "./SelfPlayLine";
import { useSelfHost } from "./selfPlayState";
import { askBeforeStop, okToStopDevice } from "../../lib/rpStopConfirm";
import { useNavigate } from "react-router";
import {
  BarChart3,
  Check,
  ChevronDown,
  Expand,
  Gamepad,
  Gamepad2,
  Joystick,
  Keyboard,
  Loader2,
  Lock,
  Minimize,
  Monitor,
  MonitorUp,
  MonitorOff,
  MonitorPlay,
  MoreHorizontal,
  Mouse,
  PictureInPicture2,
  Play,
  Scaling,
  Settings2,
  Smartphone,
  Square,
  Users,
  Volume2,
  VolumeX,
} from "lucide-react";

import { Button, Callout, Select, Spinner } from "../../components";
import { useTr } from "../../state/lang";
import { phaseText } from "../../lib/rpPhaseText";
import { useAndroidPipStore } from "../../lib/androidPip";
import { useRosterStore } from "../../state/roster";
import "../../state/playSetup";
import { chosenRpUser, rpUsersOf } from "../../lib/rpUsers";
import { rpUserLabel, rpUserOption } from "./setup/PairedUsers";
import { useRpUserPlaces } from "./useRpUserPlaces";
import { SameUserEndAction, SameUserHeadsUp, StreamsAs } from "./StreamUserNotes";
import { showSameUserHeadsUp, streamsAsName, streamUserTarget } from "./streamUser";
import { deviceName, meshFor, othersRemotePlaying, remotePlayPads, useMeshStore } from "../../state/mesh";
import { isTauriEnv } from "../../lib/tauriEnv";
import { isIOS, isLinuxDesktop, isMobile, isPlayStationPortal } from "../../lib/platform";
import {
  streamRefusal,
  stopEngineSession,
  touchAt,
  FIT_ORDER,
  PadButton,
  type PictureFit,
  type RemotePlayStream,
  type StreamError,
  type StreamStats,
} from "../../lib/remotePlayStream";
import { pttKeyInUse } from "../../lib/room/voice";
import { HostRoomOverlay } from "./PlayRoom/HostRoomOverlay";
import {
  fetchRunningSession,
  isShortcutKey,
  releaseForCommand,
  rpGamepads,
  rpInput,
  soundToggle,
  useRemotePlayStore,
  type RpPrefs,
  type SessionQuality,
} from "../../state/remotePlay";
import { ScreenTouchpad } from "./ScreenTouchpad";
import { SAFE_MIDDLE, TouchControls, type TouchLayout } from "./TouchControls";
import { useTouchFirstHere } from "./touchFirst";
import {
  canDocFullscreen,
  COARSE_QUERY,
  COMPACT_QUERY,
  docFullscreen,
  focusForControllers,
  focusTakenFrom,
  holdControllerHome,
  holdPageStill,
  inAndroidApp,
  isPhoneSized,
  lockLandscape,
  PHONE_LANDSCAPE_QUERY,
  setIosStatusBarHidden,
  setWindowFullscreen,
  unlockOrientation,
  useMedia,
  watchControllers,
} from "./immersive";
import { MicBarButton } from "./MicControl";
import { fitName, PlayMenu, VolumeSlider } from "./PlayMenu";
import { rpBrowserAdvice } from "./browserAdvice";
import { InsecurePageHint } from "./InsecurePageHint";
import { SoftwareDecodeNote } from "./SoftwareDecodeNote";
import { SoundNote } from "./SoundNote";
import { linuxSoftwareVideo, linuxSoftwareVideoAfterCrash } from "../../lib/videoDecoderGuard";
import { motionAvailable, startMotion } from "../../lib/motion";
import { PadAsks, PhonePadsPanel, usePadLink } from "./PhonePads";
import { JoinAsks, PlayTogetherPanel, RoomClosedCard } from "./PlayTogether";
import { shownVisibility } from "../../lib/room/room";
import { ShareScreenPanel, shareScreenText, type ShareTo } from "./ShareScreen";
import { PlayTogetherStart, togetherStartKind } from "./PlayTogetherStart";
import { EMPTY_JOIN, clearPendingRoom, friendsIn, seatAsks, useJoinHost } from "./playTogetherState";
import { closeEndedRoom, restartRoom, StreamEndedCard } from "./StreamEndedCard";

/** Errors that only say the stream ended: the restart card says it better while a room was open. */
const STREAM_END_ERRORS: ReadonlySet<string> = new Set(["no_session", "console_ended", "lost"]);
import { okToStartPlay } from "./JoinAFriend";
import { useConfirm } from "../../components/ConfirmDialog";
import { log } from "../../state/logs";
import { GoLiveBarIcon, GoLiveChip, GoLivePanel, goLiveAvailable, inAppPhoneEngine, useGoLivePolling } from "./GoLivePanel";
import { GamePanel } from "./game/GamePanel";
import { LaunchStatus } from "./game/LaunchStatus";
import { DropChoice, DropZone, useStreamDropZone } from "./game/DropToInstall";
import { useStreamLaunch, useStreamLaunchRunner } from "./game/streamLaunch";
import { rpControls, useGameControlsStore } from "../../state/gameControls";
import { mouseMoved } from "../../lib/gameControls";
import { captureDelta, engage, isCaptured, releaseCapture, requestCapture, subscribeCapture } from "../../lib/pointerCapture";
import { padTouchpadBusy } from "../../lib/padTouchpad";
import { installCaptureSafety, keepEscForPicture } from "../../lib/captureSafety";
import { kbmBlockText, kbmModeLabel, kbmProblemText, useNativeKbm } from "./useNativeKbm";
import { ESC_HOLD_MS, FullScreenEsc, escLogLine, quickEscTo, type EscPress } from "../../lib/fullScreenEsc";
import { kbmBlockReason, kbmButtonView, type KbmMode } from "../../lib/kbmInput";
import { shortcutLabel } from "../../lib/kbmShortcuts";
import { keysFor } from "../../lib/remotePlayStream";
import { homeMayBeTaken, platformName, PS_GLYPH } from "../../lib/psButton";
import { gamepadsHere } from "../../lib/padUsb";
import { keyLabel } from "./KeyRemap";
import { PsButton } from "./PsButton";

/** Set once the "your controller's home button goes to Windows" tip was closed. */
const HOME_TIP_KEY = "ps5upload.rp.homeTip";

/** A connected controller whose home button the system may take (lib/psButton.ts), checked when
 *  the stream starts playing and when a controller connects; false once the tip was closed. */
function useHomeTip(playing: boolean): [boolean, () => void] {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!playing || safeGetItem(HOME_TIP_KEY) === "1") return;
    const check = () => {
      const pads = typeof navigator === "undefined" ? [] : gamepadsHere(navigator);
      const plat = platformName();
      if (pads.some((g) => !!g?.connected && homeMayBeTaken(g.id, plat))) setShow(true);
    };
    check();
    window.addEventListener("gamepadconnected", check);
    return () => window.removeEventListener("gamepadconnected", check);
  }, [playing]);
  const close = useCallback(() => {
    safeSetItem(HOME_TIP_KEY, "1");
    setShow(false);
  }, []);
  return [show && playing, close];
}

/** The bar's PS button: tap for a short press, hold for a long one; its title names the key. */
function PsBarButton({ send }: { send: () => void }) {
  const tr = useTr();
  const keymap = useRemotePlayStore((s) => s.keymap);
  const keys = keysFor(keymap, { button: PadButton.PS }).map(keyLabel).join(", ");
  const what = tr("rp_ps_what", undefined, "PS button. Tap: control center. Hold: home screen.");
  return (
    <PsButton
      send={send}
      label={keys ? `${what} (${keys})` : what}
      testId="rp-ps"
      className="flex h-9 w-9 items-center justify-center rounded-full bg-black/40 text-[11px] font-bold text-white transition-colors hover:bg-white/20"
    >
      {PS_GLYPH}
    </PsButton>
  );
}
import { KbmCaptureCard, KbmReleaseChip, KbmToast } from "./KbmHints";
import { TouchModeToggle, TouchpadOverlay } from "./TouchpadOverlay";
import { useKbmStore } from "../../state/kbm";
import { useRunningTitleIds } from "../../state/runningApps";
import { useGameLaunch } from "../../lib/useGameLaunch";
import { hostOf } from "../../lib/addr";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";
import { closePip, openPip, pipPadsInBackground, pipSupport } from "./pip";
import { PictureOffPlaceholder } from "./PictureHere";
import { CompareBar } from "./CompareBar";
import { CaptureBarButtons, CaptureOverlay } from "./CaptureControls";
import { LatencyLine, QualityNotice } from "./NetworkExtras";
import { sameUserEndMessage, streamErrorFor, streamErrorMessage } from "./streamErrors";
import { RefusalHints } from "./RefusalHints";
import { OpenSignInStep, rpOffNotSignedInText, useConsoleSignedIn } from "./RpOffSignIn";
import { RpBlockerNotice, RpBlockerPhase } from "./RpBlockers";
import { RpKeyboardBox } from "./RpKeyboardBox";
import { RpPasscodeBox } from "./RpPasscodeBox";
import { pressClosedSettings, SETTINGS_OPENER, SettingsDrawer } from "./SettingsDrawer";
import { CaptureVideo } from "./CaptureVideo";
import { beforeRemotePlay, useRpBlockers } from "../../state/rpBlockers";
import { above720, useRpQualityStore } from "../../state/rpQuality";

type Tr = ReturnType<typeof useTr>;

/** Full screen on an upright phone: where the picture starts, under the menu handle's row. */
const PICTURE_TOP = "calc(max(6px, env(safe-area-inset-top)) + 2.75rem)";

/** Full screen: the room left each side of the picture. */
const PICTURE_SIDE = "min(env(safe-area-inset-left), env(safe-area-inset-right))";

/** Set once the browser advice was dismissed. */
const BROWSER_ADVICE_KEY = "ps5upload.rp_browser_advice_dismissed";

/** How long a quick Esc press holds its button down on the console. */
const ESC_TAP_MS = 80;
/** After a switch into or out of full screen, how long the Mac's window animation is given before
 *  the web view's focus is checked again. */
const FULL_SETTLE_MS = 1000;

export { streamErrorMessage };

/** What to do about an error, when there is something to do; else null. */
export function streamErrorHelp(tr: Tr, e: StreamError, linux = isLinuxDesktop()): string | null {
  if (e.code !== "no_decoder") return null;
  if (linux) {
    return tr(
      "rp_err_no_decoder_linux",
      undefined,
      "On Linux the picture is decoded by your system's GStreamer. Install its H.264 decoder, then restart the app. Arch, CachyOS, Manjaro: sudo pacman -S gst-libav. Debian, Ubuntu, Mint: sudo apt install gstreamer1.0-libav. Fedora: sudo dnf install gstreamer1-plugin-openh264. Or play from Chrome or Chromium through the web UI.",
    );
  }
  return tr(
    "rp_err_no_decoder_body",
    undefined,
    "Use a current Chrome, Edge or Safari, or the desktop app on Windows or macOS.",
  );
}

/** The stats line's values. The decode time is "?" where the system's media player decodes (it
 *  can't be read there; the line said 0.0 ms, #720). */
export function statsLineValues(stats: StreamStats) {
  return {
    fps: stats.fps,
    // What arrives, beside what the PS5's encoder aims for at most: a still picture needs far less.
    mbps: stats.ps5Mbps ? `${stats.mbps.toFixed(1)} / ${stats.ps5Mbps.toFixed(1)}` : stats.mbps.toFixed(1),
    ms: stats.decodeMs === null ? "?" : stats.decodeMs.toFixed(1),
    codec: stats.codec.startsWith("hev") || stats.codec.startsWith("hvc") ? (stats.hdr ? "HEVC HDR" : "HEVC") : "H.264",
    loss: stats.lossPct.toFixed(2),
    audio: Math.round(stats.audioMs),
  };
}

function StatsLine({
  stats,
  light,
  style,
}: {
  stats: StreamStats;
  light: [number, number, number] | null;
  /** Where it sits when the bottom-left corner is the on-screen controller's. */
  style?: React.CSSProperties;
}) {
  const tr = useTr();
  const v = statsLineValues(stats);
  return (
    <div
      className={`pointer-events-none absolute z-20 rounded-md bg-black/60 px-2 py-1 font-mono text-[11px] leading-4 text-white/85 ${style ? "" : "bottom-3 left-3"}`}
      style={style}
      data-testid="rp-stats"
      data-audio={stats.audio?.path}
    >
      {light && (
        <span
          // A ring: a game's dark or off light bar (0,0,0) was a black hole on the black bar (#720).
          className="me-1.5 inline-block h-2 w-2 rounded-full align-middle ring-1 ring-white/50"
          style={{ background: `rgb(${light[0]},${light[1]},${light[2]})` }}
          title={tr("rp_light_bar", undefined, "Light bar")}
        />
      )}
      {tr(
        "rp_stats_line",
        v,
        `${v.fps} fps · ${v.mbps} Mbit/s · ${v.ms} ms · ${v.codec} · loss ${v.loss}%`,
      )}
      {" · "}
      {tr("rp_stats_audio", { ms: v.audio }, `sound ${v.audio} ms`)}
      {/* Upscaled: the size it is drawn at, and what that takes the graphics card. */}
      {(stats.upscale?.how === "smart" || stats.upscale?.how === "fsr") && (
        <span data-testid="rp-stats-upscale">{` · ${stats.upscale.w}×${stats.upscale.h}${stats.upscale.ms === null ? "" : ` +${stats.upscale.ms.toFixed(1)} ms`}`}</span>
      )}
      {/* The sound ran dry (each one a short fade out and in): shown once it happened. */}
      {stats.underruns > 0 && (
        <>
          {" · "}
          {tr("rp_stats_audio_gaps", { n: stats.underruns }, `${stats.underruns} gaps`)}
        </>
      )}
      {/* Where a low frame rate comes from (#972): what the PS5 sent, and pictures skipped
          because this device fell behind. */}
      {stats.consoleFps != null && (
        <>
          {" · "}
          {tr("rp_stats_ps5_fps", { n: stats.consoleFps }, `PS5 sent ${stats.consoleFps} fps`)}
        </>
      )}
      {(stats.pageSkips ?? 0) > 0 && (
        <>
          {" · "}
          {tr("rp_stats_page_skips", { n: stats.pageSkips ?? 0 }, `${stats.pageSkips ?? 0} skipped here`)}
        </>
      )}
      <LatencyLine stats={stats} />
    </div>
  );
}

/** A round button on the picture's toolbar. */
function BarButton({
  label,
  onClick,
  active,
  children,
  testId,
  expands,
  disabled,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  children: React.ReactNode;
  testId?: string;
  /** Opens and closes a panel (Settings): aria-expanded instead of aria-pressed. */
  expands?: boolean;
  /** Shown but not clickable (the label says why). */
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={expands ? undefined : active}
      aria-expanded={expands ? !!active : undefined}
      aria-disabled={disabled || undefined}
      data-testid={testId}
      {...(expands ? SETTINGS_OPENER : {})}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onClick();
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className={`flex h-9 w-9 items-center justify-center rounded-full text-white transition-colors ${
        disabled ? "cursor-not-allowed bg-black/40 opacity-50" : `hover:bg-white/20 ${active ? "bg-white/25" : "bg-black/40"}`
      }`}
    >
      {children}
    </button>
  );
}

/** The stream bar's keyboard & mouse button: the running game's mode (Controller, Keyboard &
 *  mouse, Mixed), the next one on a click (as Ctrl+Alt+M), a spinner while the console's helper
 *  starts, and off with the reason when this console takes no keyboard & mouse. */
function KbmBarButton({
  mode,
  title,
  onCycle,
  captured,
}: {
  mode: KbmMode;
  title: string | null;
  onCycle: () => void;
  /** The PS5 has the keyboard and mouse now: a lock on the button, and the release key. */
  captured: boolean;
}) {
  const tr = useTr();
  const caps = useKbmStore((s) => s.caps);
  const status = useKbmStore((s) => s.status);
  const releaseKey = useKbmStore((s) => shortcutLabel(s.shortcuts.release));
  const view = kbmButtonView(mode, caps, status);
  const name = kbmModeLabel(tr, mode);
  const base = view.blocked
    ? kbmBlockText(tr, view.blocked)
    : view.icon === "spinner"
      ? tr("rp_kbm_starting", undefined, "Starting keyboard & mouse on the PS5…")
      : title
        ? tr("rp_kbm_button_game", { mode: name }, `${name} — applies to this game`)
        : tr("rp_kbm_button_home", { mode: name }, `${name} — applies to the home screen`);
  const label = captured
    ? `${base}. ${tr("rp_kbm_release_to", { key: releaseKey }, `Press ${releaseKey} to release the keyboard & mouse`)}`
    : base;
  return (
    <BarButton label={label} onClick={onCycle} disabled={!!view.blocked} testId="rp-kbm-button">
      <span className="relative flex items-center" data-kbm-icon={view.icon} data-testid="rp-kbm-button-icon">
        {captured && (
          <Lock
            size={9}
            strokeWidth={3}
            className="absolute -right-2 -top-2 rounded-full bg-black/80 p-px"
            aria-hidden
            data-testid="rp-kbm-lock"
          />
        )}
        {view.icon === "spinner" ? (
          <Loader2 size={16} className="animate-spin" aria-hidden />
        ) : view.icon === "native" ? (
          <Keyboard size={16} aria-hidden />
        ) : view.icon === "mixed" ? (
          <>
            <Gamepad size={12} aria-hidden />
            <Mouse size={10} aria-hidden />
          </>
        ) : (
          <Gamepad size={16} aria-hidden />
        )}
      </span>
    </BarButton>
  );
}

/** The picture-size menu on the full-screen bar: the current size, and a list to pick another. */
function FitMenu({
  fit,
  open,
  onOpen,
  onPick,
}: {
  fit: PictureFit;
  open: boolean;
  onOpen: (open: boolean) => void;
  onPick: (fit: PictureFit) => void;
}) {
  const tr = useTr();
  const box = useRef<HTMLDivElement>(null);
  // A press anywhere else, or Escape, closes it.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) onOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", esc, true);
    };
  }, [open, onOpen]);
  const label = tr("rp_fit", undefined, "Picture size");
  const names: Record<PictureFit, string> = {
    fit: tr("rp_fit_fit", undefined, "Fit (whole picture)"),
    fill: tr("rp_fit_fill", undefined, "Fill (crop the edges)"),
    stretch: tr("rp_fit_stretch", undefined, "Stretch"),
  };
  return (
    <div ref={box} className="relative" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        aria-label={`${label}: ${fitName(tr, fit)}`}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="rp-fit-menu"
        onClick={() => onOpen(!open)}
        className={`flex h-9 items-center gap-1.5 rounded-full px-3 text-sm text-white transition-colors hover:bg-white/20 ${open ? "bg-white/25" : "bg-black/40"}`}
      >
        <Scaling size={16} aria-hidden />
        <span>{fitName(tr, fit)}</span>
        <ChevronDown size={14} aria-hidden className={`transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="absolute right-0 top-full z-30 mt-2 min-w-52 rounded-xl bg-black/85 p-1 shadow-[var(--shadow-2)] ring-1 ring-white/15 backdrop-blur"
          data-testid="rp-fit-options"
        >
          {FIT_ORDER.map((f) => (
            <button
              key={f}
              type="button"
              role="menuitemradio"
              aria-checked={fit === f}
              onClick={() => onPick(f)}
              className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm text-white transition-colors hover:bg-white/15 ${fit === f ? "bg-white/10" : ""}`}
              data-testid={`rp-fit-option-${f}`}
            >
              <Check size={14} aria-hidden className={fit === f ? "opacity-100" : "opacity-0"} />
              {names[f]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Remote Play: stream a console's screen into the app and play it with a controller, the
 * keyboard or touch. The session belongs to the app (state/remotePlay), not to this screen:
 * leaving it keeps the stream running and coming back shows it again. Uses the Wake & sign in
 * keys stored for the console (never shown); a console without them is pointed at that setup.
 */
export function StreamPanel({
  together = false,
  onTogether,
  tvFull = false,
  shareAsked = 0,
}: {
  /** TV mode (#976): a stream fills the screen as soon as it starts here, and again each time
   *  this screen is opened while it plays (Resume). */
  tvFull?: boolean;
  /** /play?share=1 (another screen's "Share your screen"): each new number opens that panel. */
  shareAsked?: number;
  /** Play › Play together is on show: before a stream, its Start and invite; during one, the
   *  Play Together panel with the picture. */
  together?: boolean;
  /** Play Together is a page of Play (index.tsx): the stream bar's button and the menu switch
   *  to it (true) or back (false). Without it, the panel opens here on its own. */
  onTogether?: (open: boolean) => void;
} = {}) {
  const tr = useTr();
  const navigate = useNavigate();
  const profiles = useRosterStore((s) => s.profiles);
  const activeId = useRosterStore((s) => s.active_id);
  const stream = useRemotePlayStore((s) => s.stream);
  const target = useRemotePlayStore((s) => s.target);
  const phase = useRemotePlayStore((s) => s.phase);
  const error = useRemotePlayStore((s) => s.error);
  // A start is under way before it has a stream: looking for blockers, waiting for the PS5's slot.
  const blockersChecking = useRpBlockers((s) => !!s.checking);
  const blockersHolding = useRpBlockers((s) => !!(s.held || s.waiting || s.pausing));
  const slotWait = useRpQualityStore((s) => !!s.switching);
  const startHeld = blockersChecking || slotWait;
  const lastQuality = useRemotePlayStore((s) => s.lastQuality);
  const stats = useRemotePlayStore((s) => s.stats);
  const light = useRemotePlayStore((s) => s.light);
  const prefs = useRemotePlayStore((s) => s.prefs);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  const startStream = useRemotePlayStore((s) => s.start);
  const stopStream = useRemotePlayStore((s) => s.stop);
  const setOnScreen = useRemotePlayStore((s) => s.setOnScreen);
  const pip = useRemotePlayStore((s) => s.pip);
  const androidPip = useAndroidPipStore((s) => s.inPip);
  const switching = useRpQualityStore((s) => !!s.switching);
  const pipKind = useMemo(() => pipSupport(), []);
  const [pipFailed, setPipFailed] = useState(false);
  const [profileId, setProfileId] = useState<string>(activeId ?? profiles[0]?.id ?? "");
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** The Game panel over the picture (or under it, on a phone's page). */
  const [gameOpen, setGameOpen] = useState(false);
  const [phonesOpen, setPhonesOpen] = useState(false);
  /** "Share your screen": its panel, and who the link is for once that was pressed. */
  const [shareOpen, setShareOpen] = useState(shareAsked > 0);
  const [shareTo, setShareTo] = useState<ShareTo | null>(null);
  const [shareSeen, setShareSeen] = useState(shareAsked);
  if (shareSeen !== shareAsked) {
    setShareSeen(shareAsked);
    if (shareAsked) setShareOpen(true);
  }
  /** Play Together (#641): friends as Player 2–4. */
  const [togetherOpenHere, setTogetherOpenHere] = useState(false);
  /** The host closed the room: the panel shows that instead of opening a new room by itself. */
  const [roomClosed, setRoomClosed] = useState(false);
  const togetherOpen = onTogether ? together : togetherOpenHere;
  const setTogetherOpen = useCallback(
    (open: boolean) => (onTogether ? onTogether(open) : setTogetherOpenHere(open)),
    [onTogether],
  );
  // Read by start (a callback) without making it new on every switch of the page.
  const togetherRef = useRef(togetherOpen);
  useEffect(() => {
    togetherRef.current = togetherOpen;
  }, [togetherOpen]);
  /** Start and invite: the Play Together panel takes the focus when it shows. */
  const inviteFocus = useRef(false);
  const { confirm, dialog: confirmDialog } = useConfirm();
  /** The Stream panel (Go live, OBS; #635). */
  const [goLiveOpen, setGoLiveOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [fitOpen, setFitOpen] = useState(false);
  // The picture-size menu is only on the full-screen bar.
  useEffect(() => {
    if (!full) setFitOpen(false);
  }, [full]);
  // Touch-sized player (phones, tablets, a narrow window): the bar under the picture and, in
  // full screen, one small menu handle instead of a bar of buttons over the picture.
  const compact = useMedia(COMPACT_QUERY);
  const coarse = useMedia(COARSE_QUERY);
  const portrait = useMedia("(orientation: portrait)");
  const phoneLandscape = useMedia(PHONE_LANDSCAPE_QUERY);
  // Too narrow for both names of the touch mode switch between the shoulder buttons.
  const tightDeck = useMedia("(max-width: 619px)");
  // Settings as a sheet from the bottom on a phone (either way up), at the right edge elsewhere.
  const settingsSheet = useMedia("(max-width: 639px)") || phoneLandscape;
  const [menuOpen, setMenuOpen] = useState(false);
  // Full screen that came from turning the phone sideways (turning it back leaves it).
  const autoFull = useRef(false);
  // A history entry pushed on entering full screen, so the system back gesture leaves full
  // screen instead of the page (and never stops the stream).
  const backEntry = useRef(false);
  // Whether the last press on the picture was a mouse: only a mouse double-click toggles full
  // screen (a double tap of a finger is play).
  const lastPointer = useRef("mouse");
  /** Whether the mouse was captured at the latest press, and at the one before it. */
  const downCaptured = useRef(false);
  const firstClickCaptured = useRef(false);
  const [elsewhere, setElsewhere] = useState<string | null>(null);
  /** Bumped to read the engine's session again (after a Stop of a stream this page doesn't show). */
  const [elsewhereLook, setElsewhereLook] = useState(0);
  const stage = useRef<HTMLDivElement>(null);
  const canvasHost = useRef<HTMLDivElement>(null);
  const hideTimer = useRef(0);
  const touchFirst = useTouchFirstHere(prefs.touchControls);
  // The console selected in the app is the one this page is about.
  useEffect(() => {
    if (activeId) setProfileId(activeId);
  }, [activeId]);

  const profile = useMemo(() => profiles.find((p) => p.id === profileId) ?? null, [profiles, profileId]);
  const paired = !!(profile?.wake_regist_key && profile?.wake_rp_key);
  // The PS5 users this console is paired as: with more than one, Start says which to play as
  // (the choice stays with the console, and Wake signs in the same user).
  const rpUsers = useMemo(() => rpUsersOf(profile), [profile]);
  const rpUser = chosenRpUser(profile);
  const chooseRpUser = useRosterStore((s) => s.chooseRpUser);
  // One stream at a time, for whichever console it plays. This page shows the selected console:
  // the stream when it is that console's, otherwise that console's own Start, with the other
  // stream offered (show it, or stop it and play this one).
  const streaming = !!stream && phase !== null && phase !== "ended";
  const running = streaming && !!profile && target?.host === profile.host;
  // Which paired users are still on this PS5 (#1009): read once while the page waits to start.
  const rpPlaces = useRpUserPlaces(profile?.host, rpUsers, paired && !running);
  const rpChosenIndex = rpUsers.findIndex((u) => u.wake_regist_key === rpUser);
  const rpChosenGone = rpChosenIndex >= 0 && rpPlaces.get(rpUser ?? "")?.state === "gone";
  const rpChosenPlace = rpPlaces.get(rpUser ?? "");
  const rpChosenSignedOut = rpChosenPlace?.state === "here" && !!rpChosenPlace.signedOut;
  // "Create a Play Room" was left before its stream came up (the form is gone, nothing is
  // starting): its choices are not for a room opened later.
  useEffect(() => {
    if (!running && !startHeld && !togetherOpen) clearPendingRoom();
  }, [running, startHeld, togetherOpen]);
  // A new stream starts with the room as the host sets it up, not as the last one was left.
  useEffect(() => {
    if (!running) setRoomClosed(false);
  }, [running]);
  // The last stream's error belongs to the console it streamed (`target` stays after it ends):
  // another console's page showed it too, with no name, beside that page's own blocker list.
  const errorHere = streamErrorFor(error, target?.host ?? null, profile?.host ?? null);
  // Remote Play off (80108b12): the PS5's switch is greyed out while the account is not signed in,
  // so whether it is decides what the message says first.
  const rpOffSignedIn = useConsoleSignedIn(profile?.host ?? null, errorHere?.code === "rp_off" ? errorHere : null);
  // Phones playing along as controllers, and phones asking to (pad_link.rs).
  const [padLink, setPadLink] = usePadLink(running, target?.host ?? null);
  // Play Together on the console streaming (whichever it is): its friends, asks and invite.
  const [joinHost, setJoinHost] = useJoinHost(streaming, target?.host ?? null);
  const friendsPlaying = friendsIn(joinHost).length;
  // A room opens only when it was asked for (Open room, the stream bar's Play Room button, Restart
  // with the same settings): looking at "Your room" while playing shows what would open instead.
  // One that is open shows at once. Not asked any more once Your room is left.
  const [roomAsked, setRoomAsked] = useState(false);
  const roomOpen = joinHost.open;
  useEffect(() => {
    if (!togetherOpen) setRoomAsked(false);
    // (Kept through "Lower to" and other restarts, where the room is not read for a moment.)
    else if (roomOpen) setRoomAsked(true);
  }, [togetherOpen, roomOpen]);
  /** Play Room pressed: the last room again, straight away; one that was Public is shown first
   *  (it is never opened without its owner seeing that it is public). */
  const askForRoom = () => {
    const seen = joinHost !== EMPTY_JOIN && shownVisibility(joinHost.roomSaved?.visibility ?? "private") !== "public";
    setTogetherOpen(true);
    setRoomClosed(false);
    if (seen) setRoomAsked(true);
  };
  // The host's stream ended with a room open (engine `stream_end`, 13.1.13): read while nothing
  // streams, for the console it streamed (or the one picked here after a reload). Never started
  // again by itself: the card asks.
  const endAddr = !streaming ? (target?.host ?? profile?.host ?? null) : null;
  const [endState, setEndState] = useJoinHost(!!endAddr && !startHeld, endAddr);
  const streamEnd = !running && !startHeld && endAddr && endAddr === profile?.host ? (endState.streamEnd ?? null) : null;
  const endAlive = useRef(true);
  useEffect(() => {
    endAlive.current = true;
    return () => {
      endAlive.current = false;
    };
  }, []);
  /** Stopping Play ends Play Together: ask first while friends are in. */
  const okToStop = useCallback(async () => {
    // Their own other device plays on it: named, and asked first.
    const device = await okToStopDevice(tr, confirm, target?.host);
    if (device !== null) return device;
    const n = friendsIn(joinHost).length;
    if (!n) return true;
    const ok = await confirm({
      title: tr("pt_confirm_stop", { n }, `Stopping Play ends the Play Room for ${n} friend(s). Continue?`),
      confirmLabel: tr("join_confirm_continue", undefined, "Continue"),
      destructive: true,
    });
    // The engine's guard asks too (409 / confirm_friends): this yes answers it.
    if (ok) friendsConfirmed();
    return ok;
  }, [joinHost, confirm, tr, target?.host]);
  const otherStream = streaming && !running ? target : null;
  const otherProfile = otherStream ? profiles.find((p) => p.host === otherStream.host) ?? null : null;
  // The iOS and Mac apps hand controllers to the page only while it has the focus: take it on
  // show and whenever a stream starts here.
  useEffect(() => {
    void focusForControllers();
    return running ? watchControllers(rpGamepads) : undefined;
  }, [running]);
  // iOS and the Mac app: the PS button goes to the console during a stream, not to the system's Games overlay
  // (#675). A controller paired later gets the same.
  useEffect(() => {
    if (!running) return;
    const hold = () => holdControllerHome(true);
    hold();
    window.addEventListener("gamepadconnected", hold);
    return () => {
      window.removeEventListener("gamepadconnected", hold);
      holdControllerHome(false);
    };
  }, [running]);
  // The phone's motion sensors as the controller's, while it plays and motion controls are on.
  useEffect(() => {
    if (!running || !prefs.motion || !motionAvailable()) return;
    const stop = startMotion((m, turns) => {
      rpInput.motion = m;
      rpInput.motionTurns = turns;
    });
    return () => {
      stop();
      rpInput.motion = null;
    };
  }, [running, prefs.motion]);
  // The session plays; `playing` is whether it plays on this device (#670, #649).
  const sessionPlaying = running && phase === "playing";
  const pictureHere = useRemotePlayStore((s) => s.pictureHere);
  const setPictureHere = useRemotePlayStore((s) => s.setPictureHere);
  const playing = sessionPlaying && pictureHere;
  const [homeTip, closeHomeTip] = useHomeTip(playing);
  const goLive = goLiveAvailable({ tauri: isTauriEnv(), mobile: isMobile() });
  useGoLivePolling(running && goLive, goLiveOpen);
  // Play a title on the stream (from a game's page, or the Game panel): stream, helper, launch.
  const launcher = useGameLaunch();
  // The running game, for its controls (turbo, mouse aim, macros): from the shared running-games
  // watch, nothing polled for it here.
  const runningTitles = useRunningTitleIds(running ? (target?.host ?? null) : null);
  const setControlsTitle = useGameControlsStore((s) => s.setTitle);
  useEffect(() => {
    setControlsTitle(running ? ([...runningTitles][0] ?? null) : null);
  }, [running, runningTitles, setControlsTitle]);
  // Native keyboard & mouse (useNativeKbm.ts): the running game's mode routes keys and the mouse.
  const controlsTitle = useGameControlsStore((s) => s.title);
  const kbmStatus = useKbmStore((s) => s.status);
  const fullEsc = useRef<FullScreenEsc | null>(null);
  const kbm = useNativeKbm({
    stream,
    owner: playing,
    host: running ? (target?.host ?? null) : null,
    title: controlsTitle,
    stage,
    full,
    settingsOpen,
    capturePointer: prefs.capturePointer,
    touchpad: running && touchFirst && prefs.touchMode === "touchpad",
    // Given back: nothing stays held on the pad either, and the stream bar shows (in full
    // screen too).
    onReleased: () => {
      rpInput.held.clear();
      stream?.sendPad();
      showChrome();
      fullEsc.current?.forgetGuess();
    },
    onLockTaken: () => fullEsc.current?.lockTaken(),
  });
  const mouseAim = useGameControlsStore((s) => (s.title ? !!s.byTitle[s.title]?.mouse : false)) && !kbm.mouseNative;
  // Mouse aim: while the pointer is captured on the picture, its movement and buttons are the
  // right stick and the triggers.
  useEffect(() => {
    if (!running || !mouseAim) return;
    const locked = () => isCaptured(stage.current);
    const move = (e: MouseEvent) => {
      const [dx, dy] = captureDelta(e);
      if (locked()) mouseMoved(rpControls.mouse, dx, dy);
    };
    const button = (e: MouseEvent, down: boolean) => {
      if (!locked() && down) return;
      if (e.button === 0) rpControls.mouse.left = down;
      if (e.button === 2) rpControls.mouse.right = down;
    };
    const down = (e: MouseEvent) => button(e, true);
    const up = (e: MouseEvent) => button(e, false);
    const lost = () => {
      if (!locked()) rpControls.mouse.left = rpControls.mouse.right = false;
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mousedown", down);
    document.addEventListener("mouseup", up);
    const unsub = subscribeCapture(lost);
    return () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mousedown", down);
      document.removeEventListener("mouseup", up);
      unsub();
      rpControls.mouse.left = rpControls.mouse.right = false;
    };
  }, [running, mouseAim]);

  // The mouse is the user's again whenever play stops being in front: the window loses the
  // focus or is hidden, a text box of the app (the on-screen keyboard's) takes the keys, the
  // stream stops, or this screen is left (a hidden Activity runs this cleanup too). The browser
  // ends its own lock on most of these; the desktop app's grab only ends here.
  // A way out that does not depend on the picture having the keys (lib/captureSafety.ts), and
  // every capture's start and end in the log.
  useEffect(() => {
    if (!running) return;
    installCaptureSafety({
      shortcut: () => useKbmStore.getState().shortcuts.release,
      escHold: () => useRemotePlayStore.getState().prefs.escHoldRelease,
      log: (m) => log.info("remote-play", m),
    });
  }, [running]);
  useEffect(() => {
    if (!running) return;
    const onBlur = () => releaseCapture("window_lost_focus");
    const onVis = () => document.visibilityState === "hidden" && releaseCapture("window_hidden");
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) releaseCapture("text_box");
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVis);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVis);
      document.removeEventListener("focusin", onFocusIn);
      releaseCapture("stream_ended");
    };
  }, [running]);

  // A package dropped on the picture is installed on this console (when the stream ends, by
  // default).
  const dropZone = useStreamDropZone(running ? (target?.host ?? null) : null, running);
  // Another device (a phone, another computer) playing this console: the PS5 takes one at a time.
  const meshState = useMeshStore((s) => (profile ? meshFor(s, profile.host).state : null));
  const otherDevices = useMemo(() => othersRemotePlaying(meshState).map(deviceName), [meshState]);
  // Another device plays Remote Play and takes a phone as its controller: this one can be it.
  const padHosts = useMemo(() => remotePlayPads(meshState), [meshState]);
  // The web UI in a browser Remote Play is not made for says so, until dismissed.
  const [browserAdvice, setBrowserAdvice] = useState(() =>
    safeGetItem(BROWSER_ADVICE_KEY) ? null : rpBrowserAdvice(),
  );

  // On show: controllers drive the console. Off: they do not, but the stream keeps running.
  // Only while it shows this stream: looking at another console must not play this one.
  useEffect(() => {
    if (!running) return;
    setOnScreen(true);
    return () => {
      setOnScreen(false);
      rpInput.held.clear();
      stream?.sendPad();
    };
  }, [setOnScreen, stream, running]);

  // The stream draws on its own canvas; it is shown here whenever this screen is, unless it is
  // in a picture-in-picture window (video picture in picture copies it from here) or the
  // Android app is in picture in picture (layout/RemotePlayMini AndroidPipPicture shows it).
  useEffect(() => {
    const host = canvasHost.current;
    if (!stream || !host || !running || pip === "popup" || pip === "document" || androidPip) return;
    return stream.mount(host);
    // Full screen moves the stage (a portal), so the picture follows it.
  }, [stream, full, running, pip, androidPip]);

  // A stream this page does not show (a reload, another window): offer it here. One whose stop is
  // still finishing is not on offer, and is looked at again until it has gone.
  useEffect(() => {
    if (streaming) {
      setElsewhere(null);
      return;
    }
    let live = true;
    let timer = 0;
    const look = async () => {
      const r = await fetchRunningSession();
      if (!live) return;
      setElsewhere(r.stopping ? null : (r.host ?? null));
      if (r.stopping) timer = window.setTimeout(() => void look(), 2000);
    };
    void look();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [streaming, elsewhereLook]);
  /** Stop the stream this page doesn't show. Friends in its Play Room are asked about first (the
   *  engine keeps the session on a stop without that yes), and the card stays until the engine
   *  says the session has gone. */
  const selfRuns = useSelfHost((s) => selfLine(s.view) !== null);
  const stopElsewhere = async () => {
    const host = elsewhere;
    if (!host) return;
    const device = await okToStopDevice(tr, confirm, host);
    const ok = device ?? await askBeforeStop(host, (n) =>
      confirm({
        title: tr("pt_confirm_stop", { n }, `Stopping Play ends the Play Room for ${n} friend(s). Continue?`),
        confirmLabel: tr("join_confirm_continue", undefined, "Continue"),
        destructive: true,
      }),
    );
    if (!ok) return;
    stopEngineSession(host);
    window.setTimeout(() => {
      if (endAlive.current) setElsewhereLook((n) => n + 1);
    }, 1200);
  };

  // Start right after a stop: the PS5 holds its slot for a few seconds. Waited out with a countdown
  // and a Cancel, not an error that asks the player to count.
  useEffect(() => {
    if (error?.code !== "busy" || !target) return;
    void useRpQualityStore.getState().startWhenFree(target);
  }, [error, target]);

  // Two windows: the one you look at takes the stream.
  useEffect(() => {
    if (phase !== "moved") return;
    const onFocus = () => stream?.takeOver();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [phase, stream]);

  const showChrome = useCallback(() => {
    setChrome(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setChrome(false), 2500);
  }, []);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  const leaveFullLayout = useCallback(() => {
    setFull(false);
    setMenuOpen(false);
    autoFull.current = false;
    void setWindowFullscreen(false);
    unlockOrientation();
  }, []);
  const exitFull = useCallback(() => {
    leaveFullLayout();
    if (backEntry.current) {
      backEntry.current = false;
      window.history.back();
    }
  }, [leaveFullLayout]);
  /** Full screen. `auto`: the phone was turned sideways (no user gesture: the layout only,
   *  the browser's full screen follows on the next touch). */
  const enterFull = useCallback(
    (auto = false) => {
      setFull(true);
      setMenuOpen(false);
      autoFull.current = auto;
      if (!auto) {
        void setWindowFullscreen(true).then(() => {
          if (coarse && isPhoneSized()) lockLandscape();
        });
      } else if (inAndroidApp()) {
        // The app needs no touch to hide the system bars; the turn back still leaves.
        void setWindowFullscreen(true);
      }
      if (compact && !backEntry.current) {
        // Same state as the page's own entry: the router sees no navigation.
        window.history.pushState(window.history.state, "");
        backEntry.current = true;
      }
      stage.current?.focus();
    },
    [coarse, compact],
  );
  const toggleFull = useCallback(() => (full ? exitFull() : enterFull()), [full, exitFull, enterFull]);
  // System back (Android gesture, browser Back) in full screen: leave full screen, keep playing.
  useEffect(() => {
    if (!full) return;
    const onPop = () => {
      if (!backEntry.current) return;
      backEntry.current = false;
      leaveFullLayout();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [full, leaveFullLayout]);
  // Turning a phone sideways while playing fills the screen; turning it back (when that is how
  // full screen started) returns to the page. Full screen chosen with the button stays.
  // Not in Android's picture in picture: its small window is landscape-shaped, not a turn.
  useEffect(() => {
    if (!playing || pip || androidPip) return;
    if (phoneLandscape && !full) enterFull(true);
    else if (!phoneLandscape && full && autoFull.current) exitFull();
    // Only a turn of the phone (or the stream starting) decides this, not every full change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phoneLandscape, playing, androidPip]);
  // The stream ended while full screen: back to the page, where Start is.
  useEffect(() => {
    // Not while switching to 720p: the stream stops and starts again in the same place.
    if (full && !running && !switching) exitFull();
  }, [full, running, exitFull, switching]);
  // While the picture fills the screen the page holds still: no scroll, bounce or pull to refresh.
  useEffect(() => {
    if (!full) return;
    holdPageStill(true);
    return () => holdPageStill(false);
  }, [full]);
  const togglePip = useCallback(async () => {
    if (useRemotePlayStore.getState().pip) return closePip();
    if (full) exitFull();
    const name = target?.name ?? "";
    const ok = await openPip({
      title: tr("rp_pip_title", { name }, `${name} · Remote Play`),
      onBack: () => navigate("/play"),
    });
    setPipFailed(!ok);
  }, [full, exitFull, target, tr, navigate]);
  // The browser left full screen on its own. With a mouse (Esc) the picture goes back in its
  // place. On a touch screen it was most likely the system back gesture or an edge swipe in the
  // middle of play: the picture keeps filling the window and the next touch asks for full
  // screen again; a second Back, or Leave full screen in the menu, returns to the page.
  useEffect(() => {
    if (!full || (isTauriEnv() && !isMobile())) return;
    const onChange = () => {
      if (docFullscreen() || coarse) return;
      exitFull();
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, [full, coarse, exitFull]);
  // A touch on the picture asks for browser full screen again after Android dropped it, but
  // never a touch on the menu, its handle or its backdrop: that tap may be Leave full screen or
  // Stop, and a pending request would land after them and leave the page in full screen.
  const refullOnTouch = useCallback(
    (e: React.PointerEvent) => {
      if (menuOpen) return;
      const t = e.target as Element | null;
      if (t?.closest?.('[data-testid="rp-menu-handle"],[data-testid="rp-menu-backdrop"],[role="dialog"]')) return;
      // A finger on the picture (not on the on-screen controller's buttons, which are the
      // game's) brings back the controls hidden in full screen: the Controller/Touchpad switch.
      if (full && e.pointerType !== "mouse" && !t?.closest?.('[data-testid="rp-touch"],[data-testid="rp-screen-touchpad"]')) showChrome();
      if (full && coarse && !docFullscreen() && canDocFullscreen()) void setWindowFullscreen(true);
    },
    [full, coarse, menuOpen, showChrome],
  );
  // Into or out of full screen the stage is a new element: keep the keyboard on it, both ways
  // (out of full screen the keys went to the page, and the stream lost its controls: #720).
  // The Mac app also gives the web view the window's focus back: WebKit sends the controller only
  // to the key window's first responder, which after full screen may be another view (#720: the
  // controller worked only in full screen). Asked again once the window's own animation is over;
  // said in the log when it was needed, so a report shows it. Desktop app only (the command does
  // nothing outside the Mac).
  const wasFull = useRef(full);
  useEffect(() => {
    if (wasFull.current === full) return;
    wasFull.current = full;
    stage.current?.focus();
    if (!isTauriEnv() || isMobile()) return;
    const take = (when: string) =>
      void focusForControllers().then((was) => {
        const from = focusTakenFrom(was);
        if (from) log.info("remote-play", `full screen ${full ? "on" : "off"} (${when}): the focus was on ${from}, given back to the picture`);
      });
    take("at once");
    const later = window.setTimeout(() => {
      // Not taken from a box of the app the player went to meanwhile.
      const active = document.activeElement;
      if (!active || active === document.body) stage.current?.focus();
      take("after the window settled");
    }, FULL_SETTLE_MS);
    return () => window.clearTimeout(later);
  }, [full]);
  // Leaving the screen leaves full screen.
  useEffect(() => () => void setWindowFullscreen(false), []);
  // TV mode: the stream fills the screen when it starts, and when this screen shows it again
  // (it is kept while away, still laid out full; leaving gave the window's full screen back).
  // Once per showing: Leave full screen stays left.
  const tvFullFor = useRef<RemotePlayStream | null>(null);
  useEffect(() => {
    if (!tvFull) return;
    return () => {
      tvFullFor.current = null;
    };
  }, [tvFull]);
  useEffect(() => {
    if (!tvFull || !running || !stream || pip || androidPip || tvFullFor.current === stream) return;
    tvFullFor.current = stream;
    if (!full) enterFull();
    else {
      void setWindowFullscreen(true);
      stage.current?.focus();
    }
  }, [tvFull, running, stream, full, pip, androidPip, enterFull]);
  // The iOS app: no status bar (the clock) over the picture in full screen, however it started
  // (the button or the phone turned sideways), and back on leaving (#722).
  useEffect(() => {
    if (!full) return;
    setIosStatusBarHidden(true);
    return () => setIosStatusBarHidden(false);
  }, [full]);
  // Into full screen: the controls (and the Controller/Touchpad switch) show, then hide.
  useEffect(() => {
    if (full) showChrome();
  }, [full, showChrome]);

  const start = useCallback(
    async (attach = false, host?: string, quality: SessionQuality | null = null) => {
      const p = host ? profiles.find((x) => x.host === host) : profile;
      if (!p?.wake_regist_key || !p.wake_rp_key) return;
      // One thing at a time: a friend's game this app joined is left first (asked).
      if (!(await okToStartPlay(tr, confirm))) return;
      const go = async () => {
        // Started from Play together: the invite comes first (its panel takes the focus), so the
        // page stays where it is.
        const forTogether = togetherRef.current;
        inviteFocus.current = forTogether;
        await startStream(
          {
            host: p.host,
            name: p.name,
            registKey: p.wake_regist_key!,
            rpKey: p.wake_rp_key!,
            // The PS5 user it plays as (#1041): the engine compares it with the one in front.
            ...streamUserTarget(p),
          },
          { attach, quality },
        );
        if (forTogether) return;
        stage.current?.focus();
        if (compact) stage.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
      };
      // A payload that blocks the picture (Hush) is asked about, or paused, first.
      if (attach) await go();
      else await beforeRemotePlay(p.host, go);
    },
    [profile, profiles, startStream, compact, tr, confirm],
  );

  // Another console is streaming: stop it, wait for it to end (the store takes one stream at a
  // time), then start the selected one.
  const switchHere = useCallback(async (quality: SessionQuality | null = null) => {
    if (!(await okToStop())) return;
    stopStream();
    for (let i = 0; i < 50 && useRemotePlayStore.getState().stream; i++) {
      await new Promise((r) => window.setTimeout(r, 100));
    }
    if (!useRemotePlayStore.getState().stream) await start(false, undefined, quality);
  }, [start, stopStream, okToStop]);

  // Home's Play card asks for the stream here, so it starts behind the same guards as Start.
  const streamAsked = useStreamLaunch((s) => s.streamOnly);
  useEffect(() => {
    if (!streamAsked) return;
    const host = useStreamLaunch.getState().takeStream();
    if (host && !useRemotePlayStore.getState().stream) void start(false, host);
  }, [streamAsked, start]);

  useStreamLaunchRunner({
    playingHost: sessionPlaying && profile ? hostOf(profile.host) : null,
    streamingHost: streaming && target ? hostOf(target.host) : null,
    // "busy" is waited out (startWhenFree): not a failure yet.
    streamFailed: !!error && error.code !== "busy",
    starting: startHeld || blockersHolding || error?.code === "busy",
    // The console asked for is the selected one (the runner checks it is the connected one).
    startStream: async () => {
      if (streaming && !running) await switchHere();
      else if (!streaming) await start();
    },
    launch: launcher.launch,
  });

  // Esc in full screen: a quick press is its button (Circle), held it leaves full screen. Its
  // button is sent on release, so holding to leave never presses Circle in the game.
  const onQuickEsc = (p: EscPress) => {
    const to = quickEscTo(p, {
      // Native keyboard: the PS5 keyboard's Esc.
      nativeKeys: kbm.escTap(),
      keysToApp: kbm.keysToApp,
      running,
      padKey: !!useRemotePlayStore.getState().keymap.Escape,
    });
    log.info("remote-play", escLogLine(p, isCaptured(stage.current), to));
    if (to === "leave") exitFull();
    if (to !== "controller") return;
    rpInput.held.add("Escape");
    stream?.sendPad();
    window.setTimeout(() => {
      rpInput.held.delete("Escape");
      stream?.sendPad();
    }, ESC_TAP_MS);
  };
  const onHeldEsc = (p: EscPress) => {
    log.info("remote-play", `${escLogLine(p, isCaptured(stage.current), "leave")} (held)`);
    kbm.release("esc_held_full_screen");
    exitFull();
  };
  // As this render sees them: a hold or a guess ends later than the press.
  const escActions = useRef({ quick: onQuickEsc, held: onHeldEsc });
  useEffect(() => {
    escActions.current = { quick: onQuickEsc, held: onHeldEsc };
  });
  useEffect(() => {
    const esc = new FullScreenEsc({
      quick: (p) => escActions.current.quick(p),
      held: (p) => escActions.current.held(p),
    });
    fullEsc.current = esc;
    return () => {
      esc.reset();
      fullEsc.current = null;
    };
  }, []);
  // The Windows app keeps Esc from the web view meanwhile, which would end the mouse's capture.
  useEffect(() => {
    if (!full) return;
    keepEscForPicture(true);
    return () => {
      keepEscForPicture(false);
      fullEsc.current?.reset();
    };
  }, [full]);
  // Esc held while the picture has the mouse (not in full screen, where holding it leaves full
  // screen): the mouse is given back. The browser does this for its own lock; the desktop app's
  // grab has no other way out but switching apps. The key itself still goes to the game.
  const escRelease = useRef<number | null>(null);
  const dropEscRelease = useCallback(() => {
    if (escRelease.current !== null) window.clearTimeout(escRelease.current);
    escRelease.current = null;
  }, []);
  useEffect(() => dropEscRelease, [dropEscRelease]);
  const onKey = useCallback(
    (e: React.KeyboardEvent, down: boolean) => {
      if (e.code === "Escape" && !full) {
        if (!down) dropEscRelease();
        else if (!e.repeat && escRelease.current === null && kbm.captured && prefs.escHoldRelease)
          escRelease.current = window.setTimeout(() => {
            escRelease.current = null;
            kbm.release("esc_held");
          }, ESC_HOLD_MS);
      }
      if (e.code === "Escape" && full && !e.ctrlKey && !e.altKey && !e.metaKey) {
        kbm.noteKey(e, down);
        e.preventDefault();
        if (down) fullEsc.current?.down(kbm.captured, e.repeat);
        else fullEsc.current?.up();
        return;
      }
      // The room voice's push-to-talk key is not a controller button while it is held to talk.
      if (e.code === pttKeyInUse()) {
        if (rpInput.held.delete(e.code)) stream?.sendPad();
        return;
      }
      if (kbm.onKey(e, down)) return;
      // Released in Keyboard & mouse or Mixed: the keys are this computer's.
      if (kbm.keysToApp && down) return;
      if (down && releaseForCommand(e.code)) stream?.sendPad();
      // Cmd+C, Ctrl+S...: this computer's shortcuts, not R1 or the left stick.
      if (down && isShortcutKey(e)) return;
      if (!running || !useRemotePlayStore.getState().keymap[e.code]) return;
      e.preventDefault();
      if (down) rpInput.held.add(e.code);
      else rpInput.held.delete(e.code);
      stream?.sendPad();
    },
    [full, stream, running, dropEscRelease, kbm, prefs.escHoldRelease],
  );

  // Shift + drag on the picture is a finger on the touchpad (for games that use it, like
  // maps and menus); the position on the picture is the position on the pad.
  const shiftFinger = useRef<{ x: number; y: number } | null>(null);
  const onPointer = useCallback(
    (e: React.PointerEvent, kind: "down" | "move" | "up") => {
      if (kind === "down") lastPointer.current = e.pointerType;
      // The bar stays hidden while the picture has the pointer (a click there is the game's).
      if (e.pointerType === "mouse" && kind === "move" && !isCaptured(stage.current)) showChrome();
      if (!running) return;
      if (kind === "up") {
        if (!rpInput.touch) return;
        rpInput.touch = null;
      } else {
        if (kind === "down" && !e.shiftKey) return;
        if (kind === "move" && !rpInput.touch) return;
        const r = e.currentTarget.getBoundingClientRect();
        // With the mouse captured the pointer stays put and only its movement comes: the finger
        // moves by that, or a Shift + drag there was one point and never a swipe.
        const at = shiftFinger.current;
        if (kind === "move" && isCaptured(stage.current) && at) {
          at.x = Math.max(0, Math.min(1, at.x + e.movementX / r.width));
          at.y = Math.max(0, Math.min(1, at.y + e.movementY / r.height));
        } else {
          shiftFinger.current = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
        }
        const f = shiftFinger.current!;
        rpInput.touch = touchAt(f.x, f.y);
      }
      stream?.sendPad();
    },
    [stream, showChrome, running],
  );

  // Clicking the picture takes the keyboard and (if set, or always in a mode that sends the mouse
  // to the PS5) captures the mouse (lib/pointerCapture.ts: the browser's lock, else the desktop
  // app's grab); Esc (held, in the app) gives it back, so Circle is Backspace too. Only a mouse
  // press captures it:
  // a finger has no pointer to hide, and a lock taken from a tap (a touch-screen laptop, Linux
  // Chrome) freezes every later touch's position and makes the touch controller's
  // setPointerCapture throw, so its buttons stop answering.
  const capture = useCallback(() => {
    const el = stage.current;
    if (!el || !useRemotePlayStore.getState().pictureHere) return;
    el.focus();
    if (lastPointer.current !== "mouse") {
      // A finger: no pointer to capture; a keyboard attached to the tablet plays the PS5.
      if (kbm.mouseNative) engage(el);
      return;
    }
    if (!(prefs.capturePointer || kbm.mouseNative) || !document.hasFocus() || isCaptured(el)) return;
    // A press from a PlayStation controller's touchpad that Android let through as a mouse click
    // is the controller's, not a mouse: capturing on it turned the touchpad into mouse moves (#1095).
    if (padTouchpadBusy()) return;
    requestCapture(el);
  }, [prefs.capturePointer, kbm.mouseNative]);

  const refusal = streamRefusal();
  if (refusal === "insecure_page") {
    return (
      <Callout tone="warn" title={tr("rp_insecure_page", undefined, "Play needs an https:// page")}>
        {tr(
          "rp_insecure_page_body",
          undefined,
          "Browsers only decode video on an https:// page or on the computer running the engine, and this page is plain http://. Open it over https through a proxy, open it as localhost on the engine's computer, or use the app for Windows, macOS, Linux, Android or iPhone.",
        )}
      </Callout>
    );
  }
  if (refusal) {
    return (
      <Callout tone="warn" title={tr("rp_no_webcodecs", undefined, "This browser cannot play a stream")}>
        {tr(
          "rp_no_webcodecs_body",
          undefined,
          "Play decodes video with WebCodecs, which this browser does not have. Use a current Chrome, Edge or Safari, or the app for Windows, macOS, Linux, Android or iPhone.",
        )}
      </Callout>
    );
  }

  const elsewhereProfile = elsewhere ? profiles.find((p) => p.host === elsewhere) : null;
  const showBar = !playing || (chrome && !kbm.locked && !kbm.taken) || settingsOpen || fitOpen || gameOpen;
  const muted = prefs.muted || prefs.volume === 0;
  // Full screen on an upright phone: the picture across the top, the controller below it.
  const portraitFull = compact && full && portrait;
  // The on-screen controller: under the bar on a computer; over the picture in full screen
  // sideways; on the black under the picture in full screen upright. On a phone or tablet the
  // page is view only (a scroll or a tap for the app's own bars must never press a button on
  // the console): Full screen is where the controller is. A controller or keyboard connected
  // to the device plays on the page too.
  const showTouch = running && touchFirst && !pip && pictureHere;
  const touchLayout: TouchLayout = !compact ? "overlay-bar" : portraitFull ? "deck" : "overlay";
  const touchHere = showTouch && (!compact || full);
  const touchOverPicture = touchHere && touchLayout !== "deck";
  // Where the picture sits in the stage (the Remote Play picture, or a capture device's).
  const placeStyle: React.CSSProperties | undefined =
    portraitFull && touchHere
      ? { top: PICTURE_TOP, bottom: "auto", height: "56.25vw" }
      : full
        ? {
            // Both sides by the same amount, so the picture stays in the middle: a notch has the
            // same inset each side, and an iPhone Duo's column of system icons is on one side
            // only and can sit over the picture. Nothing top and bottom: an open Duo held
            // sideways has large insets there, and they left the picture far shorter than the
            // screen (#675). A video player draws under them too.
            paddingLeft: PICTURE_SIDE,
            paddingRight: PICTURE_SIDE,
          }
        : undefined;
  // A controller snapped to the phone, no on-screen controller: the screen is its touchpad (#1267).
  const screenTouchpadHere =
    prefs.screenTouchpad !== "off" && running && pictureHere && !pip && compact && full && coarse && !touchHere;
  // Sideways in full screen the controller has the menu button (bottom middle), not the handle.
  const touchMenu = compact && full && touchHere && touchLayout === "overlay";
  // The touch screen as the PS5 mouse's touchpad, where the console has a native mouse.
  const touchpadOn = prefs.touchMode === "touchpad" && !!kbm.hostCaps?.mouse;
  /** Characters the PS5 keyboard has no key for: into the PS5's text box when it is open. */
  const typeInPs5Box = (text: string): boolean => {
    const el = document.querySelector<HTMLInputElement>('[data-testid="rp-keyboard-input"]');
    if (!el) return false;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    return document.execCommand("insertText", false, text);
  };
  // One Settings everywhere (the stream bar, the menu, beside Start): the drawer over the
  // stream, in full screen too, so opening it never leaves full screen.
  const openSettings = () => {
    setMenuOpen(false);
    setGameOpen(false);
    setFitOpen(false);
    setSettingsOpen(true);
  };
  const toggleSettings = () => (settingsOpen ? setSettingsOpen(false) : openSettings());
  const settingsDrawer = (
    <SettingsDrawer
      open={settingsOpen}
      onClose={() => setSettingsOpen(false)}
      running={running}
      layout={settingsSheet ? "sheet" : "side"}
      contained={full}
      underBar={full && !compact && running}
      // Over the picture (full screen, a phone) a press beside it is the drawer's, never play.
      backdrop={full || settingsSheet}
      onFocusBack={() => {
        if (running) stage.current?.focus({ preventScroll: true });
      }}
    />
  );
  const stopHere = () => {
    if (full) exitFull();
    setMenuOpen(false);
    void okToStop().then((ok) => ok && stopStream());
  };
  const menuProps = {
    pipKind,
    onClose: () => setMenuOpen(false),
    onExitFull: exitFull,
    // Always reachable, whatever the system does with a controller's own PS button (#675).
    onPsButton: { send: () => stream?.sendPad(), done: () => setMenuOpen(false) },
    onPip: () => {
      setMenuOpen(false);
      void togglePip();
    },
    onSettings: openSettings,
    onStop: stopHere,
    onTogether: () => {
      setMenuOpen(false);
      if (full) exitFull();
      askForRoom();
    },
    onShare: () => openShare(),
    onGame: () => {
      setMenuOpen(false);
      setSettingsOpen(false);
      setGameOpen(true);
    },
    // A phone has no room for Stream on the bar: it is in this menu (#731).
    onGoLive: goLive
      ? () => {
          setMenuOpen(false);
          if (full) exitFull();
          setGoLiveOpen(true);
        }
      : undefined,
    // The iPhone/iPad app: the hint names Safari, so it is for iOS only.
    goLiveHint: inAppPhoneEngine({ tauri: isTauriEnv(), mobile: isMobile() }) && isIOS(),
  };

  const stageView = (
        <div
          ref={stage}
          tabIndex={0}
          // The arrows are the game's here, never the page's (lib/tvNav).
          data-own-arrows=""
          onKeyDown={(e) => onKey(e, true)}
          onKeyUp={(e) => onKey(e, false)}
          onBlur={(e) => {
            rpInput.held.clear();
            stream?.sendPad();
            // Focus gone from the picture: keys and buttons held on the PS5 are let go too.
            if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) kbm.releaseAll();
          }}
          // A press that only closed Settings is not play.
          onClick={running ? (e) => !e.shiftKey && !pressClosedSettings() && capture() : undefined}
          onDoubleClick={
            running
              ? (e) => {
                  // The stage moves into a portal on body: an event left to bubble on reaches
                  // React a second time there and would toggle straight back.
                  e.stopPropagation();
                  // A finger's double tap is play (or a mis-tap), never full screen. Nor is a
                  // double click while the mouse was already playing (a game's double click):
                  // only one that started from the free cursor (its first click captures).
                  if (lastPointer.current === "mouse" && !firstClickCaptured.current) toggleFull();
                }
              : undefined
          }
          onPointerUpCapture={refullOnTouch}
          onContextMenu={running ? (e) => e.preventDefault() : undefined}
          onPointerDown={(e) => {
            // Whether the mouse was captured at each of the last two presses: a double click
            // whose first press was already captured belongs to the game. So does one while the
            // web view has taken the lock and the mouse is still the game's (#1414): it left
            // full screen in the middle of play.
            firstClickCaptured.current = downCaptured.current;
            downCaptured.current = isCaptured() || kbm.taken;
            onPointer(e, "down");
          }}
          onPointerMove={(e) => onPointer(e, "move")}
          onPointerUp={(e) => onPointer(e, "up")}
          onPointerLeave={(e) => onPointer(e, "up")}
          className={`group overflow-hidden bg-black outline-none ${
            full
              ? // Pinned to the window's own edges (fixed inset-0; with `relative` also on it,
                // relative won and the stage sat in the page, cut at the top and bottom), as a
                // video player's full screen is; never taller than a phone's visible height.
                "fixed inset-0 z-[200] max-h-[100dvh] touch-none select-none overscroll-none [-webkit-touch-callout:none]"
              : "relative mx-auto aspect-video w-full max-w-[calc((100dvh_-_12rem)*16/9)] rounded-[var(--radius-card)] shadow-[var(--shadow-2)] focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
          } ${playing && !chrome && !(compact && full) ? "cursor-none" : ""}`}
          data-full={full ? (compact ? "immersive" : "bar") : undefined}
          data-testid="rp-stage"
          {...dropZone.webProps}
        >
          <div
            ref={canvasHost}
            // The picture layer, under everything drawn over it. It never takes a pointer: the
            // stage's handlers get every press, and controls over it are hit first everywhere.
            className="rp-place pointer-events-none absolute inset-0 z-0 flex items-center justify-center"
            style={placeStyle}
          />
          {/* A capture device's picture in its place (#893), the same size and shape. */}
          {running && !pip && !androidPip && <CaptureVideo host={profile?.host ?? null} fit={prefs.fit} placeStyle={placeStyle} />}

          <LaunchStatus nameOf={(h) => profiles.find((p) => hostOf(p.host) === h)?.name || h} />
          <RpBlockerPhase host={profile?.host ?? null} />
          <DropZone active={dropZone.active} />
          <DropChoice consoleName={target?.name ?? ""} />
          {/* The host's Play Room over their full-screen game: talking, the mic, chat (Enter). */}
          {full && running && phase === "playing" && <HostRoomOverlay touch={coarse} />}
          {running && phase !== "playing" && phase !== "moved" && (
            <div className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-black/40 text-sm text-white/85">
              <Spinner size={16} tone="inherit" />
              {phaseText(tr, phase)}
            </div>
          )}
          {sessionPlaying && !pictureHere && <PictureOffPlaceholder />}
          {running && phase === "moved" && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/70 text-sm text-white/85">
              <MonitorPlay size={28} />
              {tr("rp_moved", undefined, "Playing in another window.")}
              <Button size="sm" variant="primary" onClick={() => stream?.takeOver()}>
                {tr("rp_play_here", undefined, "Play here")}
              </Button>
            </div>
          )}
          {playing && pictureHere && !pip && <CompareBar />}
          {homeTip && !settingsOpen && !pip && (
            <div
              className="absolute bottom-3 left-1/2 z-20 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-2xl bg-black/80 px-3 py-2 text-xs text-white/90"
              onClick={(e) => e.stopPropagation()}
              data-testid="rp-home-tip"
            >
              <span>
                {tr(
                  "rp_home_tip",
                  undefined,
                  "Your controller's own home button may go to Windows or a game launcher instead of the PS5. To press PS, use the PS button on the bar, the H key, or turn on Create + Options in Settings › Controller buttons.",
                )}
              </span>
              <button
                type="button"
                className="shrink-0 rounded-full bg-white px-2.5 py-0.5 font-medium text-black"
                onClick={closeHomeTip}
                data-testid="rp-home-tip-ok"
              >
                {tr("join_guide_ok", undefined, "Got it")}
              </button>
            </div>
          )}
          {playing && kbm.captureHint && !settingsOpen && !pip && (
            <div
              className={`pointer-events-none absolute left-1/2 z-10 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-full bg-black/70 px-3 py-1 text-xs text-white/85 ${showBar && !compact ? "top-16" : "top-3"}`}
              data-testid="rp-capture-hint"
            >
              {tr("rp_capture_hint", undefined, "Click the picture to capture the mouse")}
            </div>
          )}
          {/* The browser held the sound back (no click right before the session started): any
              click or key starts it; this button says so and is one. */}
          {playing && stats?.soundBlocked && !settingsOpen && !pip && (
            <button
              type="button"
              className={`absolute right-3 z-20 rounded-full bg-black/70 px-3 py-1 text-xs text-white/90 hover:bg-black/80 ${showBar && !compact ? "top-16" : "top-3"}`}
              data-testid="rp-sound-blocked"
              onClick={() => stream?.resumeSound()}
            >
              🔇 {tr("rp_sound_blocked", undefined, "Turn on sound")}
            </button>
          )}
          {playing && stats?.soundUnavailable && !stats.soundBlocked && !settingsOpen && !pip && (
            <SoundNote reason="unavailable" low={showBar && !compact} testId="rp-sound-unavailable">
              {tr("rp_sound_unavailable", undefined, "This device can't play the stream's sound. Update your system or browser, then start again.")}
            </SoundNote>
          )}
          {/* Picture for a while and not one sound frame: the PS5 sends none, or in a format we
              don't play. Said so, instead of silence with no explanation. */}
          {playing && stats?.soundMissing && !stats.soundUnavailable && !stats.soundBlocked && !settingsOpen && !pip && (
            <SoundNote key={stats.soundMissing} reason={stats.soundMissing} low={showBar && !compact} testId="rp-sound-missing">
              {stats.soundMissing === "format"
                ? tr("rp_sound_format", undefined, "The PS5 sends its sound in a format PS5Upload can't play yet. A bug report from now tells us which.")
                : stats.soundMissing === "device"
                  ? tr("rp_sound_device", undefined, "The PS5's sound reaches this device, but none of it plays. Check this device's sound output and volume, then stop and start the stream. Still silent? Send a bug report.")
                  : tr("rp_sound_none", undefined, "The PS5 isn't sending any sound to this stream. Stop and start the stream again; if it stays silent, check where the PS5 plays its sound (Settings › Sound › Audio Output) and send a bug report.")}
            </SoundNote>
          )}
          {/* The Linux app decodes the picture on the processor where it can stutter (#996). */}
          {playing && stats?.softwareDecode && !settingsOpen && !pip && (
            <SoftwareDecodeNote
              reason={stats.softwareDecode}
              low={showBar && !compact}
              hardwareOff={linuxSoftwareVideo()}
              afterCrash={linuxSoftwareVideoAfterCrash()}
            />
          )}
          {playing && kbm.pointerHeld && prefs.kbmChip && !settingsOpen && !pip && !kbm.hint && (
            <KbmReleaseChip low={showBar && !compact} />
          )}
          {/* Not under a friend's request to join (JoinAsks), which sits over the same spot: the
              card shows once that is answered. */}
          {playing && kbm.hint && !settingsOpen && !pip && joinHost.asks.length === 0 && (
            <KbmCaptureCard
              key={kbm.hint.n}
              reason={kbm.hint.reason}
              onDone={() => {
                // The button is about to go: without this the focus falls to the page, and the
                // keys (the release key too) stop reaching the picture.
                stage.current?.focus();
                kbm.dismissHint();
                useKbmStore.getState().markReleaseKnown();
              }}
            />
          )}
          {playing && kbm.toast && !pip && <KbmToast key={kbm.toast.n} mode={kbm.toast.mode} captured={kbm.toast.captured} />}
          {running && <PadAsks pending={padLink.pending} />}
          {running && <JoinAsks addr={target?.host ?? null} asks={joinHost.asks} seatNext={joinHost.seatNext} nextProfile={joinHost.nextProfile?.name ?? null} seatAsks={seatAsks(joinHost)} />}
          {running && <RpKeyboardBox />}
          {running && <RpPasscodeBox />}
          {running && pip && (
            <div
              className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center text-sm text-white/85"
              data-testid="rp-pip-on"
            >
              <PictureInPicture2 size={28} />
              {tr("rp_pip_on", undefined, "Showing in picture in picture.")}
              <span className="max-w-md text-xs text-white/60">
                {pip === "video"
                  ? tr(
                      "rp_pip_hint_video",
                      undefined,
                      "This browser's picture in picture shows the picture only: the keyboard and controller play it while this window is in front.",
                    )
                  : pipPadsInBackground(pip)
                    ? tr(
                        "rp_pip_hint_any",
                        undefined,
                        "A controller keeps playing it while you use other apps. Click the small window to play with the keyboard.",
                      )
                    : tr(
                        "rp_pip_hint_front",
                        undefined,
                        "The keyboard and controller play it while the small window is the active one: click it. On macOS and Linux a controller only reaches the window in front.",
                      )}
              </span>
              <Button size="sm" variant="primary" onClick={() => closePip()} data-testid="rp-pip-bring-back">
                {tr("rp_pip_bring_back", undefined, "Bring it back here")}
              </Button>
            </div>
          )}
          {!running && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 text-sm text-white/60">
              <Gamepad2 size={28} />
              {tr("rp_idle", undefined, "Press Start to play this PS5 here.")}
            </div>
          )}
          {playing && prefs.showStats && stats && (
            <StatsLine
              stats={stats}
              light={light}
              // The controller has the bottom-left corner: the stats go on the picture's top
              // left (upright) or top middle under the touchpad row.
              style={
                portraitFull
                  ? { top: `calc(${PICTURE_TOP} + 6px)`, left: "8px" }
                  : touchOverPicture
                    ? {
                        left: "50%",
                        transform: "translate(-50%, 0)",
                        top: touchLayout === "overlay-bar" ? "7rem" : "calc(max(10px, env(safe-area-inset-top)) + 6rem)",
                      }
                    : undefined
              }
            />
          )}

          {running && !compact && (
            <div
              className={`absolute inset-x-0 top-0 z-20 flex items-center gap-2 bg-gradient-to-b from-black/70 to-transparent px-3 pb-6 pt-[max(0.75rem,env(safe-area-inset-top))] transition-opacity duration-200 ${
                showBar ? "opacity-100" : "pointer-events-none opacity-0"
              }`}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              data-testid="rp-toolbar"
            >
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-white">
                <span className="me-2 inline-block h-2 w-2 rounded-full bg-[var(--color-success,#22c55e)] align-middle" />
                {target?.name}
              </span>
              {pictureHere && (
                <>
                  <BarButton
                    label={tr("rp_show_stats_short", undefined, "Stats")}
                    active={prefs.showStats}
                    onClick={() => setPrefs({ showStats: !prefs.showStats })}
                    testId="rp-toggle-stats"
                  >
                    <BarChart3 size={16} />
                  </BarButton>
                  <CaptureBarButtons />
                  <BarButton
                    label={muted ? tr("rp_unmute", undefined, "Sound on") : tr("rp_mute", undefined, "Mute")}
                    active={muted}
                    onClick={() => setPrefs(soundToggle(prefs))}
                  >
                    {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
                  </BarButton>
                  {/* Volume right on the picture (Settings has it too); keys on it never reach the pad. */}
                  <VolumeSlider className="w-20 accent-white sm:w-28" />
                </>
              )}
              <BarButton
                label={
                  pictureHere
                    ? tr("rp_picture_turn_off", undefined, "Turn the picture off on this device")
                    : tr("rp_picture_turn_on", undefined, "Turn the picture on")
                }
                active={!pictureHere}
                onClick={() => setPictureHere(!pictureHere)}
                testId="rp-picture-button"
              >
                {pictureHere ? <Monitor size={16} /> : <MonitorOff size={16} />}
              </BarButton>
              <MicBarButton />
              {full && pictureHere && (
                // Picture size where it shows: in full screen (on the page the box is the
                // picture's own shape, so every size looks the same).
                <FitMenu
                  fit={prefs.fit}
                  open={fitOpen}
                  onOpen={setFitOpen}
                  onPick={(fit) => {
                    setPrefs({ fit });
                    setFitOpen(false);
                  }}
                />
              )}
              {!compact && (
                <BarButton
                  label={tr("rp_phone_title", undefined, "Use a phone as a controller")}
                  active={phonesOpen || padLink.pads.length > 0}
                  onClick={() => {
                    if (full) exitFull();
                    setTogetherOpen(false);
                    setShareOpen(false);
                    setPhonesOpen((v) => !v);
                  }}
                  testId="rp-phones"
                >
                  <Smartphone size={16} />
                </BarButton>
              )}
              {!compact && (
                <BarButton
                  label={tr("pt_button", undefined, "Play Room")}
                  active={togetherOpen || friendsPlaying > 0}
                  onClick={() => {
                    if (full) exitFull();
                    setPhonesOpen(false);
                    if (togetherOpen) setTogetherOpen(false);
                    else askForRoom();
                  }}
                  testId="rp-together"
                >
                  <Users size={16} />
                </BarButton>
              )}
              {!compact && goLive && (
                <BarButton
                  label={tr("golive_title", undefined, "Stream")}
                  active={goLiveOpen}
                  onClick={() => {
                    if (full) exitFull();
                    setGoLiveOpen((v) => !v);
                  }}
                  testId="rp-golive"
                >
                  <GoLiveBarIcon />
                </BarButton>
              )}
              {playing && <KbmBarButton mode={kbm.mode} title={controlsTitle} onCycle={kbm.cycle} captured={kbm.captured} />}
              {/* Always on the bar while playing: whatever the system does with a controller's own
                  home button, PS reaches the PS5 (#675). */}
              {playing && <PsBarButton send={() => stream?.sendPad()} />}
              <BarButton
                label={tr("rp_game_button", undefined, "Game")}
                active={gameOpen}
                onClick={() => {
                  setSettingsOpen(false);
                  setGameOpen((v) => !v);
                }}
                testId="rp-game"
              >
                <Gamepad2 size={16} />
              </BarButton>
              <BarButton
                label={tr("rp_settings", undefined, "Settings")}
                active={settingsOpen}
                expands
                onClick={toggleSettings}
                testId="rp-settings-button"
              >
                <Settings2 size={16} />
              </BarButton>
              {pipKind && pictureHere && (
                <BarButton
                  label={
                    pip
                      ? tr("rp_pip_exit", undefined, "Leave picture in picture")
                      : tr("rp_pip", undefined, "Picture in picture")
                  }
                  active={!!pip}
                  onClick={() => void togglePip()}
                  testId="rp-pip"
                >
                  <PictureInPicture2 size={16} />
                </BarButton>
              )}
              {running && pictureHere && !pip && (
                <BarButton
                  label={
                    touchFirst
                      ? tr("rp_touch_hide", undefined, "Hide the on-screen controller")
                      : tr("rp_touch_show", undefined, "Show the on-screen controller")
                  }
                  active={touchFirst}
                  // The same setting as Play's Settings › On-screen controller: Always / Never.
                  onClick={() => setPrefs({ touchControls: touchFirst ? "off" : "on" })}
                  testId="rp-touch-toggle"
                >
                  <Joystick size={16} />
                </BarButton>
              )}
              <BarButton
                label={full ? tr("rp_exit_fullscreen", undefined, "Leave full screen") : tr("rp_fullscreen", undefined, "Full screen")}
                active={full}
                onClick={toggleFull}
                testId="rp-fullscreen"
              >
                {full ? <Minimize size={16} /> : <Expand size={16} />}
              </BarButton>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (full) exitFull();
                  void okToStop().then((ok) => ok && stopStream());
                }}
                className="flex h-9 items-center gap-1.5 rounded-full bg-[var(--color-danger,#dc2626)] px-3 text-sm font-medium text-white hover:brightness-110"
                data-testid="rp-stop"
              >
                <Square size={13} />
                {tr("rp_stop", undefined, "Stop")}
              </button>
            </div>
          )}
          {running && pictureHere && <CaptureOverlay />}
          {running && goLive && <GoLiveChip />}
          {(running || startHeld) && <QualityNotice />}
          {touchHere && touchpadOn && (
            <TouchpadOverlay
              input={kbm.touch}
              speed={prefs.touchpadSpeed}
              reverseScroll={prefs.touchpadReverseScroll}
              keyboardOpen={prefs.touchpadKeyboard}
              onKeyboardOpen={(v) => setPrefs({ touchpadKeyboard: v })}
              problem={kbmProblemText(tr, kbmStatus)}
              deck={touchLayout === "deck"}
              deckTop={`calc(${PICTURE_TOP} + 56.25vw)`}
              onMenu={touchMenu ? () => setMenuOpen(true) : undefined}
              onUntypeable={typeInPs5Box}
            />
          )}
          {touchHere && !touchpadOn && (
            <TouchControls
              stream={stream}
              layout={touchLayout}
              opacity={prefs.touchOpacity}
              size={prefs.touchSize}
              deckTop={`calc(${PICTURE_TOP} + 56.25vw)`}
              onMenu={touchMenu ? () => setMenuOpen(true) : undefined}
            />
          )}
          {screenTouchpadHere && prefs.screenTouchpad !== "off" && (
            <ScreenTouchpad stream={stream} mode={prefs.screenTouchpad} />
          )}
          {touchHere && playing && (!full || prefs.touchModeSwitchFull) && (
            <TouchModeToggle
              // Full screen: it hides with the stream's controls; a tap on the picture shows both.
              hidden={full && !chrome}
              mode={touchpadOn ? "touchpad" : "controller"}
              onChange={(m) => setPrefs({ touchMode: m })}
              blocked={kbm.hostCaps?.mouse ? null : kbmBlockText(tr, kbmBlockReason(kbm.hostCaps))}
              tight={tightDeck && touchLayout === "deck"}
              style={{
                left: SAFE_MIDDLE,
                top:
                  touchLayout === "deck"
                    ? `calc(${PICTURE_TOP} + 56.25vw + 8px)`
                    : touchLayout === "overlay-bar"
                      ? "4rem"
                      : "max(8px, env(safe-area-inset-top))",
              }}
            />
          )}

          {/* Full screen on a touch-sized player: one small handle, top middle, opens the menu.
              Nothing else on the picture leaves full screen or stops the stream. */}
          {compact && full && !menuOpen && !touchMenu && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setMenuOpen(true);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              aria-label={tr("rp_menu", undefined, "Menu")}
              aria-haspopup="dialog"
              className="absolute left-1/2 z-30 flex h-8 w-14 -translate-x-1/2 items-center justify-center rounded-full border border-white/20 bg-black/40 text-white/80 opacity-70 backdrop-blur-sm transition-opacity hover:opacity-100 active:opacity-100"
              style={{ top: "max(6px, env(safe-area-inset-top))" }}
              data-testid="rp-menu-handle"
            >
              <MoreHorizontal size={18} />
            </button>
          )}
          {compact && full && menuOpen && (
            <>
              {/* A tap beside the menu closes it, and nothing else. */}
              <div
                className="absolute inset-0 z-30 bg-black/30"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(false);
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                data-testid="rp-menu-backdrop"
              />
              <div
                role="dialog"
                aria-label={tr("rp_menu", undefined, "Menu")}
                className="absolute left-1/2 z-40 w-[min(22rem,calc(100%-2rem))] -translate-x-1/2 overflow-y-auto rounded-2xl border border-white/10 bg-neutral-900/90 p-2 shadow-2xl backdrop-blur-md"
                style={{
                  top: "max(8px, env(safe-area-inset-top))",
                  maxHeight: "calc(100% - max(8px, env(safe-area-inset-top)) - max(8px, env(safe-area-inset-bottom)))",
                }}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Escape") setMenuOpen(false);
                }}
                onKeyUp={(e) => e.stopPropagation()}
              >
                <PlayMenu inFull {...menuProps} />
              </div>
            </>
          )}
          {launcher.dialogs}
          {full && settingsDrawer}
          {/* Over the picture: in full screen, and on a computer's page. */}
          {(full || !compact) && (
            <GamePanel
              host={target?.host ?? null}
              open={gameOpen && running}
              onClose={() => setGameOpen(false)}
              variant={compact ? "sheet" : "side"}
            />
          )}
        </div>
  );

  const openShare = () => {
    setMenuOpen(false);
    if (full) exitFull();
    setPhonesOpen(false);
    setTogetherOpen(false);
    setShareTo(null);
    setShareOpen(true);
  };
  const togetherStart = togetherStartKind({
    otherStream: !!otherStream,
    streaming,
    elsewhere,
    host: profile?.host ?? null,
  });

  const shareButton = (
    <Button variant="secondary" size="md" leftIcon={<MonitorUp size={14} />} onClick={openShare} data-testid="share-screen-open">
      {shareScreenText(tr)}
    </Button>
  );
  const sharePanel = shareOpen && !togetherOpen && paired && (
    <ShareScreenPanel
      consoleHost={target?.host ?? profile?.host ?? null}
      consoleName={profile?.name || profile?.host || ""}
      to={shareTo}
      streaming={running || startHeld}
      playing={sessionPlaying}
      onPick={(to) => {
        setShareTo(to);
        // No stream yet: the same Start as Play here's own (or its Show it here / switch).
        if (running || startHeld) return;
        void (togetherStart === "switch" ? switchHere() : togetherStart === "attach" ? start(true, elsewhere ?? undefined) : start());
      }}
      onPlayTogether={() => {
        setShareOpen(false);
        setShareTo(null);
        setTogetherOpen(true);
      }}
      link={padLink}
      onLink={setPadLink}
      onClose={() => {
        setShareOpen(false);
        setShareTo(null);
      }}
    />
  );
  return (
    <div className="space-y-3">
      {!running && togetherOpen && (
        <PlayTogetherStart
          host={profile?.host ?? null}
          consoleName={profile?.name ?? null}
          canStart={paired && !startHeld}
          starting={startHeld}
          startLabel={
            togetherStart === "switch"
              ? tr("pt_switch_invite", undefined, "Stop the other stream, start and invite")
              : togetherStart === "attach"
                ? tr("pt_show_invite", undefined, "Show it here and invite")
                : tr("room_open_go", undefined, "Open room")
          }
          // Play my PS5's Start (or its Show it here / switch), the same code path; the room's
          // video format is for this stream alone.
          onStart={(quality) => {
            setRoomAsked(true);
            void (togetherStart === "switch"
              ? switchHere(quality)
              : togetherStart === "attach"
                ? start(true, elsewhere ?? undefined)
                : start(false, undefined, quality));
          }}
          paired={paired}
          // Remote Play on this PS5 that this page doesn't show: the room's first stage offers to
          // stop it (users can't be switched or added during Remote Play).
          streamingHere={togetherStart === "attach"}
          onStop={() => void stopElsewhere()}
          playAs={
            <>
              {profile && rpUsers.length > 1 && (
                <Select
                  label={tr("rp_play_as", undefined, "Play as")}
                  block={false}
                  className="w-40"
                  value={rpUser ?? ""}
                  onChange={(e) => chooseRpUser(profile.id, e.target.value)}
                  options={rpUsers.map((u, i) => ({ value: u.wake_regist_key, label: rpUserOption(u, i, tr, rpPlaces.get(u.wake_regist_key)) }))}
                  data-testid="pt-play-as"
                />
              )}
              {/* Hosting from the couch needs the stream on a second PS5 user (#1041). */}
              {paired && (
                <StreamsAs name={rpUsers.length > 1 ? null : streamsAsName(profile)} testId="pt-streams-as" />
              )}
            </>
          }
        />
      )}
      {!running && !togetherOpen && (
        // Start first (10.0.1); the console is the one selected in the app (no picker of its own).
        <div className="flex flex-wrap items-end gap-2">
          <Button
            variant="primary"
            size="md"
            onClick={() => void (otherStream ? switchHere() : start())}
            disabled={!paired || startHeld}
            data-testid="rp-start"
          >
            <Play size={14} />
            {otherStream
              ? tr("rp_switch_start", undefined, "Stop the other stream and start")
              : tr("rp_start", undefined, "Start")}
          </Button>
          {profile && rpUsers.length > 1 && (
            <Select
              label={tr("rp_play_as", undefined, "Play as")}
              block={false}
              className="w-40"
              value={rpUser ?? ""}
              onChange={(e) => chooseRpUser(profile.id, e.target.value)}
              options={rpUsers.map((u, i) => ({ value: u.wake_regist_key, label: rpUserOption(u, i, tr, rpPlaces.get(u.wake_regist_key)) }))}
              data-testid="rp-play-as"
            />
          )}
          <Select
            label={tr("rp_quality", undefined, "Picture")}
            block={false}
            className="w-28"
            value={prefs.res}
            onChange={(e) => setPrefs({ res: e.target.value as RpPrefs["res"] })}
            options={[
              { value: "1920x1080", label: "1080p" },
              { value: "1280x720", label: "720p" },
            ]}
          />
          <Select
            label={tr("rp_fps", undefined, "Frame rate")}
            block={false}
            className="w-28"
            value={String(prefs.fps)}
            onChange={(e) => setPrefs({ fps: Number(e.target.value) as RpPrefs["fps"] })}
            options={[
              { value: "60", label: "60 fps" },
              { value: "30", label: "30 fps" },
            ]}
          />
          <Button
            variant="ghost"
            size="md"
            onClick={toggleSettings}
            aria-expanded={settingsOpen}
            data-testid="rp-settings-button"
            {...SETTINGS_OPENER}
          >
            <Settings2 size={14} />
            {tr("rp_settings", undefined, "Settings")}
          </Button>
          {paired && !shareOpen && !tvFull && shareButton}
        </div>
      )}
      {/* While it plays: with its name, above the picture (on a phone it is in the menu). */}
      {running && !togetherOpen && !shareOpen && !compact && !tvFull && !full && <div className="flex justify-end">{shareButton}</div>}
      {sharePanel}
      {/* Which PS5 user Start streams as, and the way to a second one for playing on the couch
          (#1041). With several users the Play as picker names it. */}
      {!running && !togetherOpen && paired && (
        <StreamsAs name={rpUsers.length > 1 ? null : streamsAsName(profile)} />
      )}
      {/* The chosen pairing is for a user no longer on this PS5 (#1009): say so, never switch on
          the user's behalf. */}
      {!running && paired && rpChosenGone && (
        <Callout
          tone="warn"
          title={tr(
            "rp_user_gone_chosen",
            { name: rpUserLabel(rpUsers[rpChosenIndex], rpChosenIndex, tr) },
            `Play as is set to ${rpUserLabel(rpUsers[rpChosenIndex], rpChosenIndex, tr)}, who is no longer on this PS5. Pick another user under Play as, or forget this pairing in Set up.`,
          )}
          action={
            <Button size="sm" onClick={() => navigate("/play/setup")} data-testid="rp-user-gone-setup">
              {tr("play_setup_title", undefined, "Set up Play")}
            </Button>
          }
        />
      )}

      {/* The chosen user is on the PS5 but not signed in: Start would stream whoever is (#1254). */}
      {!running && paired && !rpChosenGone && rpChosenSignedOut && rpChosenIndex >= 0 && (
        <Callout
          tone="warn"
          title={tr(
            "rp_user_signed_out",
            { name: rpUserLabel(rpUsers[rpChosenIndex], rpChosenIndex, tr) },
            `${rpUserLabel(rpUsers[rpChosenIndex], rpChosenIndex, tr)} isn't signed in on this PS5, so Start would stream the user who is. Sign ${rpUserLabel(rpUsers[rpChosenIndex], rpChosenIndex, tr)} in on the PS5 first, then press Start.`,
          )}
        />
      )}

      {otherStream && (
        <Callout
          tone="info"
          title={tr(
            "rp_streaming_other",
            { name: otherStream.name },
            `Remote Play is streaming ${otherStream.name}`,
          )}
          action={
            <div className="flex gap-2">
              {otherProfile && (
                <Button size="sm" variant="primary" onClick={() => setProfileId(otherProfile.id)}>
                  {tr("rp_show_it", undefined, "Show it")}
                </Button>
              )}
              <Button size="sm" onClick={() => void okToStop().then((ok) => ok && stopStream())}>
                {tr("rp_stop", undefined, "Stop")}
              </Button>
            </div>
          }
        >
          {tr(
            "rp_streaming_other_body",
            undefined,
            "One console streams at a time. It keeps playing while you look at this one; Start here stops it first.",
          )}
        </Callout>
      )}

      {!running && <InsecurePageHint />}
      {!running && browserAdvice && (
        <div data-testid="rp-browser-advice">
        <Callout
          tone="info"
          title={tr("rp_browser_best", undefined, "Remote Play works best in Chrome or Edge")}
          onDismiss={() => {
            safeSetItem(BROWSER_ADVICE_KEY, "1");
            setBrowserAdvice(null);
          }}
        >
          {browserAdvice === "firefox"
            ? tr(
                "rp_browser_firefox",
                undefined,
                "In Firefox, Esc always leaves full screen, so it can't be the controller's ○ there, and picture in picture isn't available.",
              )
            : browserAdvice === "safari"
              ? tr(
                  "rp_browser_safari",
                  undefined,
                  "In Safari, Esc always leaves full screen, so it can't be the controller's ○ there, and picture in picture shows the picture only.",
                )
              : browserAdvice === "other_mobile"
                ? tr("rp_browser_other_mobile", undefined, "It's made and tested for Chrome on Android.")
                : tr(
                    "rp_browser_other",
                    undefined,
                    "It's made and tested for them. Here, Esc as the controller's ○ in full screen and picture in picture may not work.",
                  )}
        </Callout>
        </div>
      )}
      {!running && otherDevices.length > 0 && (
        <Callout
          tone="warn"
          title={tr(
            "rp_other_device_playing",
            { name: otherDevices.join(", ") },
            `${otherDevices.join(", ")} is using Remote Play on this console`,
          )}
        >
          {tr(
            "rp_other_device_playing_body",
            undefined,
            "A PS5 plays Remote Play with one device at a time: starting here ends it there.",
          )}
          {padHosts.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {padHosts.map(({ device, pad }) => (
                <Button
                  key={device.id}
                  size="sm"
                  variant="primary"
                  leftIcon={<Smartphone size={14} />}
                  onClick={() =>
                    navigate(`/play/pad?url=${encodeURIComponent(pad)}&name=${encodeURIComponent(deviceName(device))}`)
                  }
                  data-testid="rp-be-controller"
                >
                  {padHosts.length > 1
                    ? tr("rp_phone_be_for", { name: deviceName(device) }, `Be ${deviceName(device)}'s controller`)
                    : tr("rp_phone_be", undefined, "Use this device as its controller")}
                </Button>
              ))}
            </div>
          )}
        </Callout>
      )}

      {/* (Started by the person's own other device: the line at the top says it.) */}
      {!streaming && elsewhere && !selfRuns && (
        <Callout
          tone="info"
          title={tr(
            "rp_running_elsewhere",
            { name: elsewhereProfile?.name ?? elsewhere },
            `Remote Play is running on ${elsewhereProfile?.name ?? elsewhere}`,
          )}
          action={
            <div className="flex gap-2">
              {elsewhereProfile?.wake_regist_key && (
                <Button size="sm" variant="primary" onClick={() => void start(true, elsewhere)}>
                  {tr("rp_show_here", undefined, "Show it here")}
                </Button>
              )}
              <Button
                size="sm"
                onClick={() => void stopElsewhere()}
                data-testid="rp-elsewhere-stop"
              >
                {tr("rp_stop", undefined, "Stop")}
              </Button>
            </div>
          }
        >
          {tr(
            "rp_running_elsewhere_body",
            undefined,
            "It was started from another window or before this page reloaded, and is still going.",
          )}
        </Callout>
      )}

      {/* (Your room says it on its own card.) */}
      {profile && !togetherOpen && !paired && !running && (
        <Callout
          tone="info"
          title={tr("play_not_ready", undefined, "Set up Play for this console first")}
          action={
            <Button size="sm" variant="primary" onClick={() => navigate("/play/setup")} data-testid="play-open-setup">
              {tr("play_setup_title", undefined, "Set up Play")}
            </Button>
          }
        >
          {tr(
            "play_not_ready_body",
            undefined,
            "A few steps, once per console: the checklist does what it can for you and ticks each step as it's done.",
          )}
        </Callout>
      )}

      {streamEnd && endAddr && (
        <StreamEndedCard
          end={streamEnd}
          isPublic={shownVisibility(endState.roomSaved?.visibility ?? "private") === "public"}
          onRestart={async () => {
            // Same console, user and video format as the last start; then the room again (the
            // engine kept its settings and code) and its panel, so players reconnect.
            const quality = useRemotePlayStore.getState().lastQuality;
            const r = await restartRoom(endAddr, {
              attach: () => start(true, endAddr),
              start: () => start(false, endAddr, quality),
              alive: () => endAlive.current && !!useRemotePlayStore.getState().stream,
            });
            if (r.state) {
              setJoinHost(r.state);
              setRoomClosed(false);
              setTogetherOpen(true);
              setRoomAsked(true);
            }
            return r.error;
          }}
          onCloseRoom={async () => {
            const s = await closeEndedRoom(endAddr);
            setEndState(s ?? { ...endState, open: false, streamEnd: null });
          }}
        />
      )}
      {errorHere && !(streamEnd && STREAM_END_ERRORS.has(errorHere.code)) && (
        <Callout
          tone="error"
          title={
            errorHere.code === "rp_off" && rpOffSignedIn === false
              ? rpOffNotSignedInText(tr)
              : streamErrorMessage(tr, errorHere, target?.userName)
          }
          action={
            errorHere.code === "rp_off" && rpOffSignedIn !== true ? (
              <OpenSignInStep />
            ) : (errorHere.code === "keys" || errorHere.code === "pairing_unknown") && profile ? (
              // The PS5 did not take the pairing (#1009): Set up for this console, whose pair step
              // is open (state/playSetup marked it stale as the error came). The keys stay until a
              // new pairing replaces them.
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  if (useRosterStore.getState().active_id !== profile.id) {
                    useRosterStore.getState().setActive(profile.id);
                  }
                  navigate("/play/setup");
                }}
                data-testid={errorHere.code === "keys" ? "rp-err-pair-again" : "rp-err-pairing-unknown"}
              >
                {tr("rp_err_pairing_unknown_action", undefined, "Pair again")}
              </Button>
            ) : errorHere.code === "video_refused" && above720({ sessionQuality: lastQuality, prefs }) ? (
              // For this session only: Settings keep the picture the person chose.
              <Button
                size="sm"
                variant="primary"
                disabled={startHeld}
                onClick={() => void start(false, undefined, { ...(lastQuality ?? {}), res: "1280x720" })}
                data-testid="rp-err-start-720"
              >
                {tr("rp_err_start_720", undefined, "Start at 720p")}
              </Button>
            ) : sameUserEndMessage(tr, errorHere) ? (
              <SameUserEndAction />
            ) : undefined
          }
        >
          {/* A refusal: what the app knows to check first (#1016); the code stays below. */}
          {errorHere.code === "refused" && profile && (
            <RefusalHints host={profile.host} name={profile.name || profile.host} onRetry={() => void start()} />
          )}
          {/* The console's words are in the title already. */}
          {streamErrorHelp(tr, errorHere) ?? (errorHere.code === "console_ended" ? null : errorHere.detail)}
        </Callout>
      )}
      <RpBlockerNotice host={profile?.host ?? null} error={errorHere} running={running} />
      {pipFailed && (
        <Callout tone="warn" title={tr("rp_pip_failed", undefined, "Picture in picture did not open.")}>
          {tr(
            "rp_pip_failed_body",
            undefined,
            "The browser or the system refused the window. Try again from the button on the picture.",
          )}
        </Callout>
      )}

      {/* Hosting or going live with the picture off here, and the user in use on the PS5 at the
          start is the stream's own: picking it on the couch ends everything (#1041). */}
      {running &&
        showSameUserHeadsUp({
          sameUserInFront: stats?.sameUserInFront === true,
          pictureHere,
          couch: togetherOpen || (goLiveOpen && goLive),
        }) && <SameUserHeadsUp name={target?.userName ?? null} />}

      {togetherOpen && running && target && roomClosed && (
        <RoomClosedCard onOpen={askForRoom} onHide={() => setTogetherOpen(false)} />
      )}
      {togetherOpen && running && target && !roomClosed && !roomAsked && !roomOpen && joinHost !== EMPTY_JOIN && (
        <PlayTogetherStart
          live
          host={target.host}
          consoleName={target.name}
          canStart
          starting={false}
          startLabel={tr("room_open_go", undefined, "Open room")}
          onStart={() => {
            inviteFocus.current = true;
            setRoomAsked(true);
          }}
          playAs={null}
        />
      )}
      {togetherOpen && running && target && !roomClosed && (roomAsked || roomOpen) && (
        <PlayTogetherPanel
          addr={target.host}
          state={joinHost}
          onState={setJoinHost}
          focusOnOpen={inviteFocus}
          onClose={() => setTogetherOpen(false)}
          onRoomClosed={() => setRoomClosed(true)}
          onPhones={() => {
            setTogetherOpen(false);
            setPhonesOpen(true);
          }}
        />
      )}
      {confirmDialog}

      {phonesOpen && running && (
        <PhonePadsPanel
          consoleHost={target?.host ?? null}
          link={padLink}
          onLink={setPadLink}
          onClose={() => setPhonesOpen(false)}
        />
      )}

      {goLiveOpen && running && goLive && <GoLivePanel onClose={() => setGoLiveOpen(false)} />}

      {!full && settingsDrawer}

      {/* Play together before its stream: no empty picture ("Press Start…") under Start and
          invite. Kept mounted (hidden) so the stage is the same element once it plays; it shows
          while a start is held (the blocker check draws on it). */}
      <div hidden={togetherOpen && !running && !startHeld}>
        {full ? createPortal(stageView, document.body) : stageView}
      </div>

      {/* Touch-sized player, on the page: the bar is under the picture, never on it, so every
          action fits at 360 px and nothing covers the game. More opens the rest. */}
      {compact && running && !full && (
        <div className="space-y-2">
          <div
            className="flex flex-wrap items-center gap-2 rounded-[var(--radius-card)] bg-neutral-900 px-3 py-2 text-white"
            data-testid="rp-toolbar"
          >
            <span className="w-full min-w-0 truncate text-xs font-medium text-white/80">
              <span className="me-2 inline-block h-2 w-2 rounded-full bg-[var(--color-success,#22c55e)] align-middle" />
              {target?.name}
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                enterFull();
              }}
              className="flex h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full bg-white/15 px-3 text-sm font-medium hover:bg-white/25"
              data-testid="rp-fullscreen"
            >
              <Expand size={15} />
              {tr("rp_fullscreen", undefined, "Full screen")}
            </button>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-label={tr("rp_more", undefined, "More")}
              aria-expanded={menuOpen}
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full hover:bg-white/25 ${menuOpen ? "bg-white/25" : "bg-white/15"}`}
              data-testid="rp-more"
            >
              <MoreHorizontal size={18} />
            </button>
            <button
              type="button"
              onClick={stopHere}
              className="flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-[var(--color-danger,#dc2626)] px-4 text-sm font-medium hover:brightness-110"
              data-testid="rp-stop"
            >
              <Square size={13} />
              {tr("rp_stop", undefined, "Stop")}
            </button>
          </div>
          {menuOpen && (
            <div className="rounded-[var(--radius-card)] bg-neutral-900 p-2">
              <PlayMenu inFull={false} {...menuProps} />
            </div>
          )}
          {/* The Game panel: under the picture and its bar, where there is room. */}
          <GamePanel
            host={target?.host ?? null}
            open={gameOpen}
            onClose={() => setGameOpen(false)}
            variant="inline"
          />
          {/* Not on a PlayStation Portal: its own controls play on the page too (#1358). */}
          {showTouch && !isPlayStationPortal() && (
            <p className="flex items-center gap-2 px-1 text-xs text-[var(--color-muted)]" data-testid="rp-touch-in-full">
              <Gamepad2 size={14} className="shrink-0" />
              {tr(
                "rp_view_only",
                undefined,
                "View only here. Tap Full screen to play with the on-screen controller. A controller or keyboard connected to this device plays here too.",
              )}
            </p>
          )}
        </div>
      )}


      {compact && !running && !togetherOpen && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "rp_touch_hint",
            undefined,
            "Turn the phone sideways, or tap Full screen, to fill the screen. There, the small ⋯ at the top opens the menu; taps on the picture are play and never leave full screen. Back leaves full screen.",
          )}
        </p>
      )}
      {!compact && !(togetherOpen && !running) && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "rp_keys_body3",
            undefined,
            "Click the picture to play with the keyboard; Esc gives the pointer back. Double-click for full screen; there a quick Esc is Circle and holding Esc leaves full screen. Keys, sound and more are in Settings.",
          )}
        </p>
      )}
    </div>
  );
}
