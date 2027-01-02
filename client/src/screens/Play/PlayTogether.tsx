import { writeClipboard } from "../../lib/clipboard";
import { useEffect, useMemo, useRef, useState } from "react";
import { BadgeCheck, Check, Copy, Gamepad2, RefreshCw, Share2, Smartphone, TriangleAlert, UserPlus, Users, X } from "lucide-react";

import { Button, Callout, Toggle } from "../../components";
import { SendHelperButton } from "../../components/SendHelperButton";
import { formatCode, playerColor } from "../../lib/joinProtocol";
import { useTr } from "../../state/lang";
import { RP_BITRATES, useRemotePlayStore } from "../../state/remotePlay";
import { above720, useRpQualityStore } from "../../state/rpQuality";
import { PictureHereToggle, PlayOnTvNote } from "./PictureHere";
import { FriendsPs5s } from "./FriendsPs5s";
import { QrCode } from "./PhonePads";
import {
  DEFAULT_HUB_HOST,
  friendsIn,
  guestTier,
  inviteOn,
  joinApi,
  linkGrade,
  lowerForAll,
  openUntilPlaying,
  playerSlots,
  shareOf,
  slowFriend,
  streamSeatFriend,
  viewersIn,
  type CodecWarning,
  type JoinAsk,
  type JoinGuest,
  type JoinHostState,
  type JoinViewer,
  type NetPeer,
} from "./playTogetherState";
import { InternetHint, netInviteNote, NetworkChoice, routerNote, saveNetwork, savedNetwork, splitByNetwork, urlHost, type NetworkKind } from "./NetworkChoice";
import { clock } from "../../lib/clockText";
import { tierLabel } from "../../join/routeTier";
import { hostWhyText } from "../../lib/room/netWhyText";
import { PingBars } from "../../components/PingBars";
import { RoomChatBox, type ChatBoxLine } from "../../components/RoomChatBox";
import { askTrust, peopleIn, roomApi } from "../../lib/room/room";
import { useLangStore } from "../../state/lang";
import { PlayerMenu } from "./PlayRoom/PlayerMenu";
import { PlayAppPairing } from "./PlayAppPairing";
import { hostNotLocalText } from "../../lib/hostRefusalText";
import { RoomHeader } from "./PlayRoom/RoomHeader";
import { HostVoice } from "./PlayRoom/HostVoice";
import { endHostVoice } from "../../lib/room/hostVoice";
import { useRoomNotice } from "./PlayRoom/RoomNotice";
import { HubStatusPill } from "../../components/HubStatusPill";
import { hubHttpBase, type RoomsSource } from "../../lib/room/hubRooms";
import { getEngineUrl } from "../../state/engine";
import { RoomSettings, viaText } from "./PlayRoom/RoomSettings";
import { refusalText, useRoomActions, type RoomActions } from "./PlayRoom/useRoomActions";
import { pushNotification } from "../../state/notifications";
import { ViewersGroup, ViewersTrustNote } from "./PlayRoom/Viewers";
import { PlayerPick } from "./PlayRoom/PlayerPick";
import { useRoomReadiness } from "./PlayRoom/RoomReadyChecklist";
import { consoleUsers, type ConsoleUserFacts } from "./PlayRoom/roomSetup";

type Tr = ReturnType<typeof useTr>;

// Shared with the phone link's panel (PhonePads): it lives beside the network choice.
export { netInviteNote };

/** Internet friends not in the game: those still connecting, and whether one failed that the
 *  host has not dismissed (one notice, never a list). */
export function netPeersView(peers: NetPeer[], dismissed: ReadonlySet<string>): { connecting: NetPeer[]; failed: NetPeer[] } {
  return {
    connecting: peers.filter((p) => p.path === "connecting"),
    failed: peers.filter((p) => p.path === "failed" && !dismissed.has(p.gid)),
  };
}

/** How a friend is connected, in words (null: nothing to say, as for a LAN friend on an older
 *  engine). The engine's `link.path` from ICE's selected pair; an internet friend still
 *  connecting says so. */
export function guestWayText(tr: Tr, g: JoinGuest): string | null {
  if (g.via === "internet" && g.path === "connecting") return tr("pt_net_connecting", undefined, "Connecting…");
  switch (g.netPath) {
    case "lan":
      return tr("pt_way_lan", undefined, "Home network");
    case "tailscale":
      return tr("net_tailscale", undefined, "Tailscale");
    case "internet": {
      const way = tr("pt_way_internet", undefined, "Internet direct");
      return g.ipv6 ? `${way} · IPv6` : way;
    }
  }
  // An older engine names only an internet friend's connection.
  if (g.via === "internet")
    return g.path === "direct" ? `${tr("net_internet", undefined, "Internet")} · ${tr("pt_path_direct", undefined, "Direct")}` : tr("net_internet", undefined, "Internet");
  return null;
}

/** A picture a friend's PS5 or PS4 app said it can't show, and what to do, in words (null:
 *  none). PS5Upload Play on a PS4 shows H.264 only. */
export function codecWarningText(tr: Tr, w: CodecWarning | undefined, ps4 = false): string | null {
  if (w === "hevc")
    return ps4
      ? tr(
          "pt_codec_hevc_ps4",
          undefined,
          "Their PS4 can't show this stream's video format (HEVC). Set Video format to H.264 and start again.",
        )
      : tr(
          "pt_codec_hevc",
          undefined,
          "Their PS5 can't show this stream's video format (HEVC). Set Video format to H.264 and start again.",
        );
  if (w === "main10")
    return ps4
      ? tr("pt_codec_main10_ps4", undefined, "Their PS4 can't show HDR. Set Video format to H.264 and start again.")
      : tr("pt_codec_main10", undefined, "Their PS5 can't show HDR. Set Video format to Auto or H.264 and start again.");
  return null;
}

/** "Switch to H.264" for a friend whose app can't show this stream's picture (a PS4 shows H.264
 *  only): Video format becomes H.264 and the stream starts again in place, as "Lower to" does,
 *  so the room stays open and everyone keeps their place. Only while this computer streams this
 *  console in another format. */
export function canSwitchToH264(
  s: { stream: unknown; target: { host: string } | null; sessionQuality: { codec?: string } | null; prefs: { codec: string } },
  addr: string,
): boolean {
  return !!s.stream && s.target?.host === addr && (s.sessionQuality?.codec ?? s.prefs.codec) !== "h264";
}

export function SwitchToH264({ addr, onDark = false }: { addr: string; onDark?: boolean }) {
  const tr = useTr();
  const can = useRemotePlayStore((s) => canSwitchToH264(s, addr));
  const busy = useRpQualityStore((s) => !!s.switching);
  if (!can) return null;
  const go = () => {
    useRemotePlayStore.getState().setPrefs({ codec: "h264" });
    void useRpQualityStore.getState().restartWith({ codec: "h264" });
  };
  return onDark ? (
    <button
      type="button"
      className="rounded-full bg-white px-3 py-1 text-xs font-medium text-black disabled:opacity-60"
      onClick={go}
      disabled={busy}
      data-testid="pt-switch-h264"
    >
      {tr("pt_switch_h264", undefined, "Switch to H.264")}
    </button>
  ) : (
    <Button size="sm" variant="primary" onClick={go} disabled={busy} data-testid="pt-switch-h264">
      {tr("pt_switch_h264", undefined, "Switch to H.264")}
    </Button>
  );
}

/** What a friend is doing, in words. */
export function guestStatusText(tr: Tr, g: JoinGuest): string {
  switch (g.status) {
    case "asking":
      return tr("pt_status_asking", undefined, "Asking");
    case "picking_user":
      // No controller yet: waiting their turn, or for the user the host gave; or the host took it.
      if (g.pick === "stopped" || g.pick === "taken_back") return tr("pt_status_no_controller", undefined, "No controller");
      if (g.waitProfile || g.pick === "queued" || g.pick === "waiting_user" || g.pick === "timed_out")
        return tr("pt_status_waiting", undefined, "Waiting");
      return tr("pt_status_picking", undefined, "Picking a user on the TV");
    case "reconnecting": {
      const time = clock(g.reconnectingLeftS ?? 0);
      return tr("pt_status_reconnecting", { time }, `Reconnecting ${time}`);
    }
    case "left":
      return tr("pt_status_left", undefined, "Left");
    default:
      return tr("pt_status_playing", undefined, "Playing");
  }
}

