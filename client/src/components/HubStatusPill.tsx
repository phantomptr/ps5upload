import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

import { CHECKING, fetchHubStatus, hubStatusExplain, hubStatusLabel, type HubStatusView } from "../lib/room/hubStatus";
import type { RoomsSource } from "../lib/room/hubRooms";
import { useDocumentVisible } from "../lib/visibility";
import { useTr } from "../state/lang";

/** How often the pill asks again while it is on screen (the engine probes at most this often). */
export const HUB_STATUS_EVERY_MS = 60_000;

/**
 * The rooms server's status, while `source` is known and the page is visible: asked when it
 * shows, then every minute; `refresh` asks the engine to probe now.
 */
export function useHubStatus(source: RoomsSource | null): { view: HubStatusView; busy: boolean; refresh: () => void } {
  const [view, setView] = useState<HubStatusView>(CHECKING);
  const [busy, setBusy] = useState(false);
  const visible = useDocumentVisible();
  const seq = useRef(0);
  const ask = useCallback(
    async (refresh: boolean) => {
      if (!source) return;
      const n = ++seq.current;
      setBusy(true);
      const v = await fetchHubStatus(source, refresh);
      if (n !== seq.current) return;
      setView(v);
      setBusy(false);
    },
    [source],
  );
  useEffect(() => {
    if (!source || !visible) return;
    const asks = seq;
    void ask(false);
    const t = setInterval(() => void ask(false), HUB_STATUS_EVERY_MS);
    return () => {
      clearInterval(t);
      // An answer still on its way is for a source or a visit that is over.
      asks.current++;
      setBusy(false);
    };
  }, [source, visible, ask]);
  return { view, busy, refresh: () => void ask(true) };
}

/** The pill itself, for a status the caller holds (tests, and a caller that reads it too). */
export function HubStatusPillView({
  view,
  busy,
  onRetry,
  dark = false,
  testId = "hub-status",
}: {
  view: HubStatusView;
  busy: boolean;
  onRetry: () => void;
  dark?: boolean;
  testId?: string;
}) {
  const tr = useTr();
  const [open, setOpen] = useState(false);
  const bad = view.state === "unreachable" || view.state === "update";
  const dot =
    view.state === "online"
      ? "bg-[var(--color-success,#16a34a)]"
      : view.state === "checking"
        ? dark
          ? "bg-white/40"
          : "bg-[var(--color-muted)]"
        : "bg-[var(--color-warn,#d97706)]";
  const muted = dark ? "text-white/60" : "text-[var(--color-muted)]";
  const tone = bad ? "text-[var(--color-warn,#d97706)]" : muted;
  const time = view.checkedAt != null ? new Date(view.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;
  return (
    <div className="min-w-0" data-testid={testId} data-state={view.state}>
      <button
        type="button"
        className={`inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full text-xs ${tone}`}
        aria-expanded={open}
        aria-label={tr("hub_status_aria", undefined, "Rooms server status")}
        onClick={() => setOpen((o) => !o)}
        data-testid={`${testId}-pill`}
      >
        <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} aria-hidden />
        <span className="truncate" aria-live="polite">
          {hubStatusLabel(tr, view)}
        </span>
      </button>
      {open && (
        <div className={`mt-1 space-y-1.5 text-xs ${muted}`} data-testid={`${testId}-details`}>
          <p className={bad ? tone : undefined}>{hubStatusExplain(tr, view)}</p>
          {(time || view.detail) && (
            <p className="text-[11px]">
              {time && tr("hub_status_checked", { time }, `Checked at ${time}`)}
              {time && view.detail && " · "}
              {view.detail && (
                <bdi dir="ltr" className="select-text font-mono" data-testid={`${testId}-detail`}>
                  {view.detail}
                </bdi>
              )}
            </p>
          )}
          <button
            type="button"
            className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium ${
              dark ? "bg-white/10 active:bg-white/20" : "border border-[var(--color-border)] hover:bg-[var(--color-surface)]"
            }`}
            onClick={onRetry}
            aria-busy={busy}
            data-testid={`${testId}-retry`}
          >
            <RefreshCw size={12} className={busy ? "animate-spin" : ""} aria-hidden />
            {tr("join_retry", undefined, "Try again")}
          </button>
        </div>
      )}
    </div>
  );
}

/** "Rooms server: online · 42 ms" / "Rooms server unreachable" / "Update PS5Upload to use
 *  internet rooms"; tap for what it means and Try again. */
export function HubStatusPill({ source, dark, testId }: { source: RoomsSource | null; dark?: boolean; testId?: string }) {
  const { view, busy, refresh } = useHubStatus(source);
  return <HubStatusPillView view={view} busy={busy} onRetry={refresh} dark={dark} testId={testId} />;
}
