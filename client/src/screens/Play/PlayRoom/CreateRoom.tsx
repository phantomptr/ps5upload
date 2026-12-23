import { useEffect } from "react";

import { Button, Checkbox, Input, Toggle } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import { nameProblem } from "../../../lib/room/names";
import { nameProblemText } from "../../../lib/room/nameText";
import { ownRegion, type Region } from "../../../lib/room/regions";
import { approvalFor, savedIsOwn, shownVisibility, visibilityDefaults, type Approval, type RoomBody, type SavedRoom, type Visibility } from "../../../lib/room/room";
import { confirmPublic, publicConfirmed, useRoomDraft, type RoomDraft } from "../../../state/roomDraft";
import { lastName } from "../../../join/guestName";
import { defaultRoomName } from "../../../lib/room/nameText";
import { useLangStore, useTr } from "../../../state/lang";
import { AdvancedFold, ChoiceRow, chatChoices, LanguageSelect, PlayedWithToggle, RegionSelect, VisibilityPicker, voiceChoices } from "./roomControls";
import { RulesLink, useRoomNotice } from "./RoomNotice";
import { viewersNeedNote } from "../../../lib/room/viewersNote";
import { ViewersChoice, ViewersTrustNote } from "./Viewers";

type Tr = ReturnType<typeof useTr>;

/** The first time a room goes Public: the notice (once per device), then one confirm (design
 *  5.1). True when it may go Public. */
export async function publicGate(
  tr: Tr,
  ask: () => Promise<boolean>,
  confirm: ReturnType<typeof useConfirm>["confirm"],
  /** The engine remembers that this host confirmed Public before (on any device or window). */
  confirmedBefore = false,
): Promise<boolean> {
  if (!(await ask())) return false;
  if (confirmedBefore || publicConfirmed()) return true;
  const ok = await confirm({
    title: tr("room_public_title", undefined, "Make your room public?"),
    message: tr(
      "room_public_body",
      undefined,
      "Anyone using PS5Upload can see this room and ask to join. You still decide who plays. People from the list never get your PS5 user, and PS & Create stay off for them.",
    ),
    confirmLabel: tr("room_public_go", undefined, "Make public"),
  });
  if (ok) confirmPublic();
  return ok;
}

/**
 * "Create a Play Room" (design 7.1): your name, the room's name, size, who can see it, a
 * password, and more under a fold. It starts from the last room's settings, which the engine
 * keeps (`saved`: name, size, who can see it, a password, approvals, chat, voice, language,
 * region, watching), so one press opens the same room again. Only what the host changes here is
 * sent, when the room opens (POST /api/join/open `room`); an empty name lets the engine call it
 * "<your name>'s room".
 */
