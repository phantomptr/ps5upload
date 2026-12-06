import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, CircleHelp, Tv, UserRound } from "lucide-react";

import { profileInfo, type ProfileInfo } from "../../../api/ps5";
import { Button, Select } from "../../../components";
import { useConfirm } from "../../../components/ConfirmDialog";
import { useTr } from "../../../state/lang";
import { joinApi, saveSeat, type ConsoleProfile, type ProfilesState } from "../playTogetherState";
import {
  autoAssign,
  CANT_SEAT,
  choosable,
  consoleUsers,
  MAX_PROFILES,
  MAX_SIGNED_IN,
  profileCounts,
  seatLines,
  setTvAsks,
  tvAsks,
  type SeatLine,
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
}

/** The PS5's profiles and the host's choices, read every 3 s while `on` and the window shows. */
export function useRoomReadiness(host: string | null, on: boolean): Readiness {
  const [join, setJoin] = useState<ProfilesState | null>(null);
  const [info, setInfo] = useState<ProfileInfo | null>(null);
  const [unread, setUnread] = useState(false);
  const [read, setRead] = useState(false);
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
  return { join, info, unread, read, reload };
}

/** One line on what "Let the TV ask" means. */
export function tvAsksText(tr: Tr): string {
  return tr(
    "room_setup_tv_means",
    undefined,
    "A friend picks who they are on the TV. Someone from Rooms waits until you choose.",
  );
}

/** What a guest player's line says beside the name. */
export function seatText(tr: Tr, l: SeatLine): string {
  const s = l.state;
  switch (s.kind) {
    case "ready":
      return tr("room_setup_seat_ready", { name: s.name }, `${s.name} · signed in`);
    case "signed_out":
      return tr(
        "room_setup_seat_signed_out",
        { name: s.name },
        `${s.name} is signed out. Sign it in on the PS5: PS button › Switch user › ${s.name}, then switch back to yourself.`,
      );
    case "waiting":
      return tr(
        "room_setup_seat_waiting",
        { name: s.name },
        `${s.name} is on this PS5 but signed out. Sign it in on the PS5: PS button › Switch user › ${s.name}, then switch back to yourself.`,
      );
    case "tv":
      return tr("pt_set_tv_asks", undefined, "Let the TV ask");
    case "none":
      return tr("room_setup_seat_none", undefined, "No profile yet");
  }
}

/** The steps to add a guest profile, at the PS5. */
export function AddProfileSteps() {
  const tr = useTr();
  return (
    <ol className="list-decimal space-y-0.5 ps-5 text-xs text-[var(--color-muted)]" data-testid="room-setup-howto">
      <li>{tr("room_setup_howto_1", undefined, "At the PS5, with a controller (not over Remote Play), press the PS button.")}</li>
      <li>{tr("room_setup_howto_2", undefined, "Choose your profile picture, then Switch user.")}</li>
      <li>{tr("room_setup_howto_3", undefined, "Choose Add user, then Play quickly.")}</li>
      <li>{tr("room_setup_howto_4", undefined, "Switch back to yourself. The new profile stays signed in and shows here.")}</li>
      <li>{tr("room_setup_howto_5", undefined, "Play quickly profiles are removed when the PS5 is fully turned off.")}</li>
    </ol>
  );
}

/**
 * "Get your PS5 ready": one line per player of the room. Player 1 is the host (the profile in
 * front); each guest player shows the profile chosen for it (signed in, or signed out: sign it in
 * on the PS5), "Let the TV ask", or none yet with how to add one at the PS5. A new guest profile
 * signed in on the PS5 goes on an empty player by itself; real PlayStation accounts are offered
 * with a question and never put there by themselves; the host's own profile is never offered.
 *
 * `streaming`: Remote Play runs on this PS5, so no profile can be added or signed in now (the PS5
 * refuses it while Remote Play is connected); the choices still work.
 */
export function RoomReadyChecklist({
  host,
  size,
  ready,
  streaming = false,
}: {
  host: string;
  /** The room's size, 2-4: one line per guest player. */
  size: number;
  ready: Readiness;
  streaming?: boolean;
}) {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const [tv, setTv] = useState(() => tvAsks(host));
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  const [howFor, setHowFor] = useState<number | null>(null);
  useEffect(() => setTv(tvAsks(host)), [host]);
  const { join, info, unread, reload } = ready;
  const users = consoleUsers(join, info);
  const seats = join?.seats ?? [];
  const lines = seatLines(size, users, seats, tv);
  const counts = profileCounts(join, info);
  const me = users.find((u) => u.foreground) ?? null;

  // New guest profiles go on empty players by themselves (once per set of choices: a refusal is
  // not sent again and again).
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
    const u = users.find((x) => String(x.id) === value && x.signedIn && !x.foreground);
    if (!u) return;
    if (u.real) {
      const ok = await confirm({
        title: tr("room_setup_real_title", { name: u.name }, `Let a guest play as ${u.name}?`),
        message: tr(
          "room_setup_real_body",
          undefined,
          "This profile has a PlayStation account. A guest playing as it uses its saves and trophies.",
        ),
        confirmLabel: tr("pt_set_owner_yes", undefined, "Let them"),
        destructive: true,
      });
      if (!ok) return;
    }
    setTv(setTvAsks(host, player, false));
    setBusy(true);
    const profile: ConsoleProfile = { id: u.id, name: u.name, foreground: false };
    // The PS5 didn't say who is in front: this one may be the host's own, asked as in Settings.
    const r = await saveSeat(host, seats, player, profile, false, () =>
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
  return (
    <div className="space-y-3" data-testid="room-setup-checklist">
      <p className="text-xs text-[var(--color-muted)]" data-testid="room-setup-counts">
        {counts.onPs5 != null
          ? tr(
              "room_setup_counts",
              { n: counts.onPs5, max: MAX_PROFILES, signed: counts.signedIn, smax: MAX_SIGNED_IN },
              `Profiles on this PS5: ${counts.onPs5} of ${MAX_PROFILES} · signed in: ${counts.signedIn} of ${MAX_SIGNED_IN}`,
            )
          : tr(
              "room_setup_counts_signed",
              { signed: counts.signedIn, smax: MAX_SIGNED_IN },
              `Signed in on this PS5: ${counts.signedIn} of ${MAX_SIGNED_IN}`,
            )}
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
              {s.kind === "none" && !streaming && (
                <div className="space-y-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    leftIcon={<CircleHelp size={14} />}
                    aria-expanded={howFor === l.player}
                    onClick={() => setHowFor(howFor === l.player ? null : l.player)}
                    data-testid={`room-setup-how-${l.player}`}
                  >
                    {tr("room_setup_how", undefined, "How to add one")}
                  </Button>
                  {howFor === l.player && <AddProfileSteps />}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {streaming && (
        <p className="text-xs text-[var(--color-muted)]" data-testid="room-setup-streaming">
          {tr(
            "room_setup_streaming_note",
            undefined,
            "To add or sign in profiles, stop Remote Play first. The PS5 doesn't allow it while you're using Remote Play.",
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

/** The same checklist in Room settings while the room is open (Remote Play runs: no profile can
 *  be added now, the choices still work). Reads the PS5 only while it shows. */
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
