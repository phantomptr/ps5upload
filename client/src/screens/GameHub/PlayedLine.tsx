import { Clock } from "lucide-react";

import { formatDate, formatDuration } from "../../lib/formatDate";
import { shownSeconds, type KeptTitle } from "../../state/keptPlay";
import { useTr } from "../../state/lang";

/**
 * The game's play on the selected console in one line: total time and when it was last played
 * (what the Game Activity screen used to list). `kept` is the whole play time on that PS5, through
 * reinstalls and as the user set it; the PS5's own count is added when it tells a different story.
 * `seconds`/`lastSeenMs` are the helper's tracked numbers (or the app's own count), whose time
 * stands in when nothing is kept. `onEdit` offers to set the total.
 * Nothing at all is rendered for a game with no play on record that can't be given one.
 */
export function PlayedLine({
  seconds,
  lastSeenMs,
  kept,
  onEdit,
}: {
  seconds: number | undefined;
  lastSeenMs: number | undefined;
  kept: KeptTitle | undefined;
  onEdit?: () => void;
}) {
  const tr = useTr();
  const total = shownSeconds(kept, seconds) ?? 0;
  const parts: string[] = [];
  if (total > 0) parts.push(tr("game_hub_played_time", { time: formatDuration(total) }, "Played {time}"));
  if (lastSeenMs) {
    parts.push(tr("game_hub_last_played_on", { date: formatDate(new Date(lastSeenMs), "date") }, "Last played {date}"));
  }
  // Both counts, and more than a minute apart.
  if (kept && kept.secs > 0 && Math.abs(kept.secs - total) >= 60) {
    parts.push(
      tr("game_hub_played_console", { time: formatDuration(kept.secs) }, "{time} by the console's own count"),
    );
  }
  if (parts.length === 0 && !onEdit) return null;
  const what = tr("play_card_title", undefined, "Play time");
  const edit = tr("conn_edit", undefined, "Edit");
  return (
    <p className="mt-3 flex items-center gap-1.5 text-sm text-[var(--color-muted)]" data-testid="game-played">
      <Clock size={14} className="shrink-0" aria-hidden />
      <span className="min-w-0">{parts.length > 0 ? parts.join(" · ") : `${what}: —`}</span>
      {onEdit && (
        <button
          type="button"
          onClick={onEdit}
          aria-label={`${what}: ${edit}`}
          className="shrink-0 rounded px-1 font-medium text-[var(--color-text)] underline underline-offset-2"
          data-testid="game-played-edit"
        >
          {edit}
        </button>
      )}
    </p>
  );
}
