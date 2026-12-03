import { Globe } from "lucide-react";
import { Link } from "react-router";

import { ROOMS_ROUTE } from "../layout/navItems";
import { showOpenCounts, useOpenRoomCounts, type OpenCounts } from "../lib/room/openCounts";
import { getEngineUrl, useEngineStore } from "../state/engine";
import { useTr } from "../state/lang";

/** "Rooms open now: 3 public · 1 private" ("12+" when the list has more pages). */
export function openCountsText(tr: ReturnType<typeof useTr>, c: OpenCounts): string {
  const pub = c.more ? `${c.public}+` : String(c.public);
  return tr("rooms_open_now", { public: pub, private: c.private }, `Rooms open now: ${pub} public · ${c.private} private`);
}

/** The line itself, for counts already read (null, or none open: nothing). */
export function RoomsOpenLineView({ counts, testId }: { counts: OpenCounts | null; testId: string }) {
  const tr = useTr();
  if (!showOpenCounts(counts)) return null;
  return (
    <p className="text-sm" data-testid={testId}>
      <Link
        to={ROOMS_ROUTE}
        className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--radius-field)] text-[var(--color-accent)] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)] max-md:min-h-11"
        data-testid={`${testId}-link`}
      >
        <Globe size={14} aria-hidden className="shrink-0" />
        <span className="min-w-0 break-words">{openCountsText(tr, counts)}</span>
      </Link>
    </p>
  );
}

/**
 * Home and Play: how many rooms are open now, a link to the Rooms list. Hidden while nothing is
 * known (the hub not reached through this engine, rooms off) and when none are open.
 */
export function RoomsOpenLine({ testId }: { testId: string }) {
  // Follows a change of engine in Settings (the address itself comes from getEngineUrl, which
  // knows where this device's engine really started).
  useEngineStore((s) => s.engineUrl);
  const counts = useOpenRoomCounts(getEngineUrl());
  return <RoomsOpenLineView counts={counts} testId={testId} />;
}