const CHIP: Record<JoinGuest["status"], string> = {
  asking: "bg-[var(--color-warn-soft)] text-[var(--color-warn)]",
  picking_user: "bg-[var(--color-warn-soft)] text-[var(--color-warn)]",
  playing: "bg-[var(--color-good-soft)] text-[var(--color-good)]",
  reconnecting: "bg-[var(--color-warn-soft)] text-[var(--color-warn)]",
  left: "bg-[var(--color-surface-3)] text-[var(--color-muted)]",
};

const rgb = (c: [number, number, number]) => `rgb(${c[0]},${c[1]},${c[2]})`;

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="min-w-0 flex-1 space-y-2 rounded-lg bg-[var(--color-surface)] p-3" data-testid={`pt-step-${n}`}>
      <h4 className="flex items-center gap-2 text-sm font-semibold">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--color-accent-solid)] text-xs font-bold text-[var(--color-on-accent,#fff)]">
          {n}
        </span>
        {title}
      </h4>
      {children}
    </section>
  );
}

/** The TV, as the friend will see it: "Who's using this controller?" with Add User picked (the first
 *  of the row; Play quickly is in its menu). */
function TvHint() {
  const tr = useTr();
  return (
    <div className="mx-auto w-full max-w-[220px]" aria-hidden>
      <div className="rounded-md border-4 border-neutral-700 bg-gradient-to-b from-slate-800 to-slate-950 p-2 text-white">
        <p className="mb-2 text-center text-[10px] text-white/80">{tr("pt_tv_who", undefined, "Who's using this controller?")}</p>
        <div className="flex justify-center gap-1.5">
          <span className="flex h-7 items-center rounded-full bg-white px-2 text-[9px] font-semibold text-black ring-2 ring-sky-400">
            {tr("room_ps5_add_user", undefined, "Add user")}
          </span>
          <span className="h-7 w-7 shrink-0 rounded-full bg-white/20" />
          <span className="h-7 w-7 shrink-0 rounded-full bg-white/20" />
        </div>
      </div>
      <div className="mx-auto h-1.5 w-12 rounded-b bg-neutral-700" />
    </div>
  );
}

/** A friend's name, or "Friend" in this app's language when they gave none. */
function friendName(tr: ReturnType<typeof useTr>, name: string): string {
  return name || tr("pt_friend_fallback", undefined, "Friend");
}

/** Under an ask, when allowing it gives the friend this stream's controller (#720). */
function SeatNextNote({ name, className = "text-xs text-[var(--color-muted)]" }: { name: string; className?: string }) {
  const tr = useTr();
  return (
    <p className={className} data-testid="pt-ask-seat">
      {tr(
        "pt_ask_seat_stream",
        { name },
        `If you allow ${name}, they get this stream's controller as Player 1 and play as your PS5 user.`,
      )}
    </p>
  );
}

/** Under an ask, when allowing it seats the friend in the PS5 profile chosen for their player
 *  (Settings › Play Together › Guests play as). */
function ProfileNextNote({
  name,
  profile,
  className = "text-xs text-[var(--color-muted)]",
}: {
  name: string;
  profile: string;
  className?: string;
}) {
  const tr = useTr();
  return (
    <p className={className} data-testid="pt-ask-profile">
      {tr("pt_ask_plays_as", { name, profile }, `If you allow ${name}, they play as ${profile}.`)}
    </p>
  );
}

/** Why the profile chosen for a friend's player wasn't used (the TV asks them instead). */
function seatNoteText(tr: Tr, note: string): string {
  return note === "signed_out"
    ? tr("pt_seat_note_signed_out", undefined, "Their chosen profile isn't signed in on the PS5, so the TV asks who they are.")
    : tr("pt_seat_note", undefined, "Their chosen profile couldn't be used, so the TV asks who they are.");
}

/** A friend has this stream's controller while the picture is on here: the host's controller
 *  doesn't play. Passed by the host (they watch): "Take back control", at once. */
function PassedNote({ friend, onTakeBack }: { friend: JoinGuest | null; onTakeBack: () => void }) {
  const tr = useTr();
  if (!friend?.passed) {
    return (
      <p className="text-xs text-[var(--color-muted)]" data-testid="pt-stream-seat-note">
        {tr(
          "pt_stream_seat_note",
          undefined,
          "A friend is using this stream's controller, so your controller here doesn't play until they leave.",
        )}
      </p>
    );
  }
  const name = friendName(tr, friend.name);
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--color-border)] p-2" data-testid="pt-passed-note">
      <p className="min-w-0 flex-1 text-sm">
        {tr("pt_passed_note", { name }, `${name} has your controller. Your controller here doesn't play until you take it back.`)}
      </p>
      <Button size="sm" variant="primary" onClick={onTakeBack} data-testid="pt-take-back">
        {tr("pt_take_back", undefined, "Take back control")}
      </Button>
    </div>
  );
}


/** "on a PS5" / "on a PS4" for a player's card (null: a computer or a phone, not told apart). */
function deviceText(tr: Tr, g: JoinGuest): string | null {
  if (g.onPs5) return tr("room_on_ps5", undefined, "on a PS5");
  if (g.onPs4) return tr("room_on_ps4", undefined, "on a PS4");
  return null;
}

