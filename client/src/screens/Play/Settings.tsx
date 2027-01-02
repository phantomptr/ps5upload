import { useEffect, useState } from "react";

import { Button, Select, Toggle } from "../../components";
import { deviceEnhance } from "../../lib/androidVideoTools";
import { DEFAULT_PICTURE, lookOf, withLook, type Enhance, type Look, type PictureTools } from "../../lib/rpPicture";
import { forgetWork } from "../../lib/rpPace";
import { hdrScreen, hdrSupport, type HdrSupport } from "../../lib/rpHdr";
import { useTr } from "../../state/lang";
import { isMobile, isPlayStationPortal, isWindows } from "../../lib/platform";
import { backgroundPadsAvailable } from "../../lib/nativePad";
import { androidPipAvailable } from "../../lib/androidPip";
import { appSavesToPhotos } from "../../lib/rpCapture";
import { gameModeKind } from "../../lib/gameMode";
import { mseAvailable } from "../../lib/remotePlayStream";
import { AUTO_MAX_KBPS, RP_BITRATES, useRemotePlayStore, type RpPrefs, padsCannotVibrate } from "../../state/remotePlay";
import { askMotion, motionAvailable } from "../../lib/motion";
import { dualSenseBlocked, dualSenseCapable } from "../../lib/dualSense";
import { askUsbPad, fineVibrationHere, portalPadHere, usbPadAvailable, usbPadWanted, type UsbPadAnswer, type UsbPadChoice } from "../../lib/padUsb";
import { PadTouchpadNote } from "./PadTouchpadNote";
import { MicSetting } from "./MicControl";
import { CaptureSetting } from "./CaptureSetting";
import { ControllerSetup } from "./ControllerSetup";
import { ButtonRemap } from "./ButtonRemap";
import { KeyRemap, type KeyRemapButton } from "./KeyRemap";
import { RpNetworkSettings } from "./NetworkExtras";
import { RpBlockerSetting } from "./RpBlockers";
import { KbmModeSection } from "./KbmModeSection";
import { KbmShortcutsSection } from "./KbmShortcutsSection";
import { useKbmStore } from "../../state/kbm";
import { shortcutLabel } from "../../lib/kbmShortcuts";

/** Remote Play's settings, one tab at a time (in the settings drawer, SettingsDrawer.tsx). */
export type SettingsTab = "picture" | "sound" | "controls" | "session";

/** The keyboard list's buttons in the app's look. */
const appButton: KeyRemapButton = ({ label, onClick, primary, testId }) => (
  <Button size="sm" variant={primary ? "secondary" : "ghost"} onClick={onClick} data-testid={testId}>
    {label}
  </Button>
);

/** Sharpening and upscaling (Settings › Picture, and TV mode's Play settings). */
export function EnhanceSetting() {
  const tr = useTr();
  const pic = useRemotePlayStore((s) => s.prefs.picture);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  // No upscaling of a picture the Android device draws itself (lib/androidVideoTools.ts).
  const byDevice = useRemotePlayStore((s) => !!s.stream?.byDevice);
  return (
    <div className="space-y-1">
      <Select
        label={tr("rp_picture_enhance", undefined, "Sharpening and upscaling")}
        block={false}
        className="w-64"
        value={byDevice ? deviceEnhance(pic) : pic.enhance}
        onChange={(e) => {
          forgetWork();
          setPrefs({ picture: { ...pic, enhance: e.target.value as Enhance, auto: false } });
        }}
        data-testid="rp-picture-enhance"
        options={[
          { value: "off", label: tr("rp_picture_enhance_off", undefined, "Off") },
          { value: "sharpen", label: tr("rp_picture_enhance_sharpen", undefined, "Sharpen (AMD FidelityFX RCAS)") },
          { value: "smart", label: tr("rp_picture_enhance_smart", undefined, "Smart upscale to the screen, up to 4K") },
          { value: "fsr", label: tr("rp_picture_enhance_fsr", undefined, "Upscale to the screen (AMD FSR 1)") },
        ].filter((o) => !byDevice || o.value === "off" || o.value === "sharpen")}
      />
      <p className="text-xs text-[var(--color-muted)]">
        {tr(
          "rp_picture_enhance_hint",
          undefined,
          "Done on the graphics card, on any GPU. Sharpen makes the picture crisper. Upscale also brings it up to your screen's own resolution, up to 4K. Smart does that with a small neural network: sharper lines, more work for the graphics card, and it steps down by itself on a slower device. Off with Sharp pixels.",
        )}
      </p>
    </div>
  );
}

