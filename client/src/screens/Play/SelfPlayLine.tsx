import { useEffect, useRef } from "react";
import { MonitorPlay, X } from "lucide-react";
import { useNavigate } from "react-router";

import { Button, Spinner } from "../../components";
import { hostOf } from "../../lib/addr";
import { setScreenWakeReason } from "../../lib/androidScreenWake";
import { isMobile } from "../../lib/platform";
import { pushNotification } from "../../state/notifications";
import { useRosterStore } from "../../state/roster";
import { useTr } from "../../state/lang";
import { useStreamLaunch } from "./game/streamLaunch";
import { selfApi, tookSelf, useSelfHost, useSelfHostPoll, type SelfView } from "./selfPlayState";

/** A console's name in this app, by its address. */
export function useConsoleName(host: string | null | undefined, fallback: string | null = null): string {
  const name = useRosterStore((s) => (host ? s.profiles.find((p) => hostOf(p.host) === hostOf(host))?.name : undefined));
  return name?.trim() || fallback || "PS5";
}

/** What the line says: who plays (or is starting), or how long Play goes on after they left. Null:
 *  nothing to say. */
export function selfLine(v: SelfView | null): "playing" | "away" | "starting" | "ending" | null {
  if (!v) return null;
  if (v.active) return v.active.connected ? "playing" : "away";
  if (v.starting && v.starting.stage !== "failed") return "starting";
  return v.ending ? "ending" : null;
}

/** One line while the person plays from elsewhere: who, what, how long, End and Watch here. Home
 *  shows nothing else of it: no picture, no sound, no controller. */
export function SelfPlayLineView({ view, consoleName, onEnd, onWatch }: { view: SelfView | null; consoleName: string; onEnd: () => void; onWatch: (() => void) | null }) {
  const tr = useTr();
  const kind = selfLine(view);
  if (!kind || !view) return null;
  const a = view.active;
  const device = (kind === "starting" ? view.starting?.device : kind === "ending" ? view.ending?.device : a?.name) || tr("pt_owner_device", undefined, "your device");
  const text =
    kind === "playing"
      ? (a!.sinceS < 60
          ? tr("ad_line_now", { device, console: consoleName }, `${device} is playing ${consoleName}`)
          : tr("ad_line", { device, console: consoleName, n: Math.floor(a!.sinceS / 60) }, `${device} is playing ${consoleName} · ${Math.floor(a!.sinceS / 60)} min`))
      : kind === "away"
        ? tr("pfd_reconnecting", { device }, `${device} is reconnecting…`)
        : kind === "starting"
          ? tr("ad_line_starting", { device, console: consoleName }, `${device} is starting ${consoleName}…`)
          : tr("ad_line_ending", { device, console: consoleName, s: view.ending!.inS }, `${device} left. Play on ${consoleName} ends in ${view.ending!.inS} s.`);
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-accent-soft)] px-4 py-2.5 text-sm"
      role="status"
      data-testid="self-line"
      data-kind={kind}
    >
      {kind === "starting" ? <Spinner size={14} /> : <MonitorPlay size={18} aria-hidden className="shrink-0 text-[var(--color-accent)]" />}
      <span className="min-w-[12rem] flex-1 break-words font-medium">{text}</span>
      <span className="flex shrink-0 flex-wrap gap-2">
        {onWatch && kind !== "starting" && (
          <Button size="sm" variant="secondary" onClick={onWatch} data-testid="self-line-watch">
            {tr("ad_watch", undefined, "Watch here")}
          </Button>
        )}
        {kind !== "ending" && (
          <Button size="sm" variant="danger" leftIcon={<X size={14} />} onClick={onEnd} data-testid="self-line-end">
            {tr("pt_owner_end", undefined, "End")}
          </Button>
        )}
      </span>
    </div>
  );
}

export function SelfPlayLine({ watch }: { watch: boolean }) {
  const view = useSelfHost((s) => s.view);
  const host = view?.active?.console ?? view?.starting?.console ?? view?.ending?.console ?? null;
  const name = useConsoleName(host);
  const navigate = useNavigate();
  return (
    <SelfPlayLineView
      view={view}
      consoleName={name}
      onEnd={() => void selfApi.end().then(tookSelf)}
      onWatch={
        watch && host
          ? () => {
              // Joins the stream that runs, through Play's own start (it asks what it has to).
              useStreamLaunch.getState().requestStream(hostOf(host));
              navigate("/play?mode=mine");
            }
          : null
      }
    />
  );
}

/** Wherever the app is: says once that a device of theirs started Play, and on a phone that is
 *  the home keeps the screen on while one plays (a computer's sleep: src-tauri bg_activity.rs). */
export function SelfPlayWatch() {
  const tr = useTr();
  useSelfHostPoll(5000);
  const started = useSelfHost((s) => s.view?.started ?? null);
  const playing = useSelfHost((s) => !!s.view?.active);
  const told = useRef<number | null>(null);
  const at = started?.atUnix ?? 0;
  const device = started?.device ?? "";
  useEffect(() => {
    if (!at) {
      told.current ??= 0;
      return;
    }
    // The first look after the app opened: only one that just happened is news.
    const fresh = told.current !== null || Date.now() / 1000 - at < 30;
    if (told.current !== at && fresh) {
      pushNotification("info", tr("ad_started", { device }, `Play started from ${device}`), { link: "/play?mode=device" });
    }
    told.current = at;
    // Once per start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);
  useEffect(() => {
    if (!isMobile()) return;
    setScreenWakeReason("self-play", playing);
    return () => setScreenWakeReason("self-play", false);
  }, [playing]);
  return null;
}
