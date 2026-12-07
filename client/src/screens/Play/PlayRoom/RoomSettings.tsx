import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight, Settings2 } from "lucide-react";

import { Button, Input, Toggle } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import { nameProblem } from "../../../lib/room/names";
import { nameProblemText } from "../../../lib/room/nameText";
import { historyApi, peopleIn, shownVisibility, sizeChoices, type RecentPlayer, type RoomInfo, type Visibility } from "../../../lib/room/room";
import { useTr } from "../../../state/lang";
import type { JoinHostState } from "../playTogetherState";
import { ApprovalFields, publicGate } from "./CreateRoom";
import { AdvancedFold, ChoiceRow, chatChoices, LanguageSelect, PlayedWithToggle, RegionSelect, VisibilityPicker, voiceChoices } from "./roomControls";
import type { RoomActions } from "./useRoomActions";
import { viewersNeedNote } from "../../../lib/room/viewersNote";
import { ViewersChoice, ViewersTrustNote } from "./Viewers";
import { RoomReadyLive } from "./RoomReadyChecklist";

type Tr = ReturnType<typeof useTr>;

function viaText(tr: Tr, v: RecentPlayer["source"]): string {
  switch (v) {
    case "rooms":
      return tr("room_via_rooms", undefined, "from Rooms");
    case "friends":
      return tr("room_via_friends", undefined, "from Friends");
    case "nearby":
      return tr("room_via_nearby", undefined, "nearby");
    case "again":
      return tr("room_via_again", undefined, "played before");
    case "group":
      return tr("room_via_group", undefined, "same PS5");
    case "invite":
      return tr("room_via_invite", undefined, "invite");
    default:
      return "";
  }
}
export { viaText };

/**
 * Room settings, live (design 3.1, 4): changing who can see the room, its password or size never
 * removes anyone. Each change goes to the engine at once; a refusal is told.
 */
