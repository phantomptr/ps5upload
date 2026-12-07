import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Eye } from "lucide-react";

import { Button, OverflowMenu } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import { clock } from "../../../lib/clockText";
import { VIEWERS_MOST } from "../../../lib/room/room";
import { markViewersNoteSeen, viewersNoteSeen } from "../../../lib/room/viewersNote";
import { useTr } from "../../../state/lang";
import { AUTO_MAX_KBPS, useRemotePlayStore } from "../../../state/remotePlay";
import { pushNotification } from "../../../state/notifications";
import { asksSeatNow, freeSeats, friendsIn, viewersIn, type JoinHostState, type JoinViewer } from "../playTogetherState";
import { ChoiceRow } from "./roomControls";
import type { RoomActions } from "./useRoomActions";

type Tr = ReturnType<typeof useTr>;

/** Up to this many viewers the picture copies usually fit a home connection; above it, a tip
 *  points to Go live (no measure of this computer's internet upload is kept). */
export const VIEWERS_EASY = 4;

/** About how much of the host's upload each viewer takes (Mbit/s, one decimal), from the stream's
 *  rate (kbit/s; 0: Auto, which goes up to AUTO_MAX_KBPS). */
export function viewerMbps(kbps: number): number {
  return Math.round((kbps > 0 ? kbps : AUTO_MAX_KBPS) / 100) / 10;
}

/** "Viewers: Off 1 … 16" with what a viewer is and what they cost: about N Mbps of upload each,
 *  the total for the number chosen, and above a few, Go live for a bigger audience. `streamKbps`:
 *  the stream's rate when the engine says it; else this device's Remote Play rate. */
export function ViewersChoice({
  value,
  onPick,
  testId,
  streamKbps = null,
}: {
  value: number;
  onPick: (n: number) => void;
  testId: string;
  streamKbps?: number | null;
}) {
  const tr = useTr();
  const prefKbps = useRemotePlayStore((st) => st.prefs.bitrateKbps);
  const each = viewerMbps(streamKbps ?? prefKbps);
  const total = Math.round(each * value * 10) / 10;
  return (
    <div className="space-y-1">
      <ChoiceRow
        label={tr("room_viewers", undefined, "Viewers")}
        value={value}
        choices={Array.from({ length: VIEWERS_MOST + 1 }, (_, n) => ({
          value: n,
          label: n === 0 ? tr("room_viewers_off", undefined, "Off") : String(n),
        }))}
        onPick={onPick}
        testId={testId}
      />
      <p className="text-xs text-[var(--color-muted)]" data-testid={`${testId}-hint`}>
        {tr(
          "room_viewers_hint",
          undefined,
          "Viewers watch without a controller. Each one is another copy of the picture sent from this computer, so fewer keeps your game smooth.",
        )}
      </p>
      {value > 0 && (
        <p className="text-xs text-[var(--color-muted)]" data-testid={`${testId}-upload`}>
          {tr(
            "room_viewers_upload",
            { mbps: each, total, count: value },
            `Each viewer uses about ${each} Mbps of your upload (${total} Mbps for ${value}).`,
          )}
        </p>
      )}
      {value > VIEWERS_EASY && (
        <p className="text-xs text-[var(--color-warn)]" data-testid={`${testId}-golive`}>
          {tr("room_viewers_golive", undefined, "For a bigger audience, use Go live.")}
        </p>
      )}
    </div>
  );
}

/**
 * The first time a host lets people watch: what a viewer sees. Shown once on this device (it is
 * remembered as soon as it shows), and it stays up for as long as this place needs it.
 */
export function ViewersTrustNote({ when, onDark = false, testId = "room-viewers-trust" }: { when: boolean; onDark?: boolean; testId?: string }) {
  const tr = useTr();
  // "showing": this place is the one showing it, and keeps it up after it is remembered, until
  // its reason goes (the ask is answered, the setting changes). Then it is done for good.
  const [phase, setPhase] = useState<"unseen" | "showing" | "done">(() => (viewersNoteSeen() ? "done" : "unseen"));
  const show = when && (phase === "showing" || (phase === "unseen" && !viewersNoteSeen()));
  useEffect(() => {
    if (show) {
      markViewersNoteSeen();
      setPhase("showing");
    } else if (phase === "showing") {
      setPhase("done");
    }
  }, [show, phase]);
  if (!show) return null;
  return (
    <p
      className={
        onDark
          ? "order-last w-full text-xs text-amber-200"
          : "rounded-lg bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]"
      }
      data-testid={testId}
    >
      {tr(
        "room_viewers_trust",
        undefined,
        "A viewer sees everything on your PS5's screen, including the home screen and messages. Only let in people you trust.",
      )}
    </p>
  );
}

