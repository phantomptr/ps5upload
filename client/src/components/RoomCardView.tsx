import type { ReactNode } from "react";
import { Lock } from "lucide-react";

import { regionLabel } from "../lib/room/regionText";
import { versionForProto, type CardAction, type Expected, type LockedRoom, type RoomCard, type WatchAction } from "../lib/room/rooms";
import { languageName } from "../lib/languageNames";
import { useTr } from "../state/lang";
import { PingBars } from "./PingBars";

type Tr = ReturnType<typeof useTr>;

/** A card's button in words (design 7.0). */
export function cardActionText(tr: Tr, a: CardAction, proto = 2): string {
  switch (a) {
    case "join":
      return tr("rooms_join", undefined, "Join");
    case "ask":
      return tr("rooms_ask", undefined, "Ask to join");
    case "full":
      return tr("rooms_full", undefined, "Full");
    case "update": {
      const v = versionForProto(Math.max(2, proto));
      return tr("rooms_update_to_join", { v }, `Update to join (needs PS5Upload ${v} or newer)`);
    }
    case "host_old":
      return tr("rooms_host_old", undefined, "The host needs to update PS5Upload");
  }
}

/** "2/4 players" and "1/2 viewers" for a room that takes viewers; the bare "2/4" (as before
 *  viewers) for one that takes none. */
export function roomCounts(tr: Tr, c: { inRoom: number; size: number; viewersIn: number; viewersMax: number }): string[] {
  if (c.viewersMax <= 0) return [`${c.inRoom}/${c.size}`];
  return [
    tr("rooms_players_n", { n: c.inRoom, max: c.size }, `${c.inRoom}/${c.size} players`),
    tr("rooms_viewers_n", { n: c.viewersIn, max: c.viewersMax }, `${c.viewersIn}/${c.viewersMax} viewers`),
  ];
}

/**
 * One room card (design 7.0), never more than three lines of facts:
 * `[cover] Room name · Host · tag` / `Game · 2/4 · 🔒 · English · Europe West` / ping + buttons.
 * Used by the app's Rooms browser and the website's Rooms page (`dark`).
 */
