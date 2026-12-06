import type { ReactNode } from "react";

import type { LockedRoom } from "../lib/room/rooms";
import { useTr } from "../state/lang";
import { LockedRoomView } from "./RoomCardView";

type Tr = ReturnType<typeof useTr>;

/** "3 private games running now · 7 players". */
export function privateSummaryText(tr: Tr, s: { rooms: number; players: number }): string {
  const games =
    s.rooms === 1
      ? tr("rooms_private_games_one", undefined, "1 private game running now")
      : tr("rooms_private_games", { n: s.rooms }, `${s.rooms} private games running now`);
  const players = s.players === 1 ? tr("rooms_private_players_one", undefined, "1 player") : tr("rooms_private_players", { n: s.players }, `${s.players} players`);
  return `${games} · ${players}`;
}

/**
 * The Rooms list's Private tab: only that people are playing on the hub. A line with how many
 * private games run and their players, then their locked cards (the game or "Private room", the
 * players and the time open): no filters, no sort, and nothing on a card to press. A private room
 * is joined with its host's code (`onCode`), never from here.
 */
export function RoomsPrivate({
  summary,
  locked,
  loaded,
  dark,
  onCode,
  status,
  more,
  testId,
}: {
  summary: { rooms: number; players: number };
  locked: LockedRoom[];
  /** A list was read (the empty state is only for a list that came back empty). */
  loaded: boolean;
  dark: boolean;
  onCode?: () => void;
  /** Refresh, "Updated … ago", loading and "can't reach" (the same row as the Public tab's). */
  status: ReactNode;
  more: ReactNode;
  testId: string;
}) {
  const tr = useTr();
  const muted = dark ? "text-white/60" : "text-[var(--color-muted)]";
  return (
    <div className="space-y-3" data-testid={`${testId}-private`}>
      <p className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ${muted}`}>
        <span data-testid={`${testId}-private-note`}>{tr("rooms_private_note", undefined, "Private rooms need the host's room code to join.")}</span>
        {onCode && (
          <button
            type="button"
            className={`rounded-full px-2.5 py-1 text-xs ${dark ? "bg-white/10" : "border border-[var(--color-border)]"}`}
            onClick={onCode}
            data-testid={`${testId}-private-code`}
          >
            {tr("rooms_enter_code", undefined, "Enter a room code")}
          </button>
        )}
      </p>
      {status}
      {loaded && (
        <p className="text-sm font-medium" data-testid={`${testId}-private-summary`}>
          {privateSummaryText(tr, summary)}
        </p>
      )}
      {loaded && locked.length === 0 && (
        <p className={`text-sm ${muted}`} data-testid={`${testId}-private-empty`}>
          {tr("rooms_private_none", undefined, "No private games right now.")}
        </p>
      )}
      {locked.length > 0 && (
        <ul className="space-y-2" data-testid={`${testId}-private-list`}>
          {locked.map((l) => (
            <LockedRoomView key={l.lid} room={l} dark={dark} />
          ))}
        </ul>
      )}
      {more}
    </div>
  );
}
