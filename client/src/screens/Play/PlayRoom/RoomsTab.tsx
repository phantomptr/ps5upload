import { useEffect, useMemo, useState } from "react";

import { GameIcon } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import { PingBars } from "../../../components/PingBars";
import { RoomsBrowserCore, type KnockInput } from "../../../components/RoomsBrowserCore";
import { lastName, rememberName } from "../../../join/guestName";
import { fetchStatus, friendLids, hubGet, type RoomsSource, type StatusAnswer } from "../../../lib/room/hubRooms";
import { ensureMyNet, myNetTier } from "../../../lib/room/myNet";
import type { NetTier } from "../../../lib/room/netWhy";
import { playedHosts } from "../../../lib/room/played";
import { ownRegion } from "../../../lib/room/regions";
import { APP_VERSION } from "../../../lib/room/version";
import { linkFromSocket, type JoinLink } from "../../../lib/joinProtocol";
import { canWatchNow, type RoomCard } from "../../../lib/room/rooms";
import { roomCounts } from "../../../components/RoomCardView";
import { getEngineUrl } from "../../../state/engine";
import { useInstalledTitles } from "../../../state/installedTitles";
import { useConnectionStore } from "../../../state/connection";
import { useJoinStore } from "../../../state/joinSession";
import { deviceName, meshFor, nearbyJoins, useMeshStore } from "../../../state/mesh";
import { useTr } from "../../../state/lang";
import { okToJoin } from "../JoinAFriend";
import { DEFAULT_HUB_HOST, ownJoinWs } from "../playTogetherState";
import { isOfficialHubHost } from "../../../lib/officialHub";
import { useRoomNotice } from "./RoomNotice";

/** Where the Rooms list comes from in the apps: the engine's proxy (GET /api/join/rooms, one
 *  place for a custom hub), with the hub itself to fall back on when the engine can't reach it;
 *  from an engine before the proxy (404/405), the hub itself. The engine is asked again a few times
 *  while it doesn't answer (just started, or the app just came back to the front): one missed
 *  answer used to pin the list to a source for as long as the screen stayed open. */
export function useRoomsSource(): { source: RoomsSource | null; hub: string } {
  const [src, setSrc] = useState<{ source: RoomsSource | null; hub: string }>({ source: null, hub: DEFAULT_HUB_HOST });
  useEffect(() => {
    let alive = true;
    const engine = getEngineUrl();
    const direct: RoomsSource = { base: `https://${DEFAULT_HUB_HOST}`, viaEngine: false };
    const probe = async (left: number): Promise<void> => {
      const r = await hubGet(`${engine}/api/join/rooms?free=1`, { tries: 1 });
      if (!alive) return;
      if (!r && left > 0) {
        // Meanwhile the list comes from the hub itself: nobody waits half a minute on an
        // engine that is silent. The engine takes over when it answers.
        setSrc((s) => (s.source ? s : { source: direct, hub: s.hub }));
        await new Promise((res) => setTimeout(res, 1500));
        if (alive) return probe(left - 1);
        return;
      }
      const named = (r?.json as { hub?: unknown } | null)?.hub;
      const hub = typeof named === "string" && named ? named : DEFAULT_HUB_HOST;
      const old = !!r && (r.status === 404 || r.status === 405);
      // The hub itself only stands in for the default hub: a custom hub stays the engine's call.
      const fallback = isOfficialHubHost(hub) ? direct : undefined;
      setSrc({ source: old ? direct : { base: engine, viaEngine: true, fallback }, hub });
    };
    void probe(3);
    return () => {
      alive = false;
    };
  }, []);
  return src;
}

/**
 * Play › Play Room › Rooms (design 7.0, 7.1): your friends' rooms first, then nearby games and
 * the public list. Joining is the same flow as an invite (Play › Join a friend's player shows it).
 */
