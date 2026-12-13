import { useEffect, useRef, useState } from "react";
import {
  Car,
  Check,
  Copy,
  Laptop,
  MonitorSmartphone,
  RefreshCw,
  Smartphone,
  Tablet,
  Tv,
  X,
} from "lucide-react";

import { Button } from "../../components";
import { writeClipboard } from "../../lib/clipboard";
import { formatAgo } from "../../lib/formatDate";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";
import { useTr } from "../../state/lang";
import {
  codeLeftS,
  deviceKind,
  mmss,
  selfApi,
  type SelfView,
} from "./selfPlayState";

/** Set once the host has read the warning and made a first code: after that it is a small line. */
const WARNED_KEY = "ps5upload.self.warned";

const KIND_ICON = {
  car: Car,
  phone: Smartphone,
  tablet: Tablet,
  tv: Tv,
  computer: Laptop,
} as const;

/** Why codes can't work now, in words. */
function whyText(
  tr: ReturnType<typeof useTr>,
  why: string | null,
): string | null {
  switch (why) {
    case null:
      return null;
    case "internet_off":
      return tr(
        "pfd_internet_off",
        undefined,
        "This needs Invites work set to Anywhere in Settings › App › Play Room.",
      );
    case "old_engine":
      return tr(
        "pfd_old_engine",
        undefined,
        "Update PS5Upload on this computer to use this.",
      );
    case "hub_old":
      return tr(
        "me_hub_old",
        undefined,
        "Codes aren't available right now. Try again later.",
      );
    default:
      return tr(
        "pfd_offline",
        undefined,
        "The PS5Upload service can't be reached right now. Try again in a moment.",
      );
  }
}

export interface PlayFromDeviceViewProps {
  view: SelfView | null;
  /** Seconds left on the code now. */
  leftS: number;
  /** The warning shows in full (before the first code), else a small line. */
  warned: boolean;
  asking: boolean;
  busy: boolean;
  failed: string | null;
  copied: boolean;
  /** No Remote Play session here now: the other device waits for one. */
  notPlaying: boolean;
  onStart: () => void;
  onMake: () => void;
  onCancel: () => void;
  onEnd: () => void;
  onCopy: () => void;
  onForget: (id: string) => void;
}