function PlayerCard({
  addr,
  player,
  guest,
  guests,
  users,
  actions,
  menu,
}: {
  addr: string;
  player: number;
  guest: JoinGuest | null;
  /** Everyone in the room (who has which user). */
  guests: JoinGuest[];
  /** The PS5's users (null: not read yet). */
  users: ConsoleUserFacts[] | null;
  actions: RoomActions;
  /** What the player menu may offer (room size, seats taken, permissions). */
  menu: Parameters<typeof PlayerMenu>[0]["options"];
}) {
  const tr = useTr();
  const onSeat = !!guest && guest.streamSeat && guest.status !== "left";
  const way = guest ? guestWayText(tr, guest) : null;
  return (
    <li
      className={`flex min-w-0 flex-1 basis-40 flex-col gap-1.5 rounded-lg border p-3 ${
        guest && guest.status !== "left" ? "border-[var(--color-border)] bg-[var(--color-surface)]" : "border-dashed border-[var(--color-border)]"
      }`}
      data-testid={`pt-player-${player}`}
    >
      <div className="flex items-center gap-2 text-xs text-[var(--color-muted)]">
        <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: rgb(playerColor(player)) }} />
        {onSeat
          ? tr("pt_player_stream_seat", undefined, "Player 1 – plays as your PS5 user")
          : tr("pt_player", { n: player }, `Player ${player}`)}
      </div>
      {guest ? (
        <>
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={`min-w-0 truncate text-sm font-semibold ${guest.room.speaking ? "rounded px-1 ring-2 ring-[var(--color-good)]" : ""}`}
              data-testid="pt-player-name"
              data-speaking={guest.room.speaking ? "1" : undefined}
            >
              {friendName(tr, guest.name)}
            </span>
            {guest.room.tag && (
              <span className="shrink-0 font-mono text-xs text-[var(--color-muted)]" data-testid="pt-player-tag">
                {guest.room.tag}
              </span>
            )}
            {guest.room.muted.voice && (
              <span className="shrink-0 text-xs" title={tr("room_muted_voice", undefined, "Voice muted")} data-testid="pt-player-muted-voice">
                🔇
              </span>
            )}
            {guest.status !== "left" && (
              <span className="ms-auto shrink-0">
                <PlayerMenu guest={guest} name={friendName(tr, guest.name)} actions={actions} options={menu} />
              </span>
            )}
          </div>
          {/* "Played with you before" only with the engine's proof (their friend pass); "Friends"
              and "played before" as mere words of their app are not repeated here. */}
          {guest.room.friend ? (
            <p className="text-xs text-[var(--color-muted)]" data-testid="pt-player-friend">
              {tr("room_ask_friend", undefined, "Played with you before")}
            </p>
          ) : (
            guest.room.source &&
            guest.room.source !== "invite" &&
            guest.room.source !== "friends" &&
            guest.room.source !== "again" && (
              <p className="text-xs text-[var(--color-muted)]" data-testid="pt-player-source" data-source={guest.room.source}>
                {viaText(tr, guest.room.source)}
              </p>
            )
          )}
          {onSeat && (
            <p className="text-xs text-[var(--color-muted)]" data-testid="pt-player-stream-seat">
              {tr(
                "pt_seat_stream",
                { name: friendName(tr, guest.name) },
                `${friendName(tr, guest.name)} is using this stream's controller and plays as your PS5 user`,
              )}
            </p>
          )}
          {deviceText(tr, guest) && guest.status !== "left" && (
            <p className="text-xs text-[var(--color-muted)]" data-testid="pt-player-device">
              {deviceText(tr, guest)}
            </p>
          )}
          {guest.status !== "left" && !onSeat && (
            <PlayerPick addr={addr} guest={guest} guests={guests} users={users} name={friendName(tr, guest.name)} actions={actions} />
          )}
          {guest.seatNote && guest.status !== "left" && (
            <p className="text-xs text-[var(--color-warn)]" data-testid="pt-player-seat-note" data-note={guest.seatNote}>
              {seatNoteText(tr, guest.seatNote)}
            </p>
          )}
          {guest.padRefused && guest.status !== "left" && (
            <p className="text-xs text-[var(--color-warn)]" role="status" data-testid="pt-player-pad-refused">
              {tr(
                "pt_pad_refused",
                { name: friendName(tr, guest.name) },
                `Your PS5 isn't taking ${friendName(tr, guest.name)}'s controller: their presses don't reach the TV. Older PS5 firmware may not support extra controllers.`,
              )}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${CHIP[guest.status]}`} data-testid="pt-player-status">
              {guestStatusText(tr, guest)}
            </span>
            {way && guest.status !== "left" && (
              <span
                className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium"
                data-testid="pt-player-via"
                data-path={guest.path ?? ""}
                data-way={guest.netPath ?? ""}
              >
                {way}
              </span>
            )}
            {guest.onPs5 && guest.status !== "left" && (
              <span className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium" data-testid="pt-player-ps5">
                {tr("pt_on_ps5", undefined, "On a PS5")}
              </span>
            )}
            {guest.onPs4 && guest.status !== "left" && (
              <span className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium" data-testid="pt-player-ps4">
                {tr("pt_on_ps4", undefined, "On a PS4")}
              </span>
            )}
            {/* How good their connection is: bars, the word and ms, one table everywhere
                (design 6.1, apps/play/docs/ROUTES.md). */}
            {guest.tier && guest.status !== "left" && (
              <span
                className={`text-xs ${guest.tier === "poor" ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`}
                data-testid="pt-player-tier"
                data-tier={guest.tier}
              >
                {tierLabel(tr, guest.tier)}
              </span>
            )}
            {guest.rttMs != null && guest.status !== "left" && (
              <PingBars
                compact
                tier={guestTier(guest)}
                ms={guest.rttMs}
                testId="pt-player-delay"
                detail={guest.behind ? tr("pt_player_behind", undefined, "Connection can't keep up") : undefined}
              />
            )}
            {guest.behind && guest.status === "playing" && (
              <span className="text-xs text-[var(--color-warn)]" data-testid="pt-player-behind">
                {tr("pt_player_behind", undefined, "Connection can't keep up")}
              </span>
            )}
            {/* Their video track's estimate stays under the stream's bitrate: only a lower quality
                helps (the PS5 can't change it mid-stream). */}
            {guest.carries && guest.status === "playing" && (
              <span className="text-xs text-[var(--color-warn)]" data-testid="pt-player-carries">
                {tr(
                  "pt_player_carries",
                  { got: (guest.carries.kbps / 1000).toFixed(1), need: (guest.carries.streamKbps / 1000).toFixed(1) },
                  `Their connection carries ${(guest.carries.kbps / 1000).toFixed(1)} of ${(guest.carries.streamKbps / 1000).toFixed(1)} Mbit/s: lower the stream's quality`,
                )}
              </span>
            )}
            {/* The connection check (their video track's estimate, loss, round trip): a word and
                about how much it carries, live; under the rate, the line above says it. */}
            {(() => {
              const lg = guest.status === "playing" && !guest.carries ? linkGrade(guest.link) : null;
              if (!lg) return null;
              const mbps = lg.mbps ?? 0;
              const text =
                lg.grade === "measuring"
                  ? tr("pt_link_checking", undefined, "Checking the connection…")
                  : lg.grade === "good"
                    ? tr("pt_link_good", { mbps }, `Good connection, about ${mbps} Mbps`)
                    : lg.grade === "ok"
                      ? tr("pt_link_ok", { mbps }, `OK connection, about ${mbps} Mbps`)
                      : tr("pt_link_slow", { mbps }, `Slow connection, about ${mbps} Mbps`);
              return (
                <span
                  className={`text-xs ${lg.grade === "slow" ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`}
                  data-testid="pt-player-link"
                  data-grade={lg.grade}
                >
                  {text}
                </span>
              );
            })()}
            {/* What their own page says: the picture stands still at times on their side. */}
            {!guest.behind && !guest.carries && guest.status === "playing" && (guest.quality === "stutters" || guest.quality === "poor") && (
              <span className="text-xs text-[var(--color-warn)]" data-testid="pt-player-stutter" data-quality={guest.quality}>
                {tr("pt_player_stutter", undefined, "Their picture stutters")}
              </span>
            )}
          </div>
          {guest.codecWarning && guest.status !== "left" && (
            <div className="space-y-1.5">
              <p className="text-xs text-[var(--color-warn)]" data-testid="pt-player-codec" data-codec={guest.codecWarning}>
                {codecWarningText(tr, guest.codecWarning, guest.onPs4)}
              </p>
              <SwitchToH264 addr={addr} />
            </div>
          )}
        </>
      ) : (
        <div className="text-sm text-[var(--color-muted)]">{tr("pt_free", undefined, "Free")}</div>
      )}
    </li>
  );
}

/**
 * Play Together (#641): friends play along on this PS5 as Player 2, 3 and 4 from their own
 * device. Three steps (invite, allow, pick Quick Play on the TV), the friends playing, and the
 * way to stop. Phones as this computer's own controller and watchers stay in their panel (link).
 */