/** What a viewer is doing, in words. */
export function viewerStatusText(tr: Tr, v: Pick<JoinViewer, "status" | "pause" | "reconnectingLeftS">): string {
  switch (v.status) {
    case "left":
      return tr("pt_status_left", undefined, "Left");
    case "reconnecting": {
      const time = clock(v.reconnectingLeftS ?? 0);
      return tr("pt_status_reconnecting", { time }, `Reconnecting ${time}`);
    }
    case "paused":
      return v.pause === "host"
        ? tr("room_viewer_paused_host", undefined, "Paused by you")
        : tr("room_viewer_paused_players", undefined, "Paused to keep the game smooth");
    default:
      return tr("room_viewer_watching", undefined, "Watching");
  }
}

export type ViewerAction =
  | { kind: "pause"; on: boolean }
  | { kind: "talk"; on: boolean }
  | { kind: "mute_voice"; on: boolean }
  | { kind: "mute_chat"; on: boolean }
  | { kind: "seat"; to: number }
  | { kind: "pass" }
  | { kind: "remove" };

/**
 * What the host may do to one viewer: pause or resume their picture, let them talk (they only
 * listen otherwise), mute, give a free seat (Player 2 and up, and only when their app can take
 * one), pass them the host's own controller while the host keeps watching (`pass`: nobody has it;
 * never someone from the public Rooms list), remove. Pure, for tests.
 */
export function viewerActions(
  v: Pick<JoinViewer, "status" | "pause" | "talk" | "canPlay" | "room">,
  o: { seats: number[]; voice: boolean; chat: boolean; pass?: boolean },
): ViewerAction[] {
  if (v.status === "left") return [];
  const out: ViewerAction[] = [{ kind: "pause", on: v.status !== "paused" && !v.pause }];
  if (o.voice) {
    out.push({ kind: "talk", on: !v.talk });
    if (v.talk) out.push({ kind: "mute_voice", on: !v.room.muted.voice });
  }
  if (o.chat) out.push({ kind: "mute_chat", on: !v.room.muted.chat });
  if (v.canPlay) for (const to of o.seats) out.push({ kind: "seat", to });
  if (v.canPlay && o.pass && !v.room.fromRooms && v.status !== "reconnecting") out.push({ kind: "pass" });
  out.push({ kind: "remove" });
  return out;
}

function actionLabel(tr: Tr, a: ViewerAction): string {
  switch (a.kind) {
    case "pause":
      return a.on ? tr("room_viewer_pause", undefined, "Pause their picture") : tr("room_viewer_resume", undefined, "Resume their picture");
    case "talk":
      return a.on ? tr("room_viewer_talk", undefined, "Let them talk") : tr("room_viewer_listen", undefined, "Listen only");
    case "mute_voice":
      return a.on ? tr("room_mute_voice", undefined, "Mute voice") : tr("room_unmute_voice", undefined, "Unmute voice");
    case "mute_chat":
      return a.on ? tr("room_mute_chat", undefined, "Mute chat") : tr("room_unmute_chat", undefined, "Unmute chat");
    case "seat":
      return tr("room_viewer_seat", { n: a.to }, `Give a seat: Player ${a.to}`);
    case "pass":
      return tr("room_pass_controller", undefined, "Pass your controller (you watch)");
    case "remove":
      return tr("room_remove", undefined, "Remove…");
  }
}

