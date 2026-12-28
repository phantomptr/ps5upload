// This phone or tablet as the PS5's mouse and keyboard with no stream (/play/keyboard, #1192): the
// whole screen is the touchpad and ⌨ types, for a PS5 seen on its TV. The engine in this app
// sends it on (vinput_api.rs `/api/ps5/vinput/ws`, which answers to its own device alone).

import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { Settings2, X } from "lucide-react";

import { Button } from "../../components";
import { onAway } from "../../lib/away";
import { kbmBlockReason, type KbmStatus } from "../../lib/kbmInput";
import { KeyboardMouseLink } from "../../lib/keyboardMouseLink";
import { useScreenBack } from "../../lib/systemBack";
import { engineIsOnThisDevice, getEngineUrl } from "../../state/engine";
import { fetchKbmCaps, type KbmConsoleCaps } from "../../state/kbm";
import { useConnectionStore } from "../../state/connection";
import { useRemotePlayStore } from "../../state/remotePlay";
import { findLayout, useKeyLayouts } from "../../state/keyLayouts";
import { useTr, type Translator } from "../../state/lang";
import type { KeyLayout } from "../../lib/keyLayouts";
import { canDocFullscreen, holdPageStill, inAndroidApp, lockLandscape, setWindowFullscreen, unlockOrientation } from "./immersive";
import { KeyLayer, KeyLayoutEditor } from "./KeyLayer";
import { KeyLayoutPanel } from "./KeyLayoutPanel";
import { KeyLayoutSwitch } from "./KeyLayoutSwitch";
import { PhoneKeyboardButton, TouchpadSurface, useHardwareKeys } from "./TouchpadOverlay";
import { kbmBlockText } from "./useNativeKbm";
import { keyboardMouseStage, type KeyboardMouseStage } from "./keyboardMouseStage";

/** How often the PS5 is asked again while its keyboard & mouse can't be used yet. */
const CAPS_POLL_MS = 3000;

function stageText(tr: Translator, stage: KeyboardMouseStage): string | null {
  switch (stage) {
    case "ready":
      return null;
    case "no_ps5":
      return tr("payloads_no_host", undefined, "No PS5 host set. Connect on the Connection screen first.");
    case "app_only":
      return tr("kbm_alone_app_only", undefined, "This works in the PS5Upload app. In a browser, start Play and choose Touchpad & keyboard there.");
    case "connecting":
      return tr("pad_connecting", undefined, "Connecting…");
    case "starting":
      return tr("rp_kbm_starting", undefined, "Starting keyboard & mouse on the PS5…");
    case "streaming":
      return tr("kbm_alone_streaming", undefined, "Play is showing this PS5. Choose Touchpad & keyboard there.");
    case "taken":
      return tr("kbm_alone_taken", undefined, "Another device is using this PS5's mouse and keyboard.");
    case "no_user":
      return tr("kbm_alone_no_user", undefined, "Nobody is signed in on the PS5. Sign in there first.");
    default:
      return kbmBlockText(tr, stage.blocked);
  }
}