export function RoomsTab({ onJoined, onCode, onCreate }: { onJoined: () => void; onCode: () => void; onCreate: () => void }) {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const notice = useRoomNotice();
  const { source, hub } = useRoomsSource();
  const console_ = useConnectionStore((s) => s.host) ?? "";
  const me = useMemo(() => ownRegion(), []);
  // This device's own connection, from its engine's check (run quietly when it is not fresh): a
  // strict one gets the "Works with my connection" chip.
  const [myNet, setMyNet] = useState<NetTier>(() => myNetTier());
  useEffect(() => {
    let alive = true;
    void ensureMyNet(getEngineUrl()).then((t) => alive && setMyNet(t));
    return () => {
      alive = false;
    };
  }, []);
  // The viewer's own games: a card for one of them shows its sharp cover from this console, the
  // way the Games list does. For any other game the card shows the host's blurred cover.
  const titles = useInstalledTitles(console_ || undefined);
  const owned = useMemo(() => new Set((titles ?? []).map((t) => t.titleId)), [titles]);

  // Friends' rooms show in full above: their locked cards are left out of the list.
  const [lids, setLids] = useState<ReadonlySet<string>>(() => new Set());

  const join = async (link: JoinLink, name: string) => {
    const clean = rememberName(name);
    if (!clean) return;
    if (!(await okToJoin(tr, confirm, link))) return;
    useJoinStore.getState().join(link, clean);
    onJoined();
  };

  const onJoin = async (card: RoomCard, k: KnockInput) => {
    let pk = card.pk;
    // The list leaves the room key out (small pages): the friends lookup has it.
    if (!pk && card.pw && source) {
      const st = await fetchStatus(source, [card.room]);
      if (typeof st === "object") pk = st.rooms[card.room]?.pk ?? null;
    }
    await join(
      { origin: "", invite: null, name: card.host, room: { lobby: card.room, hub, via: "rooms", pk, password: k.password, tag: card.tag, ...(k.watch ? { watch: true } : {}) } },
      k.name,
    );
  };

  return (
    <div className="space-y-3" data-testid="rooms-tab">
      <RoomsBrowserCore
        source={source}
        me={me}
        version={APP_VERSION}
        defaultName={lastName()}
        ensureNotice={() => notice.ask("rooms")}
        onJoin={(c, k) => void onJoin(c, k)}
        onCode={onCode}
        codeChip={false}
        myNet={myNet}
        friendLids={lids}
        onCreate={onCreate}
        cover={(c) => (c.game?.id && console_ && owned.has(c.game.id) ? <GameIcon host={console_} titleId={c.game.id} size={56} label={c.game.title} /> : null)}
        groups={
          <>
            <FriendsRooms source={source} hub={hub} onJoin={(link) => void join(link, lastName())} onLids={setLids} />
            <NearbyGames onJoin={(link) => void join(link, lastName())} />
          </>
        }
      />
      {notice.dialog}
      {dialog}
    </div>
  );
}

/** "Your friends' rooms": hosts this device played with whose room is open (the hub's status
 *  lookup by the lobby ids they handed over), asked again as often as the hub says. */
