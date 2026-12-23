import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { ChevronDown, ChevronUp, Gamepad2, Globe, MonitorSmartphone, Play, Square, Users } from "lucide-react";

import { Button, Callout } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import type { SavedRoom } from "../../../lib/room/room";
import type { CodecPref } from "../../../lib/rpHdr";
import { useTr } from "../../../state/lang";
import { useRemotePlayStore } from "../../../state/remotePlay";
import { useRoomDraft } from "../../../state/roomDraft";
import { joinApi } from "../playTogetherState";
import { CreateRoomFields, roomNameShown } from "./CreateRoom";
import { visibilityText } from "./roomControls";
import { HostUserAsk, RoomReadyChecklist, SwitchBackSteps, useRoomReadiness } from "./RoomReadyChecklist";
import {
  codecFor,
  consoleUsers,
  draftFacts,
  hostChoice,
  keepAudience,
  lastAudience,
  readyChecks,
  setupNotes,
  type Audience,
  type SetupNote,
} from "./roomSetup";

type Tr = ReturnType<typeof useTr>;

/** A room open on the stream that runs now (stopping it closes the room). */
export interface OpenRoomHere {
  name: string;
  people: number;
}

/** "3 players · PS4s can join · Public · password on". */
export function setupSummary(
  tr: Tr,
  s: { size: number; audience: Audience | null; visibility: "private" | "public"; password: boolean },
): string {
  const parts = [tr("room_size_n", { n: s.size }, `${s.size} players`)];
  if (s.audience === "any") parts.push(tr("room_setup_sum_ps4", undefined, "PS4s can join"));
  if (s.audience === "best") parts.push(tr("room_setup_sum_no_ps4", undefined, "no PS4s"));
  parts.push(visibilityText(tr, s.visibility).label);
  if (s.password) parts.push(tr("room_setup_sum_pw", undefined, "password on"));
  return parts.join(" · ");
}

export function noteText(tr: Tr, n: SetupNote): string {
  switch (n.kind) {
    case "streaming":
      return tr(
        "room_setup_note_streaming",
        undefined,
        "Remote Play is already running: no user can be added or signed in now, and the picture stays as it started.",
      );
    case "unread":
      return tr(
        "pt_set_guests_unread",
        undefined,
        "Couldn't read the PS5's profiles. Check that the PS5 is on and the helper is running.",
      );
    case "rp":
      return tr("room_note_rp", undefined, "Remote Play isn't set up for this PS5 yet.");
    case "front":
      return tr("room_note_front", { name: n.name }, `Switch back to ${n.name} on the PS5 before you open.`);
  }
}

/**
 * "Create a Play Room" on one screen: what will open (the last room again, or a Private one), one
 * button, and everything else under Change. Only what is not right yet is said above the button
 * (someone else in front on the PS5, a user to choose); "Open anyway" opens it all the same. Remote
 * Play running on this PS5 but not shown here is stopped, or gone on with, first.
 */
