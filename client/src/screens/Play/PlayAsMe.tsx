import { useState } from "react";
import { Check, Copy, KeyRound, X } from "lucide-react";
import { Button } from "../../components";
import { writeClipboard } from "../../lib/clipboard";
import { useTr } from "../../state/lang";
import { joinApi, type JoinHostState, type OwnerLink } from "./playTogetherState";

/** "Playing as you from <device>", "Not opened yet"…: what the host sees about their own link. */
export function ownerLinkLine(tr: ReturnType<typeof useTr>, link: OwnerLink): string {
  if (link.guest) {
    const device = link.guest.name || tr("pt_owner_device", undefined, "your device");
    return tr("pt_owner_playing", { device }, `Playing as you from ${device}`);
  }
  return link.opened
    ? tr("pt_owner_idle", undefined, "Nobody is on it right now. It works only on the device that opened it first.")
    : tr("pt_owner_unopened", undefined, "Not opened yet. Open it on your own device.");
}

/**
 * "Play as me": a private link the host opens on their own device (a car's browser, a laptop) to
 * play as themselves: Player 1, their own account, their own controller's place. Separate from
 * the room's invite, with a plain warning before it is made, and End at any time. The engine
 * enforces all of it (join.rs `OwnerLink`); this only asks and shows.
 */
export interface PlayAsMeViewProps {
  link: OwnerLink | null;
  /** The warning is up, waiting for "Make my link". */
  asking: boolean;
  busy: boolean;
  failed: boolean;
  copied: boolean;
  onStart: () => void;
  onMake: () => void;
  onCancel: () => void;
  onEnd: () => void;
  onCopy: () => void;
}

/** What [`PlayAsMe`] draws, from its state (tests render this). */
export function PlayAsMeView({ link, asking, busy, failed, copied, onStart, onMake, onCancel, onEnd, onCopy }: PlayAsMeViewProps) {
  const tr = useTr();
  return (
    <div className="space-y-2 rounded-lg border border-[var(--color-border)] p-3" data-testid="pt-owner">
      <p className="flex items-center gap-1.5 text-sm font-medium">
        <KeyRound size={14} aria-hidden />
        {tr("pt_owner_title", undefined, "Play as me")}
      </p>
      {link ? (
        <>
          <p className="break-all font-mono text-xs" data-testid="pt-owner-url">
            {link.url}
          </p>
          <p className={`text-xs ${link.guest ? "font-medium" : "text-[var(--color-muted)]"}`} data-testid="pt-owner-status">
            {ownerLinkLine(tr, link)}
          </p>
          {link.works === "wifi" && (
            <p className="text-xs text-[var(--color-muted)]" data-testid="pt-owner-wifi">
              {tr("pt_owner_wifi", undefined, "This link works on your Wi-Fi only right now.")}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" leftIcon={copied ? <Check size={14} /> : <Copy size={14} />} onClick={onCopy} data-testid="pt-owner-copy">
              {copied ? tr("pt_copied", undefined, "Copied") : tr("pt_copy", undefined, "Copy link")}
            </Button>
            {/* Never disabled by a call in flight: End must always be there to press. */}
            <Button size="sm" variant="danger" leftIcon={<X size={14} />} onClick={onEnd} data-testid="pt-owner-end">
              {tr("pt_owner_end", undefined, "End")}
            </Button>
          </div>
        </>
      ) : asking ? (
        <div className="space-y-2" role="alertdialog" aria-labelledby="pt-owner-warning" data-testid="pt-owner-confirm">
          <p id="pt-owner-warning" className="text-sm text-[var(--color-warn)]" data-testid="pt-owner-warning">
            {tr(
              "pt_owner_warning",
              undefined,
              "Whoever opens this link controls your PS5 as you, with your account. Only open it on your own devices. You can end it any time.",
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" onClick={onMake} disabled={busy} data-testid="pt-owner-make">
              {tr("pt_owner_make", undefined, "Make my link")}
            </Button>
            <Button size="sm" variant="ghost" onClick={onCancel} data-testid="pt-owner-cancel">
              {tr("cancel", undefined, "Cancel")}
            </Button>
          </div>
        </div>
      ) : (
        <Button size="sm" variant="secondary" onClick={onStart} data-testid="pt-owner-start">
          {tr("pt_owner_button", undefined, "Play as me (private link)")}
        </Button>
      )}
      {failed && (
        <p className="text-xs text-[var(--color-warn)]" role="status" data-testid="pt-owner-failed">
          {tr("pt_owner_failed", undefined, "That didn't work. Try again.")}
        </p>
      )}
    </div>
  );
}

/**
 * "Play as me": a private link the host opens on their own device (a car's browser, a laptop) to
 * play as themselves: Player 1, their own account, their own controller's place. Separate from
 * the room's invite, with a plain warning before it is made, and End at any time. The engine
 * enforces all of it (join.rs `OwnerLink`); this only asks and shows.
 */
export function PlayAsMe({ addr, state, onState }: { addr: string; state: JoinHostState; onState: (s: JoinHostState) => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const link = state.ownerLink ?? null;
  const make = async () => {
    setBusy(true);
    try {
      const r = await joinApi.ownerLink(addr);
      setFailed(!r.state);
      if (r.state) onState(r.state);
      setAsking(false);
    } finally {
      setBusy(false);
    }
  };
  const end = async () => {
    const r = await joinApi.ownerEnd(addr);
    setFailed(!r.state);
    if (r.state) onState(r.state);
  };
  const copy = async () => {
    if (link && (await writeClipboard(link.url))) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <PlayAsMeView
      link={link}
      asking={asking}
      busy={busy}
      failed={failed}
      copied={copied}
      onStart={() => setAsking(true)}
      onMake={() => void make()}
      onCancel={() => setAsking(false)}
      onEnd={() => void end()}
      onCopy={() => void copy()}
    />
  );
}