/** The two choices for the picture, above its detailed settings (and in TV mode's Play settings). */
export function LookSetting() {
  const tr = useTr();
  const pic = useRemotePlayStore((s) => s.prefs.picture);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  // "Sharpest" is upscaling, which a picture the Android device draws itself does not get.
  const byDevice = useRemotePlayStore((s) => !!s.stream?.byDevice);
  if (byDevice) return null;
  const now = lookOf(pic);
  const choice = (look: Look, name: string, text: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={now === look}
      onClick={() => {
        forgetWork();
        setPrefs({ picture: withLook(pic, look) });
      }}
      data-testid={`rp-look-${look}`}
      className={`flex flex-col gap-1 rounded-[var(--radius-card)] border p-3 text-start transition-colors ${
        now === look
          ? "border-[var(--color-accent)] bg-[var(--color-surface-3)]"
          : "border-[var(--color-border)] hover:bg-[var(--color-surface-3)]"
      }`}
    >
      <span className="text-sm font-semibold">{name}</span>
      <span className="text-xs text-[var(--color-muted)]">{text}</span>
    </button>
  );
  return (
    <div className="space-y-2">
      <div role="radiogroup" aria-label={tr("rp_picture_tools", undefined, "Picture tools")} className="grid gap-2">
        {choice(
          "sharpest",
          tr("rp_look_sharpest", undefined, "Sharpest (recommended)"),
          tr(
            "rp_look_sharpest_hint",
            undefined,
            "Brings the picture up to your screen's own size, up to 4K, as well as this device can do it without falling behind.",
          ),
        )}
        {choice(
          "plain",
          tr("rp_look_plain", undefined, "As it comes"),
          tr("rp_look_plain_hint", undefined, "The picture as the PS5 sends it. The least work for this device."),
        )}
      </div>
      {now === null && (
        <p className="text-xs text-[var(--color-muted)]" data-testid="rp-look-own">
          {tr("rp_look_own", undefined, "Neither is on: your own settings below are used.")}
        </p>
      )}
    </div>
  );
}

/** Settings › Picture: the two choices, and under them sharpening and upscaling, colour, a 21:9 crop and sharp pixels
 *  (lib/rpPicture.ts). They apply at once; with all of them off the picture is drawn exactly as
 *  the console sends it. */
function PictureToolsSetting({ running }: { running: boolean }) {
  const tr = useTr();
  const pic = useRemotePlayStore((s) => s.prefs.picture);
  const hdr = useRemotePlayStore((s) => s.prefs.codec === "hdr");
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  const compare = useRemotePlayStore((s) => s.compare);
  const setCompare = useRemotePlayStore((s) => s.setCompare);
  const set = (p: Partial<PictureTools>) => setPrefs({ picture: { ...pic, ...p } });
  // What is drawn: a picture the Android device draws itself is never enlarged.
  const enhance = useRemotePlayStore((s) => (s.stream?.byDevice ? deviceEnhance(pic) : pic.enhance));
  const slider = (key: "sharpen" | "brightness" | "contrast" | "saturation", label: string, min: number) => (
    <label className="flex items-center gap-3 text-sm">
      <span className="w-28 shrink-0">{label}</span>
      <input
        type="range"
        min={min}
        max={min === 0 ? 100 : 50}
        value={pic[key]}
        onChange={(e) => set({ [key]: Number(e.target.value) })}
        className="w-40 accent-[var(--color-accent)]"
        aria-label={label}
        data-testid={`rp-picture-${key}`}
      />
      <span className="w-8 text-xs tabular-nums text-[var(--color-muted)]">{pic[key]}</span>
    </label>
  );
  return (
    <fieldset className="space-y-2" data-testid="rp-picture">
      <legend className="mb-1 text-sm font-semibold">{tr("rp_picture_tools", undefined, "Picture tools")}</legend>
      <LookSetting />
      <details data-testid="rp-picture-more">
        <summary className="cursor-pointer text-sm">{tr("rp_picture_more", undefined, "Set it up yourself")}</summary>
        <div className="mt-2 space-y-2">
          <EnhanceSetting />
          {enhance !== "off" && slider("sharpen", tr("rp_picture_sharpen", undefined, "Sharpen"), 0)}
          {slider("brightness", tr("rp_picture_brightness", undefined, "Brightness"), -50)}
          {slider("contrast", tr("rp_picture_contrast", undefined, "Contrast"), -50)}
          {slider("saturation", tr("rp_picture_saturation", undefined, "Colour"), -50)}
          <Toggle
            checked={pic.deband}
            onChange={(v) => set({ deband: v })}
            label={tr("rp_picture_deband", undefined, "Smooth dark backgrounds")}
            hint={tr(
              "rp_picture_deband_hint",
              undefined,
              "Takes the visible steps out of dark, soft areas such as a night sky. Film grain and text stay as they are. Very faint texture can go too.",
            )}
          />
          <Toggle
            checked={pic.crop219}
            onChange={(v) => set({ crop219: v })}
            label={tr("rp_picture_crop", undefined, "Crop to 21:9")}
            hint={tr(
              "rp_picture_crop_hint",
              undefined,
              "Cuts the top and bottom off the picture to make it 21:9. Only for a game made for ultrawide screens, which has black bars there: any other game loses part of its picture.",
            )}
          />
          <Toggle
            checked={pic.pixelated}
            onChange={(v) => set({ pixelated: v })}
            label={tr("rp_picture_pixelated", undefined, "Sharp pixels")}
            hint={tr("rp_picture_pixelated_hint", undefined, "Scales with hard edges instead of smoothing: for retro games.")}
          />
        </div>
      </details>
      {running && !hdr && (
        <Toggle
          checked={compare !== null}
          onChange={(v) => setCompare(v ? 0.5 : null)}
          label={tr("rp_compare", undefined, "Compare")}
          hint={tr(
            "rp_compare_hint",
            undefined,
            "Draws a line on the picture you can move: left of it as the PS5 sent it, right of it with these tools.",
          )}
        />
      )}
      {hdr && (
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "rp_picture_hdr_note",
            undefined,
            "In HDR only Crop to 21:9 and Sharp pixels apply: the other tools work on SDR pictures.",
          )}
        </p>
      )}
      <button
        type="button"
        onClick={() => setPrefs({ picture: DEFAULT_PICTURE })}
        className="text-xs text-[var(--color-muted)] underline-offset-2 hover:underline"
        data-testid="rp-picture-reset"
      >
        {tr("rp_picture_reset", undefined, "Reset the picture")}
      </button>
    </fieldset>
  );
}

