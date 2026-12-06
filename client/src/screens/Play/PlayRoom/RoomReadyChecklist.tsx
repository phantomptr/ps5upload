import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { AlertTriangle, Check, CircleHelp, Tv, UserRound } from "lucide-react";

import { profileInfo, type ProfileInfo } from "../../../api/ps5";
import { Button, Select } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import { useTr } from "../../../state/lang";
import { useRosterStore } from "../../../state/roster";
import { joinApi, saveSeat, type ConsoleProfile, type ProfilesState } from "../playTogetherState";
import { streamUserOf } from "../streamUser";
import {
  autoAssign,
  CANT_SEAT,
  choosable,
  consoleUsers,
  ownerFlag,
  readyChecks,
  seatLines,
  setTvAsks,
  tvAsks,
  type ReadyChecks,
  type SeatLine,
  type StreamUserFacts,
} from "./roomSetup";

type Tr = ReturnType<typeof useTr>;

/** How often the checklist reads the PS5 while it shows. */
export const READY_POLL_MS = 3000;

export interface Readiness {
  join: ProfilesState | null;
  info: ProfileInfo | null;
  /** The signed-in profiles could not be read (the engine or the helper didn't answer). */
  unread: boolean;
  /** Read at least once. */
  read: boolean;
  reload: () => Promise<void>;
  /** The PS5 user this computer's Remote Play pairing plays as (the host's); null or left out:
   *  not known, and the user in front is taken for the host. */
  stream?: StreamUserFacts | null;
  /** This computer is paired with the PS5 for Remote Play. */
  paired?: boolean;
}

/** The PS5's users and the host's choices, read every 3 s while `on` and the window shows, with
 *  the Remote Play pairing this computer keeps for it. */
export function useRoomReadiness(host: string | null, on: boolean): Readiness {
  const [join, setJoin] = useState<ProfilesState | null>(null);
  const [info, setInfo] = useState<ProfileInfo | null>(null);
  const [unread, setUnread] = useState(false);
  const [read, setRead] = useState(false);
  const profile = useRosterStore((s) => (host ? (s.profiles.find((p) => p.host === host) ?? null) : null));
  const rp = streamUserOf(profile);
  const account = rp?.account_id?.trim() ?? "";
  const rpName = rp?.name?.trim() ?? "";
  const forHost = useRef(host);
  const reload = useCallback(async () => {
    if (!host) return;
    const [j, i] = await Promise.all([joinApi.profiles(host), profileInfo(host).catch(() => null)]);
    // Another console by now: its answer is not this one's.
    if (forHost.current !== host) return;
    setJoin(j);
    setInfo(i && Array.isArray(i.users) && Array.isArray(i.slots) ? i : null);
    setUnread(!j);
    setRead(true);
  }, [host]);
  useEffect(() => {
    forHost.current = host;
    setJoin(null);
    setInfo(null);
    setUnread(false);
    setRead(false);
  }, [host]);
  useEffect(() => {
    if (!on || !host) return;
    void reload();
    const t = window.setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") void reload();
    }, READY_POLL_MS);
    return () => window.clearInterval(t);
  }, [on, host, reload]);
  return {
    join,
    info,
    unread,
    read,
    reload,
    stream: account || rpName ? { account, name: rpName } : null,
    paired: !!rp,
  };
}

/** One line on what "Let the TV ask" means. */
export function tvAsksText(tr: Tr): string {
  return tr(
    "room_setup_tv_means",
    undefined,
    "A friend picks who they are on the TV. Someone from Rooms waits until you choose.",
  );
}

/** What an extra player's line says beside the name. */
export function seatText(tr: Tr, l: SeatLine): string {
  const s = l.state;
  switch (s.kind) {
    case "ready":
      return tr("room_setup_seat_ready", { name: s.name }, `${s.name} · signed in`);
    case "signed_out":
    case "waiting":
      return tr(
        "room_setup_seat_signed_out",
        { name: s.name },
        `${s.name} is signed out. At the PS5: PS button › Switch user › ${s.name}, then switch back to yourself.`,
      );
    case "tv":
      return tr("pt_set_tv_asks", undefined, "Let the TV ask");
    case "none":
      return tr("room_setup_seat_none", undefined, "No user yet");
  }
}