function FriendsRooms({
  source,
  hub,
  onJoin,
  onLids,
}: {
  source: RoomsSource | null;
  hub: string;
  onJoin: (l: JoinLink) => void;
  /** The listing ids of the friends' rooms found open (their locked cards are left out of the list). */
  onLids: (lids: Set<string>) => void;
}) {
  const tr = useTr();
  const friends = useMemo(() => playedHosts().filter((p) => p.lobby), []);
  const [st, setSt] = useState<StatusAnswer | null>(null);
  useEffect(() => {
    if (!source || !friends.length) return;
    let alive = true;
    let timer = 0;
    const read = async () => {
      const r = await fetchStatus(
        source,
        friends.map((f) => f.lobby!),
      );
      if (!alive) return;
      const next = typeof r === "object" ? r : null;
      if (next) {
        setSt(next);
        onLids(friendLids(next));
      }
      timer = window.setTimeout(() => void read(), (next?.everyS ?? 60) * 1000);
    };
    void read();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [source, friends, onLids]);
  if (!friends.length) return null;
  const open = friends.filter((f) => st?.rooms[f.lobby!]);
  return (
    <section className="space-y-2" data-testid="rooms-friends">
      <h3 className="text-sm font-semibold">{tr("rooms_friends", undefined, "Your friends' rooms")}</h3>
      {open.length === 0 ? (
        <p className="text-xs text-[var(--color-muted)]">{tr("rooms_friends_none", undefined, "None of the people you've played with has a room open.")}</p>
      ) : (
        <ul className="space-y-1.5">
          {open.map((f) => {
            const s = st!.rooms[f.lobby!];
            const full = s.inRoom >= s.size;
            return (
              <li key={f.lobby} className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--color-border)] p-2.5 text-sm" data-testid="rooms-friend">
                <span className="min-w-0 flex-1 truncate">
                  {tr("rooms_friend_open", { name: f.host }, `${f.host}'s room is open`)}
                  <span className="ms-1 text-xs text-[var(--color-muted)]">
                    {s.game?.title ? `${s.game.title} · ` : ""}
                    {roomCounts(tr, s).join(" · ")}
                    {s.locked ? ` · ${tr("room_locked", undefined, "Locked")}` : ""}
                  </span>
                </span>
                {f.rtts.length > 0 && <PingBars compact lastTime tier={null} ms={f.rtts[f.rtts.length - 1]} />}
                {/* A viewer's place is free: watch (no seat), also when the seats are full. */}
                {canWatchNow(s) && !s.locked && (
                  <button
                    type="button"
                    onClick={() =>
                      onJoin({ origin: "", invite: null, name: f.host, room: { lobby: f.lobby!, hub, via: "friends", pk: s.pk, password: null, tag: f.tag, watch: true } })
                    }
                    className="rounded-full border border-[var(--color-border)] px-3 py-1 text-xs font-semibold"
                    data-testid="rooms-friend-watch"
                  >
                    {tr("rooms_watch_ask", undefined, "Ask to watch")}
                  </button>
                )}
                <button
                  type="button"
                  disabled={full || s.locked}
                  onClick={() =>
                    onJoin({ origin: "", invite: null, name: f.host, room: { lobby: f.lobby!, hub, via: "friends", pk: s.pk, password: null, tag: f.tag } })
                  }
                  className="rounded-full bg-[var(--color-accent-solid)] px-3 py-1 text-xs font-semibold text-[var(--color-on-accent,#fff)] disabled:opacity-40"
                  data-testid="rooms-friend-join"
                >
                  {full ? tr("rooms_full", undefined, "Full") : tr("rooms_join", undefined, "Join")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** "Nearby": Play Rooms on this network (mesh presence), asked without a code. */
function NearbyGames({ onJoin }: { onJoin: (l: JoinLink) => void }) {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const meshState = useMeshStore((s) => (host ? meshFor(s, host).state : null));
  const nearby = useMemo(() => nearbyJoins(meshState, ownJoinWs()), [meshState]);
  if (!nearby.length) return null;
  return (
    <section className="space-y-2" data-testid="rooms-nearby">
      <h3 className="text-sm font-semibold">{tr("rooms_nearby", undefined, "Nearby")}</h3>
      <ul className="space-y-1.5">
        {nearby.map(({ device, join }) => {
          const who = join.host_name || deviceName(device);
          const link = linkFromSocket(join.ws, who);
          return (
            <li key={join.ws} className="flex items-center gap-2 rounded-lg border border-[var(--color-border)] p-2.5 text-sm" data-testid="rooms-nearby-row">
              <span className="min-w-0 flex-1 truncate">
                {tr("rooms_nearby_game", { name: who }, `${who}'s game`)}
                {join.game_title ? <span className="ms-1 text-xs text-[var(--color-muted)]">{join.game_title}</span> : null}
              </span>
              <button
                type="button"
                disabled={!link}
                onClick={() => link && onJoin(link)}
                className="rounded-full bg-[var(--color-accent-solid)] px-3 py-1 text-xs font-semibold text-[var(--color-on-accent,#fff)] disabled:opacity-40"
              >
                {tr("rooms_ask", undefined, "Ask to join")}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