/** What the app asks of this device's OS while a stream plays (only the app can ask). */
function GameModeNote() {
  const tr = useTr();
  const kind = gameModeKind();
  if (!kind) return null;
  const text = {
    mac: tr(
      "rp_game_mode_mac",
      undefined,
      "While you play, the computer and screen stay awake. Full screen also turns on Game Mode (macOS 14 and later).",
    ),
    ios: tr(
      "rp_game_mode_ios",
      undefined,
      "Game Mode turns on while the app fills the screen (iOS and iPadOS 18 and later).",
    ),
    windows: tr(
      "rp_game_mode_windows",
      undefined,
      "While you play, the computer and screen stay awake. Windows does not let an app turn on Game Mode; see the FAQ.",
    ),
    linux: tr(
      "rp_game_mode_linux",
      undefined,
      "While you play, the computer and screen stay awake, and GameMode (gamemoded) turns on if it is installed.",
    ),
    android: tr(
      "rp_game_mode_android",
      undefined,
      "While you play, the screen stays on, the device keeps a steady speed where it can, and a TV on HDMI is asked for its game mode.",
    ),
  }[kind];
  return (
    <p className="text-xs text-[var(--color-muted)]" data-testid="rp-game-mode">
      {text}
    </p>
  );
}

/** Whether HDR can be offered here (lib/rpHdr.ts), once checked; null until then. */
function useHdrSupport(): HdrSupport | null {
  const [v, setV] = useState<HdrSupport | null>(null);
  useEffect(() => {
    let live = true;
    void hdrSupport().then((r) => live && setV(r));
    return () => {
      live = false;
    };
  }, []);
  return v;
}

/** What HDR does here, or why it is not offered (said only to someone who chose it, or who
 *  has an HDR screen and so might look for it). */
function HdrNote({ support, chosen }: { support: HdrSupport | null; chosen: boolean }) {
  const tr = useTr();
  if (!support) return null;
  let text: string | null = null;
  if (support.ok) {
    if (chosen)
      text = tr(
        "rp_codec_hdr_hint",
        undefined,
        "The PS5 sends HDR; it shows in HDR on this screen. Experimental: if the picture looks dull or too bright, go back to Auto.",
      );
  } else if (chosen || hdrScreen()) {
    text =
      support.why === "decoder"
        ? tr("rp_codec_hdr_no_decoder", undefined, "HDR is not offered: this device cannot decode the PS5's HDR video (HEVC Main10).")
        : support.why === "screen"
          ? tr("rp_codec_hdr_no_screen", undefined, "HDR is not offered: this screen is not an HDR screen, or HDR is off in the system's settings.")
          : tr("rp_codec_hdr_no_display", undefined, "HDR is not offered: this browser cannot draw HDR (it needs WebGPU with HDR, as in Chrome or Edge).");
  }
  return text ? <p className="text-xs text-[var(--color-muted)]" data-testid="rp-hdr-note">{text}</p> : null;
}

/** A group of settings in a tab, under its own small heading. */
function Section({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      {title && <h3 className="text-sm font-semibold">{title}</h3>}
      {children}
    </section>
  );
}

/** "~14.6 Mbps" or "~31 Mbps": what the PS5 sends, as rough as it is. */
function mbpsLabel(mbps: number): string {
  return mbps >= 10 ? String(Math.round(mbps)) : mbps.toFixed(1);
}

/** Under Bitrate: what a high one needs, and while streaming what the PS5 actually sends (its
 *  encoder's aim from its stream report), so a choice it does not honour shows. */