function ViewerMenu({ viewer, name, actions, list }: { viewer: JoinViewer; name: string; actions: RoomActions; list: ViewerAction[] }) {
  const tr = useTr();
  const { choose, dialog } = useConfirm();
  // Who has this row now: read again once a question has been answered.
  const latest = useRef(viewer);
  useLayoutEffect(() => {
    latest.current = viewer;
  });
  const run = async (a: ViewerAction) => {
    switch (a.kind) {
      case "pause":
        return actions.viewer({ id: viewer.id, pause: a.on });
      case "talk":
        return actions.viewer({ id: viewer.id, talk: a.on });
      case "mute_voice":
        return actions.muteViewer(viewer.id, { voice: a.on });
      case "mute_chat":
        return actions.muteViewer(viewer.id, { chat: a.on });
      case "seat":
        return actions.toSeat(viewer.id, a.to);
      case "pass":
        return actions.toSeat(viewer.id, "pass");
      case "remove": {
        const room = { value: "room", label: tr("room_remove_block_room", undefined, "Remove, and don't let them back in this room") };
        const plain = { value: "none", label: tr("room_remove_plain", undefined, "Remove (they can ask again)") };
        const always = { value: "always", label: tr("room_remove_block_always", undefined, "Remove, and block on this computer") };
        const pick = await choose({
          title: tr("room_viewer_remove_title", { name }, `Remove ${name}? They stop watching now.`),
          confirmLabel: tr("room_remove_go", undefined, "Remove"),
          destructive: true,
          choices: viewer.room.fromRooms ? [room, plain, always] : [plain, room, always],
        });
        if (!pick) return;
        if (latest.current.id !== viewer.id || latest.current.status === "left") {
          pushNotification("warning", tr("room_err_no_player", undefined, "That player isn't in the room any more."));
          return;
        }
        await actions.kickViewer(viewer.id, pick === "none" ? null : (pick as "room" | "always"));
        return;
      }
    }
  };
  // Pause and resume have their own button on the row.
  const items = list.filter((a) => a.kind !== "pause");
  if (!items.length) return null;
  return (
    <>
      <OverflowMenu
        ariaLabel={tr("room_player_menu", { name }, `${name}: more`)}
        items={items.map((a) => ({
          label: actionLabel(tr, a),
          destructive: a.kind === "remove",
          separator: a.kind === "remove",
          onSelect: () => void run(a),
          testId: `room-viewer-${a.kind}${a.kind === "seat" ? `-${a.to}` : ""}`,
        }))}
      />
      {dialog}
    </>
  );
}

const CHIP: Record<JoinViewer["status"], string> = {
  watching: "bg-[var(--color-good-soft)] text-[var(--color-good)]",
  paused: "bg-[var(--color-surface-3)] text-[var(--color-muted)]",
  reconnecting: "bg-[var(--color-warn-soft)] text-[var(--color-warn)]",
  left: "bg-[var(--color-surface-3)] text-[var(--color-muted)]",
};

/**
 * The room's viewers, under the players: how many of how many, each with what they are doing
 * and what the host can do, and one control for all of them. Nothing here lets anyone in: a
 * viewer comes through the room's own door (the asks above), like a player.
 */