/** What [`PlayFromDevice`] draws, from its state (tests and screenshots render this). */
export function PlayFromDeviceView(p: PlayFromDeviceViewProps) {
  const tr = useTr();
  const v = p.view;
  const active = v?.active ?? null;
  const whyWord = p.failed ?? (v && !v.ready ? (v.why ?? "offline") : null);
  const why = whyText(tr, whyWord);
  // A code the service doesn't hold wouldn't work on the other device: not shown meanwhile.
  const code = v?.code && p.leftS > 0 && !whyWord ? v.code : null;
  return (
    <section
      className="min-w-0 max-w-3xl space-y-3 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-4"
      data-testid="pfd"
    >
      <div className="flex min-w-0 items-start gap-3">
        <MonitorSmartphone
          size={20}
          aria-hidden
          className="mt-0.5 shrink-0 text-[var(--color-accent)]"
        />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">
            {tr("pfd_title", undefined, "Play from another device")}
          </h2>
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "pfd_body",
              undefined,
              "Play your own PS5 as you from a car, a laptop or a TV's browser.",
            )}
          </p>
        </div>
      </div>

      {active && (
        <div
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-[var(--radius-field)] bg-[var(--color-accent-soft)] px-3 py-2 text-sm"
          role="status"
          data-testid="pfd-active"
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${active.connected ? "bg-[var(--color-good,#32d074)]" : "bg-[var(--color-warn,#ffb340)]"}`}
            aria-hidden
          />
          <span className="min-w-0 flex-1 break-words font-medium">
            {active.connected
              ? tr(
                  "pfd_playing_now",
                  {
                    device:
                      active.name ||
                      tr("pt_owner_device", undefined, "your device"),
                  },
                  `Playing now from ${active.name}`,
                )
              : tr(
                  "pfd_reconnecting",
                  {
                    device:
                      active.name ||
                      tr("pt_owner_device", undefined, "your device"),
                  },
                  `${active.name} is reconnecting…`,
                )}
          </span>
          <Button
            size="sm"
            variant="danger"
            leftIcon={<X size={14} />}
            onClick={p.onEnd}
            data-testid="pfd-end-active"
          >
            {tr("pt_owner_end", undefined, "End")}
          </Button>
        </div>
      )}

      {code ? (
        <div className="space-y-3" data-testid="pfd-code-box">
          <div className="min-w-0 space-y-1">
            <p className="text-xs text-[var(--color-muted)]">
              {tr("pfd_go_to", undefined, "On your other device, open")}
            </p>
            <p
              className="text-[15px] font-semibold [overflow-wrap:anywhere] sm:text-lg"
              data-testid="pfd-page"
            >
              {/* Read left to right, but placed with the rest of the card. */}
              <bdi dir="ltr" className="font-mono">
                {v!.page}
              </bdi>
            </p>
          </div>
          <div className="min-w-0 space-y-1">
            <p className="text-xs text-[var(--color-muted)]">
              {tr("pfd_enter", undefined, "and enter this code")}
            </p>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <p
                className="min-w-0 break-all font-mono text-3xl font-bold tracking-[0.12em] [overflow-wrap:anywhere] sm:text-4xl"
                dir="ltr"
                data-testid="pfd-code"
              >
                {code.display}
              </p>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={p.copied ? <Check size={14} /> : <Copy size={14} />}
                onClick={p.onCopy}
                data-testid="pfd-copy"
              >
                {p.copied
                  ? tr("pt_copied", undefined, "Copied")
                  : tr("pfd_copy", undefined, "Copy")}
              </Button>
            </div>
            <p
              className="text-xs text-[var(--color-muted)]"
              data-testid="pfd-left"
            >
              {tr(
                "pfd_works_for",
                { time: mmss(p.leftS) },
                `Works for ${mmss(p.leftS)}, once.`,
              )}
            </p>
          </div>
          {p.notPlaying && (
            <p
              className="text-xs text-[var(--color-muted)]"
              data-testid="pfd-not-playing"
            >
              {tr(
                "pfd_not_playing",
                undefined,
                "Start Play here too. Your other device waits until you do.",
              )}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<RefreshCw size={14} />}
              onClick={p.onMake}
              disabled={p.busy}
              data-testid="pfd-new"
            >
              {tr("pfd_new_code", undefined, "New code")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              leftIcon={<X size={14} />}
              onClick={p.onEnd}
              data-testid="pfd-end"
            >
              {tr("pt_owner_end", undefined, "End")}
            </Button>
          </div>
          <p
            className="text-xs text-[var(--color-muted)]"
            data-testid="pfd-warning-small"
          >
            {tr(
              "pfd_warning_small",
              undefined,
              "Only enter this code on your own devices.",
            )}
          </p>
        </div>
      ) : p.asking ? (
        <div
          className="space-y-2"
          role="alertdialog"
          aria-labelledby="pfd-warning"
          data-testid="pfd-confirm"
        >
          <p
            id="pfd-warning"
            className="text-sm text-[var(--color-warn)]"
            data-testid="pfd-warning"
          >
            {tr(
              "pfd_warning",
              undefined,
              "Whoever enters this code controls your PS5 as you, with your account. Only use it on your own devices. You can end it any time.",
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              onClick={p.onMake}
              disabled={p.busy}
              data-testid="pfd-make"
            >
              {tr("pfd_get_code", undefined, "Get a code")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={p.onCancel}
              data-testid="pfd-cancel"
            >
              {tr("cancel", undefined, "Cancel")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            onClick={p.warned ? p.onMake : p.onStart}
            // Off only for what a try can't change: the service may be back by now.
            disabled={
              p.busy ||
              whyWord === "internet_off" ||
              whyWord === "no_hub" ||
              whyWord === "old_engine"
            }
            data-testid="pfd-start"
          >
            {tr("pfd_get_code", undefined, "Get a code")}
          </Button>
          {v?.code && p.leftS <= 0 && (
            <span
              className="text-xs text-[var(--color-muted)]"
              data-testid="pfd-expired"
            >
              {tr("pfd_expired", undefined, "The last code has expired.")}
            </span>
          )}
        </div>
      )}

      {why && (
        <p
          className="text-xs text-[var(--color-warn)]"
          role="status"
          data-testid="pfd-why"
        >
          {why}
        </p>
      )}

      {v && v.devices.length > 0 && (
        <div className="space-y-1.5" data-testid="pfd-devices">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
            {tr("pfd_devices", undefined, "Remembered devices")}
          </h3>
          <ul className="divide-y divide-[var(--color-border)]">
            {v.devices.map((d) => {
              const Icon = KIND_ICON[deviceKind(d.name)];
              return (
                <li
                  key={d.id}
                  className="flex min-w-0 items-center gap-3 py-2"
                  data-testid="pfd-device"
                >
                  <Icon
                    size={18}
                    aria-hidden
                    className="shrink-0 text-[var(--color-muted)]"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm font-medium">
                      {d.name ||
                        tr("pt_owner_device", undefined, "your device")}
                    </p>
                    <p className="text-xs text-[var(--color-muted)]">
                      {d.lastUsedUnix
                        ? tr(
                            "pfd_last_used",
                            { when: formatAgo(d.lastUsedUnix * 1000) },
                            `Last used ${formatAgo(d.lastUsedUnix * 1000)}`,
                          )
                        : tr("pfd_never_used", undefined, "Not used yet")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => p.onForget(d.id)}
                    data-testid="pfd-forget"
                  >
                    {tr("pfd_forget", undefined, "Forget")}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * "Play from another device": a short address and a code for the host's own device, the devices
 * it remembers, and who plays now. Kept apart from the Play Room (no room, no invite, never on the
 * Rooms list); the engine enforces everything (join_self.rs), this only asks and shows.
 */
export function PlayFromDevice({
  addr,
  playing,
}: {
  addr: string;
  playing: boolean;
}) {
  const [view, setView] = useState<SelfView | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [warned, setWarned] = useState(() => safeGetItem(WARNED_KEY) === "1");
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    let t: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      const r = await selfApi.read();
      if (!alive.current) return;
      if ("view" in r) {
        setView(r.view);
        setFailed(null);
      } else setFailed(r.error);
      t = setTimeout(() => void tick(), 1000);
    };
    void tick();
    const clock = setInterval(() => setNow(Date.now()), 500);
    return () => {
      alive.current = false;
      if (t) clearTimeout(t);
      clearInterval(clock);
    };
  }, [addr]);
  const answer = (r: Awaited<ReturnType<typeof selfApi.read>>) => {
    if ("view" in r) {
      setView(r.view);
      setFailed(null);
    } else setFailed(r.error);
  };
  const make = async () => {
    setBusy(true);
    try {
      answer(await selfApi.code(addr));
      safeSetItem(WARNED_KEY, "1");
      setWarned(true);
      setAsking(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <PlayFromDeviceView
      view={view}
      leftS={view ? codeLeftS(view, now) : 0}
      warned={warned}
      asking={asking}
      busy={busy}
      failed={failed}
      copied={copied}
      notPlaying={!playing}
      onStart={() => setAsking(true)}
      onMake={() => void make()}
      onCancel={() => setAsking(false)}
      onEnd={() => void selfApi.end(addr).then(answer)}
      onCopy={() => {
        const c = view?.code?.display;
        if (c)
          void writeClipboard(c).then((ok) => {
            if (!ok) return;
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
      }}
      onForget={(id) => void selfApi.forget(id).then(answer)}
    />
  );
}
