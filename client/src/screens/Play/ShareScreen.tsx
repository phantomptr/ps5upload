// "Share your screen": the one obvious way to a link a friend opens to see this PS5's screen. It is
// the phone link's watch link (PhonePads.tsx, engine pad_link.rs): on this network, or over the
// internet, where each person asks and nobody sees anything before the host's Allow. No room, no
// seats, nothing listed. The PS5 needs nothing for it beyond the Remote Play the stream runs on (not
// even the helper), and the friend's browser plays it.
//
// Its words are the `share_screen*` texts below, nothing else.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Eye, Gamepad2, Globe, MonitorUp, RefreshCw, Share2, Wifi, X } from "lucide-react";

import { Button } from "../../components";
import { writeClipboard } from "../../lib/clipboard";
import { useTr } from "../../state/lang";
import { netInviteNote } from "./NetworkChoice";
import { kickPad, openPadLink, padInternet, phoneName, QrCode, watchUrl, type PadLinkState } from "./PhonePads";

/** Who the link is for: a device on this network, or a friend anywhere (over the internet). */
export type ShareTo = "near" | "away";

export function shareScreenText(tr: ReturnType<typeof useTr>): string {
  return tr("share_screen", undefined, "Share your screen");
}

export function ShareScreenPanel({
  consoleHost,
  consoleName,
  to,
  streaming,
  playing,
  onPick,
  onPlayTogether,
  link,
  onLink,
  onClose,
}: {
  consoleHost: string | null;
  consoleName: string;
  /** What was picked; null: not yet. Nothing is made, started or sent before that press. */
  to: ShareTo | null;
  /** The stream is on, or on its way. */
  streaming: boolean;
  /** Its picture plays: the link can be made. */
  playing: boolean;
  /** One of the two pressed: the stream starts when none runs, then the link shows here. */
  onPick: (to: ShareTo) => void;
  /** "Play together": on to the Play Room's own screen; nothing opens or starts by this press. */
  onPlayTogether: () => void;
  link: PadLinkState;
  onLink: (s: PadLinkState) => void;
  onClose: () => void;
}) {
  const tr = useTr();
  const [why, setWhy] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const asking = useRef(false);
  const make = async (kind: ShareTo, renew = false) => {
    if (asking.current) return;
    asking.current = true;
    setWhy(null);
    try {
      const s = await openPadLink(true, consoleHost);
      if (s) onLink(s);
      if (!s) return setWhy("engine");
      if (kind === "near") return setWhy(s.url ? null : "no_address");
      const net = await padInternet(consoleHost, renew);
      setWhy(net.error);
      if (net.state) onLink(net.state);
    } finally {
      asking.current = false;
    }
  };
  const ready = !!to && playing;
  useEffect(() => {
    if (ready && to) void make(to);
    // make reads the latest props; a pick, or the picture coming up, starts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, to]);

  const base = !ready || why ? null : to === "away" ? (link.internet?.url ?? null) : link.url;
  const url = base ? watchUrl(base) : null;
  const netNote = ready && to === "away" ? netInviteNote(tr, why, link.internet) : null;
  const watching = link.pads.filter((p) => p.watch);
  const copy = async () => {
    if (url && (await writeClipboard(url))) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  const choosing = !to || !streaming;
  return (
    <section
      aria-labelledby="share-screen-title"
      className="space-y-3 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-4"
      data-testid="share-screen-panel"
    >
      <div className="flex items-center gap-2">
        <MonitorUp size={16} aria-hidden />
        <h3 id="share-screen-title" className="flex-1 text-sm font-semibold">
          {shareScreenText(tr)}
        </h3>
        <button type="button" onClick={onClose} aria-label={tr("rp_phone_close", undefined, "Close")} className="rounded p-1 hover:bg-[var(--color-surface-3)]">
          <X size={16} />
        </button>
      </div>
      {choosing ? (
        <div className="space-y-2">
          <p className="text-sm font-medium">{tr("share_can_what", undefined, "What can your friend do?")}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Choice
              icon={<Eye size={16} aria-hidden />}
              title={tr("share_just_watch", undefined, "Just watch")}
              body={tr("share_just_watch_body", undefined, "They see and hear your game.")}
              testId="share-just-watch"
            >
              <p className="text-xs text-[var(--color-muted)]">{tr("share_screen_who", undefined, "Who is it for?")}</p>
              <div className="grid gap-2">
                <Button variant="secondary" size="sm" className="w-full" leftIcon={<Wifi size={14} />} onClick={() => onPick("near")} data-testid="share-screen-near">
                  {tr("share_screen_near", undefined, "Someone on this network")}
                </Button>
                <Button variant="secondary" size="sm" className="w-full" leftIcon={<Globe size={14} />} onClick={() => onPick("away")} data-testid="share-screen-away">
                  {tr("share_screen_away", undefined, "A friend somewhere else")}
                </Button>
              </div>
              {!streaming && (
                <p className="text-xs text-[var(--color-muted)]" data-testid="share-screen-starts">
                  {tr("share_screen_starts", { console: consoleName }, `This starts Play on ${consoleName}; the link shows here as soon as the picture does.`)}
                </p>
              )}
            </Choice>
            <Choice
              icon={<Gamepad2 size={16} aria-hidden />}
              title={tr("share_play_together", undefined, "Play together")}
              body={tr("share_play_together_body", undefined, "They see and hear your game and can play too, right in their browser.")}
              testId="share-play-together"
            >
              {/* A Play Room: its own screen says who gets in, before anything opens. */}
              <Button variant="secondary" size="sm" className="w-full" leftIcon={<Gamepad2 size={14} />} onClick={onPlayTogether} data-testid="share-play-together-go">
                {tr("share_play_together", undefined, "Play together")}
              </Button>
            </Choice>
          </div>
        </div>
      ) : (
        <>
      <p className="text-sm text-[var(--color-muted)]">
        {tr(
          "share_screen_intro",
          undefined,
          "Get a link to send. Whoever opens it sees and hears your game in their browser; they don't play. Nothing to install, for them or on your PS5.",
        )}
      </p>
        <div className="flex flex-wrap items-start gap-4">
          {url && <QrCode text={url} size={144} testId="share-screen-qr" label={tr("rp_phone_qr", undefined, "QR code for the phone's camera")} />}
          <div className="min-w-0 flex-1 basis-[16rem] space-y-2 text-sm">
            <p data-testid="share-screen-who-sees">
              {to === "away"
                ? tr(
                    "share_screen_away_note",
                    undefined,
                    "Only people you send this link to can ask, up to 4 at once, and nobody sees anything until you press Allow. It isn't listed anywhere.",
                  )
                : tr("share_screen_near_note", undefined, "Anyone on your network with this link can watch, up to 4 at once. It doesn't work from anywhere else.")}
            </p>
            {url ? (
              <>
                <p className="break-all font-mono text-xs text-[var(--color-muted)]" data-testid="share-screen-url">
                  {url}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="primary" leftIcon={copied ? <Check size={14} /> : <Copy size={14} />} onClick={() => void copy()} data-testid="share-screen-copy">
                    {copied ? tr("pt_copied", undefined, "Copied") : tr("pt_copy", undefined, "Copy link")}
                  </Button>
                  {canShare && (
                    <Button size="sm" variant="secondary" leftIcon={<Share2 size={14} />} onClick={() => void navigator.share({ title: shareScreenText(tr), url }).catch(() => {})} data-testid="share-screen-share">
                      {tr("pt_share", undefined, "Share")}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void openPadLink(false, consoleHost).then((s) => s && onLink(s));
                      onClose();
                    }}
                    data-testid="share-screen-stop"
                  >
                    {/* The link is the phones' too: said when one plays through it. */}
                    {link.pads.some((p) => !p.watch)
                      ? tr("rp_phone_stop", undefined, "Close the link (every phone stops)")
                      : tr("share_screen_stop", undefined, "Stop sharing")}
                  </Button>
                </div>
              </>
            ) : why ? (
              <div className="space-y-2">
                {to === "near" && (
                  <p className="text-xs text-[var(--color-warn)]" data-testid="share-screen-failed">
                    {tr("pt_new_link_failed", undefined, "A new link could not be made. Try again.")}
                  </p>
                )}
                <Button size="sm" variant="secondary" leftIcon={<RefreshCw size={14} />} onClick={() => to && void make(to)} data-testid="share-screen-retry">
                  {tr("join_retry", undefined, "Try again")}
                </Button>
              </div>
            ) : (
              <p className="text-xs text-[var(--color-muted)]" role="status">
                …
              </p>
            )}
            {netNote && (
              <p className={`text-xs ${netNote.tone === "warn" ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`} data-testid="share-screen-net-note">
                {netNote.text}
              </p>
            )}
            {watching.length > 0 && (
              <ul className="space-y-1" data-testid="share-screen-watching">
                {watching.map((p) => (
                  <li key={p.id} className="flex items-center gap-2 text-sm">
                    <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--color-good)]" />
                    <span className="min-w-0 flex-1 truncate">
                      {phoneName(tr, p.name)} · {tr("rp_watch_watching", undefined, "watching")}
                    </span>
                    <Button size="sm" variant="ghost" onClick={() => void kickPad(p.id)}>
                      {tr("rp_phone_kick", undefined, "Disconnect")}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        </>
      )}
    </section>
  );
}

function Choice({ icon, title, body, testId, children }: { icon: ReactNode; title: string; body: string; testId: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] p-3" data-testid={testId}>
      <p className="flex items-center gap-2 text-sm font-semibold">
        {icon}
        {title}
      </p>
      <p className="text-sm text-[var(--color-muted)]">{body}</p>
      <div className="mt-auto space-y-2">{children}</div>
    </div>
  );
}