export function ViewersGroup({ state, actions }: { state: JoinHostState; actions: RoomActions }) {
  const tr = useTr();
  const max = state.room.viewersMax;
  const list = state.viewers;
  const inRoom = viewersIn(state);
  // An engine from before viewers; or a room that takes none and has none.
  if (max == null || (max === 0 && list.length === 0)) return null;
  const friend = (name: string) => name || tr("pt_friend_fallback", undefined, "Friend");
  const seats = freeSeats(
    state.room.size,
    friendsIn(state).map((g) => g.player),
  );
  // Nobody on Player 1 (the host's own controller): it may be passed to a viewer.
  const pass = !friendsIn(state).some((g) => g.player === 1);
  const options = { seats, voice: state.room.voice !== "off", chat: state.room.chat !== "off", pass };
  const connected = inRoom.filter((v) => v.status !== "reconnecting");
  const anyPlaying = connected.some((v) => v.status === "watching");
  const anyPaused = connected.some((v) => v.status === "paused");
  // The engine paused someone for the players' sake: said once, calmly; it undoes it by itself.
  const forPlayers = inRoom.some((v) => v.pause === "players");
  return (
    <section className="space-y-2" data-testid="pt-viewers">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex min-w-0 flex-1 basis-[12rem] items-center gap-1.5 text-sm font-semibold" data-testid="pt-viewers-title">
          <Eye size={14} className="shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{tr("room_viewers_count", { n: inRoom.length, max }, `Viewers (${inRoom.length} of ${max})`)}</span>
        </h3>
        {anyPlaying && (
          <Button size="sm" variant="secondary" onClick={() => void actions.viewer({ all: true, pause: true })} data-testid="pt-viewers-pause-all">
            {tr("room_viewers_pause_all", undefined, "Pause all")}
          </Button>
        )}
        {anyPaused && (
          <Button size="sm" variant="secondary" onClick={() => void actions.viewer({ all: true, pause: false })} data-testid="pt-viewers-resume-all">
            {tr("room_viewers_resume_all", undefined, "Resume all")}
          </Button>
        )}
      </div>
      {forPlayers && (
        <p className="text-xs text-[var(--color-muted)]" data-testid="pt-viewers-trouble" data-trouble={state.playersTrouble ? "1" : "0"}>
          {tr(
            "room_viewers_trouble",
            undefined,
            "A player's connection is struggling, so viewers are paused for now. They come back by themselves.",
          )}
        </p>
      )}
      {list.length === 0 ? (
        <p className="text-xs text-[var(--color-muted)]" data-testid="pt-viewers-none">
          {tr("room_viewers_none", undefined, "Nobody is watching.")}
        </p>
      ) : (
        <ul className="flex flex-wrap gap-2" data-testid="pt-viewers-list">
          {list.map((v) => {
            const acts = viewerActions(v, options);
            const pause = acts.find((a): a is Extract<ViewerAction, { kind: "pause" }> => a.kind === "pause");
            return (
              <li
                key={v.id}
                className={`flex min-w-0 flex-1 basis-40 flex-col gap-1.5 rounded-lg border p-3 ${
                  v.status === "left" ? "border-dashed border-[var(--color-border)]" : "border-[var(--color-border)] bg-[var(--color-surface)]"
                }`}
                data-testid="pt-viewer"
                data-viewer={v.id}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate text-sm font-semibold" data-testid="pt-viewer-name">
                    {friend(v.name)}
                  </span>
                  {v.room.tag && <span className="shrink-0 font-mono text-xs text-[var(--color-muted)]">{v.room.tag}</span>}
                  {v.status !== "left" && (
                    <span className="ms-auto shrink-0">
                      <ViewerMenu viewer={v} name={friend(v.name)} actions={actions} list={acts} />
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${CHIP[v.status]}`} data-testid="pt-viewer-status" data-state={v.status} data-pause={v.pause ?? ""}>
                    {viewerStatusText(tr, v)}
                  </span>
                  {v.talk && v.status !== "left" && (
                    <span className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium" data-testid="pt-viewer-talk">
                      {tr("room_viewer_may_talk", undefined, "May talk")}
                    </span>
                  )}
                  {asksSeatNow(v) && (
                    <span className="rounded-full bg-[var(--color-accent-soft)] px-2 py-0.5 text-xs font-medium" data-testid="pt-viewer-asks-seat">
                      {tr("room_ask_seat", undefined, "Asks for a seat")}
                    </span>
                  )}
                </div>
                {asksSeatNow(v) && (
                  // Their ask for a seat: the lowest free seat, or "not now" (they are told).
                  <div className="flex flex-wrap gap-2" data-testid="pt-viewer-seat-ask">
                    <Button size="sm" variant="primary" onClick={() => void actions.toSeat(v.id, "seat")} data-testid="pt-viewer-seat-ask-give">
                      {tr("room_give_seat", undefined, "Give a seat")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void actions.declineSeat(v.id)} data-testid="pt-viewer-seat-ask-no">
                      {tr("room_seat_not_now", undefined, "Not now")}
                    </Button>
                  </div>
                )}
                {pause && v.status !== "reconnecting" && (
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" onClick={() => void actions.viewer({ id: v.id, pause: pause.on })} data-testid={pause.on ? "pt-viewer-pause" : "pt-viewer-resume"}>
                      {actionLabel(tr, pause)}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
