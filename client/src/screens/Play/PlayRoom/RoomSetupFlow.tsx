import { useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Gamepad2, MonitorSmartphone, Play, Square } from "lucide-react";

import { Button, Callout } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import type { SavedRoom } from "../../../lib/room/room";
import type { CodecPref } from "../../../lib/rpHdr";
import { useLangStore, useTr } from "../../../state/lang";
import { useRemotePlayStore } from "../../../state/remotePlay";
import { useRoomDraft } from "../../../state/roomDraft";
import { CreateRoomFields } from "./CreateRoom";
import { ChoiceRow, visibilityText } from "./roomControls";
import { RoomReadyChecklist, useRoomReadiness } from "./RoomReadyChecklist";
import {
  audienceFrom,
  codecFor,
  canGoTo,
  consoleUsers,
  draftFacts,
  readyChecks,
  seatLines,
  setupNotes,
  setupStages,
  tvAsks,
  type Audience,
  type SeatLine,
  type SetupNote,
  type SetupStage,
} from "./roomSetup";

type Tr = ReturnType<typeof useTr>;

/** A room open on the stream that runs now (stopping it closes the room). */
export interface OpenRoomHere {
  name: string;
  people: number;
}

export function stageTitle(tr: Tr, s: SetupStage): string {
  switch (s) {
    case "stop":
      return tr("room_setup_stage_stop", undefined, "Stop first");
    case "room":
      return tr("room_setup_stage_room", undefined, "The room");
    case "ready":
      return tr("room_setup_stage_ready", undefined, "Get your PS5 ready");
    case "who":
      return tr("room_setup_stage_who", undefined, "Who will join?");
    case "check":
      return tr("room_setup_stage_check", undefined, "Check and open");
  }
}

/** The names of the players' users, as a list in the app's language. */
function namesList(lang: string, names: string[]): string {
  // Intl.ListFormat is newer than the app's TypeScript library; every supported webview has it.
  const LF = (Intl as unknown as { ListFormat?: new (l: string, o: { type: string }) => { format: (v: string[]) => string } }).ListFormat;
  try {
    if (!LF) throw new Error("no ListFormat");
    return new LF(lang, { type: "conjunction" }).format(names);
  } catch {
    return names.join(", ");
  }
}

/** "3 players · User1 and User2 · PS4s can join · Public · password on". */
export function setupSummary(
  tr: Tr,
  lang: string,
  s: { size: number; lines: SeatLine[]; audience: Audience | null; visibility: "private" | "public"; password: boolean },
): string {
  const names = s.lines.flatMap((l) => (l.state.kind === "ready" ? [l.state.name] : []));
  const parts = [tr("room_size_n", { n: s.size }, `${s.size} players`)];
  // No lines: the PS5's profiles are not read yet.
  if (s.lines.length) parts.push(names.length ? namesList(lang, names) : tr("room_setup_sum_tv", undefined, "players pick on the TV"));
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
    case "cant_seat":
      return tr(
        "pt_set_guests_cant",
        undefined,
        "This PS5's helper can't give a friend a profile, so the TV asks them who they are. Update the helper.",
      );
    case "front":
      return tr("room_setup_check_front_switch", { name: n.name }, `Switch back to ${n.name} on the PS5 before opening`);
    case "seat": {
      const s = n.state;
      if (s.kind === "signed_out" || s.kind === "waiting")
        return tr(
          "room_setup_note_signed_out",
          { n: n.player, name: s.name },
          `Player ${n.player}: ${s.name} is signed out. Sign it in at the PS5 before you start.`,
        );
      return tr(
        "room_setup_note_none",
        { n: n.player },
        `Player ${n.player} has no user: a friend picks on the TV, someone from Rooms waits.`,
      );
    }
  }
}