function BitrateNote({ chosenKbps }: { chosenKbps: number }) {
  const tr = useTr();
  const ps5Mbps = useRemotePlayStore((s) => (s.stream ? (s.stats?.ps5Mbps ?? null) : null));
  const now = useRemotePlayStore((s) => s.stats?.mbps ?? 0);
  return (
    <>
      {chosenKbps > AUTO_MAX_KBPS && (
        <Hint>
          {tr(
            "rp_bitrate_high_hint",
            undefined,
            "More data makes fast games clearer. Best with a network cable. Go back to Auto if it stutters.",
          )}
        </Hint>
      )}
      {ps5Mbps != null && ps5Mbps > 0 && (
        <p className="text-xs text-[var(--color-muted)]" data-testid="rp-bitrate-now">
          {tr("rp_bitrate_now", { mbps: mbpsLabel(ps5Mbps), now: mbpsLabel(now) }, "The PS5 aims for up to {mbps} Mbps. {now} Mbps arrive right now.")}
        </p>
      )}
    </>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-[var(--color-muted)]">{children}</p>;
}

/** One tab of Remote Play's settings. While a stream runs, what only applies on the next start
 *  says so; everything else applies at once. */
/** Linux with no udev rule for the DualSense: said, not a pad that silently lacks half of itself. */
function DualSenseBlockedNote() {
  const tr = useTr();
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    let live = true;
    void dualSenseBlocked().then((b) => live && setBlocked(b));
    return () => {
      live = false;
    };
  }, []);
  if (!blocked) return null;
  return (
    <p className="text-xs text-[var(--color-warn)]" data-testid="rp-dualsense-blocked">
      {tr(
        "rp_dualsense_blocked",
        undefined,
        "This computer doesn't let the app open your DualSense, so its touchpad, motion and adaptive triggers are off. The FAQ has the one line to add (a udev rule).",
      )}
    </p>
  );
}

/** The Android app and a DualSense on a USB cable (lib/padUsb.ts): off until turned on, and turning
 *  it on asks Android at once, so the question does not come in the middle of a start. The Portal's
 *  own controller has a switch of its own, only on a Portal. */
function UsbPadSettings() {
  const tr = useTr();
  const prefs = useRemotePlayStore((s) => s.prefs);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  const [answer, setAnswer] = useState<UsbPadAnswer | null>(null);
  const [portal, setPortal] = useState(isPlayStationPortal());
  const [fine, setFine] = useState(false);
  useEffect(() => {
    let live = true;
    void portalPadHere().then((here) => live && here && setPortal(true));
    void fineVibrationHere().then((here) => live && setFine(here));
    return () => {
      live = false;
    };
  }, []);
  if (!usbPadAvailable()) return null;
  const change = (p: Partial<RpPrefs>, asked: UsbPadChoice) => {
    setPrefs(p);
    setAnswer(null);
    if (usbPadWanted(asked)) void askUsbPad(asked).then(setAnswer);
  };
  const said =
    answer === "not_found"
      ? tr("rp_usb_pad_none", undefined, "No controller found on USB. Use a cable that carries data, not only power.")
      : answer === "refused"
        ? tr("rp_usb_pad_refused", undefined, "Android did not let the app use the controller, so it plays without trigger effects.")
        : answer === "failed"
          ? tr("rp_usb_pad_failed", undefined, "The controller could not be used over USB, so it plays without trigger effects.")
          : null;
  return (
    <>
      <Toggle
        checked={prefs.padUsb}
        onChange={(v) => change({ padUsb: v }, { dualsense: v, portal: false })}
        label={tr("rp_usb_pad", undefined, "DualSense on a USB cable (experimental)")}
        hint={tr(
          "rp_usb_pad_hint",
          undefined,
          "Adaptive triggers, light bar, touchpad and motion from a DualSense plugged into this device. Android asks you first. Applies from the next start. If the app closes by itself and the controller stops working, open the app again or unplug the controller and plug it back in.",
        )}
      />
      {portal && (
        <Toggle
          checked={prefs.padUsbPortal}
          onChange={(v) => change({ padUsbPortal: v }, { dualsense: false, portal: v })}
          label={tr("rp_usb_portal", undefined, "The Portal's own controls (experimental)")}
          hint={tr(
            "rp_usb_portal_hint",
            undefined,
            "The same for the controls built into the PlayStation Portal. Nobody has tried it yet. If they stop answering, restart the Portal.",
          )}
        />
      )}
      {fine && (prefs.padUsb || prefs.padUsbPortal) && (
        <Toggle
          checked={prefs.padUsbFine}
          onChange={(v) => setPrefs({ padUsbFine: v })}
          label={tr("rp_usb_fine", undefined, "Fine vibration (new)")}
          hint={tr(
            "rp_usb_fine_hint",
            undefined,
            "The game's detailed vibration on the Portal's own controls, instead of plain vibration. We haven't tried it ourselves. Turn it on before you start. If you feel nothing or hear a buzz, turn it off.",
          )}
        />
      )}
      {said && (
        <p className="text-xs text-[var(--color-warn)]" data-testid="rp-usb-pad-note">
          {said}
        </p>
      )}
    </>
  );
}