export function RoomSettings({
  state,
  actions,
  askNotice,
  advanced = null,
  addr = null,
}: {
  state: JoinHostState;
  /** The console: its profiles for each player (the checklist of "Create a Play Room"). */
  addr?: string | null;
  actions: RoomActions;
  askNotice: () => Promise<boolean>;
  /** More switches for Advanced that are the engine's join settings, not the room's (Player 1
   *  for friends). */
  advanced?: ReactNode;
}) {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const room = state.room;
  const shown = shownVisibility(room.visibility);
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState("");
  const inRoom = peopleIn(state.guests);
  const anywhere = state.settings.invites !== "wifi";
  const set = (b: Parameters<RoomActions["update"]>[0]) => void actions.update(b);
  const pick = async (v: Visibility) => {
    if (v === shown) return;
    if (v === "public" && !(await publicGate(tr, askNotice, confirm, state.roomSaved?.publicOk))) return;
    await actions.update(v === "public" ? { visibility: v, public_ok: true } : { visibility: v });
  };
  if (!room.known) {
    return (
      <>
        <p className="text-xs text-[var(--color-muted)]" data-testid="room-settings-old">
          {tr("room_settings_old", undefined, "Room settings need the PS5Upload engine 13.0.0 or newer. Your room is private: only people you invite can join.")}
        </p>
        {advanced}
      </>
    );
  }
  return (
    <section className="space-y-3" data-testid="room-settings">
      <button
        type="button"
        className="flex items-center gap-1.5 rounded-md py-1 text-sm font-semibold"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        data-testid="room-settings-toggle"
      >
        <ChevronRight size={16} aria-hidden className={`shrink-0 text-[var(--color-muted)] transition-transform ${open ? "rotate-90" : "rtl:rotate-180"}`} />
        <Settings2 size={14} aria-hidden className="shrink-0" />
        {tr("room_settings", undefined, "Room settings")}
      </button>
      {open && (
        <div className="space-y-4 rounded-lg bg-[var(--color-surface)] p-3">
          <p className="text-xs text-[var(--color-muted)]">{tr("room_vis_never_removes", undefined, "Changing who can see your room never removes anyone.")}</p>
          {room.manyWrongPasswords && (
            <p className="text-xs text-[var(--color-warn)]" data-testid="room-many-wrong">
              {tr("room_many_wrong", undefined, "Many wrong passwords. Change it?")}
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {state.roomSaved && (
              <NameField
                label={tr("room_your_name", undefined, "Your name")}
                saved={state.roomSaved.player ?? ""}
                placeholder={state.roomSaved.playerDefault}
                maxLength={24}
                hint={tr("room_your_name_hint", undefined, "What people in your room see you as.")}
                // As on "Create a Play Room": an empty one goes back to the default.
                emptyOk
                problem={(v) => {
                  const issue = nameProblem(v, 1, 24);
                  return issue ? nameProblemText(tr, issue, false) : null;
                }}
                onSave={(v) => actions.update({ player: v })}
                testId="room-settings-player-name"
              />
            )}
            <NameField
              label={tr("room_name", undefined, "Name")}
              saved={room.name}
              maxLength={40}
              onSave={(v) => actions.update({ name: v })}
              testId="room-settings-name"
            />
          </div>
          <VisibilityPicker
            name="room-settings-visibility"
            value={room.visibility}
            onPick={(v) => void pick(v)}
            publicWhy={anywhere ? null : tr("room_public_needs_anywhere", undefined, "Needs Invites work: Anywhere (Settings › Play Room)")}
          />
          <div className="space-y-2" data-testid="room-settings-password">
            <Input
              label={room.password ? tr("room_password_change", undefined, "New password") : tr("room_password", undefined, "Password")}
              type="password"
              autoComplete="new-password"
              value={pw}
              maxLength={64}
              onChange={(e) => setPw(e.target.value)}
              error={pw.length > 0 && pw.length < 4 ? tr("room_password_short", undefined, "Use 4 or more characters.") : undefined}
              data-testid="room-settings-password-input"
            />
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={pw.length < 4}
                onClick={() => void actions.update({ password: pw }).then((ok) => ok && setPw(""))}
                data-testid="room-settings-password-set"
              >
                {room.password ? tr("room_password_change_go", undefined, "Change") : tr("room_password_set", undefined, "Set password")}
              </Button>
              {room.password && (
                <Button size="sm" variant="ghost" onClick={() => set({ password: "" })} data-testid="room-settings-password-remove">
                  {tr("room_password_remove", undefined, "Remove password")}
                </Button>
              )}
            </div>
          </div>
          <ChoiceRow
            label={tr("room_size", undefined, "Size")}
            value={room.size}
            choices={sizeChoices(inRoom).map((c) => ({
              value: c.size,
              label: tr("room_size_n", { n: c.size }, `${c.size} players`),
              disabled: !c.ok,
              title: c.ok ? undefined : tr("room_err_size", { n: inRoom }, `${inRoom} people are in; remove someone first.`),
            }))}
            onPick={(n) => set({ size: n })}
            testId="room-settings-size"
          />
          {addr && <RoomReadyLive host={addr} />}
          <PlayedWithToggle checked={room.approval.friends} onChange={(on) => set({ approval: { ...room.approval, friends: on } })} />
          {room.viewersMax != null && (
            <>
              <ViewersChoice
                value={room.viewersMax}
                onPick={(n) => set({ viewers: n })}
                testId="room-settings-viewers"
                streamKbps={state.guests.find((g) => g.link?.streamKbps)?.link?.streamKbps ?? null}
              />
              <ViewersTrustNote when={viewersNeedNote(room.viewersMax, shown)} />
            </>
          )}
          <AdvancedFold testId="room-settings-advanced">
            <ApprovalFields approval={room.approval} hasPassword={room.password} onChange={(a) => set({ approval: a })} />
            <ChoiceRow label={tr("room_chat", undefined, "Chat")} value={room.chat} choices={chatChoices(tr)} onPick={(c) => void actions.comms({ chat: c })} testId="room-settings-chat" />
            <ChoiceRow label={tr("room_voice", undefined, "Voice")} value={room.voice} choices={voiceChoices(tr)} onPick={(v) => void actions.comms({ voice: v })} testId="room-settings-voice" />
            <Toggle checked={room.startMuted} onChange={(on) => void actions.comms({ start_muted: on })} label={tr("room_start_muted", undefined, "New players start muted")} />
            <div className="flex flex-wrap gap-3">
              <LanguageSelect value={room.lang} onChange={(l) => set({ lang: l })} />
              {shown === "public" && <RegionSelect value={room.region} onChange={(r) => set({ region: r })} />}
            </div>
            {shown === "public" && (
              <>
                <Toggle
                  checked={room.nearby}
                  onChange={(on) => set({ nearby: on })}
                  label={tr("room_nearby", undefined, "Show on this network")}
                  hint={tr("room_nearby_hint", undefined, "PS5s and phones on your Wi-Fi can ask without a code.")}
                />
                <Toggle
                  checked={room.coverArt}
                  onChange={(on) => set({ cover_art: on })}
                  label={tr("room_cover_art", undefined, "Show the game's cover (blurred) in the Rooms list")}
                  hint={tr("room_cover_art_hint", undefined, "Only a small blur of the cover is sent, and only for a Public room.")}
                />
              </>
            )}
            <PreviewShows room={room} set={set} />
            {advanced}
          </AdvancedFold>
          <Blocked room={room} actions={actions} />
          <RecentPlayers />
        </div>
      )}
      {dialog}
    </section>
  );
}

/** What leaving a name field saves: the typed text, trimmed. Null (nothing): the field was not
 *  typed in, says what is saved already, can't be used, or is empty where a name is needed. */
export function nameToSave(typed: string | null, saved: string, opts: { emptyOk?: boolean; bad?: boolean } = {}): string | null {
  if (typed === null || opts.bad) return null;
  const v = typed.trim();
  return v === saved || (!v && !opts.emptyOk) ? null : v;
}

/**
 * A name saved when its field is left, and only when it was typed in. The field shows the
 * engine's name until then: left as it was shown, it used to write the name it first showed
 * over a newer one of the engine's (changed from another window, or by the engine itself).
 */
function NameField({
  label,
  saved,
  placeholder,
  maxLength,
  hint,
  emptyOk,
  problem,
  onSave,
  testId,
}: {
  label: string;
  saved: string;
  placeholder?: string;
  maxLength: number;
  hint?: string;
  emptyOk?: boolean;
  /** Why this text can't be the name, in words; null when it can. */
  problem?: (v: string) => string | null;
  onSave: (v: string) => Promise<unknown>;
  testId: string;
}) {
  // What is being typed; null: nothing, the field shows what is saved.
  const [typed, setTyped] = useState<string | null>(null);
  const issue = typed?.trim() ? (problem?.(typed) ?? null) : null;
  return (
    <Input
      label={label}
      value={typed ?? saved}
      placeholder={placeholder}
      maxLength={maxLength}
      hint={hint}
      error={issue ?? undefined}
      onChange={(e) => setTyped(e.target.value)}
      onBlur={() => {
        const v = nameToSave(typed, saved, { emptyOk, bad: !!issue });
        if (v === null) {
          // One that can't be used stays, with why, to be fixed.
          if (!issue) setTyped(null);
          return;
        }
        // Shown as typed until the engine has it (or refuses: then its own name shows again).
        void onSave(v).finally(() => setTyped(null));
      }}
      data-testid={testId}
    />
  );
}

/** "What people see before joining" (design 6.4). */
function PreviewShows({ room, set: setBody }: { room: RoomInfo; set: (b: Parameters<RoomActions["update"]>[0]) => void }) {
  const tr = useTr();
  const s = room.previewShows;
  // The engine takes the whole set each time (a part left out would go back to its default).
  const set = (b: { preview_shows?: Partial<RoomInfo["previewShows"]>; check_before?: boolean }) =>
    setBody({ preview: { ...s, ...b.preview_shows, check: b.check_before ?? room.checkBefore } });
  return (
    <div className="space-y-1.5" data-testid="room-preview-shows">
      <p className="text-sm font-medium">{tr("room_preview_shows", undefined, "What people see before joining")}</p>
      <Toggle checked={s.names} onChange={(on) => set({ preview_shows: { names: on } })} label={tr("room_preview_names", undefined, "Player names")} />
      <Toggle checked={s.pings} onChange={(on) => set({ preview_shows: { pings: on } })} label={tr("room_preview_pings", undefined, "Their connection quality")} />
      <Toggle checked={s.stream} onChange={(on) => set({ preview_shows: { stream: on } })} label={tr("room_preview_stream", undefined, "Stream quality")} />
      <Toggle checked={s.time} onChange={(on) => set({ preview_shows: { time: on } })} label={tr("room_preview_time", undefined, "How long you've been playing")} />
      <Toggle
        checked={room.checkBefore}
        onChange={(on) => set({ check_before: on })}
        label={tr("room_check_before", undefined, "Let people check their connection before asking")}
        hint={tr(
          "room_check_before_hint",
          undefined,
          "Their app connects to your computer for a few seconds to measure. People you've played with can always do this.",
        )}
      />
    </div>
  );
}

/** Blocked (n): name · tag · when, Unblock. */
function Blocked({ room, actions }: { room: RoomInfo; actions: RoomActions }) {
  const tr = useTr();
  if (!room.blocked.length) return null;
  return (
    <div className="space-y-1" data-testid="room-blocked">
      <p className="text-sm font-medium">{tr("room_blocked", { n: room.blocked.length }, `Blocked (${room.blocked.length})`)}</p>
      <ul className="space-y-1">
        {room.blocked.map((b) => (
          <li key={b.tag} className="flex items-center gap-2 text-sm" data-testid="room-blocked-row">
            <span className="min-w-0 flex-1 truncate">
              {b.name || tr("pt_friend_fallback", undefined, "Friend")} · {b.tag}
            </span>
            <Button size="sm" variant="ghost" onClick={() => void actions.unblock(b.tag)} data-testid="room-unblock">
              {tr("room_unblock", undefined, "Unblock")}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Recent players (host only; this computer only, never in bug reports). */
function RecentPlayers() {
  const tr = useTr();
  const [list, setList] = useState<RecentPlayer[] | null>(null);
  useEffect(() => {
    let alive = true;
    void historyApi.read().then((l) => alive && setList(l));
    return () => {
      alive = false;
    };
  }, []);
  if (!list?.length) return null;
  return (
    <div className="space-y-1" data-testid="room-recent">
      <p className="text-sm font-medium">{tr("room_recent", undefined, "Recent players")}</p>
      <ul className="max-h-48 space-y-1 overflow-y-auto">
        {list.map((p) => (
          <li key={p.id} className="flex items-center gap-2 text-sm" data-testid="room-recent-row">
            {/* The name on its line, where and how long on the next: side by side, the second part
                ran out of the row on a phone. */}
            <span className="min-w-0 flex-1">
              <span className="block truncate">
                {p.name || tr("pt_friend_fallback", undefined, "Friend")} · {p.tag}
              </span>
              <span className="block truncate text-xs text-[var(--color-muted)]">
                {viaText(tr, p.source)} · {tr("room_recent_minutes", { n: Math.round(p.minutes) }, `${Math.round(p.minutes)} min`)}
              </span>
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void historyApi.forget(p.id).then(() => setList((l) => l?.filter((x) => x.id !== p.id) ?? null))}
              data-testid="room-recent-forget"
            >
              {tr("room_forget", undefined, "Forget")}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