/**
 * "Create a Play Room" in stages: Stop first (only while Remote Play runs on this PS5), The room,
 * Get your PS5 ready, Who will join? and Check and open. Nothing here blocks opening: what is not
 * ready is said in yellow, and "Open anyway" opens it.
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
  openRoom,
  onStop,
  canStart,
  starting,
  startLabel,
  onOpen,
  startAt,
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
  /** The room open on that stream, if any. */
  openRoom: OpenRoomHere | null;
  onStop: () => void;
  canStart: boolean;
  starting: boolean;
  startLabel: string;
  /** Open room: the stream starts with this video format (null: as it runs now). */
  onOpen: (codec: CodecPref | null) => void;
  /** The stage shown first (tests); the first one otherwise. */
  startAt?: SetupStage;
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const { confirm, dialog } = useConfirm();
  const savedCodec = useRemotePlayStore((s) => s.prefs.codec);
  const draft = useRoomDraft((s) => s.draft);
  const setDraft = useRoomDraft((s) => s.set);
  const [continued, setContinued] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [audience, setAudience] = useState<Audience>(() => audienceFrom(savedCodec));
  const stages = setupStages({ streamingHere, continued });
  const [want, setWant] = useState<SetupStage>(startAt ?? stages[0]);
  const at = stages.includes(want) ? want : stages[0];
  const i = stages.indexOf(at);
  const ready = useRoomReadiness(host, at === "ready" || at === "check");
  const facts = draftFacts(draft, saved, savedSize);
  // Remote Play runs here (gone on with, or the Stop first stage skipped): no profile can be added,
  // and the stream keeps the format it started with.
  const streaming = streamingHere;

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

  // Nothing said about the players before the PS5's users are read.
  const users = ready.join ? consoleUsers(ready.join, ready.info, ready.stream) : [];
  const lines = ready.join ? seatLines(facts.size, users, ready.join.seats, host ? tvAsks(host) : new Set()) : [];
  const front = ready.join ? readyChecks(facts.size, users, !!ready.paired).front : undefined;
  const notes = setupNotes({ lines, unread: ready.read && !ready.join, companion: ready.join?.companion ?? null, streaming, front });
  const next = stages[i + 1];
  const back = i > 0 ? stages[i - 1] : null;

  return (
    <div className="space-y-4" data-testid="room-setup" data-stage={at}>
      <ol className="flex flex-wrap gap-1.5" aria-label={tr("room_setup_steps", undefined, "Steps")}>
        {stages.map((s, n) => (
          <li key={s}>
            {/* Back to an earlier step only: forward is Next (and Stop first is left by Stop or
                Continue anyway). */}
            <button
              type="button"
              aria-current={s === at ? "step" : undefined}
              disabled={s !== at && !canGoTo(stages, at, s)}
              onClick={() => canGoTo(stages, at, s) && setWant(s)}
              className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
                s === at
                  ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-[var(--color-on-accent,#fff)]"
                  : canGoTo(stages, at, s)
                    ? "border-[var(--color-border)] hover:bg-[var(--color-surface-3)]"
                    : "cursor-default border-[var(--color-border)] text-[var(--color-muted)] opacity-60"
              }`}
              data-testid={`room-setup-step-${s}`}
            >
              <span aria-hidden>{n + 1}</span>
              {stageTitle(tr, s)}
            </button>
          </li>
        ))}
      </ol>

      {at === "stop" && (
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
      )}

      {at === "room" && (
        <>
          <CreateRoomFields invites={invites} savedSize={savedSize} defaultName={defaultName} saved={saved} />
          {netHints}
        </>
      )}

      {at === "ready" && host && (
        <div className="space-y-3">
          <p className="text-sm text-[var(--color-muted)]">
            {tr(
              "room_setup_ready_intro",
              undefined,
              "You are Player 1. Each other player plays as their own user on your PS5, so 3 players need 2 users. Make them once and keep them.",
            )}
          </p>
          <ChoiceRow
            label={tr("room_size", undefined, "Size")}
            value={facts.size}
            choices={[2, 3, 4].map((n) => ({ value: n, label: tr("room_size_n", { n }, `${n} players`) }))}
            onPick={(n) => setDraft({ size: n })}
            testId="room-setup-size"
          />
          <RoomReadyChecklist host={host} size={facts.size} ready={ready} streaming={streaming} />
        </div>
      )}

      {at === "who" && (
        <fieldset className="space-y-1.5" data-testid="room-setup-who">
          <legend className="mb-1.5 text-sm font-medium">{tr("room_setup_who_q", undefined, "What will your friends play on?")}</legend>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {(
              [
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
              ]
            ).map(({ v, Icon, label, hint }) => (
              <label
                key={v}
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm ${
                  audience === v ? "border-[var(--color-accent)] bg-[var(--color-accent-soft)]" : "border-[var(--color-border)]"
                }`}
                data-testid={`room-setup-who-${v}`}
              >
                <input type="radio" name="room-setup-who" className="mt-0.5 h-4 w-4 shrink-0" checked={audience === v} onChange={() => setAudience(v)} />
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
      )}

      {at === "check" && (
        <div className="space-y-3" data-testid="room-setup-check">
          <p className="text-sm font-medium" data-testid="room-setup-summary">
            {setupSummary(tr, lang, { ...facts, lines, audience: streaming ? null : audience })}
          </p>
          {notes.length > 0 && (
            <ul className="space-y-1" data-testid="room-setup-notes">
              {notes.map((n, k) => (
                <li key={k} className="text-xs text-[var(--color-warn)]" data-testid={`room-setup-note-${n.kind}`}>
                  {noteText(tr, n)}
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-[var(--color-muted)]">
            {tr("room_setup_game", undefined, "The room shows the game your PS5 is playing. Start it on the PS5 when the room is open.")}
          </p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {back && (
          <Button size="md" variant="ghost" leftIcon={<ArrowLeft size={14} className="rtl:rotate-180" />} onClick={() => setWant(back)} data-testid="room-setup-back">
            {tr("room_setup_back", undefined, "Back")}
          </Button>
        )}
        {at !== "stop" && next && (
          <Button size="md" variant="primary" onClick={() => setWant(next)} data-testid="room-setup-next">
            {tr("room_setup_next", undefined, "Next")}
            <ArrowRight size={14} aria-hidden className="ms-1.5 rtl:rotate-180" />
          </Button>
        )}
        {at === "check" && (
          <Button
            variant="primary"
            size="md"
            leftIcon={<Play size={14} />}
            onClick={() => onOpen(streaming ? null : codecFor(audience, savedCodec))}
            disabled={!canStart}
            loading={starting}
            className="max-sm:w-full"
            data-testid="pt-start-invite"
          >
            {notes.length ? tr("room_setup_open_anyway", undefined, "Open anyway") : startLabel}
          </Button>
        )}
      </div>
      {at === "check" && consoleName && (
        <p className="text-xs text-[var(--color-muted)]" data-testid="room-create-note">
          {streaming
            ? tr("room_setup_note_attach", { console: consoleName }, `Shows the stream of ${consoleName} here and opens your room.`)
            : tr("room_create_note", { console: consoleName }, `Starts Remote Play on ${consoleName} and opens your room.`)}
        </p>
      )}
      {dialog}
    </div>
  );
}