export function RoomCardView({
  card,
  expected,
  action,
  onAction,
  watch = null,
  onWatch,
  onDetails,
  cover,
  art,
  dark = false,
  extra,
  focused = false,
}: {
  card: RoomCard;
  expected: Expected | null;
  action: CardAction;
  onAction: () => void;
  /** Watching this room (no seat): offered when a viewer's place is free ("watch"). */
  watch?: WatchAction;
  onWatch?: () => void;
  onDetails?: () => void;
  /** The cover, drawn by this device from its own artwork (never from the hub). */
  cover?: ReactNode;
  /** The game's cover as a blur, a picture this device made from the host's blur code
   *  (lib/room/roomArt.ts `artImage`); shown when there is no `cover`. */
  art?: string | null;
  dark?: boolean;
  /** A line under the facts (friends: "Locked"). */
  extra?: ReactNode;
  focused?: boolean;
}) {
  const tr = useTr();
  const muted = dark ? "text-white/60" : "text-[var(--color-muted)]";
  const facts = [
    card.game?.title ?? null,
    ...roomCounts(tr, card),
    languageName(card.lang),
    card.region ? regionLabel(tr, card.region) : null,
  ].filter(Boolean);
  const disabled = action === "full" || action === "update" || action === "host_old";
  const canWatch = watch === "watch" && !!onWatch;
  // No seat is free but a viewer's place is: watching is what this card offers.
  const watchMain = canWatch && action === "full";
  const watchLabel = tr("rooms_watch_ask", undefined, "Ask to watch");
  const btn = dark
    ? "rounded-full bg-white max-w-full truncate whitespace-nowrap px-3 py-1.5 text-xs font-semibold text-black disabled:opacity-40"
    : "rounded-full bg-[var(--color-accent-solid)] max-w-full truncate whitespace-nowrap px-3 py-1.5 text-xs font-semibold text-[var(--color-on-accent,#fff)] disabled:opacity-40";
  const ghost = dark ? "rounded-full bg-white/15 max-w-full truncate whitespace-nowrap px-3 py-1.5 text-xs" : "rounded-full border border-[var(--color-border)] max-w-full truncate whitespace-nowrap px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)]";
  return (
    <li
      className={`flex gap-3 rounded-lg p-2.5 ${dark ? "bg-white/5" : "border border-[var(--color-border)] bg-[var(--color-surface)]"} ${
        focused ? "ring-2 ring-[var(--color-accent)]" : ""
      } ${action === "full" && !watchMain ? "opacity-70" : ""}`}
      data-testid="room-card"
      data-room={card.room}
      data-action={action}
      data-watch={watch ?? undefined}
    >
      <div className={`flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-md ${dark ? "bg-white/10" : "bg-[var(--color-surface-3)]"}`}>
        {cover ??
          (art ? (
            // 32 x 32 pixels scaled up smoothly: the blur is the point.
            <img src={art} alt="" draggable={false} className="h-full w-full object-cover" data-testid="room-card-art" />
          ) : (
            <span className="text-lg font-bold opacity-60">{(card.game?.title ?? card.name).slice(0, 1).toUpperCase()}</span>
          ))}
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="truncate text-sm font-semibold" data-testid="room-card-title">
          {card.name}
          <span className={`font-normal ${muted}`}>
            {" · "}
            {card.host}
            {card.tag ? ` ${card.tag.toUpperCase()}` : ""}
          </span>
        </p>
        <p className={`flex flex-wrap items-center gap-x-1.5 text-xs ${muted}`} data-testid="room-card-facts">
          {facts.join(" · ")}
          {card.pw && (
            <span title={tr("rooms_needs_password", undefined, "Needs a password")} data-testid="room-card-lock">
              <Lock size={11} aria-label={tr("rooms_needs_password", undefined, "Needs a password")} />
            </span>
          )}
          {action === "full" && (
            <span className="font-medium" data-testid="room-card-full">
              {watchMain ? tr("rooms_full_watch", undefined, "Full. You can still watch.") : tr("rooms_full", undefined, "Full")}
            </span>
          )}
        </p>
        {extra}
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {expected ? (
            <PingBars
              tier={expected.tier}
              ms={expected.ms}
              estimate={expected.kind === "about"}
              measured={expected.kind === "measured"}
              lastTime={expected.kind === "last_time"}
              compact
              testId="room-card-ping"
            />
          ) : (
            <span className={`text-xs ${muted}`}>—</span>
          )}
          <span className="ms-auto flex min-w-0 max-w-full flex-wrap justify-end gap-1.5">
            {onDetails && (
              <button type="button" className={ghost} onClick={onDetails} data-testid="room-card-details">
                {tr("rooms_details", undefined, "Details")}
              </button>
            )}
            {canWatch && (
              <button type="button" className={watchMain ? btn : ghost} onClick={onWatch} data-testid="room-card-watch">
                {watchLabel}
              </button>
            )}
            {!watchMain && (
              <button type="button" className={btn} disabled={disabled} onClick={onAction} data-testid="room-card-action">
                {cardActionText(tr, action, card.proto)}
              </button>
            )}
          </span>
        </div>
      </div>
    </li>
  );
}

/** How long a locked room has been open: "Open for 25 min", "Open for 2 h 5 min". */
export function runningText(tr: Tr, ageS: number): string {
  const min = Math.max(1, Math.floor(ageS / 60));
  if (min < 60) return tr("rooms_running_min", { n: min }, `Open for ${min} min`);
  const h = Math.floor(min / 60);
  const m = min % 60;
  return tr("rooms_running_h", { h, m }, `Open for ${h} h ${m} min`);
}

/**
 * A locked card: a Private room (or a Friends room, to anyone who is not a friend). Greyed out,
 * a lock where the cover goes, the game if its host shows one, the players and how long it has
 * been open. Nothing to press: there is no way in from the list.
 */
export function LockedRoomView({ room, dark = false }: { room: LockedRoom; dark?: boolean }) {
  const tr = useTr();
  const muted = dark ? "text-white/60" : "text-[var(--color-muted)]";
  const facts = [tr("rooms_players_n", { n: room.inRoom, max: room.size }, `${room.inRoom}/${room.size} players`), runningText(tr, room.ageS)];
  return (
    <li
      className={`flex gap-3 rounded-lg p-2.5 opacity-60 ${dark ? "bg-white/5" : "border border-dashed border-[var(--color-border)] bg-[var(--color-surface)]"}`}
      data-testid="room-locked"
      aria-disabled="true"
    >
      <div className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-md ${dark ? "bg-white/10" : "bg-[var(--color-surface-3)]"}`}>
        <Lock size={20} aria-hidden />
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="truncate text-sm font-semibold" data-testid="room-locked-title">
          {room.game?.title ?? tr("rooms_private_room", undefined, "Private room")}
        </p>
        <p className={`text-xs ${muted}`} data-testid="room-locked-facts">
          {facts.join(" · ")}
        </p>
        <p className={`flex items-center gap-1 text-xs ${muted}`}>
          <Lock size={11} aria-hidden />
          {tr("rooms_locked_note", undefined, "Private. Only the host can let people in.")}
        </p>
      </div>
    </li>
  );
}
