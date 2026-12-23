import { useEffect, useState } from "react";
import { Camera, Check, AlertTriangle, Globe, Images, MonitorSmartphone, Zap } from "lucide-react";
import { pathSwitch, tailnetVia, type TailnetVia } from "../api/tailnet";
import { profileNameForHost } from "../state/roster";
import { useNavigate } from "react-router";

import { useConnectionStore } from "../state/connection";
import { shellErrorText } from "../lib/shellError";
import { useTr } from "../state/lang";
import { captureAppScreenshot } from "../lib/captureScreenshot";
import { useCaptureViewer } from "../lib/appCaptures";
import { useToastStore } from "../state/toasts";
import { isTauriEnv } from "../lib/tauriEnv";
import {
  useRosterStore,
} from "../state/roster";
import { ActivityStatusSlot } from "./ActivityBar";
import { useUploadSettingsStore } from "../state/uploadSettings";
import { useShallow } from "zustand/react/shallow";
import { defaultConsoleSettings, profileForHost, settingsOfProfile } from "../state/consoleSettings";
import { getEngineUrl } from "../state/engine";
import { Spinner } from "../components/Spinner";
import {
  consoleLightColor,
  type ConsoleLight,
} from "../lib/consolePower";
import { consoleLightLabel } from "../lib/consoleLightLabel";
import { deviceName, meshFor, othersOnline, useMeshStore } from "../state/mesh";

/** The footer: the Engine (the app's own backend), and what runs now. */
export default function StatusBar() {
  const tr = useTr();
  const engineStatus = useConnectionStore((s) => s.engineStatus);
  const engineError = useConnectionStore((s) => s.engineError);
  const dot = (light: ConsoleLight) => (
    <span
      data-light={light}
      className="inline-block h-2 w-2 rounded-full"
      style={{ background: consoleLightColor(light) }}
      aria-hidden
    />
  );
  // The dots are colour alone: say the state to a screen reader too.
  const dotText = (light: ConsoleLight) => (
    <span className="sr-only">{consoleLightLabel(light, tr)}</span>
  );
  const engineLight: ConsoleLight =
    engineStatus === "up" ? "up" : engineStatus === "down" ? "down" : "unknown";

  // The PS5 itself is in the sidebar (layout/ConsoleSwitcher), once.

  return (
    // A quiet line on the atmosphere under the shell's canvas, lined up with
    // the canvas's inner edge.
    <div className="shell-statusbar hidden min-h-9 flex-wrap items-center gap-x-3 gap-y-1 whitespace-nowrap px-4 pb-[calc(var(--safe-bottom)_+_0.35rem)] pt-1.5 ps-[calc(var(--safe-left)_+_2rem)] pe-[calc(var(--safe-right)_+_2rem)] text-[0.6875rem] text-[var(--color-muted)] md:flex">
      {/* Group 1 — the Engine (our local backend). */}
      <div
        className="flex items-center gap-2"
        title={
          (engineError && shellErrorText(engineError, tr)) ??
          tr(
            "status_engine_tooltip",
            { url: getEngineUrl() },
            `ps5upload-engine — the app's backend (${getEngineUrl()})`,
          )
        }
      >
        {dot(engineLight)}
        <span>{tr("status_engine", undefined, "Engine")}</span>
        {dotText(engineLight)}
      </div>

      {/* Right cluster — live activity + power/capture controls. */}
      <div className="ms-auto flex items-center gap-3">
        <ActivityStatusSlot />
        <TailnetChip />
        <OtherDevicesChip />
        <KeepAwakeIndicator />
        {/* Saving a capture is native; the web build's Bug Report attaches files instead. */}
        {isTauriEnv() && <CaptureButton />}
        {isTauriEnv() && <ViewCapturesButton />}
      </div>
    </div>
  );
}

/** "via Tailscale (direct, 3.2 ms)" / "via Tailscale (relayed)" while the engine reaches the
 *  selected console through its tailnet node because the home address does not answer.
 *  Nothing on the LAN. */