/** Picture size and frame rate, side by side (Settings › Picture, TV mode's Play settings). */
export function ResFpsSetting({ running }: { running: boolean }) {
  const tr = useTr();
  const res = useRemotePlayStore((s) => s.prefs.res);
  const fps = useRemotePlayStore((s) => s.prefs.fps);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  const later = running ? tr("rp_set_applies_next", undefined, "Applies when you start again") : undefined;
  return (
    <div className="grid grid-cols-2 gap-3">
      <Select
        label={tr("rp_quality", undefined, "Picture")}
        value={res}
        hint={later}
        onChange={(e) => setPrefs({ res: e.target.value as RpPrefs["res"] })}
        data-testid="rp-res"
        options={[
          { value: "1920x1080", label: "1080p" },
          { value: "1280x720", label: "720p" },
        ]}
      />
      <Select
        label={tr("rp_fps", undefined, "Frame rate")}
        value={String(fps)}
        hint={later}
        onChange={(e) => setPrefs({ fps: Number(e.target.value) as RpPrefs["fps"] })}
        data-testid="rp-fps"
        options={[
          { value: "60", label: tr("rp_fps_60", undefined, "60 fps (smooth)") },
          { value: "30", label: tr("rp_fps_30", undefined, "30 fps (light network)") },
        ]}
      />
    </div>
  );
}

/** The video bitrate asked of the console, and what it sends while streaming. */
export function BitrateSetting() {
  const tr = useTr();
  const bitrateKbps = useRemotePlayStore((s) => s.prefs.bitrateKbps);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  return (
    <>
      <Select
        label={tr("rp_bitrate", undefined, "Bitrate")}
        value={String(bitrateKbps)}
        hint={tr(
          "rp_bitrate_hint",
          undefined,
          "Lower uses less network. Going live sends this on as it is: Twitch takes up to 6 Mbps, Kick 8. Applies the next time you start.",
        )}
        onChange={(e) => setPrefs({ bitrateKbps: Number(e.target.value) })}
        data-testid="rp-bitrate"
        options={RP_BITRATES.map((b) => ({
          value: String(b),
          label: b
            ? `${b / 1000} Mbps`
            : tr("rp_bitrate_auto", undefined, "Auto (15 Mbps at 1080p)"),
        }))}
      />
      <BitrateNote chosenKbps={bitrateKbps} />
    </>
  );
}

/** The sound buffer and the volume (Settings › Sound, TV mode's Play settings). */
export function SoundSetting() {
  const tr = useTr();
  const audioBufferMs = useRemotePlayStore((s) => s.prefs.audioBufferMs);
  const volume = useRemotePlayStore((s) => s.prefs.volume);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  return (
    <>
      <Select
        label={tr("rp_audio_buffer", undefined, "Sound buffer")}
        value={String(audioBufferMs)}
        onChange={(e) => setPrefs({ audioBufferMs: Number(e.target.value) })}
        data-testid="rp-audio-buffer"
        options={[
          { value: "40", label: tr("rp_audio_low", undefined, "Lowest delay (40 ms)") },
          { value: "60", label: tr("rp_audio_normal", undefined, "Balanced (60 ms)") },
          { value: "120", label: tr("rp_audio_stable", undefined, "Steady on Wi-Fi (120 ms)") },
        ]}
      />
      <Hint>
        {tr(
          "rp_audio_hint",
          undefined,
          "Crackles or gaps on a busy network: choose Steady. On a wired network Lowest delay is best.",
        )}
      </Hint>
      <label className="flex flex-col gap-1 text-xs font-medium">
        {tr("rp_volume", undefined, "Volume")}
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round(volume * 100)}
          onChange={(e) => setPrefs({ volume: Number(e.target.value) / 100, muted: false })}
          className="accent-[var(--color-accent)]"
          data-testid="rp-volume"
        />
      </label>
    </>
  );
}

/** Controller vibration, and why it can't be when the controller has no way to. */
export function RumbleSetting() {
  const tr = useTr();
  const rumble = useRemotePlayStore((s) => s.prefs.rumble);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  return (
    <Toggle
      checked={rumble}
      onChange={(v) => setPrefs({ rumble: v })}
      label={tr("rp_rumble", undefined, "Controller vibration")}
      hint={
        padsCannotVibrate()
          ? tr("rp_rumble_none", undefined, "This controller can't vibrate here: this app reads it without the browser, which has no way to reach its motors.")
          : undefined
      }
    />
  );
}