export function RoomSetupFlow({
  host,
  consoleName,
  invites,
  savedSize,
  defaultName,
  saved,
  netHints,
  streamingHere,
  live = false,
  paired = true,
  openRoom,
  onStop,
  canStart,
  starting,
  startLabel,
  onOpen,
  changeOpen = false,
}: {
  host: string | null;
  consoleName: string | null;
  invites: "anywhere" | "wifi" | null | undefined;
  savedSize: number;
  defaultName: string;
  saved: SavedRoom | null;
  /** Where invites work, under the room's basics. */
  netHints: ReactNode;
  /** Remote Play runs on this PS5 (started elsewhere: another window, the API). */
  streamingHere: boolean;
  /** The stream plays here already: the room opens on it, nothing is started. */
  live?: boolean;
  /** This computer is paired with the PS5 for Remote Play. */
  paired?: boolean;
  /** The room open on that stream, if any. */
  openRoom: OpenRoomHere | null;
  onStop: () => void;
  canStart: boolean;
  starting: boolean;
  startLabel: string;
  /** Open room: the stream starts with this video format (null: as it runs now). */
  onOpen: (codec: CodecPref | null) => void;
  /** Change is open from the start (tests). */
  changeOpen?: boolean;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const { confirm, dialog } = useConfirm();
  const savedCodec = useRemotePlayStore((s) => s.prefs.codec);
  const draft = useRoomDraft((s) => s.draft);
  const [continued, setContinued] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [opening, setOpening] = useState(false);
  const [change, setChange] = useState(changeOpen);
  const [audience, setAudience] = useState<Audience>(() => lastAudience(savedCodec));
  const stopFirst = streamingHere && !continued;
  // The stream keeps the format it started with.
  const streaming = streamingHere || live;
  const ready = useRoomReadiness(host, paired && !stopFirst);
  const facts = draftFacts(draft, saved, savedSize);

  const stop = async () => {
    if (openRoom) {
      const ok = await confirm({
        title: tr("room_setup_stop_room_title", undefined, "Stop and close your room?"),
        message: tr(
          "room_setup_stop_room_body",
          { name: openRoom.name, n: openRoom.people },
          `${openRoom.name} is open with ${openRoom.people} people in it. Stopping Remote Play closes it for everyone.`,
        ),
        confirmLabel: tr("room_setup_stop_room_go", undefined, "Stop and close"),
        destructive: true,
      });
      if (!ok) return;
    }
    setStopping(true);
    onStop();
  };

  // Nothing said about the PS5's users before they are read.
  const users = ready.join ? consoleUsers(ready.join, ready.info, ready.stream) : null;
  const checks = users ? readyChecks(users, paired) : undefined;
  const notes = setupNotes({ unread: ready.read && !ready.join, streaming: streamingHere, checks: live ? undefined : checks });
  const me = users ? hostChoice(users, ready.stream, ready.join?.hostUser?.id ?? null) : null;
  // Whoever is in front matters only before the stream: then the PS5 switches no users.
  const away = !streaming && checks?.front.kind === "switch" ? checks.front : null;

  const open = async () => {
    setOpening(true);
    // The pairing says who the host is: kept with the room, so their user is never a player's.
    if (host && me?.set != null) await joinApi.hostUser(host, me.set);
    setOpening(false);
    if (!streaming) keepAudience(audience);
    onOpen(streaming ? null : codecFor(audience, savedCodec));
  };

  if (stopFirst)
    return (
      <div className="space-y-4" data-testid="room-setup" data-stage="stop">
        <Callout
          tone="warn"
          title={tr(
            "room_setup_stop_title",
            { name: consoleName ?? host ?? "" },
            `Remote Play is running on ${consoleName ?? host ?? ""}`,
          )}
        >
          <div className="space-y-2" data-testid="room-setup-stop">
            <p>
              {tr(
                "room_setup_stop_why",
                undefined,
                "Stop it to get your PS5 ready: the PS5 doesn't let you switch or add users during Remote Play, and the picture format is set when a stream starts.",
              )}
            </p>
            {openRoom && (
              <p data-testid="room-setup-stop-room">
                {tr(
                  "room_setup_stop_room_open",
                  { name: openRoom.name, n: openRoom.people },
                  `Your room ${openRoom.name} is open with ${openRoom.people} people in it. Stopping closes it.`,
                )}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="primary" leftIcon={<Square size={14} />} loading={stopping} onClick={() => void stop()} data-testid="room-setup-stop-go">
                {tr("rp_stop", undefined, "Stop")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setContinued(true)} data-testid="room-setup-continue">
                {tr("room_setup_continue", undefined, "Continue anyway")}
              </Button>
            </div>
          </div>
        </Callout>
        {dialog}
      </div>
    );

  return (
    <div className="space-y-4" data-testid="room-setup" data-stage="room">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1 basis-[14rem]">
          <p className="truncate font-medium" data-testid="room-setup-name">
            {roomNameShown(tr, draft, saved, defaultName)}
          </p>
          <p className="text-sm text-[var(--color-muted)]" data-testid="room-setup-summary">
            {setupSummary(tr, { ...facts, audience: streaming ? null : audience })}
          </p>
          {/* A room anyone can find is said in so many words: the last room may have been one. */}
          {facts.visibility === "public" && (
            <p className="mt-1 flex items-center gap-1.5 text-sm" data-testid="room-setup-public">
              <Globe size={14} className="shrink-0" aria-hidden />
              {visibilityText(tr, "public").hint}
            </p>
          )}
        </div>
        <Button
          size="sm"
          variant="secondary"
          leftIcon={change ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          onClick={() => setChange((v) => !v)}
          aria-expanded={change}
          data-testid="room-setup-change"
        >
          {tr("room_host_change", undefined, "Change")}
        </Button>
      </div>

      {change && (
        <div className="space-y-4 border-t border-[var(--color-border)] pt-4" data-testid="room-setup-more">
          <CreateRoomFields invites={invites} savedSize={savedSize} defaultName={defaultName} saved={saved} />
          {!streaming && <WhoJoins value={audience} onPick={setAudience} />}
          {invites !== "wifi" && netHints}
          {host && paired && (ready.join || ready.unread) && <RoomReadyChecklist host={host} ready={ready} streaming={streaming} />}
        </div>
      )}
      {/* Invites that work on this Wi-Fi only are a surprise later: said without Change. */}
      {invites === "wifi" && netHints}

      {!change && me?.known && (
        <p className="text-sm text-[var(--color-muted)]" data-testid="room-setup-me">
          {tr("room_host_plays_as", { name: me.known.name }, `You play as ${me.known.name} (Player 1).`)}
        </p>
      )}
      {!change && me?.ask && host && <HostUserAsk host={host} ready={ready} />}
      {notes.length > 0 && (
        <ul className="space-y-1" data-testid="room-setup-notes">
          {notes.map((n, k) => (
            <li key={k} className="text-xs text-[var(--color-warn)]" data-testid={`room-setup-note-${n.kind}`}>
              {noteText(tr, n)}
            </li>
          ))}
        </ul>
      )}
      {!change && away && <SwitchBackSteps you={away.name} line={false} />}

      {paired ? (
        <div className="space-y-2">
          <Button
            variant="primary"
            size="md"
            leftIcon={live ? <Users size={14} /> : <Play size={14} />}
            onClick={() => void open()}
            // Not before the last room's settings are read: it may be a Public one.
            disabled={!canStart || opening || (!!host && invites === undefined)}
            loading={starting || opening}
            className="max-sm:w-full"
            data-testid="pt-start-invite"
          >
            {away ? tr("room_setup_open_anyway", undefined, "Open anyway") : startLabel}
          </Button>
          {consoleName && !live && (
            <p className="text-xs text-[var(--color-muted)]" data-testid="room-create-note">
              {streaming
                ? tr("room_setup_note_attach", { console: consoleName }, `Shows the stream of ${consoleName} here and opens your room.`)
                : tr("room_create_note", { console: consoleName }, `Starts Remote Play on ${consoleName} and opens your room.`)}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-2" data-testid="room-setup-unpaired">
          <p className="text-sm">{tr("play_not_ready", undefined, "Set up Play for this console first")}</p>
          <Button variant="primary" size="md" className="max-sm:w-full" onClick={() => navigate("/play/setup")} data-testid="play-open-setup">
            {tr("play_setup_title", undefined, "Set up Play")}
          </Button>
        </div>
      )}
      {dialog}
    </div>
  );
}

/** "What will your friends play on?": the video format of the stream this room starts. */
function WhoJoins({ value, onPick }: { value: Audience; onPick: (a: Audience) => void }) {
  const tr = useTr();
  const choices = [
    {
      v: "any" as const,
      Icon: Gamepad2,
      label: tr("room_setup_who_any", undefined, "Any device, PS4 included"),
      hint: tr("room_setup_who_any_hint", undefined, "H.264, up to 1080p"),
    },
    {
      v: "best" as const,
      Icon: MonitorSmartphone,
      label: tr("room_setup_who_best", undefined, "PS5s, computers and phones"),
      hint: tr("room_setup_who_best_hint", undefined, "Best quality (HEVC). PS4s can't join."),
    },
  ];
  return (
    <fieldset className="space-y-1.5" data-testid="room-setup-who">
      <legend className="mb-1.5 text-sm font-medium">{tr("room_setup_who_q", undefined, "What will your friends play on?")}</legend>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {choices.map(({ v, Icon, label, hint }) => (
          <label
            key={v}
            className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm ${
              value === v ? "border-[var(--color-accent)] bg-[var(--color-accent-soft)]" : "border-[var(--color-border)]"
            }`}
            data-testid={`room-setup-who-${v}`}
          >
            <input type="radio" name="room-setup-who" className="mt-0.5 h-4 w-4 shrink-0" checked={value === v} onChange={() => onPick(v)} />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 font-medium">
                <Icon size={14} className="shrink-0" aria-hidden />
                {label}
              </span>
              <span className="block text-xs text-[var(--color-muted)]">{hint}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="text-xs text-[var(--color-muted)]">
        {tr("room_setup_who_note", undefined, "Only for this stream. Settings keep your usual video format.")}
      </p>
    </fieldset>
  );
}
