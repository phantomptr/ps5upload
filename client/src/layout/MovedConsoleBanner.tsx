import { ArrowRightLeft } from "lucide-react";

import { Button } from "../components";
import { moveEngineQueue } from "../api/engineQueue";
import { useConnectionStore } from "../state/connection";
import { useTr } from "../state/lang";
import { useMovedConsoleStore } from "../state/movedConsole";
import { selectConsoleByAddress } from "../state/roster";
import { useUploadQueueStore } from "../state/uploadQueue";
import { hostOf } from "../lib/addr";

export interface MovedConsoleBannerViewProps {
  offer: { from: string; to: string } | null;
  activeHost: string;
  onSwitch: (to: string) => void;
  onDismiss: () => void;
}

export function MovedConsoleBannerView({
  offer,
  activeHost,
  onSwitch,
  onDismiss,
}: MovedConsoleBannerViewProps) {
  const tr = useTr();
  if (!offer || hostOf(offer.from) !== hostOf(activeHost)) return null;
  return (
    <div className="mx-3 mt-3 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-accent-soft)] px-4 py-2.5 backdrop-blur-xl md:mx-5 text-[var(--color-text)]">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <ArrowRightLeft size={18} className="mt-0.5 shrink-0 text-[var(--color-accent)]" />
          <p className="text-sm">
            <span className="font-medium">
              {tr(
                "moved_console_title",
                { to: offer.to },
                `Your PS5 now answers at ${offer.to}.`,
              )}
            </span>{" "}
            {tr(
              "moved_console_body",
              { from: offer.from },
              `It is the same console, but its address on your network changed (it was ${offer.from}).`,
            )}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button size="sm" variant="primary" onClick={() => onSwitch(offer.to)}>
            {tr("moved_console_switch", { to: offer.to }, `Switch to ${offer.to}`)}
          </Button>
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            {tr("moved_console_dismiss", undefined, "Dismiss")}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** The active console's banner. */
export default function MovedConsoleBanner() {
  const host = useConnectionStore((s) => s.host);
  const offer = useMovedConsoleStore((s) => s.offer);
  return (
    <MovedConsoleBannerView
      offer={offer}
      activeHost={host}
      onSwitch={(to) => {
        useMovedConsoleStore.setState({ offer: null });
        // The address before the switch: the rows still name it.
        if (offer) {
          useUploadQueueStore.getState().followMovedConsole(offer.from, to);
          void moveEngineQueue(hostOf(offer.from), hostOf(to));
        }
        selectConsoleByAddress(to);
      }}
      onDismiss={() => useMovedConsoleStore.setState({ offer: null })}
    />
  );
}