/** How to add the extra users, once, at the PS5. */
export function AddUserSteps() {
  const tr = useTr();
  return (
    <div className="space-y-1 text-xs text-[var(--color-muted)]" data-testid="room-setup-howto">
      <ol className="list-decimal space-y-0.5 ps-5">
        <li>{tr("room_setup_howto_1", undefined, "At the PS5, with a controller (not over Remote Play), press the PS button.")}</li>
        <li>{tr("room_setup_howto_2", undefined, "Choose your profile picture, then Switch user.")}</li>
        <li>{tr("room_setup_add_3", undefined, "Choose Add user, then follow the PS5's steps. A user without a PlayStation account is fine.")}</li>
        <li>{tr("room_setup_add_4", undefined, "Switch back to yourself. The new user stays on the PS5 and shows here.")}</li>
      </ol>
      <p>{tr("room_setup_add_tip", undefined, "Making 3 once covers any room size.")}</p>
      <p>{tr("room_setup_add_quick", undefined, "Play quickly works for a quick try, but the PS5 removes those users when it is fully turned off.")}</p>
    </div>
  );
}

/** How to sign the extra users in again after a PS5 restart. */
export function SignInSteps() {
  const tr = useTr();
  return (
    <div className="space-y-1 text-xs text-[var(--color-muted)]" data-testid="room-setup-signin-howto">
      <ol className="list-decimal space-y-0.5 ps-5">
        <li>{tr("room_setup_howto_1", undefined, "At the PS5, with a controller (not over Remote Play), press the PS button.")}</li>
        <li>{tr("room_setup_signin_2", undefined, "Choose Switch user, then one of the extra users.")}</li>
        <li>{tr("room_setup_signin_3", undefined, "Switch back to yourself, and do the same for each one.")}</li>
      </ol>
      <p>
        {tr(
          "room_setup_signin_why",
          undefined,
          "After a restart the PS5 signs them out. Do this before you start: the PS5 doesn't let you switch users during Remote Play.",
        )}
      </p>
    </div>
  );
}

