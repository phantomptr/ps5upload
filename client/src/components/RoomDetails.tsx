import { useEffect, useState } from "react";

import { tierLabel } from "../join/routeTier";
import { carriesStream, streamParts, type RoomPreview } from "../lib/room/preview";
import { type HubMiss } from "../lib/room/hubRooms";
import { hubMissText } from "../lib/room/hubRoomsText";
import { regionLabel } from "../lib/room/regionText";
import type { Expected, RoomCard, WatchAction } from "../lib/room/rooms";
import type { NetTier } from "../lib/room/netWhy";
import { netTierLabel } from "../lib/room/netWhyText";
import { roomCounts } from "./RoomCardView";
import { useTr } from "../state/lang";
import { PingBars } from "./PingBars";

type Tr = ReturnType<typeof useTr>;

function approvalText(tr: Tr, a: RoomPreview["room"]["approval"]): string {
  switch (a) {
    case "friends":
      return tr("rooms_approval_friends", undefined, "People the host played with get in without asking; others ask");
    case "password":
      return tr("rooms_approval_password", undefined, "The password lets you in without asking");
    case "anyone":
      return tr("rooms_approval_anyone", undefined, "Anyone can come in");
    default:
      return tr("rooms_approval_ask", undefined, "Asks the host");
  }
}

/**
 * A room's Details before joining (design 6.4): the host, game, players with their seats and
 * quality, the stream, how long they've played, how people get in, and the viewer's own expected
 * connection ("measured" on a direct way, else "about"). `load` fetches the host's preview.
 */
