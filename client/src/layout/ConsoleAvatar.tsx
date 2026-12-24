import { useStore } from "zustand";

import { consoleLight, consoleLightColor, type ConsoleLight } from "../lib/consolePower";
import { consoleStateLabel, consoleStateOf } from "../lib/consoleNext";
import { hostOf } from "../lib/addr";
import { parsePS5Firmware } from "../lib/ps5Firmware";
import { useHostRuntime } from "../state/connection";
import { useHelperStopped } from "../state/helperStopped";
import { useTr } from "../state/lang";
import { pkgLibraryStore } from "../state/pkgLibrary";
import { useRemotePlayStore } from "../state/remotePlay";
import { profileAccentForHost, useRosterStore } from "../state/roster";
import { useUploadQueueStore } from "../state/uploadQueue";
import { consoleOnTailnet, useTailnet } from "../state/useTailnet";

/** The one or two letters that stand for a console: from its name without "PS5" ("Living Room
 *  PS5" -> LR, "PS5Fat" -> Fa); a console still named after its address gets the address's last
 *  number. */
export function consoleInitials(name: string): string {
  const ip = /\(?\b\d{1,3}\.\d{1,3}\.\d{1,3}\.(\d{1,3})\b/.exec(name);
  if (ip) return ip[1];
  const words = name
    .replace(/play\s?station/gi, " ")
    .replace(/ps\s?5/gi, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (words.length === 0) return "PS";
  const letters = (w: string) => Array.from(w);
  if (words.length === 1) {
    const [a, b = ""] = letters(words[0]);
    return a.toUpperCase() + b.toLowerCase();
  }
  return (letters(words[0])[0] + letters(words[1])[0]).toUpperCase();
}

export interface ConsoleNow {
  light: ConsoleLight;
  /** What it is doing, in words: "Uploading 37%", "Playing", "In rest mode", "Connected · FW 10.01". */
  text: string;
  /** Something runs on it now. */
  busy: boolean;
  /** How far the running upload or install is (0-100), when known. */
  pct: number | null;
}

/** What one console is doing right now, for anywhere consoles are listed. The number is rounded,
 *  so a list draws again when a percent passes and not on every progress tick. */
export function useConsoleNow(host: string): ConsoleNow {
  const tr = useTr();
  const key = hostOf(host);
  const rt = useHostRuntime(host);
  const light = consoleLight(rt);
  const stopped = useHelperStopped(host);
  const { status: tailnet } = useTailnet();
  // One string, so the store only wakes the row when what it shows changed.
  const work = useUploadQueueStore((s) => {
    const item = s.items.find((i) => i.status === "running" && hostOf(i.addr) === key);
    if (!item) return "";
    if (item.installPhase === "installing") return `install:${item.installPct == null ? "" : Math.floor(item.installPct)}`;
    return `upload:${item.totalBytes > 0 ? Math.min(100, Math.floor((item.bytesSent / item.totalBytes) * 100)) : ""}`;
  });
  const queued = useUploadQueueStore((s) => s.items.filter((i) => i.status === "pending" && hostOf(i.addr) === key).length);
  const installing = useStore(pkgLibraryStore(host), (s) => s.installing);
  const playing = useRemotePlayStore((s) => !!s.stream && hostOf(s.target?.host ?? "") === key);

  const [kind, n] = work.split(":");
  const pct = n ? Number(n) : null;
  const withPct = (word: string) => (pct === null ? word : `${word} ${pct}%`);
  if (kind === "upload") return { light, busy: true, pct, text: withPct(tr("activity_phase_uploading", undefined, "Uploading")) };
  if (kind === "install" || installing)
    return { light, busy: true, pct, text: withPct(tr("br_doing_installing", undefined, "Installing")) };
  if (playing) return { light, busy: true, pct: null, text: tr("installed_badge_playing", undefined, "Playing") };
  // The words every other place uses for it (lib/consoleNext); the engine being down has its own
  // notice, and the console keeps what was last known of it.
  const state = consoleStateLabel(consoleStateOf({ host, engineStatus: "up", ...rt, stopped }), tr);
  if (queued > 0)
    return { light, busy: false, pct: null, text: `${state} · ${tr("console_tab_queue_count", { n: queued }, `${queued} in queue`)}` };
  if (light !== "up") return { light, busy: false, pct: null, text: state };
  const away = consoleOnTailnet(tailnet, host);
  const how = away && away.via !== "lan" ? "Tailscale" : state;
  const fw = parsePS5Firmware(rt.ps5Kernel);
  return { light, busy: false, pct: null, text: fw ? `${how} · FW ${fw}` : how };
}

/**
 * A console's badge: its colour and letters, the same everywhere it is named, a dot for its state,
 * and a ring that fills while it uploads or installs. Decoration for a name or a label beside it.
 */
export function ConsoleAvatar({
  host,
  name,
  size = 36,
  className = "",
}: {
  host: string;
  name: string;
  size?: number;
  className?: string;
}) {
  const accent = useRosterStore((s) => profileAccentForHost(host, s.profiles)) ?? "var(--color-accent)";
  const now = useConsoleNow(host);
  return (
    <span
      aria-hidden
      className={`console-avatar ${now.busy ? "is-busy" : ""} ${className}`}
      style={
        {
          "--console": accent,
          "--pct": now.pct === null ? undefined : `${now.pct}%`,
          width: size,
          height: size,
          fontSize: Math.round(size * 0.36),
        } as React.CSSProperties
      }
    >
      <span className="console-avatar-face">{consoleInitials(name)}</span>
      <span className="console-avatar-dot" style={{ background: consoleLightColor(now.light) }} data-light={now.light} />
    </span>
  );
}