function TailnetChip() {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const [via, setVia] = useState<TailnetVia>({ via: "lan", latency_ms: -1 });
  useEffect(() => {
    if (!host) return;
    let live = true;
    let prev: string | null = null;
    const read = () => {
      // Foreground only: a phone in the background asks nothing.
      if (typeof document !== "undefined" && document.hidden) return;
      void tailnetVia(host).then((v) => {
        if (!live) return;
        setVia(v);
        // "Living room PS5: now through Tailscale" / "back on your home network".
        const sw = pathSwitch(prev, v.via);
        prev = v.via;
        if (sw) {
          const name = profileNameForHost(host, useRosterStore.getState().profiles);
          useToastStore.getState().push({
            message:
              sw === "tailnet"
                ? tr("tn_switch_tailnet", { name }, "{name}: now through Tailscale")
                : tr("tn_switch_home", { name }, "{name}: back on your home network"),
            tone: "info",
          });
        }
      });
    };
    read();
    const t = window.setInterval(read, 5000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [host, tr]);
  if (!host || (via.via !== "direct" && via.via !== "relayed" && via.via !== "system")) return null;
  const label =
    via.via === "direct"
      ? tr(
          "tn_via_direct",
          { ms: via.latency_ms >= 0 ? via.latency_ms.toFixed(1) : "?" },
          "via Tailscale (direct, {ms} ms)",
        )
      : via.via === "system"
        ? tr("tn_via_system", undefined, "via Tailscale (the Tailscale app)")
        : tr("tn_via_relayed", undefined, "via Tailscale (relayed)");
  return (
    <span
      className="flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[var(--color-accent-bright)]"
      title={label}
      data-testid="tailnet-chip"
    >
      <Globe size={12} aria-hidden />
      <span>{label}</span>
    </span>
  );
}

/** The other devices using the selected console right now (8.0.0): a count, their names and
 *  what they are doing in the tooltip; a click opens Devices. Nothing when there are none or the
 *  helper predates the device list. */
function OtherDevicesChip() {
  const tr = useTr();
  const navigate = useNavigate();
  const host = useConnectionStore((s) => s.host);
  const state = useMeshStore((s) => meshFor(s, host).state);
  const others = othersOnline(state);
  if (!others.length) return null;
  const lines = others.map((d) => {
    const work = d.activity
      .filter((a) => a.kind !== "browsers")
      .map((a) => `${a.kind}${a.title ? ` ${a.title}` : ""}${typeof a.pct === "number" ? ` ${a.pct}%` : ""}`);
    return work.length ? `${deviceName(d)}: ${work.join(", ")}` : deviceName(d);
  });
  const busy = others.some((d) => d.activity.some((a) => a.kind !== "browsers"));
  const label = tr("mesh_chip", { count: others.length }, `${others.length} other device(s)`);
  return (
    <button
      type="button"
      onClick={() => navigate("/connection?tab=devices")}
      title={[label, ...lines].join("\n")}
      aria-label={label}
      className={`flex items-center gap-1 rounded-full px-1.5 py-0.5 hover:bg-[var(--color-surface)] ${busy ? "text-[var(--color-accent-bright)]" : ""}`}
    >
      <MonitorSmartphone size={12} aria-hidden />
      <span>{others.length}</span>
    </button>
  );
}

/**
 * "Keeping your PS5 awake" indicator. Renders only when the user picked
 * the "always" keep-awake policy AND at least one console's helper is
 * actually answering (the policy can't tick a console that's down).
 * Making the active policy visible matters: an invisible always-on
 * power behavior would feel like the PS5 "mysteriously stopped
 * sleeping" weeks after the user forgot the setting.
 */
function KeepAwakeIndicator() {
  const tr = useTr();
  // Each console has its own mode (Settings › This PS5): shown while one set to "Always" answers.
  const profiles = useRosterStore((s) => s.profiles);
  const defaultMode = useUploadSettingsStore((s) => s.keepPs5AwakeMode);
  const upHosts = useConnectionStore(
    useShallow((s) => Object.keys(s.runtimeByHost).filter((h) => s.runtimeByHost[h].payloadStatus === "up")),
  );
  const defaults = { ...defaultConsoleSettings(), keep_awake_mode: defaultMode };
  const keeping = upHosts.some(
    (h) => settingsOfProfile(profileForHost(h, profiles), defaults).keep_awake_mode === "always",
  );
  if (!keeping) return null;
  return (
    <span
      className="flex items-center gap-1 text-[var(--color-warn)]"
      title={tr(
        "status_keep_awake_tooltip_v3",
        "A connected PS5 is set to keep awake “Always while connected”: it won't go into rest mode by itself while the app is open. Change it in Settings › This PS5.",
      )}
    >
      <Zap size={11} aria-hidden />
      <span className="hidden sm:inline">
        {tr("status_keep_awake", "keeping awake")}
      </span>
    </span>
  );
}

/** Opens the viewer on the app's captures: look at, page through and delete them. */
function ViewCapturesButton() {
  const tr = useTr();
  const show = useCaptureViewer((s) => s.show);
  const label = tr("cap_view_all", undefined, "View captures");
  return (
    <button
      type="button"
      onClick={() => show()}
      title={label}
      aria-label={label}
      className="flex items-center rounded-full px-1.5 py-0.5 hover:bg-[var(--color-surface)]"
    >
      <Images size={13} />
    </button>
  );
}

/**
 * Global screenshot capture. Lives in the always-visible footer so a user can
 * grab WHATEVER screen shows the problem (not just the Bug Report form), with
 * the capture landing in the gallery the Bug Report page selects from.
 */
function CaptureButton() {
  const tr = useTr();
  const [state, setState] = useState<"idle" | "busy" | "done" | "fail">("idle");

  const capture = async () => {
    if (state === "busy") return;
    setState("busy");
    try {
      // Let the button's own spinner paint before the (synchronous-ish)
      // DOM serialization briefly blocks the main thread.
      await new Promise((r) => setTimeout(r, 16));
      const shot = await captureAppScreenshot();
      setState("done");
      useToastStore.getState().push({
        message: tr("cap_saved_toast", undefined, "Screenshot saved"),
        tone: "success",
        action: {
          label: tr("cap_view", undefined, "View"),
          onClick: () => useCaptureViewer.getState().show(shot.name),
        },
      });
    } catch {
      setState("fail");
    }
    setTimeout(() => setState("idle"), 1800);
  };

  const icon =
    state === "busy" ? (
      <Spinner size={14} />
    ) : state === "done" ? (
      <Check size={13} className="text-[var(--color-good)]" />
    ) : state === "fail" ? (
      <AlertTriangle size={13} className="text-[var(--color-bad)]" />
    ) : (
      <Camera size={13} />
    );

  return (
    <button
      type="button"
      onClick={capture}
      disabled={state === "busy"}
      title={tr(
        "status_capture_tooltip",
        undefined,
        "Capture a screenshot of this screen for a bug report",
      )}
      aria-label={tr("status_capture", undefined, "Capture screenshot")}
      className="flex items-center gap-1 rounded-full px-2 py-0.5 hover:bg-[var(--color-surface)]"
    >
      {icon}
      <span className="hidden sm:inline">
        {state === "done"
          ? tr("status_capture_done", undefined, "Saved")
          : state === "fail"
            ? tr("status_capture_fail", undefined, "Failed")
            : tr("status_capture", undefined, "Capture")}
      </span>
    </button>
  );
}