/** One check of the list: ticked or to do, with a fold for how. */
function CheckLine({
  ok,
  text,
  testId,
  how,
  howLabel,
  action,
}: {
  ok: boolean;
  text: string;
  testId: string;
  how?: ReactNode;
  howLabel?: string;
  action?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const Icon = ok ? Check : AlertTriangle;
  return (
    <li className="space-y-1.5" data-testid={testId} data-ok={ok ? "yes" : "no"}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <Icon size={16} aria-hidden className={`shrink-0 ${ok ? "text-[var(--color-good)]" : "text-[var(--color-warn)]"}`} />
        <span className="min-w-0 flex-1 basis-[12rem]">{text}</span>
        {action}
        {how && howLabel && (
          <Button size="sm" variant="ghost" leftIcon={<CircleHelp size={14} />} aria-expanded={open} onClick={() => setOpen(!open)} data-testid={`${testId}-how`}>
            {howLabel}
          </Button>
        )}
      </div>
      {open && how}
    </li>
  );
}

/** The words of the "who is in front" check. */
export function frontText(tr: Tr, f: ReadyChecks["front"]): string {
  switch (f.kind) {
    case "ok":
      return tr("room_setup_check_front_ok", { name: f.name }, `You (${f.name}) are in front on the PS5`);
    case "switch":
      return tr("room_setup_check_front_switch", { name: f.name }, `Switch back to ${f.name} on the PS5 before opening`);
    case "unknown":
      return tr("room_setup_check_front_unknown", undefined, "Be in front as yourself on the PS5 before opening");
  }
}

/**
 * "Get your PS5 ready": the checks first (Remote Play set up, enough extra users, signed in, you
 * in front), ticking as the PS5 changes, then one line per player. Player 1 is the host (the user
 * the stream plays as); each extra player shows the user chosen for it (signed in, or signed out:
 * sign it in at the PS5), "Let the TV ask", or none yet. A signed-in local user goes on an empty
 * player by itself; real PlayStation accounts are offered with a question and never put there by
 * themselves; the host's own user is never offered, in front or not.
 *
 * `streaming`: Remote Play runs on this PS5, so no user can be added or signed in now (the PS5
 * refuses it while Remote Play is connected); the choices still work.
 */
export function RoomReadyChecklist({
  host,
  size,
  ready,
  streaming = false,
}: {
  host: string;
  /** The room's size, 2-4: one line per extra player. */
  size: number;
  ready: Readiness;
  streaming?: boolean;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const { confirm, dialog } = useConfirm();
  const [tv, setTv] = useState(() => tvAsks(host));
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => setTv(tvAsks(host)), [host]);
  const { join, info, unread, reload } = ready;
  const users = consoleUsers(join, info, ready.stream);
  const seats = join?.seats ?? [];
  const lines = seatLines(size, users, seats, tv);
  const checks = readyChecks(size, users, !!ready.paired);
  const me = users.find((u) => u.host) ?? null;

  // New extra users go on empty players by themselves (once per set of choices: a refusal is not
  // sent again and again).
  const tried = useRef("");
  const next = join ? autoAssign(size, users, seats, tv) : null;
  const nextKey = next ? JSON.stringify(next) : "";
  useEffect(() => {
    if (!next || busy || tried.current === nextKey) return;
    tried.current = nextKey;
    setBusy(true);
    void joinApi.seats(host, next).then(async (r) => {
      setWhy(r.error);
      await reload();
      setBusy(false);
    });
    // `next` is described by its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextKey, busy, host, reload]);

  const choose = async (player: number, value: string) => {
    if (!join) return;
    if (!value) {
      setTv(setTvAsks(host, player, true));
      if (!seats.some((s) => s.player === player)) return;
      setBusy(true);
      const r = await joinApi.seats(host, seats.filter((s) => s.player !== player));
      setWhy(r.error);
      await reload();
      setBusy(false);
      return;
    }
    const u = choosable(users).find((x) => String(x.id) === value);
    if (!u) return;
    if (u.real) {
      const ok = await confirm({
        title: tr("room_setup_real_title", { name: u.name }, `Let a player play as ${u.name}?`),
        message: tr(
          "room_setup_real_body",
          undefined,
          "This user has a PlayStation account. A player playing as it uses its saves and trophies.",
        ),
        confirmLabel: tr("pt_set_owner_yes", undefined, "Let them"),
        destructive: true,
      });
      if (!ok) return;
    }
    setTv(setTvAsks(host, player, false));
    setBusy(true);
    const profile: ConsoleProfile = { id: u.id, name: u.name, foreground: u.foreground };
    // The host's user is known and this isn't it: sent with the yes the engine asks for (see
    // ownerFlag). Otherwise the PS5 didn't say who is in front: asked as in Settings.
    const r = await saveSeat(host, seats, player, profile, ownerFlag(u, users), () =>
      confirm({
        title: tr("pt_set_owner_title", { name: u.name }, `Let a friend play as ${u.name}?`),
        message: tr(
          "pt_set_owner_unknown_body",
          undefined,
          "The PS5 didn't say which profile is yours. If this is your own profile, a friend playing as it can use your saves and trophies.",
        ),
        confirmLabel: tr("pt_set_owner_yes", undefined, "Let them"),
        destructive: true,
      }),
    );
    if (r.error !== "cancelled") setWhy(r.error);
    await reload();
    setBusy(false);
  };

  if (unread && !join) {
    return (
      <p className="text-xs text-[var(--color-warn)]" data-testid="room-setup-unread">
        {tr(
          "pt_set_guests_unread",
          undefined,
          "Couldn't read the PS5's profiles. Check that the PS5 is on and the helper is running.",
        )}
      </p>
    );
  }
  if (!join) return <p className="text-xs text-[var(--color-muted)]">…</p>;

  const options = choosable(users);
  const realMark = (name: string) => tr("room_setup_real_mark", { name }, `${name} (PlayStation account)`);
  // Some player's user is signed out (after a PS5 restart, most often).
  const signedOut = !checks.signedOk || lines.some((l) => l.state.kind === "signed_out" || l.state.kind === "waiting");
  return (
    <div className="space-y-3" data-testid="room-setup-checklist">
      <ul className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3" data-testid="room-setup-checks">
        {!streaming && (
          <CheckLine
            ok={checks.remotePlay}
            testId="room-setup-check-rp"
            text={
              checks.remotePlay
                ? tr("room_setup_check_rp_ok", undefined, "Remote Play is set up")
                : tr("room_setup_check_rp_todo", undefined, "Remote Play isn't set up for this PS5 yet")
            }
            action={
              !checks.remotePlay && (
                <Button size="sm" variant="secondary" onClick={() => navigate("/play/setup")} data-testid="room-setup-check-rp-go">
                  {tr("room_setup_check_rp_go", undefined, "Set up Remote Play")}
                </Button>
              )
            }
          />
        )}
        <CheckLine
          ok={checks.usersOk}
          testId="room-setup-check-users"
          text={tr(
            "room_setup_check_users",
            { size, need: checks.need, have: checks.users },
            `Extra users for ${size} players: ${checks.users} of ${checks.need}`,
          )}
          how={streaming ? undefined : <AddUserSteps />}
          howLabel={tr("room_setup_check_users_how", undefined, "How to add users (once, at the PS5)")}
        />
        <CheckLine
          ok={checks.signedOk}
          testId="room-setup-check-signed"
          text={tr("room_setup_check_signed", { have: checks.signedIn, need: checks.need }, `Signed in: ${checks.signedIn} of ${checks.need}`)}
          how={streaming ? undefined : <SignInSteps />}
          howLabel={tr("room_setup_check_signed_how", undefined, "How to sign them in (after a PS5 restart)")}
        />
        {!streaming && <CheckLine ok={checks.front.kind === "ok"} testId="room-setup-check-front" text={frontText(tr, checks.front)} />}
      </ul>
      <p className="text-xs text-[var(--color-muted)]" data-testid="room-setup-viewers">
        {tr("room_setup_viewers", undefined, "People who only watch need nothing on your PS5.")}
      </p>
      <ul className="space-y-2">
        <li className="flex items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-sm" data-testid="room-setup-p1">
          <UserRound size={16} aria-hidden className="shrink-0 text-[var(--color-good)]" />
          <span className="font-medium">{tr("pt_player", { n: 1 }, "Player 1")}</span>
          <span className="min-w-0 truncate text-[var(--color-muted)]">
            {me?.name ? tr("pt_set_owner_mark", { name: me.name }, `${me.name} (you)`) : tr("room_setup_you", undefined, "You")}
          </span>
        </li>
        {lines.map((l) => {
          const s = l.state;
          const ok = s.kind === "ready";
          const Icon = ok ? Check : s.kind === "tv" ? Tv : AlertTriangle;
          const tone = ok ? "text-[var(--color-good)]" : s.kind === "tv" ? "text-[var(--color-muted)]" : "text-[var(--color-warn)]";
          const value = s.kind === "ready" || s.kind === "signed_out" ? String(s.user) : "";
          const missing = s.kind === "signed_out" && !options.some((u) => u.id === s.user);
          return (
            <li
              key={l.player}
              className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3"
              data-testid={`room-setup-seat-${l.player}`}
              data-state={s.kind}
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                <Icon size={16} aria-hidden className={`shrink-0 ${tone}`} />
                <span className="font-medium">{tr("pt_player", { n: l.player }, `Player ${l.player}`)}</span>
                <span className={`min-w-0 flex-1 basis-[10rem] ${ok ? "" : "text-[var(--color-muted)]"}`}>{seatText(tr, l)}</span>
              </div>
              <Select
                label={tr("room_setup_plays_as", undefined, "Plays as")}
                value={value}
                disabled={busy}
                onChange={(e) => void choose(l.player, e.target.value)}
                data-testid={`room-setup-pick-${l.player}`}
              >
                <option value="">{tr("pt_set_tv_asks", undefined, "Let the TV ask")}</option>
                {options.map((u) => (
                  <option key={u.id} value={String(u.id)}>
                    {u.real ? realMark(u.name) : u.name}
                  </option>
                ))}
                {missing && <option value={value}>{tr("pt_set_signed_out", { name: s.name }, `${s.name} (not signed in)`)}</option>}
              </Select>
              {(s.kind === "tv" || s.kind === "none") && <p className="text-xs text-[var(--color-muted)]">{tvAsksText(tr)}</p>}
            </li>
          );
        })}
      </ul>
      {streaming && (
        <p className={`text-xs ${signedOut ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`} data-testid="room-setup-streaming">
          {signedOut
            ? tr(
                "room_setup_live_signed_out",
                undefined,
                "Some players' users are signed out, as after a PS5 restart. Stop Remote Play, sign them in at the PS5 (PS button › Switch user), switch back to yourself, then start again.",
              )
            : tr(
                "room_setup_streaming_note",
                undefined,
                "To add or sign in users, stop Remote Play first. The PS5 doesn't allow it during Remote Play.",
              )}
        </p>
      )}
      {join.companion && CANT_SEAT.has(join.companion) && seats.length > 0 && (
        <p className="text-xs text-[var(--color-warn)]" data-testid="room-setup-cant">
          {tr(
            "pt_set_guests_cant",
            undefined,
            "This PS5's helper can't give a friend a profile, so the TV asks them who they are. Update the helper.",
          )}
        </p>
      )}
      {why && (
        <p className="text-xs text-[var(--color-warn)]" data-testid="room-setup-failed">
          {`${tr("pt_set_failed", undefined, "The engine didn't take this setting. Try again.")} (${why})`}
        </p>
      )}
      {dialog}
    </div>
  );
}

/** The same checklist in Room settings while the room is open (Remote Play runs: no user can be
 *  added now, the choices still work). Reads the PS5 only while it shows. */
export function RoomReadyLive({ host, size }: { host: string; size: number }) {
  const tr = useTr();
  const ready = useRoomReadiness(host, true);
  return (
    <div className="space-y-2" data-testid="room-settings-ready">
      <p className="text-sm font-medium">{tr("room_setup_stage_ready", undefined, "Get your PS5 ready")}</p>
      <RoomReadyChecklist host={host} size={size} ready={ready} streaming />
    </div>
  );
}