export function RoomDetails({
  card,
  expected,
  load,
  downKbps = null,
  dark = false,
  myNet = "unknown",
  onAsk,
  askLabel,
  askDisabled = false,
  watch = null,
  onWatch,
}: {
  card: RoomCard;
  expected: Expected | null;
  load: () => Promise<RoomPreview | HubMiss>;
  /** This viewer's measured download (a direct way), for "Your connection can carry this stream". */
  downKbps?: number | null;
  dark?: boolean;
  /** This device's own connection (the apps: their engine's check). */
  myNet?: NetTier;
  onAsk: () => void;
  askLabel: string;
  /** Nothing to ask for (the room is full, or one side must update). */
  askDisabled?: boolean;
  /** Watching this room, as its card offers it. */
  watch?: WatchAction;
  onWatch?: () => void;
}) {
  const tr = useTr();
  const [p, setP] = useState<RoomPreview | HubMiss | null>(null);
  useEffect(() => {
    let alive = true;
    void load().then((r) => alive && setP(r));
    return () => {
      alive = false;
    };
  }, [load]);
  const muted = dark ? "text-white/60" : "text-[var(--color-muted)]";
  const preview = p && typeof p === "object" ? p : null;
  const carries = preview?.stream ? carriesStream(downKbps, preview.stream.kbps) : null;
  // Both counts, newest first: the host's own answer, else the card's.
  const seen = preview && preview.room.viewers[1] > 0 ? preview.room.viewers : [card.viewersIn, card.viewersMax];
  const counts = seen[1] > 0 ? roomCounts(tr, { inRoom: card.inRoom, size: card.size, viewersIn: seen[0], viewersMax: seen[1] }) : null;
  const canWatch = watch === "watch" && !!onWatch;
  const main = dark
    ? "w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black disabled:opacity-40"
    : "w-full rounded-full bg-[var(--color-accent-solid)] py-2 text-sm font-semibold text-[var(--color-on-accent,#fff)] disabled:opacity-40";
  const second = dark ? "w-full rounded-full bg-white/15 py-2.5 text-sm font-semibold" : "w-full rounded-full border border-[var(--color-border)] py-2 text-sm font-semibold";
  return (
    <div className="space-y-3 text-sm" data-testid="room-details">
      <div>
        <p className="text-base font-semibold">{card.name}</p>
        <p className={muted}>
          {card.host} {card.tag.toUpperCase()}
          {card.region ? ` · ${regionLabel(tr, card.region)}` : ""}
        </p>
      </div>
      <p className="flex flex-wrap items-center gap-2" data-testid="room-details-you">
        <span className={muted}>{tr("rooms_your_connection", { host: card.host }, `Your connection to ${card.host}`)}</span>
        {expected ? (
          <PingBars
            tier={expected.tier}
            ms={expected.ms}
            estimate={expected.kind === "about"}
            measured={expected.kind === "measured"}
            lastTime={expected.kind === "last_time"}
          />
        ) : (
          <span>—</span>
        )}
      </p>
      <p className={`text-xs ${muted}`} data-testid="room-details-net" data-net={card.net}>
        {tr("rooms_host_net", { word: netTierLabel(tr, card.net) }, `Host's connection: ${netTierLabel(tr, card.net)}`)}
      </p>
      {myNet === "strict" && (card.net === "moderate" || card.net === "strict") && (
        <p className="text-xs text-amber-500" data-testid="room-details-net-warn">
          {tr("rooms_host_net_warn", undefined, "Your router is strict and this host has no open port, so you may not get through.")}
        </p>
      )}
      {expected?.kind === "about" && card.region && (
        <p className={`text-xs ${muted}`}>{tr("rooms_estimate_note", undefined, "An estimate from where you both are. You see the real number once you're in.")}</p>
      )}
      {counts && (
        <p data-testid="room-details-counts">
          {counts.join(" · ")}
          {askDisabled && canWatch ? ` · ${tr("rooms_full_watch", undefined, "Full. You can still watch.")}` : ""}
        </p>
      )}
      {p === null && <p className={muted}>{tr("rooms_details_loading", undefined, "Getting the details…")}</p>}
      {typeof p === "string" && (
        <p className={muted} data-testid="room-details-miss" data-why={p}>
          {p === "no_answer" || p === "needs_direct" ? hubMissText(tr, p) : tr("rooms_details_old", undefined, "More details need the host to update PS5Upload.")}
        </p>
      )}
      {preview && (
        <>
          {preview.game && (
            <p data-testid="room-details-game">
              <span className={muted}>{tr("rooms_game", undefined, "Game")}: </span>
              {preview.game.title}
              {preview.game.players ? ` · ${tr("rooms_game_players", { n: preview.game.players }, `${preview.game.players} players`)}` : ""}
            </p>
          )}
          {preview.players.length > 0 && (
            <ul className="space-y-1" data-testid="room-details-players">
              {preview.players.map((pl) => (
                <li key={`${pl.seat}-${pl.name}`} className="flex items-center gap-2">
                  <span className={`w-6 text-xs ${muted}`}>{pl.seat || "·"}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {pl.name}
                    {pl.kind === "host" ? ` (${tr("rooms_host", undefined, "host")})` : ""}
                  </span>
                  {pl.tier && <PingBars compact tier={pl.tier} ms={pl.rttMs} testId="room-details-player-ping" />}
                </li>
              ))}
            </ul>
          )}
          {preview.stream && (
            <p data-testid="room-details-stream">
              <span className={muted}>{tr("rooms_stream", undefined, "Stream")}: </span>
              {streamParts(preview.stream).join(" · ")}
              {preview.stream.hdr ? " · HDR" : ""}
            </p>
          )}
          {carries != null && (
            <p className={carries ? muted : "text-amber-500"} data-testid="room-details-carries">
              {carries
                ? tr("rooms_carries", undefined, "Your connection can carry this stream")
                : tr("rooms_carries_not", { mbps: Math.round((preview.stream?.kbps ?? 0) / 1000) }, `This stream may be too much for your connection (${Math.round((preview.stream?.kbps ?? 0) / 1000)} Mbps)`)}
            </p>
          )}
          {preview.hostLink?.tier && (
            <p className={`text-xs ${muted}`}>
              {tr("rooms_host_ps5", undefined, "Host's PS5")}: {tierLabel(tr, preview.hostLink.tier)}
            </p>
          )}
          {preview.host.playingForMin != null && (
            <p className={`text-xs ${muted}`}>{tr("room_playing_for", { n: preview.host.playingForMin }, `Playing for ${preview.host.playingForMin} min`)}</p>
          )}
          <p className={`text-xs ${muted}`} data-testid="room-details-approval">
            {approvalText(tr, preview.room.approval)}
          </p>
        </>
      )}
      {/* No seat is free but a viewer's place is: watching comes first. */}
      {canWatch && askDisabled && (
        <button type="button" onClick={onWatch} className={main} data-testid="room-details-watch">
          {tr("rooms_watch_ask", undefined, "Ask to watch")}
        </button>
      )}
      <button type="button" onClick={onAsk} disabled={askDisabled} className={canWatch && askDisabled ? second : main} data-testid="room-details-ask">
        {askLabel}
      </button>
      {canWatch && !askDisabled && (
        <button type="button" onClick={onWatch} className={second} data-testid="room-details-watch">
          {tr("rooms_watch_ask", undefined, "Ask to watch")}
        </button>
      )}
    </div>
  );
}