export function PlayTogetherPanel({
  addr,
  state,
  onState,
  onClose,
  onRoomClosed,
  onPhones,
  focusOnOpen,
}: {
  /** The console being played. */
  addr: string;
  /** Set (Start and invite): the panel takes the keyboard focus when it shows, once. */
  focusOnOpen?: { current: boolean };
  state: JoinHostState;
  onState: (s: JoinHostState) => void;
  onClose: () => void;
  /** The host closed the room (Close room, confirmed): showing the panel again must not open a
   *  new one by itself. */
  onRoomClosed?: () => void;
  /** Open the phones panel (a phone as your controller, or to watch). */
  onPhones: () => void;
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const pictureHere = useRemotePlayStore((s) => s.pictureHere);
  const notice = useRoomNotice();
  const actions = useRoomActions(addr, onState, peopleIn(state.guests));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  const [failed, setFailed] = useState(false);
  // Why opening failed (`old_helper` shows the update callout; others are named in the text).
  const [why, setWhy] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  // A new link the engine would not make (shown, never swallowed: #657).
  const [linkFailed, setLinkFailed] = useState(false);
  // The home network's address the Wi-Fi link is for, on a computer with more than one (this
  // device remembers the last one picked: "tailscale" or the home network).
  const [network, setNetwork] = useState<NetworkKind>(savedNetwork);
  // Internet friends whose failed connection the host dismissed.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  // An engine from before internet invites says nothing of them: the home network's link only.
  const netOffered = state.settings.internetInvites !== null;
  // One link (Settings › Play Together › Invites work): the engine makes the internet invite
  // when that says Anywhere, and the home network's link while the invite service can't be reached.
  const anywhere = netOffered && state.settings.invites !== "wifi";
  // The rooms server's status comes from the engine (its probe, and what the invite's own socket
  // learnt); an engine from before that route: the hub in the settings, asked from here.
  const hubUrl = state.settings.hubUrl;
  const hubSource = useMemo<RoomsSource>(() => {
    const base = hubHttpBase(hubUrl || `wss://${DEFAULT_HUB_HOST}/ws`);
    return { base: getEngineUrl(), viaEngine: true, fallback: base ? { base, viaEngine: false } : undefined };
  }, [hubUrl]);
  const inviting = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusOnOpen?.current) return;
    focusOnOpen.current = false;
    root.current?.focus({ preventScroll: false });
  }, [focusOnOpen]);
  /** Asks the engine for the one link; `renew` voids the old link and makes a new one. */
  const askInvite = async (renew: boolean): Promise<void> => {
    if (inviting.current) return;
    inviting.current = true;
    try {
      const s = anywhere ? await joinApi.inviteShare(addr, renew) : await joinApi.invite(addr, renew);
      setLinkFailed(!s);
      if (s) onState(s);
    } finally {
      inviting.current = false;
    }
  };
  const pickNetwork = (kind: NetworkKind) => {
    setNetwork(kind);
    saveNetwork(kind);
  };

  // Opening the panel opens Play Together with a fresh invite (the engine keeps an open one). While
  // the stream is still starting (a restart at a new bitrate) it asks again (#720).
  useEffect(() => {
    let alive = true;
    void (async () => {
      // A refusal is shown; `not_playing` is asked again for as long as the panel is up, so a
      // session that comes up late opens it (it stayed on "could not start" over a running picture).
      const opened = await openUntilPlaying(
        addr,
        () => alive,
        (reply) => {
          setWhy(reply.found ? `${reply.error}: ${reply.found}` : reply.error);
          setFailed(reply.error !== "old_helper");
        },
      );
      if (!alive || !opened) return;
      setWhy(null);
      setFailed(false);
      onState(opened);
      // The one link: the internet invite when invites work anywhere (the engine keeps to the
      // home network's when they work only on the Wi-Fi, or it can't make one).
      const net = opened.settings.internetInvites !== null && opened.settings.invites !== "wifi";
      if (net ? !opened.invite?.internet : !opened.invite) {
        const s = net ? await joinApi.inviteShare(addr) : await joinApi.invite(addr);
        if (alive && s) onState(s);
      }
    })();
    return () => {
      alive = false;
    };
  }, [addr, onState]);

  const helperOk = why !== "old_helper";
  // The PS5's users for the players' "Plays as" lists, read every 3 s while the room shows (the
  // read also tells the engine when a player's user signed out).
  const roomReady = useRoomReadiness(addr, state.open && helperOk);
  // The room closed: the host's room voice (mic) goes with it, whether or not a panel is open.
  useEffect(() => {
    if (!state.open) endHostVoice();
  }, [state.open]);
  const roomUsers = roomReady.join ? consoleUsers(roomReady.join, roomReady.info, roomReady.stream) : null;
  // An invite lasts 30 minutes: when it lapses while the panel is open, make the next one
  // (otherwise the panel showed "…" with no link and no way to get one).
  const lapsed = state.open && !state.invite && helperOk && !failed;
  useEffect(() => {
    if (lapsed) void askInvite(false);
    // askInvite reads the latest addr/onState; only a lapse starts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lapsed]);
  const invite = state.invite;
  const addresses = invite?.urls ?? [];
  const netInvite = invite?.internet ?? null;
  // The internet link went missing (a new invite, the engine restarted, the setting turned back
  // to Anywhere): ask for the one link again, once per invite.
  const needNet = anywhere && !!invite && !netInvite && helperOk && !failed;
  useEffect(() => {
    if (needNet) void askInvite(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needNet, invite?.code]);
  const one = invite ? shareOf(invite) : null;
  // The internet link (works anywhere, the same Wi-Fi included), or the Wi-Fi's own.
  const onNet = one?.works === "anywhere" && !!one.url;
  // Tailscale, when that was the last choice and this computer still has it.
  const lanPick = picked ?? (network === "tailscale" ? splitByNetwork(addresses, invite?.tailscale ?? null).tailnet : null);
  const lanLink = invite ? (lanPick ? inviteOn(invite.url, lanPick) : invite.url) : null;
  const link = onNet ? (one?.url ?? null) : lanLink;
  // While the invite service answers: "Connecting to the invite service…" (muted).
  const netNote = onNet ? netInviteNote(tr, null, netInvite) : null;
  // What the router did for friends on other networks (#822).
  const router = onNet ? routerNote(tr, netInvite) : null;
  // The Wi-Fi's link although invites work anywhere: no internet here right now (or the invite
  // service is down); or the settings keep invites on the Wi-Fi.
  const wifiWhy = !onNet && netOffered && invite ? (anywhere ? (one?.why === "offline" ? "offline" : null) : "setting") : null;
  const peers = netPeersView(state.netPeers, dismissed);
  // Players with the host (the room's size counts them too).
  const roomSize = state.room.known ? state.room.size : 1 + state.settings.maxPlayers;
  // A viewer's place is free (never with an engine from before viewers).
  const watchPlace = state.room.viewersMax != null && viewersIn(state).length < state.room.viewersMax;
  // Why the last friend could not connect, when the engine could tell.
  const failedWhy = hostWhyText(tr, [...peers.failed].reverse().find((p) => p.reason && p.reason !== "unknown")?.reason ?? null);
  const slow = slowFriend(state);
  // A guest whose connection has stayed under the stream's rate: a lower rate that fits everyone,
  // offered once per guest (never applied on its own: every guest shares the PS5's one stream).
  const lower = lowerForAll(state.guests, RP_BITRATES);
  const [lowerSeen, setLowerSeen] = useState<Set<number>>(() => new Set());
  const hasStream = useRemotePlayStore((s) => !!s.stream);
  // A slow friend: 720p in one press, for this session (Settings keep what the host chose).
  const can720 = useRemotePlayStore((s) => !!s.stream && above720(s));
  const switching = useRpQualityStore((s) => !!s.switching);
  const lowerOffer = lower && !lowerSeen.has(lower.guest.id) ? lower : null;
  // The system share sheet (Messages, WhatsApp…), where the device has one: phones mostly.
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  const share = async () => {
    if (!link) return;
    try {
      await navigator.share({ title: tr("pt_button", undefined, "Play Room"), text: tr("pt_share_text", undefined, "Join my game on my PS5"), url: link });
    } catch {
      // Closed without sharing.
    }
  };
  const copyCode = async () => {
    const code = invite?.code;
    if (code && (await writeClipboard(formatCode(code)))) {
      setCodeCopied(true);
      window.setTimeout(() => setCodeCopied(false), 1500);
    }
  };
  const copy = async () => {
    if (!link) return;
    // writeClipboard also works on plain http, where the browser has no navigator.clipboard.
    if (await writeClipboard(link)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div
      ref={root}
      tabIndex={-1}
      aria-labelledby="pt-panel-title"
      role="region"
      className="space-y-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-4 outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
      data-testid="pt-panel"
    >
      <div className="flex items-start gap-2">
        <Users size={16} className="mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <RoomHeader
            state={state}
            actions={actions}
            lang={lang}
            now={now}
            onRules={notice.show}
            onClose={() => {
              void joinApi.close(addr).then((r) => r.state && onState(r.state));
              onRoomClosed?.();
              onClose();
            }}
          />
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={tr("rp_phone_close", undefined, "Close")}
          className="rounded p-1 hover:bg-[var(--color-surface-3)]"
        >
          <X size={16} />
        </button>
      </div>
      {/* PS5Upload Play on the TV asking to pair (or a paired PS5 at a new address): answered
          here too while the room is open, not only before it starts. */}
      <PlayAppPairing onlyWhenAsked />
      {state.open && friendsIn(state).length === 0 && (
        <p className="text-sm text-[var(--color-muted)]" data-testid="room-empty">
          {tr(
            "room_empty",
            undefined,
            "Share your room link or room code, or make the room Public so people can find it.",
          )}
        </p>
      )}

      {!helperOk && (
        <div data-testid="pt-helper-old">
          <Callout
            tone="warn"
            title={tr("pt_helper_old", undefined, "Update the helper to play together")}
            action={<SendHelperButton size="sm" />}
          >
            {tr(
              "pt_helper_old_body",
              undefined,
              "The helper running on the PS5 is older than Play Rooms. Send the new one, then open this again.",
            )}
          </Callout>
        </div>
      )}
      {failed && (
        <p className="text-sm text-[var(--color-warn)] [overflow-wrap:anywhere]" data-testid="pt-failed">
          {why === "host_not_local"
            ? hostNotLocalText(tr)
            : tr("pt_unavailable", undefined, "Your Play Room could not start. Check that the engine is up to date.")}
          {why && why !== "host_not_local" ? ` (${why})` : ""}
        </p>
      )}

      {helperOk && !failed && (
        <PictureHereToggle
          hint={tr(
            "pt_picture_hint",
            undefined,
            "Off, this device only invites your friends: no picture, sound or controller here, and your friends' game carries on. For playing on your TV.",
          )}
        />
      )}
      {helperOk && !failed && !pictureHere && <PlayOnTvNote />}
      {helperOk && !failed && pictureHere && state && streamSeatFriend(state)?.streamSeat && (
        <PassedNote friend={streamSeatFriend(state)} onTakeBack={() => void actions.seat(1, "back")} />
      )}
      {helperOk && !failed && (
        <div className="flex flex-col gap-3 lg:flex-row">
          <Step n={1} title={tr("pt_step_invite", undefined, "Invite")}>
            {link ? (
              <div className="space-y-2">
                <div className="flex justify-center">
                  <QrCode text={link} size={160} testId="pt-qr" label={tr("pt_qr_label", undefined, "QR code to join the game")} />
                </div>
                <p className="text-xs text-[var(--color-muted)]">
                  {tr("pt_step_invite_pick", undefined, "Friends scan this with their phone, then pick how they want to play.")}
                </p>
                <p className="break-all font-mono text-xs" data-testid="pt-url">
                  {link}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    leftIcon={copied ? <Check size={14} /> : <Copy size={14} />}
                    onClick={() => void copy()}
                    data-testid="pt-copy"
                  >
                    {copied ? tr("pt_copied", undefined, "Copied") : tr("pt_copy", undefined, "Copy link")}
                  </Button>
                  {canShare && (
                    <Button size="sm" variant="secondary" leftIcon={<Share2 size={14} />} onClick={() => void share()} data-testid="pt-share">
                      {tr("pt_share", undefined, "Share")}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    leftIcon={<RefreshCw size={14} />}
                    onClick={() => void askInvite(true)}
                    data-testid="pt-new-link"
                  >
                    {tr("pt_new_link", undefined, "New link")}
                  </Button>
                </div>
                {linkFailed && (
                  <p className="text-xs text-[var(--color-warn)]" data-testid="pt-new-link-failed">
                    {tr("pt_new_link_failed", undefined, "A new link could not be made. Try again.")}
                  </p>
                )}
                {invite?.code && (
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
                      {tr("pt_code_label", undefined, "Room code")}
                      <span className="font-mono text-lg font-semibold tracking-wider text-[var(--color-text)]" data-testid="pt-code">
                        {formatCode(invite.code)}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        leftIcon={codeCopied ? <Check size={14} /> : <Copy size={14} />}
                        onClick={() => void copyCode()}
                        data-testid="pt-copy-code"
                      >
                        {codeCopied ? tr("pt_copied", undefined, "Copied") : tr("pt_copy_code", undefined, "Copy room code")}
                      </Button>
                    </div>
                    <p className="text-xs text-[var(--color-muted)]">
                      {tr("pt_code_hint_any", undefined, "A friend can type it in Play › Rooms › Join with a code/link, from any network.")}
                    </p>
                  </div>
                )}
                {/* Someone keeps guessing: a new code stops it (the engine clears the warning). */}
                {state.room.manyWrongCodes && (
                  <div
                    className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]"
                    data-testid="pt-many-wrong-codes"
                  >
                    <span className="min-w-0 flex-1 basis-[12rem]">
                      {tr("room_many_wrong_codes", undefined, "Many wrong room codes were tried. Make a new code?")}
                    </span>
                    <Button size="sm" variant="secondary" leftIcon={<RefreshCw size={14} />} onClick={() => void askInvite(true)} data-testid="pt-many-wrong-codes-new">
                      {tr("room_new_code", undefined, "New code")}
                    </Button>
                  </div>
                )}
              </div>
            ) : linkFailed ? (
              <div className="space-y-2">
                <p className="text-xs text-[var(--color-warn)]" data-testid="pt-new-link-failed">
                  {tr("pt_new_link_failed", undefined, "A new link could not be made. Try again.")}
                </p>
                <Button size="sm" variant="ghost" leftIcon={<RefreshCw size={14} />} onClick={() => void askInvite(true)} data-testid="pt-new-link">
                  {tr("pt_new_link", undefined, "New link")}
                </Button>
              </div>
            ) : (
              <p className="text-xs text-[var(--color-muted)]">…</p>
            )}
            {netNote && (
              <p
                className={`text-xs ${netNote.tone === "warn" ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`}
                data-testid={netNote.id}
              >
                {netNote.text}
              </p>
            )}
            {link && onNet && (
              <p className="text-xs text-[var(--color-muted)]" data-testid="pt-works-anywhere">
                {tr("pt_works_anywhere", undefined, "Works anywhere: on your Wi-Fi and over the internet.")}
              </p>
            )}
            {link && router && (
              <p
                className={`text-xs ${router.tone === "warn" ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`}
                data-testid={router.id}
              >
                {router.text}
              </p>
            )}
            {/* #720: Play Together never sets up Tailscale; it only uses the Tailscale app's
                network when both have it and it is the shorter way (join/pathRace, ICE). */}
            {link && onNet && (
              <p className="text-xs text-[var(--color-muted)]" data-testid="pt-no-tailscale">
                {tr(
                  "pt_no_tailscale_needed",
                  undefined,
                  "No Tailscale needed. The link takes the shortest way: your Wi-Fi, Tailscale if you both use the Tailscale app, or the internet.",
                )}
              </p>
            )}
            {link && onNet && <InternetHint testId="pt-addresses" />}
            {/* The rooms server internet invites go through: online, unreachable, or this app
                too old for it (hub_status.rs). Only while invites work anywhere. */}
            {netOffered && anywhere && <HubStatusPill source={hubSource} testId="pt-hub" />}
            {link && wifiWhy && (
              <p
                className={`text-xs ${wifiWhy === "offline" ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`}
                data-testid="pt-wifi-only"
                data-why={wifiWhy}
              >
                {wifiWhy === "offline"
                  ? tr("pt_wifi_only_offline", undefined, "Works on your Wi-Fi only (no internet right now).")
                  : tr(
                      "pt_wifi_only_setting",
                      undefined,
                      "Invites work only on your Wi-Fi. For friends somewhere else, set Invites work to Anywhere in Settings › App › Play Room.",
                    )}
              </p>
            )}
            {/* The Wi-Fi's link on a computer with more than one network: which one. The one
                link needs no choice (ICE finds the way). */}
            {invite && !onNet && (
              <NetworkChoice
                urls={addresses}
                tailscale={invite.tailscale ?? null}
                current={link}
                onPick={(u) => {
                  setPicked(u);
                  pickNetwork(u && invite.tailscale && urlHost(u) === invite.tailscale ? "tailscale" : "home");
                }}
                otherNetwork={tr("pt_other_network", undefined, "This computer is on more than one network: pick the one your friend is on.")}
                testId="pt-addresses"
                addressTestId="pt-address"
              />
            )}
          </Step>
          <Step n={2} title={tr("room_asks", { n: state.asks.length }, `Asks (${state.asks.length})`)}>
            <p className="text-xs text-[var(--color-muted)]">
              {tr("room_asks_body", undefined, "When someone asks, Let in appears over the picture too. Only people you let in can play.")}
            </p>
            {state.asks.length > 0 && (
              <ul className="space-y-1.5" data-testid="pt-asks">
                {state.asks.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center gap-2 text-sm" data-testid="pt-ask-row">
                    <span className="min-w-0 flex-1 truncate font-medium">{friendName(tr, a.name)}</span>
                    <AskWhat ask={a} />
                    <AskFacts ask={a} />
                    {a.onPs5 && (
                      <span className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium" data-testid="pt-ask-ps5">
                        {tr("pt_on_ps5", undefined, "On a PS5")}
                      </span>
                    )}
                    {a.onPs4 && (
                      <span className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium" data-testid="pt-ask-ps4">
                        {tr("pt_on_ps4", undefined, "On a PS4")}
                      </span>
                    )}
                    {a.codecWarning && (
                      <span className="order-last flex w-full flex-wrap items-center gap-2 text-xs text-[var(--color-warn)]" data-testid="pt-ask-codec">
                        <span>{codecWarningText(tr, a.codecWarning, a.onPs4)}</span>
                        <SwitchToH264 addr={addr} />
                      </span>
                    )}
                    {a.room?.own && (
                      <span className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium" data-testid="pt-ask-own">
                        {tr("room_ask_own", undefined, "Your device")}
                      </span>
                    )}
                    {a.room?.own && askSeat(a) && (
                      <Button size="sm" variant="primary" onClick={() => void actions.itsMe(a.id)} data-testid="pt-ask-its-me">
                        {tr("room_its_me", undefined, "It's me (Player 1)")}
                      </Button>
                    )}
                    {a.room?.group && a.room.group > 1 && askSeat(a) ? (
                      <Button size="sm" variant="primary" onClick={() => void actions.allowGroup(a.id)} data-testid="pt-ask-allow-group">
                        {tr("room_let_all_in", undefined, "Let all from that PS5 in")}
                      </Button>
                    ) : (
                      <Button size="sm" variant="primary" onClick={() => void joinApi.decide(addr, a.id, true)} data-testid="pt-ask-allow">
                        {tr("room_let_in", undefined, "Let in")}
                      </Button>
                    )}
                    {a.room?.canWatch && watchPlace && (
                      // They asked to play: a viewer's place instead (no seat, no controller).
                      <Button size="sm" variant="secondary" onClick={() => void actions.letWatch(a.id)} data-testid="pt-ask-let-watch">
                        {tr("room_let_watch", undefined, "Let them watch")}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => void joinApi.decide(addr, a.id, false)} data-testid="pt-ask-deny">
                      {tr("room_say_no", undefined, "Say no")}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <ViewersTrustNote when={state.asks.some((a) => a.room?.role === "viewer" || (a.room?.canWatch && watchPlace))} testId="pt-ask-viewers-trust" />
            {state.asks.length > 0 && askSeat(state.asks[0]) && state.seatNext && <SeatNextNote name={friendName(tr, state.asks[0].name)} />}
            {state.asks.length > 0 && askSeat(state.asks[0]) && !state.seatNext && state.nextProfile && (
              <ProfileNextNote name={friendName(tr, state.asks[0].name)} profile={state.nextProfile.name} />
            )}
          </Step>
          <Step n={3} title={tr("pt_step_tv", undefined, "On the TV")}>
            <TvHint />
            <p className="text-xs text-[var(--color-muted)]">
              {tr("pt_step_tv_add", undefined, "Each player presses PS and chooses Add User › Play quickly. You don't need to do anything.")}
            </p>
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "pt_step_tv_menus",
                undefined,
                "On the home screen only you control the menus; your friend's controller plays inside games.",
              )}
            </p>
          </Step>
        </div>
      )}

      {helperOk && !failed && (
        <h3 className="text-sm font-semibold" data-testid="pt-players-title">
          {tr("room_players_count", { n: 1 + friendsIn(state).length, max: roomSize }, `Players (${1 + friendsIn(state).length} of ${roomSize})`)}
        </h3>
      )}
      {helperOk && !failed && (
        <ul className="flex flex-wrap gap-2" data-testid="pt-players">
          {playerSlots(state).map(({ player, guest }) => (
            <PlayerCard
              key={player}
              addr={addr}
              player={player}
              guest={guest}
              guests={state.guests}
              users={roomUsers}
              actions={actions}
              menu={{
                size: roomSize,
                viewerPlace: watchPlace,
                taken: friendsIn(state).map((g) => g.player),
                streamSeatAllowed: state.settings.streamSeat,
                pictureHere,
                voice: state.room.known && state.room.voice !== "off",
                chat: state.room.known && state.room.chat !== "off",
              }}
            />
          ))}
        </ul>
      )}

      {helperOk && !failed && state.hostFix && (
        <p className="text-sm text-[var(--color-warn)]" role="status" data-testid="room-host-fix">
          {state.hostFix.user
            ? tr(
                "room_host_fix",
                { name: state.hostFix.user },
                `Your controller may have lost its user. At the PS5 or in Remote Play, press PS and pick ${state.hostFix.user}.`,
              )
            : tr("room_host_fix_unnamed", undefined, "Your controller may have lost its user. At the PS5 or in Remote Play, press PS and pick your own user.")}
        </p>
      )}
      {helperOk && !failed && state.usersFull && (
        <p className="text-xs text-[var(--color-warn)]" role="status" data-testid="room-users-full">
          {tr(
            "room_users_full",
            undefined,
            "The PS5 has 4 users signed in. A player can't get a guest until one signs out (PS button › your profile › Log out on that guest), or make them a viewer.",
          )}
        </p>
      )}

      {helperOk && !failed && <ViewersGroup state={state} actions={actions} />}

      {helperOk && !failed && state.room.known && <HostVoice voiceMode={state.room.voice} ensureNotice={() => notice.ask("voice")} />}

      {helperOk && !failed && state.room.known && (
        <RoomChatBox
          lines={hostChatLines(state)}
          mode={state.room.chat}
          publicRoom={state.room.visibility === "public"}
          rude={state.room.visibility === "public"}
          onSend={(m) => actions.chat(m)}
          ensureNotice={() => notice.ask("chat")}
        />
      )}

      {helperOk && !failed && (
        <RoomSettings
          addr={addr}
          state={state}
          actions={actions}
          askNotice={() => notice.ask("public")}
          advanced={
            <div data-testid="pt-stream-seat">
              <Toggle
                checked={state.settings.streamSeat}
                onChange={(on) => {
                  onState({ ...state, settings: { ...state.settings, streamSeat: on } });
                  void joinApi.settings(addr, { stream_seat: on }).then((s) => s && onState(s));
                }}
                label={tr("room_friends_may_p1", undefined, "Friends may get Player 1 (when this device shows no picture)")}
                hint={tr("pt_stream_seat_hint", undefined, "Off: friends always get their own controller and pick a user on the TV.")}
              />
            </div>
          }
        />
      )}

      {/* Friends who joined from PS5Upload Play before: an invite to their TV in one click. */}
      {helperOk && !failed && <FriendsPs5s addr={addr} open={state.open} />}

      {helperOk && !failed && peers.connecting.length > 0 && (
        <ul className="space-y-1" data-testid="pt-net-peers">
          {peers.connecting.map((p) => (
            <li key={p.gid} className="flex items-center gap-2 text-xs" data-testid="pt-net-peer">
              <span className="font-medium">{tr("pt_net_friend", undefined, "A friend on the internet")}</span>
              <span className="text-[var(--color-muted)]">{tr("pt_net_connecting", undefined, "Connecting…")}</span>
            </li>
          ))}
        </ul>
      )}
      {helperOk && !failed && peers.failed.length > 0 && (
        <div
          className="flex items-start gap-2 rounded-lg bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]"
          data-testid="pt-net-peer-failed"
        >
          <span className="flex-1">
            {tr("pt_net_peer_failed", undefined, "Couldn't connect from their network")}
            {failedWhy && (
              <span className="mt-0.5 block" data-testid="pt-net-peer-failed-why">
                {failedWhy}
              </span>
            )}
            <span className="mt-0.5 block text-[var(--color-muted)]" data-testid="pt-net-peer-failed-hint">
              {tr(
                "pt_net_peer_failed_hint",
                undefined,
                "Your networks couldn't reach each other directly. Tailscale always gets through: both of you join one Tailscale network, then send the link again.",
              )}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setDismissed((d) => new Set([...d, ...peers.failed.map((p) => p.gid)]))}
            aria-label={tr("rp_phone_close", undefined, "Close")}
            className="rounded p-0.5 hover:bg-[var(--color-surface-3)]"
            data-testid="pt-net-peer-failed-dismiss"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {lowerOffer && (
        <div data-testid="pt-lower" data-to={lowerOffer.toKbps}>
          <Callout
            tone="warn"
            title={tr(
                  "pt_lower_for_all",
                  {
                    name: friendName(tr, lowerOffer.guest.name),
                    got: Math.round(lowerOffer.gotKbps / 100) / 10,
                    to: lowerOffer.toKbps / 1000,
                  },
                  `${friendName(tr, lowerOffer.guest.name)}'s connection carries about ${Math.round(lowerOffer.gotKbps / 100) / 10} Mbps. Lower the stream to ${lowerOffer.toKbps / 1000} Mbps so everyone keeps up? The picture restarts for a few seconds and everyone keeps their place.`,
                )}
          >
              <div className="flex flex-wrap gap-2">
                {hasStream && (
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid="pt-lower-go"
                    onClick={() => {
                      setLowerSeen((s) => new Set([...s, lowerOffer.guest.id]));
                      void useRpQualityStore.getState().restartWith({ bitrateKbps: lowerOffer.toKbps });
                    }}
                  >
                    {tr("pt_lower_to", { to: lowerOffer.toKbps / 1000 }, `Lower to ${lowerOffer.toKbps / 1000} Mbps`)}
                  </Button>
                )}
                <Button size="sm" variant="ghost" data-testid="pt-lower-dismiss" onClick={() => setLowerSeen((s) => new Set([...s, lowerOffer.guest.id]))}>
                  {tr("rp_phone_close", undefined, "Close")}
                </Button>
              </div>
          </Callout>
        </div>
      )}

      {slow && !lowerOffer && can720 && (
        <div data-testid="pt-slow">
          <Callout
            tone="warn"
            title={tr(
              "pt_slow",
              { name: friendName(tr, slow.name), ms: Math.round(slow.rttMs ?? 0) },
              `${friendName(tr, slow.name)}'s connection is slow (${Math.round(slow.rttMs ?? 0)} ms).`,
            )}
            action={
              <Button
                size="sm"
                variant="primary"
                disabled={switching}
                onClick={() => void useRpQualityStore.getState().switchTo720()}
                data-testid="pt-slow-720"
              >
                {tr("rp_busy_net_switch", undefined, "Switch to 720p")}
              </Button>
            }
          >
            {tr(
              "pt_slow_720_body",
              undefined,
              "720p is smoother for everyone. The picture restarts for a few seconds and everyone keeps their place.",
            )}
          </Callout>
        </div>
      )}
      {slow && !lowerOffer && !can720 && (
        <div data-testid="pt-slow">
          <Callout
            tone="warn"
            title={tr(
              "pt_slow",
              { name: friendName(tr, slow.name), ms: Math.round(slow.rttMs ?? 0) },
              `${friendName(tr, slow.name)}'s connection is slow (${Math.round(slow.rttMs ?? 0)} ms).`,
            )}
          >
            {tr(
              "pt_slow_body2",
              undefined,
              "Lower Play quality in Settings › Picture (720p or 30 fps) for a smoother picture for everyone.",
            )}
          </Callout>
        </div>
      )}

      {helperOk && !failed && (
        <div data-testid="pt-block">
          <Toggle
            checked={state.settings.blockSystemButtons}
            onChange={(on) => {
              onState({ ...state, settings: { ...state.settings, blockSystemButtons: on } });
              void joinApi.settings(addr, { block_system_buttons: on }).then((s) => s && onState(s));
            }}
            label={tr("pt_block", undefined, "Block PS & Create for friends")}
            hint={tr(
              "pt_block_hint",
              undefined,
              "Friends get one press of PS to pick a user when they join; after that PS and Create are off.",
            )}
          />
        </div>
      )}

      {/* An engine from before internet invites: Tailscale is the way for a friend elsewhere. */}
      {!netOffered && (
        <p className="flex items-start gap-2 text-xs text-[var(--color-muted)]" data-testid="pt-tailscale">
          <Gamepad2 size={14} className="mt-0.5 shrink-0" />
          {tr(
            "pt_tailscale",
            undefined,
            "Playing from somewhere else? Both of you join the same Tailscale network, then share the link.",
          )}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {/* A long label: on a phone it wraps inside the panel (a button is one line and keeps its
            width by default, so this one ran past the right edge). */}
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<Smartphone size={14} className="shrink-0" />}
          onClick={onPhones}
          data-testid="pt-phones"
          className="max-w-full shrink! rounded-2xl! text-start whitespace-normal! [&>span]:overflow-visible [&>span]:whitespace-normal"
        >
          {tr("pt_phones_link", undefined, "Use a phone as your controller, or let someone watch")}
        </Button>
      </div>
      {notice.dialog}
    </div>
  );
}

/** The host's chat as the box shows it. */
export function hostChatLines(state: JoinHostState): ChatBoxLine[] {
  return state.room.chatLog.map((l) => ({ n: l.n, from: l.from, mine: l.host, quick: l.quick, text: l.text, times: l.x }));
}

/**
 * Who is asking, as far as it can be known. "Played with you before" shows only when their
 * device proved it with the friend pass this computer gave it (the engine checks; a name, a tag
 * or a word in the ask never counts), with when they last played and what. A name like a
 * friend's without that proof is pointed out; anyone else who found the room by themselves
 * (Rooms, Friends, Nearby) is "New here". An invite the host handed out, the host's own device
 * and another controller of a PS5 already in get no note.
 */
export function AskTrustChip({ ask, onDark = false }: { ask: JoinAsk; onDark?: boolean }) {
  const tr = useTr();
  const t = askTrust(ask.room);
  if (!t) return null;
  const base = "inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium";
  if (t.kind === "friend") {
    const when = t.proof.lastUnix ? new Date(t.proof.lastUnix * 1000).toLocaleDateString() : null;
    const more = [when, t.proof.game].filter(Boolean).join(" · ");
    return (
      <span
        className={`${base} ${onDark ? "bg-emerald-400/20 text-emerald-200" : "bg-[var(--color-good-soft)] text-[var(--color-good)]"}`}
        title={tr("room_ask_friend_hint", undefined, "Their device showed the pass your PS5Upload gave it the last time you let them in. A name alone never gets this mark.")}
        data-testid="pt-ask-friend"
      >
        <BadgeCheck size={12} className="shrink-0" aria-hidden />
        <span className="min-w-0 truncate">
          {tr("room_ask_friend", undefined, "Played with you before")}
          {more ? ` · ${more}` : ""}
        </span>
      </span>
    );
  }
  if (t.kind === "impostor") {
    return (
      <span
        className={`${base} ${onDark ? "bg-amber-400/20 text-amber-200" : "bg-[var(--color-warn-soft)] text-[var(--color-warn)]"}`}
        title={tr("room_ask_new_hint", undefined, "Nothing shows this device played with you before. Anyone can type any name.")}
        data-testid="pt-ask-not-friend"
      >
        <TriangleAlert size={12} className="shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{tr("room_ask_not_friend", { name: t.name }, `Not the ${t.name} you played with`)}</span>
      </span>
    );
  }
  return (
    <span
      className={`${base} ${onDark ? "bg-white/15 text-white/85" : "bg-[var(--color-surface)] text-[var(--color-muted)]"}`}
      title={tr("room_ask_new_hint", undefined, "Nothing shows this device played with you before. Anyone can type any name.")}
      data-testid="pt-ask-new"
    >
      <UserPlus size={12} className="shrink-0" aria-hidden />
      {tr("room_ask_new", undefined, "New here")}
    </span>
  );
}

/** The ask is for a player's seat from outside the room (the plain ask): what "It's me", "Let all
 *  from that PS5 in" and the next seat's notes are about. Not an ask to watch, nor one of a kind
 *  this app does not know. */
export function askSeat(a: JoinAsk): boolean {
  return a.room?.role !== "viewer" && !a.room?.kind;
}

/** What an ask is for, in a line over the picture. Any ask is told by its `role`, so one of a
 *  `kind` the engine adds later still shows, and is answered yes or no like the rest. (A viewer's
 *  ask for a seat is no ask to come in: it is on their viewer row, [`seatAskLine`].) */
export function askLine(tr: Tr, a: JoinAsk): string {
  const name = friendName(tr, a.name);
  if (a.room?.role === "viewer") return tr("pt_asks_watch", { name }, `${name} wants to watch`);
  if (a.onPs4) return tr("pt_asks_ps4", { name }, `${name} wants to play with you on a PS4`);
  return a.onPs5 ? tr("pt_asks_ps5", { name }, `${name} wants to play with you on a PS5`) : tr("pt_asks", { name }, `${name} wants to play with you`);
}

/** "Wants to watch" / "Asks for a seat" on an ask's row (nothing for a plain ask to play). */
function AskWhat({ ask }: { ask: JoinAsk }) {
  const tr = useTr();
  const r = ask.room;
  const text = r?.role === "viewer" ? tr("room_ask_watch", undefined, "Wants to watch") : null;
  if (!text) return null;
  return (
    <span className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium" data-testid="pt-ask-what" data-role={r?.role} data-kind={r?.kind ?? ""}>
      {text}
    </span>
  );
}

/** "Jo · 9C11 · from Rooms · password ✓ · about 70 ms" (design 5). */
function AskFacts({ ask }: { ask: JoinAsk }) {
  const tr = useTr();
  const r = ask.room;
  if (!r) return null;
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--color-muted)]" data-testid="pt-ask-facts">
      {r.tag && <span className="font-mono">{r.tag}</span>}
      <AskTrustChip ask={ask} />
      {/* "Friends" and "played before" are words anyone's app can say: the mark above is what
          was checked, so only the other ways in are named here. */}
      {r.source && r.source !== "invite" && r.source !== "friends" && r.source !== "again" && (
        <span data-testid="pt-ask-source">{viaText(tr, r.source)}</span>
      )}
      {r.passwordOk === true && <span data-testid="pt-ask-password">{tr("room_password_ok", undefined, "password ✓")}</span>}
      {r.group && r.group > 1 && <span>{tr("room_group_n", { n: r.group }, `${r.group} players`)}</span>}
      {r.rttHint != null && <PingBars compact estimate tier={null} ms={r.rttHint} testId="pt-ask-ping" />}
    </span>
  );
}

/** "Vic is watching and asks for a seat": a viewer's ask, in a line (over the picture, and as a
 *  notification). */
export function seatAskLine(tr: Tr, v: Pick<JoinViewer, "name">): string {
  const name = friendName(tr, v.name);
  return tr("pt_asks_seat", { name }, `${name} is watching and asks for a seat`);
}

/** The host's answers to a viewer's ask for a seat: the lowest free seat, or "not now" (they are
 *  told, and may ask again after a while). A refusal is told; an ask that is already gone needs
 *  no "not now". */
export async function answerSeatAsk(tr: Tr, addr: string, id: number, yes: boolean): Promise<boolean> {
  const r = yes ? await roomApi.toSeat(addr, id, "seat") : await roomApi.declineSeat(addr, id);
  if (!r.ok && r.error !== "no_ask") pushNotification("warning", refusalText(tr, r.error));
  return r.ok;
}

/** A viewer's ask for a seat over the picture: Give a seat, or Not now. */
function SeatAskOverlay({ addr, viewer }: { addr: string; viewer: JoinViewer }) {
  const tr = useTr();
  return (
    <div
      className="pointer-events-auto absolute left-1/2 top-28 z-40 flex w-max max-w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 flex-wrap items-center gap-2 rounded-full bg-black/85 px-4 py-2 text-sm text-white shadow-lg phone:top-2 phone:max-w-[calc(100%-1rem)] phone:justify-center phone:gap-x-2 phone:gap-y-1 phone:rounded-2xl phone:px-3 phone:py-1.5 phone:text-xs"
      data-testid="pt-seat-ask"
      data-viewer={viewer.id}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <Users size={14} />
      <span data-testid="pt-seat-ask-line">{seatAskLine(tr, viewer)}</span>
      <button
        type="button"
        className="rounded-full bg-white px-3 py-1 text-xs font-medium text-black"
        onClick={() => void answerSeatAsk(tr, addr, viewer.id, true)}
        data-testid="pt-seat-ask-give"
      >
        {tr("room_give_seat", undefined, "Give a seat")}
      </button>
      <button
        type="button"
        className="rounded-full bg-white/15 px-3 py-1 text-xs"
        onClick={() => void answerSeatAsk(tr, addr, viewer.id, false)}
        data-testid="pt-seat-ask-no"
      >
        {tr("room_seat_not_now", undefined, "Not now")}
      </button>
    </div>
  );
}

/** A friend asking to play: shown over the picture, full screen included. */
export function JoinAsks({
  addr,
  asks,
  seatNext = false,
  nextProfile = null,
  seatAsks = [],
}: {
  addr: string | null;
  asks: JoinHostState["asks"];
  /** Allowing the first one gives them this stream's controller (Player 1, as the host's user). */
  seatNext?: boolean;
  /** Allowing the first one seats them in this PS5 profile (the host's choice for their player). */
  nextProfile?: string | null;
  /** Viewers asking for a seat ([`seatAsks`]): shown once no ask to come in waits. */
  seatAsks?: JoinViewer[];
}) {
  const tr = useTr();
  if (!addr) return null;
  if (!asks.length) return seatAsks.length ? <SeatAskOverlay addr={addr} viewer={seatAsks[0]} /> : null;
  const a = asks[0];
  const seat = askSeat(a);
  return (
    <div
      // On a phone the picture is small (about 190 px tall): the request starts at its top and
      // may be nearly as wide, so its two buttons stay inside the picture (German wrapped them
      // out of it).
      className={`pointer-events-auto absolute left-1/2 top-28 z-40 flex w-max max-w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 flex-wrap items-center gap-2 bg-black/85 px-4 py-2 text-sm text-white shadow-lg phone:top-2 phone:max-w-[calc(100%-1rem)] phone:justify-center phone:gap-x-2 phone:gap-y-1 phone:rounded-2xl phone:px-3 phone:py-1.5 phone:text-xs ${
        seatNext || nextProfile || a.codecWarning || askTrust(a.room) || a.room?.role === "viewer" ? "rounded-2xl" : "rounded-full"
      }`}
      data-testid="pt-ask"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <Users size={14} />
      <span data-testid="pt-ask-line">{askLine(tr, a)}</span>
      <ViewersTrustNote when={a.room?.role === "viewer"} onDark testId="pt-ask-overlay-viewers-trust" />
      {askTrust(a.room) && (
        // Who it is, as far as it was checked, before the host presses Let in.
        <span className="order-last flex w-full" data-testid="pt-ask-overlay-trust">
          <AskTrustChip ask={a} onDark />
        </span>
      )}
      {a.codecWarning && (
        <span className="order-last flex w-full flex-wrap items-center gap-2 text-xs text-amber-200" data-testid="pt-ask-overlay-codec">
          <span>{codecWarningText(tr, a.codecWarning, a.onPs4)}</span>
          <SwitchToH264 addr={addr} onDark />
        </span>
      )}
      {seat && seatNext && <SeatNextNote name={friendName(tr, a.name)} className="order-last w-full text-xs text-white/75" />}
      {seat && !seatNext && nextProfile && (
        <ProfileNextNote name={friendName(tr, a.name)} profile={nextProfile} className="order-last w-full text-xs text-white/75" />
      )}
      {a.room?.own && seat && (
        // The host's own device (another screen of theirs): in as Player 1.
        <button
          type="button"
          className="rounded-full bg-white px-3 py-1 text-xs font-medium text-black"
          onClick={() => void roomApi.itsMe(addr, a.id)}
          data-testid="pt-allow-its-me"
        >
          {tr("room_its_me", undefined, "It's me (Player 1)")}
        </button>
      )}
      {a.room?.group && a.room.group > 1 && seat ? (
        // Another controller of a PS5 already in: the same choice as in the panel.
        <button
          type="button"
          className="rounded-full bg-white px-3 py-1 text-xs font-medium text-black"
          onClick={() => void roomApi.allowGroup(addr, a.id)}
          data-testid="pt-allow-group"
        >
          {tr("room_let_all_in", undefined, "Let all from that PS5 in")}
        </button>
      ) : (
        <button
          type="button"
          className={`rounded-full px-3 py-1 text-xs font-medium ${a.room?.own && seat ? "bg-white/15 text-white" : "bg-white text-black"}`}
          onClick={() => void joinApi.decide(addr, a.id, true)}
          data-testid="pt-allow"
        >
          {tr("room_let_in", undefined, "Let in")}
        </button>
      )}
      <button
        type="button"
        className="rounded-full bg-white/15 px-3 py-1 text-xs"
        onClick={() => void joinApi.decide(addr, a.id, false)}
        data-testid="pt-deny"
      >
        {tr("room_say_no", undefined, "Say no")}
      </button>
    </div>
  );
}

/**
 * Where the room panel shows after the host closed the room: it stays closed (the panel opens a
 * room whenever it shows, so Your room used to start a new one at once and Close room seemed to do
 * nothing) until the host opens a new one here.
 */
export function RoomClosedCard({ onOpen, onHide }: { onOpen: () => void; onHide: () => void }) {
  const tr = useTr();
  return (
    <div
      role="region"
      className="flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] p-4"
      data-testid="pt-room-closed"
    >
      <Users size={16} className="shrink-0" />
      <span className="min-w-0 flex-1 text-sm">{tr("room_no_closed", undefined, "This room is closed.")}</span>
      <Button size="sm" variant="secondary" onClick={onOpen} data-testid="pt-room-reopen">
        {tr("room_reopen", undefined, "Open a new room")}
      </Button>
      <button
        type="button"
        onClick={onHide}
        aria-label={tr("rp_phone_close", undefined, "Close")}
        className="rounded p-1 hover:bg-[var(--color-surface-3)]"
      >
        <X size={16} />
      </button>
    </div>
  );
}