export function CreateRoomFields({
  invites,
  savedSize,
  defaultName,
  saved = null,
}: {
  /** Invites work: "wifi" keeps Public off (it needs the internet). */
  invites: "anywhere" | "wifi" | null | undefined;
  /** Room size from the saved settings (max_players + 1). */
  savedSize: number;
  /** "<host>'s room", the name the engine gives an empty one (an engine that says no default). */
  defaultName: string;
  /** What the engine keeps for the next room; null: not read yet, or an engine before 13.0.2. */
  saved?: SavedRoom | null;
}) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  const draft = useRoomDraft((s) => s.draft);
  const set = useRoomDraft((s) => s.set);
  const notice = useRoomNotice();
  const { confirm, dialog } = useConfirm();
  // Nothing kept as the host's name yet: the name they last joined a friend with on this
  // device, shown in the field (and sent with the room) so it is theirs to change.
  const noName = !!saved && !saved.player;
  useEffect(() => {
    if (!noName || useRoomDraft.getState().draft.player !== undefined) return;
    const mine = lastName();
    // Not the join page's stand-in for an untyped name (a kind of device, not a person).
    if (mine && !["iPhone", "iPad", "Android"].includes(mine) && !nameProblem(mine, 1, 24)) set({ player: mine });
  }, [noName, set]);
  const visibility: Visibility = draft.visibility ?? saved?.visibility ?? "private";
  const shown = shownVisibility(visibility);
  const defs = visibilityDefaults(visibility);
  const player = draft.player ?? saved?.player ?? "";
  const playerIssue = player.trim() ? nameProblem(player, 1, 24) : null;
  const name = draft.name ?? saved?.name ?? "";
  const nameIssue = name.trim() ? nameProblem(name, 3, 32) : null;
  const namePlaceholder = emptyRoomName(tr, draft, saved, defaultName);
  const pw = draft.password ?? "";
  const pwShort = pw.length > 0 && pw.length < 4;
  // A password kept from the last room stays unless a new one is typed or it is removed here.
  const pwKept = !!saved?.password && !draft.password_remove && pw.length === 0;
  const hasPw = pw.length >= 4 || pwKept;
  const size = draft.size ?? saved?.size ?? savedSize;
  const approval = approvalFor(draft.approval ?? saved?.approval ?? { friends: true, password: false }, hasPw);
  // A room that was listed before keeps its language and region; a first one starts from this
  // device's.
  const listedBefore = !!saved && saved.visibility !== "private";
  const langValue = draft.lang !== undefined ? draft.lang : listedBefore ? saved.lang : (saved?.lang ?? lang);
  const regionValue = draft.region !== undefined ? draft.region : saved?.region !== undefined ? saved.region : ownRegion();
  // How many may watch; null with an engine from before viewers (nothing to set there).
  const viewers = saved?.viewersMax == null ? null : (draft.viewers ?? saved.viewersMax);
  const publicWhy =
    invites === "wifi"
      ? tr("room_public_needs_anywhere", undefined, "Needs Invites work: Anywhere (Settings › Play Room)")
      : invites === null
        ? tr("room_public_needs_update", undefined, "Needs a newer PS5Upload engine")
        : null;

  const pick = async (v: Visibility) => {
    if (v === "public" && !(await publicGate(tr, () => notice.ask("public"), confirm, saved?.publicOk))) return;
    // A new visibility brings its own chat/voice defaults unless the host picked them (here, or
    // in a room before: the engine keeps those).
    // The language and region shown are not put here: only what the host picks is (a value
    // written on each press stayed over a newer one of the engine's). A first listed room gets
    // this device's when it opens (createBody).
    const d = visibilityDefaults(v);
    set({
      visibility: v,
      ...(draft.voice === undefined && !saved?.voice ? { voice: d.voice } : {}),
      ...(draft.chat === undefined && !saved?.chat ? { chat: d.chat } : {}),
      ...(draft.start_muted === undefined && saved?.startMuted == null ? { start_muted: d.startMuted } : {}),
    });
  };

  return (
    <div className="space-y-3" data-testid="room-create">
      {savedIsOwn(saved) && (
        <p className="text-xs text-[var(--color-muted)]" data-testid="room-saved-note">
          {tr("room_saved_note", undefined, "Your last room's settings are filled in. Change what you like, or just start: the same room opens again.")}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {saved && (
          <Input
            label={tr("room_your_name", undefined, "Your name")}
            value={player}
            placeholder={saved.playerDefault}
            maxLength={24}
            onChange={(e) => set({ player: e.target.value })}
            hint={tr("room_your_name_hint", undefined, "What people in your room see you as.")}
            error={playerIssue ? nameProblemText(tr, playerIssue, false) : undefined}
            data-testid="room-player-name"
          />
        )}
        <Input
          label={tr("room_name", undefined, "Name")}
          value={name}
          placeholder={namePlaceholder}
          maxLength={40}
          onChange={(e) => set({ name: e.target.value })}
          error={nameIssue ? nameProblemText(tr, nameIssue, true) : undefined}
          data-testid="room-name"
        />
      </div>
      <p className="text-xs text-[var(--color-muted)]" data-testid="room-game-auto">
        {tr("room_game_auto", undefined, "Game: picked up from what your PS5 is playing.")}
      </p>
      <VisibilityPicker value={visibility} onPick={(v) => void pick(v)} publicWhy={publicWhy} />
      <div className="space-y-2">
        <Input
          label={tr("room_password", undefined, "Password")}
          type="password"
          autoComplete="new-password"
          value={pw}
          maxLength={64}
          placeholder={tr("room_password_optional", undefined, "optional")}
          onChange={(e) => set({ password: e.target.value })}
          hint={
            pwKept
              ? tr("room_password_kept", undefined, "Your room still has the password from last time. Type a new one to change it.")
              : tr("room_password_hint", undefined, "Needs 4 or more characters. People you invite never need it.")
          }
          error={pwShort ? tr("room_password_short", undefined, "Use 4 or more characters.") : undefined}
          data-testid="room-password"
        />
        {pwKept && (
          <Button size="sm" variant="ghost" onClick={() => set({ password_remove: true })} data-testid="room-password-remove">
            {tr("room_password_remove", undefined, "Remove password")}
          </Button>
        )}
      </div>
      <ChoiceRow
        label={tr("room_size", undefined, "Size")}
        value={size}
        choices={[2, 3, 4].map((n) => ({ value: n, label: tr("room_size_n", { n }, `${n} players`) }))}
        onPick={(n) => set({ size: n })}
        testId="room-size"
      />
      <p className="-mt-2 text-xs text-[var(--color-muted)]" data-testid="room-local-mp-note">
        {tr("room_local_mp_note", undefined, "Players need a game with local multiplayer; others can watch.")}
      </p>
      <PlayedWithToggle checked={approval.friends} onChange={(on) => set({ approval: { ...approval, friends: on } })} />
      {viewers != null && <ViewersChoice value={viewers} onPick={(n) => set({ viewers: n })} testId="room-viewers" />}
      <ViewersTrustNote when={viewersNeedNote(viewers, shown)} />
      <AdvancedFold testId="room-advanced">
        <ApprovalFields approval={approval} hasPassword={hasPw} onChange={(a) => set({ approval: a })} />
        <ChoiceRow label={tr("room_chat", undefined, "Chat")} value={draft.chat ?? saved?.chat ?? defs.chat} choices={chatChoices(tr)} onPick={(c) => set({ chat: c })} testId="room-chat-mode" />
        <ChoiceRow label={tr("room_voice", undefined, "Voice")} value={draft.voice ?? saved?.voice ?? defs.voice} choices={voiceChoices(tr)} onPick={(v) => set({ voice: v })} testId="room-voice-mode" />
        <Toggle
          checked={draft.start_muted ?? saved?.startMuted ?? defs.startMuted}
          onChange={(on) => set({ start_muted: on })}
          label={tr("room_start_muted", undefined, "New players start muted")}
        />
        <div className="flex flex-wrap gap-3">
          <LanguageSelect value={langValue} onChange={(l) => set({ lang: l })} />
          {shown === "public" && <RegionSelect value={regionValue} onChange={(r) => set({ region: r })} />}
        </div>
        {/* Asking without a code on the same Wi-Fi, and the blurred cover in the list: Public
            rooms only (the engine keeps a Private room off this network's list). */}
        {shown === "public" && (
          <>
            <Toggle
              checked={draft.nearby ?? saved?.nearby ?? true}
              onChange={(on) => set({ nearby: on })}
              label={tr("room_nearby", undefined, "Show on this network")}
              hint={tr("room_nearby_hint", undefined, "PS5s and phones on your Wi-Fi can ask without a code.")}
            />
            <Toggle
              checked={draft.cover_art ?? saved?.coverArt ?? true}
              onChange={(on) => set({ cover_art: on })}
              label={tr("room_cover_art", undefined, "Show the game's cover (blurred) in the Rooms list")}
              hint={tr("room_cover_art_hint", undefined, "Only a small blur of the cover is sent, and only for a Public room.")}
            />
          </>
        )}
      </AdvancedFold>
      <RulesLink onShow={notice.show} />
      {notice.dialog}
      {dialog}
    </div>
  );
}

/** The name an empty field gets: "<your name>'s room", as the engine makes it. */
function emptyRoomName(tr: Tr, d: RoomDraft, saved: SavedRoom | null, defaultName: string): string {
  const player = (d.player ?? saved?.player ?? "").trim();
  const who = player && !nameProblem(player, 1, 24) ? player : (saved?.playerDefault ?? "");
  return who ? defaultRoomName(tr, who) : saved?.nameDefault || defaultName;
}

/** What the room will be called. */
export function roomNameShown(tr: Tr, d: RoomDraft, saved: SavedRoom | null, defaultName: string): string {
  return (d.name ?? saved?.name ?? "").trim() || emptyRoomName(tr, d, saved, defaultName);
}

/** Approvals (design 3.1), the Advanced part: "Ask me", with two more ways in without asking.
 *  People you've played with (the third) is its own switch, outside Advanced. */
export function ApprovalFields({
  approval,
  hasPassword,
  onChange,
}: {
  approval: Approval;
  hasPassword: boolean;
  onChange: (a: Approval) => void;
}) {
  const tr = useTr();
  return (
    <div className="space-y-1.5" data-testid="room-approval">
      <p className="text-sm font-medium">{tr("room_approval", undefined, "Ask me before anyone joins, except:")}</p>
      <Checkbox
        checked={approval.password && hasPassword}
        disabled={!hasPassword}
        onChange={(on) => onChange({ ...approval, password: on })}
        label={tr("room_approval_password", undefined, "The password lets people in without asking")}
        hint={hasPassword ? undefined : tr("room_approval_password_needs", undefined, "Set a password first.")}
      />
      <Checkbox
        checked={approval.household === true}
        onChange={(on) => onChange({ ...approval, household: on })}
        label={tr("room_approval_household", undefined, "Your own PS5s (the ones PS5Upload knows) get in without asking")}
      />
    </div>
  );
}

/** What Create sends: only what the host changed (the engine keeps the rest from the last
 *  room, `saved`), the password only when long enough. A name or "Your name" emptied goes back to
 *  its default when one was kept; "Remove password" sends an empty one. A room the host just
 *  made visible to others (Friends or Public) gets this device's language and region (`own`,
 *  what the form shows) where neither the host nor the engine has one. */
export function createBody(d: RoomDraft, saved: SavedRoom | null = null, own: { lang: string; region: Region | null } | null = null): RoomBody {
  const { password_remove: removePw, ...body } = d;
  const out: RoomBody = { ...body, ...(d.visibility === "public" ? { public_ok: true } : {}) };
  if (own && d.visibility && d.visibility !== "private") {
    if (d.lang === undefined && !saved?.lang) out.lang = own.lang;
    if (d.region === undefined && saved?.region === undefined) out.region = own.region;
  }
  const text = (key: "name" | "player", kept: string | null | undefined) => {
    const v = out[key];
    if (v === undefined) return;
    const t = v.trim();
    if (t === (kept ?? "")) delete out[key];
    else out[key] = t;
  };
  text("name", saved?.name);
  text("player", saved?.player);
  if (!out.password || out.password.length < 4) {
    delete out.password;
    if (removePw && saved?.password) out.password = "";
  }
  if (out.approval) out.approval = approvalFor(out.approval, out.password ? true : !!saved?.password && !removePw);
  return out;
}

/** The draft can't open a room as it is (a name or password to fix first). */
export function draftProblem(d: RoomDraft): boolean {
  const pw = d.password ?? "";
  if (pw.length > 0 && pw.length < 4) return true;
  if (d.name?.trim() && nameProblem(d.name, 3, 32)) return true;
  return !!d.player?.trim() && !!nameProblem(d.player, 1, 24);
}