export function SettingsBody({ tab, running }: { tab: SettingsTab; running: boolean }) {
  const tr = useTr();
  const prefs = useRemotePlayStore((s) => s.prefs);
  const hdr = useHdrSupport();
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  const keymap = useRemotePlayStore((s) => s.keymap);
  const setKeymap = useRemotePlayStore((s) => s.setKeymap);
  const num = (v: string) => Number(v);
  const releaseKey = useKbmStore((s) => shortcutLabel(s.shortcuts.release));
  const later = running ? tr("rp_set_applies_next", undefined, "Applies when you start again") : undefined;

  if (tab === "picture") {
    return (
      <div className="space-y-6">
        <PictureToolsSetting running={running} />
        <CaptureSetting running={running} />
        <Section>
          <ResFpsSetting running={running} />
          <Select
            label={tr("rp_fit", undefined, "Picture size")}
            value={prefs.fit}
            onChange={(e) => setPrefs({ fit: e.target.value as RpPrefs["fit"] })}
            data-testid="rp-fit"
            options={[
              { value: "fit", label: tr("rp_fit_fit", undefined, "Fit (whole picture)") },
              { value: "fill", label: tr("rp_fit_fill", undefined, "Fill (crop the edges)") },
              { value: "stretch", label: tr("rp_fit_stretch", undefined, "Stretch") },
            ]}
          />
          <Select
            label={tr("rp_decoding", undefined, "Video decoding")}
            value={prefs.decoding}
            hint={later}
            onChange={(e) => setPrefs({ decoding: e.target.value as RpPrefs["decoding"] })}
            data-testid="rp-decoding"
            options={[
              { value: "auto", label: tr("rp_decoding_auto", undefined, "Graphics card (auto)") },
              { value: "software", label: tr("rp_decoding_software", undefined, "Software") },
              // Straight to MSE, WebCodecs never tried (#720). Only where there is one (or already
              // chosen, to show what is set).
              ...(mseAvailable() || prefs.decoding === "mse"
                ? [{ value: "mse", label: tr("rp_decoding_mse", undefined, "System media player") }]
                : []),
            ]}
          />
          <Select
            label={tr("rp_codec", undefined, "Video format")}
            value={prefs.codec}
            hint={later}
            onChange={(e) => setPrefs({ codec: e.target.value as RpPrefs["codec"] })}
            data-testid="rp-codec"
            options={[
              { value: "auto", label: tr("rp_codec_auto", undefined, "Auto (HEVC where it works)") },
              { value: "h264", label: "H.264" },
              // Only where it can be shown in HDR (or already chosen, to show what is set).
              ...(hdr?.ok || prefs.codec === "hdr"
                ? [{ value: "hdr", label: tr("rp_codec_hdr", undefined, "HDR (HEVC, experimental)") }]
                : []),
            ]}
          />
          <HdrNote support={hdr} chosen={prefs.codec === "hdr"} />
          <BitrateSetting />
          <Hint>
            {tr(
              "rp_decoding_hint",
              undefined,
              "If the picture shows cut off or wrong on this device, try Software or H.264. They apply the next time you start.",
            )}
          </Hint>
          <Toggle
            checked={prefs.showStats}
            onChange={(v) => setPrefs({ showStats: v })}
            label={tr("rp_show_stats", undefined, "Show stats on the picture")}
            hint={tr("rp_show_stats_hint", undefined, "Frame rate, bitrate, decode time, loss and sound delay.")}
          />
          <RpNetworkSettings />
          <RpBlockerSetting />
        </Section>
      </div>
    );
  }

  if (tab === "sound") {
    return (
      <div className="space-y-6">
        <Section>
          <SoundSetting />
        </Section>
        <Section>
          <MicSetting />
        </Section>
      </div>
    );
  }

  if (tab === "session") {
    return (
      <div className="space-y-6">
        <Section>
          <Select
            label={tr("rp_keep_alive", undefined, "Keep playing after you leave this screen or the app")}
            value={String(prefs.keepAliveS)}
            hint={later}
            onChange={(e) => setPrefs({ keepAliveS: num(e.target.value) })}
            data-testid="rp-keep-alive"
            options={[
              { value: "30", label: tr("rp_keep_30s", undefined, "30 seconds") },
              { value: "60", label: tr("rp_keep_1m", undefined, "1 minute") },
              { value: "300", label: tr("rp_keep_5m", undefined, "5 minutes") },
              { value: "600", label: tr("rp_keep_10m", undefined, "10 minutes") },
            ]}
          />
          <Hint>
            {tr(
              "rp_keep_hint",
              undefined,
              "Other screens keep the stream running; this is how long it waits when no window shows it (closed or reloaded) before it ends.",
            )}
          </Hint>
          <GameModeNote />
        </Section>
        <Section>
          <Toggle
            checked={prefs.pictureHere !== false}
            onChange={(v) => setPrefs({ pictureHere: v })}
            label={tr("rp_picture_here", undefined, "Picture on this device")}
            hint={tr(
              "rp_picture_here_hint",
              undefined,
              "Off, new streams start with no picture, sound or controller here, which saves this device's CPU and battery. Friends in your Play Room and Go live still get the stream, and you can turn it on from the stream at any time.",
            )}
          />
        </Section>
        <Section>
          <Toggle
            checked={prefs.miniPlayer !== false}
            onChange={(v) => setPrefs({ miniPlayer: v })}
            label={tr("rp_mini_setting", undefined, "Mini player on other screens")}
            hint={tr(
              "rp_mini_setting_hint",
              undefined,
              "While you use other screens of the app, the picture stays in a small window you can drag to any corner. Tap it to come back here.",
            )}
          />
          {androidPipAvailable() && (
            <Toggle
              checked={prefs.systemPip !== false}
              onChange={(v) => setPrefs({ systemPip: v })}
              label={tr("rp_system_pip_setting", undefined, "Keep the picture floating when you leave the app")}
              hint={tr(
                "rp_system_pip_setting_hint",
                undefined,
                "Going to the home screen while you play keeps the picture in a small window over other apps. Tap it to come back.",
              )}
            />
          )}
        </Section>
        <Section>
          <Select
            label={tr("rp_replay_setting", undefined, "Instant replay")}
            value={String(prefs.replayS)}
            onChange={(e) => setPrefs({ replayS: Number(e.target.value) })}
            data-testid="rp-replay-setting"
            options={[
              { value: "0", label: tr("rp_replay_off", undefined, "Off") },
              ...[15, 30, 60].map((n) => ({
                value: String(n),
                label: tr("rp_replay_last", { n }, `Keep the last ${n} seconds`),
              })),
            ]}
          />
          <Hint>
            {tr(
              "rp_replay_hint",
              undefined,
              "While you play, the last seconds are kept on this computer; Save replay (on the bar) saves them as a video. Nothing is saved until you press it.",
            )}
          </Hint>
          {isMobile() && (
            <Toggle
              checked={prefs.toPhotos}
              onChange={(v) => setPrefs({ toPhotos: v })}
              label={tr("rp_to_photos", undefined, "Save screenshots and clips to Photos")}
              hint={
                appSavesToPhotos()
                  ? tr(
                      "rp_to_photos_hint_app",
                      undefined,
                      "Straight into Photos (on Android, the gallery's PS5Upload album). Off, they go to Downloads.",
                    )
                  : tr(
                      "rp_to_photos_hint_web",
                      undefined,
                      "After each one, tap Save to Photos and choose Save Image or Save Video. Off, they download.",
                    )
              }
            />
          )}
        </Section>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <KbmModeSection running={running} />
      <KbmShortcutsSection />
      <Section>
        <Toggle
          checked={prefs.capturePointer}
          onChange={(v) => setPrefs({ capturePointer: v })}
          label={tr("rp_capture_pointer", undefined, "Clicking the picture hides the pointer")}
          hint={tr("rp_capture_pointer_hint2", { key: releaseKey }, `${releaseKey} shows it again.`)}
        />
        <RumbleSetting />
        {dualSenseCapable() && (
          <Toggle
            checked={prefs.dualSense}
            onChange={(v) => setPrefs({ dualSense: v })}
            label={tr("rp_dualsense", undefined, "DualSense effects")}
            hint={tr(
              "rp_dualsense_hint",
              undefined,
              "With a DualSense connected to this computer: adaptive triggers, and haptics when it is plugged in with USB. Applies from the next start.",
            )}
          />
        )}
        {dualSenseCapable() && <DualSenseBlockedNote />}
        <UsbPadSettings />
        {backgroundPadsAvailable() && (
          <Toggle
            checked={prefs.padInBackground}
            onChange={(v) => setPrefs({ padInBackground: v })}
            label={tr("rp_pad_background", undefined, "Controller keeps playing when PS5Upload is not in front")}
            hint={[
              tr(
                "rp_pad_background_hint",
                undefined,
                "For the stream on a second screen while you use other apps. The keyboard and mouse still need PS5Upload in front.",
              ),
              isWindows() ? tr("rp_pad_background_win", undefined, "On Windows this works with a DualSense, a DUALSHOCK 4 or an Xbox controller.") : "",
            ]
              .filter(Boolean)
              .join(" ")}
          />
        )}
        {motionAvailable() && typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches && (
          <Toggle
            checked={prefs.motion}
            onChange={(v) => {
              if (!v) setPrefs({ motion: false });
              else void askMotion().then((ok) => ok && setPrefs({ motion: true }));
            }}
            label={tr("rp_motion", undefined, "Motion controls (experimental)")}
            hint={tr(
              "rp_motion_hint",
              undefined,
              "Tilting and turning the phone moves the controller's motion sensors, for games with gyro aiming.",
            )}
          />
        )}
        <Select
          label={tr("rp_touch_controls", undefined, "On-screen controller")}
          value={prefs.touchControls}
          onChange={(e) => setPrefs({ touchControls: e.target.value as RpPrefs["touchControls"] })}
          options={[
            { value: "auto", label: tr("rp_touch_auto", undefined, "On touch screens") },
            { value: "on", label: tr("rp_touch_on", undefined, "Always") },
            { value: "off", label: tr("rp_touch_off", undefined, "Never") },
          ]}
        />
        {typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches && (
          <Select
            label={tr("rp_screen_touchpad", undefined, "Screen as the touchpad")}
            value={prefs.screenTouchpad}
            onChange={(e) => setPrefs({ screenTouchpad: e.target.value as RpPrefs["screenTouchpad"] })}
            options={[
              { value: "off", label: tr("rp_screen_touchpad_off", undefined, "Off") },
              { value: "whole", label: tr("rp_screen_touchpad_whole", undefined, "Whole screen") },
              { value: "halves", label: tr("rp_screen_touchpad_halves", undefined, "Each half") },
            ]}
            hint={tr(
              "rp_screen_touchpad_hint",
              undefined,
              "For a controller attached to the phone: in full screen, with the on-screen controller hidden, touching the screen is the controller's touchpad and a tap presses it. Each half: either side of the screen is the whole touchpad.",
            )}
            data-testid="rp-screen-touchpad-mode"
          />
        )}
        {prefs.touchControls !== "off" && (
          <label className="flex flex-col gap-1 text-xs font-medium">
            {tr("rp_tp_speed", undefined, "Touchpad speed")}
            <input
              type="range"
              min={0.5}
              max={4}
              step={0.25}
              value={prefs.touchpadSpeed}
              onChange={(e) => setPrefs({ touchpadSpeed: num(e.target.value) })}
              className="h-9 accent-[var(--color-accent)]"
              data-testid="rp-touchpad-speed"
            />
          </label>
        )}
        {prefs.touchControls !== "off" && (
          <Toggle
            checked={prefs.touchpadReverseScroll}
            onChange={(v) => setPrefs({ touchpadReverseScroll: v })}
            label={tr("rp_tp_reverse_scroll", undefined, "Reverse touchpad scrolling")}
          />
        )}
        {prefs.touchControls !== "off" && (
          <div className="grid grid-cols-2 items-end gap-3">
            <Select
              label={tr("rp_touch_size", undefined, "Controller size")}
              value={prefs.touchSize}
              onChange={(e) => setPrefs({ touchSize: e.target.value as RpPrefs["touchSize"] })}
              options={[
                { value: "s", label: tr("rp_touch_size_s", undefined, "Small") },
                { value: "m", label: tr("rp_touch_size_m", undefined, "Medium") },
                { value: "l", label: tr("rp_touch_size_l", undefined, "Large") },
              ]}
            />
            <label className="flex flex-col gap-1 text-xs font-medium">
              {tr("rp_touch_opacity", undefined, "Controller opacity")}
              <input
                type="range"
                min={25}
                max={100}
                step={5}
                value={Math.round(prefs.touchOpacity * 100)}
                onChange={(e) => setPrefs({ touchOpacity: num(e.target.value) / 100 })}
                className="h-9 accent-[var(--color-accent)]"
                data-testid="rp-touch-opacity"
              />
            </label>
          </div>
        )}
        {prefs.touchControls !== "off" && (
          <Toggle
            checked={prefs.touchModeSwitchFull}
            onChange={(v) => setPrefs({ touchModeSwitchFull: v })}
            label={tr(
              "rp_touch_mode_switch_full",
              undefined,
              "Show the Controller/Touchpad switch in full screen",
            )}
            hint={tr(
              "rp_touch_mode_switch_full_hint",
              undefined,
              "It hides with the stream's controls; tap the picture to bring it back.",
            )}
          />
        )}
        <Hint>
          {tr(
            "rp_controls_hint",
            undefined,
            "A controller works too: plug it in or pair it with this device. Shift + drag on the picture is a finger on the touchpad.",
          )}
        </Hint>
      </Section>

      <Section title={tr("rp_pads_title", undefined, "Controllers")}>
        <ControllerSetup />
        <PadTouchpadNote />
        <Hint>
          {tr(
            "rp_ps_help",
            undefined,
            "PS button: tap it for the control center, hold it for the home screen. If your controller's own home button does nothing, use the PS button on the stream's bar or the H key.",
          )}
        </Hint>
      </Section>

      <Section title={tr("rp_buttons_title", undefined, "Controller buttons")}>
        <ButtonRemap />
      </Section>

      <Section title={tr("rp_keys_title", undefined, "Keyboard controls")}>
        <KeyRemap keymap={keymap} onChange={setKeymap} button={appButton} />
      </Section>
    </div>
  );
}