export default function KeyboardMouse() {
  const tr = useTr();
  const navigate = useNavigate();
  const host = useConnectionStore((s) => s.host)?.trim() ?? "";
  const speed = useRemotePlayStore((s) => s.prefs.touchpadSpeed);
  const reverseScroll = useRemotePlayStore((s) => s.prefs.touchpadReverseScroll);
  const keyboardOpen = useRemotePlayStore((s) => s.prefs.touchpadKeyboard);
  const setPrefs = useRemotePlayStore((s) => s.setPrefs);
  const [settings, setSettings] = useState(false);
  const keysOn = useKeyLayouts((s) => findLayout(s.mine, s.chosen) !== null);
  const saveKeys = useKeyLayouts((s) => s.save);
  const [editing, setEditing] = useState<KeyLayout | null>(null);
  // Sideways even when the phone's own rotation is off; given back on leaving.
  const [sideways, setSideways] = useState(false);
  useEffect(() => {
    if (!sideways) return;
    void setWindowFullscreen(true).then(lockLandscape);
    return () => {
      unlockOrientation();
      void setWindowFullscreen(false);
    };
  }, [sideways]);
  const here = engineIsOnThisDevice();
  const [read, setCaps] = useState<KbmConsoleCaps | null>(null);
  const [status, setStatus] = useState<KbmStatus | null>(null);
  // Another device took the PS5's mouse: asking again at once would take it back and forth.
  const [taken, setTaken] = useState(false);
  const link = useMemo(
    () =>
      host && here
        ? new KeyboardMouseLink(`${getEngineUrl().replace(/^http/, "ws")}/api/ps5/vinput/ws?host=${encodeURIComponent(host)}`)
        : null,
    [host, here],
  );
  const sender = link?.sender ?? null;

  useEffect(() => {
    holdPageStill(true);
    return () => holdPageStill(false);
  }, []);
  const leave = () => navigate("/play", { replace: true });
  // Back leaves the editor first, as its Cancel does.
  useScreenBack(true, () => (editing ? setEditing(null) : leave()));

  // What another console said does not count.
  const caps = read?.host === host ? read : null;
  const usable = caps?.mouse === true;
  useEffect(() => {
    if (!host || !here || usable) return;
    let live = true;
    const ask = () => void fetchKbmCaps(host).then((c) => live && setCaps(c));
    ask();
    const id = window.setInterval(ask, CAPS_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, [host, here, usable]);

  // The socket, for as long as the page is open.
  useEffect(
    () =>
      link?.start((next) => {
        setStatus(next);
        // Another page or app on this device, or another device.
        if (next?.reason === "taken" || next?.err === "vinput_taken") setTaken(true);
      }),
    [link],
  );

  // The devices are wanted while the page is on screen.
  const keyboard = caps?.keyboard === true;
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const on = () => {
      setVisible(document.visibilityState !== "hidden");
    };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  useEffect(() => (sender ? onAway(() => sender.releaseAll()) : undefined), [sender]);
  const want = usable && visible && !taken;
  useEffect(() => {
    sender?.setWant({ mouse: want, keyboard: want && keyboard });
  }, [sender, want, keyboard]);

  const input = useMemo(
    () =>
      sender && {
        move: (dx: number, dy: number) => sender.move(dx, dy),
        button: (b: number, d: boolean) => sender.button(b, d),
        scroll: (dy: number, dx: number) => sender.scroll(dy, dx, 0),
        key: (code: string, d: boolean) => sender.key(code, d),
        shiftHeld: () => sender.shiftHeld(),
      },
    [sender],
  );

  const stage = keyboardMouseStage({ host, here, caps, status, taken, blocked: kbmBlockReason(caps) });
  const text = stageText(tr, stage);
  const ready = stage === "ready";
  useHardwareKeys(ready && keyboard ? input : null);
  return (
    <div className="fixed inset-0 z-[200] select-none bg-black text-white [-webkit-touch-callout:none]" data-testid="keyboard-mouse">
      <TouchpadSurface sink={ready ? input : null} speed={speed} reverseScroll={reverseScroll} className="absolute inset-0" testId="keyboard-mouse-pad">
        <div className="pointer-events-none absolute inset-x-6 top-1/2 mx-auto max-w-md -translate-y-1/2 space-y-3 text-center text-sm leading-6 text-white/70">
          {text ? (
            <p role="status" data-testid="keyboard-mouse-status">
              {text}
            </p>
          ) : keysOn ? null : (
            <>
              <p>
                {tr(
                  "rp_tp_tips",
                  undefined,
                  "Drag to move. Tap to click. Two fingers: tap to right-click, drag to scroll. Tap, then touch and drag to select.",
                )}
              </p>
              <p className="text-xs text-white/50">
                {tr(
                  "rp_kbm_menus_no_mouse",
                  undefined,
                  "The PS5's menus don't use a mouse, so moving or clicking it there does nothing. The mouse works in games that support a mouse. Use the keyboard for the menus: the arrow keys, Enter and Esc.",
                )}
              </p>
            </>
          )}
          {(stage === "no_ps5" || typeof stage === "object") && (
            <div className="pointer-events-auto" onPointerDown={(e) => e.stopPropagation()}>
              <Button variant="primary" size="md" onClick={() => navigate("/connection")}>
                {tr("upload_go_to_connection", undefined, "Go to Connection")}
              </Button>
            </div>
          )}
          {stage === "taken" && (
            <div className="pointer-events-auto" onPointerDown={(e) => e.stopPropagation()}>
              <Button variant="primary" size="md" onClick={() => setTaken(false)}>
                {tr("kbm_alone_take", undefined, "Use it here")}
              </Button>
            </div>
          )}
        </div>
        <KeyLayer sink={ready && keyboard ? input : null} />
        <div
          className="absolute"
          style={{ right: "max(12px, env(safe-area-inset-right))", bottom: "max(12px, env(safe-area-inset-bottom))" }}
        >
          <PhoneKeyboardButton
            sink={ready && keyboard ? input : null}
            remembered={keyboardOpen}
            onRemember={(v) => setPrefs({ touchpadKeyboard: v })}
          />
        </div>
      </TouchpadSurface>
      <button
        type="button"
        onClick={leave}
        aria-label={tr("close", undefined, "Close")}
        className="absolute flex h-11 w-11 items-center justify-center rounded-full border border-white/25 bg-black/45"
        style={{ left: "max(12px, env(safe-area-inset-left))", bottom: "max(12px, env(safe-area-inset-bottom))" }}
        data-testid="keyboard-mouse-close"
      >
        <X size={18} aria-hidden />
      </button>
      <button
        type="button"
        onClick={() => setSettings((v) => !v)}
        aria-label={tr("settings", undefined, "Settings")}
        aria-expanded={settings}
        className="absolute flex h-11 w-11 items-center justify-center rounded-full border border-white/25 bg-black/45"
        style={{ left: "calc(max(12px, env(safe-area-inset-left)) + 3.5rem)", bottom: "max(12px, env(safe-area-inset-bottom))" }}
        data-testid="keyboard-mouse-settings"
      >
        <Settings2 size={18} aria-hidden />
      </button>
      <KeyLayoutSwitch on={ready && keyboard && !settings} side="left" past="7rem" />
      {settings && (
        <div
          className="absolute z-10 max-h-[calc(100%-6rem)] w-72 max-w-[calc(100%-1.5rem)] space-y-3 overflow-y-auto rounded-2xl border border-white/20 bg-neutral-900 p-4 text-sm"
          style={{ left: "max(12px, env(safe-area-inset-left))", bottom: "calc(max(12px, env(safe-area-inset-bottom)) + 3.5rem)" }}
          data-testid="keyboard-mouse-settings-panel"
        >
          <label className="flex flex-col gap-1">
            {tr("rp_tp_speed", undefined, "Touchpad speed")}
            <input
              type="range"
              min={0.5}
              max={4}
              step={0.25}
              value={speed}
              onChange={(e) => setPrefs({ touchpadSpeed: Number(e.target.value) })}
              className="h-9 accent-white"
            />
          </label>
          <label className="flex min-h-9 items-center justify-between gap-3">
            {tr("rp_tp_reverse_scroll", undefined, "Reverse touchpad scrolling")}
            <input
              type="checkbox"
              checked={reverseScroll}
              onChange={(e) => setPrefs({ touchpadReverseScroll: e.target.checked })}
              className="h-5 w-5 shrink-0 accent-white"
            />
          </label>
          {(inAndroidApp() || canDocFullscreen()) && (
            <label className="flex min-h-9 items-center justify-between gap-3">
              {tr("kl_sideways", undefined, "Keep the screen sideways")}
              <input type="checkbox" checked={sideways} onChange={(e) => setSideways(e.target.checked)} className="h-5 w-5 shrink-0 accent-white" />
            </label>
          )}
          <KeyLayoutPanel
            onEdit={(l) => {
              setSettings(false);
              setEditing(l);
            }}
          />
        </div>
      )}
      {editing && (
        <KeyLayoutEditor
          layout={editing}
          onClose={() => setEditing(null)}
          onSave={(l) => {
            saveKeys(l);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}
