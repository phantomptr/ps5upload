import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { AlertTriangle, Check, UserRound } from "lucide-react";

import { profileInfo, type ProfileInfo } from "../../../api/ps5";
import { Button, Select } from "../../../components";
import { useTr } from "../../../state/lang";
import { useRosterStore } from "../../../state/roster";
import { joinApi, type ProfilesState } from "../playTogetherState";
import { streamUserOf } from "../streamUser";
import { consoleUsers, readyChecks, type ConsoleUserFacts, type ReadyChecks, type StreamUserFacts } from "./roomSetup";

type Tr = ReturnType<typeof useTr>;

/** How often the checklist reads the PS5 while it shows. */
export const READY_POLL_MS = 3000;

export interface Readiness {
  join: ProfilesState | null;
  info: ProfileInfo | null;
  /** The signed-in users could not be read (the engine or the helper didn't answer). */
  unread: boolean;
  /** Read at least once. */
  read: boolean;
  reload: () => Promise<void>;
  /** The PS5 user this computer's Remote Play pairing plays as; null or left out: not known. */
  stream?: StreamUserFacts | null;
  /** This computer is paired with the PS5 for Remote Play. */
  paired?: boolean;
}

/** The PS5's users, read every 3 s while `on` and the window shows, with the Remote Play pairing
 *  this computer keeps for it. Reading also tells the engine when a player's user signed out. */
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

/** `tr` with some placeholders filled by elements (the PS5's button and menu names, in bold). */
export function trNodes(tr: Tr, key: string, text: Record<string, string | number>, nodes: Record<string, ReactNode>, fallback: string): ReactNode {
  const s = tr(key, text, fallback);
  const parts = s.split(/\{(\w+)\}/);
  return parts.map((p, i) => (i % 2 === 1 ? <Fragment key={i}>{p in nodes ? nodes[p] : `{${p}}`}</Fragment> : p));
}

/** The PS5's own names for its button and menus, in bold (as the PS5 shows them in this
 *  language). */
function ps5Words(tr: Tr): Record<string, ReactNode> {
  const b = (s: string) => <strong className="font-semibold">{s}</strong>;
  return {
    ps: b(tr("room_ps5_ps_button", undefined, "PS button")),
    pic: b(tr("room_ps5_profile_pic", undefined, "profile picture")),
    switch: b(tr("room_ps5_switch_user", undefined, "Switch user")),
    add: b(tr("room_ps5_add_user", undefined, "Add user")),
  };
}

/** Numbered steps, one action each, under where they are done. */
function Steps({ items, after, testId }: { items: ReactNode[]; after: ReactNode; testId: string }) {
  const tr = useTr();
  return (
    <div className="space-y-1 ps-6 text-xs" data-testid={testId}>
      <p className="font-medium">{tr("room_steps_where", undefined, "At the PS5, with its controller:")}</p>
      <ol className="list-decimal space-y-0.5 ps-5">
        {items.map((it, i) => (
          <li key={i}>{it}</li>
        ))}
      </ol>
      <p className="text-[var(--color-muted)]">{after}</p>
    </div>
  );
}

/** How to add the extra users, once. `you`: the host's user name. */
export function AddUserSteps({ you }: { you: string }) {
  const tr = useTr();
  const w = ps5Words(tr);
  return (
    <Steps
      testId="room-setup-howto"
      items={[
        trNodes(tr, "room_add_1", {}, w, "Press the {ps}."),
        trNodes(tr, "room_add_2", {}, w, "Select your {pic} (top right)."),
        trNodes(tr, "room_add_3", {}, w, "Select {switch}."),
        trNodes(tr, "room_add_4", {}, w, "Select {add} and follow the PS5's steps. A user without a PlayStation account is fine."),
        trNodes(tr, "room_add_5", { you }, w, `When it's made, switch back to yourself: {ps} › {pic} › {switch} › ${you}.`),
      ]}
      after={tr("room_add_after", undefined, "Repeat for each user you need. This line turns green by itself.")}
    />
  );
}

/** How to sign the extra users in again after a PS5 restart. */
export function SignInSteps({ you }: { you: string }) {
  const tr = useTr();
  const w = ps5Words(tr);
  return (
    <Steps
      testId="room-setup-signin-howto"
      items={[
        trNodes(tr, "room_add_1", {}, w, "Press the {ps}."),
        trNodes(tr, "room_signin_2", {}, w, "Select {pic} › {switch} › the signed-out user."),
        trNodes(tr, "room_signin_3", { you }, w, `Switch back to ${you} the same way.`),
      ]}
      after={tr("room_signin_after", undefined, "Repeat for each signed-out user. This line turns green by itself.")}
    />
  );
}

/** How to switch back to the host's user. */
function SwitchBackSteps({ you }: { you: string }) {
  const tr = useTr();
  const w = ps5Words(tr);
  return (
    <Steps
      testId="room-setup-switch-howto"
      items={[
        trNodes(tr, "room_add_1", {}, w, "Press the {ps}."),
        trNodes(tr, "room_switch_2", { you }, w, `Select {pic} › {switch} › ${you}.`),
      ]}
      after={tr("room_line_turns_green", undefined, "This line turns green by itself.")}
    />
  );
}

/** One line of "What you need": ✓ or ✗, what is wrong and the one thing to do next. */
function NeedLine({ ok, text, testId, children }: { ok: boolean; text: string; testId: string; children?: ReactNode }) {
  const Icon = ok ? Check : AlertTriangle;
  return (
    <li className="space-y-1.5" data-testid={testId} data-ok={ok ? "yes" : "no"}>
      <div className="flex items-start gap-2 text-sm">
        <Icon size={16} aria-hidden className={`mt-0.5 shrink-0 ${ok ? "text-[var(--color-good)]" : "text-[var(--color-warn)]"}`} />
        <span className="min-w-0 flex-1">{text}</span>
      </div>
      {!ok && children}
    </li>
  );
}

/** The words of the "who is in front" line. */
export function frontText(tr: Tr, f: ReadyChecks["front"]): string {
  switch (f.kind) {
    case "ok":
      return tr("room_need_front_ok", { name: f.name }, `You (${f.name}) are in front on the PS5.`);
    case "switch":
      return f.other
        ? tr("room_need_front_other", { other: f.other, name: f.name }, `${f.other} is in front on the PS5. Switch back to ${f.name}:`)
        : tr("room_need_front_nobody", { name: f.name }, `Nobody is in front on the PS5. Switch to ${f.name}:`);
    case "unknown":
      return tr("room_need_front_unknown", undefined, "Choose your PS5 user below.");
  }
}

/** The words of the signed-in line. */
export function signedText(tr: Tr, c: ReadyChecks): string {
  if (c.signedOk) return tr("room_need_signed_ok", { have: c.signedIn, need: c.need }, `Signed in: ${c.signedIn} of ${c.need}.`);
  if (c.signedOut.length === 1)
    return tr("room_need_signed_one", { name: c.signedOut[0] }, `${c.signedOut[0]} is signed out. Sign it in at the PS5:`);
  if (c.signedOut.length > 1) {
    const names = c.signedOut.join(", ");
    return tr("room_need_signed_many", { names }, `Signed out: ${names}. Sign them in at the PS5:`);
  }
  return tr("room_need_signed_add", { have: c.signedIn, need: c.need }, `Signed in: ${c.signedIn} of ${c.need}. Add users first (above).`);
}

/**
 * "What you need" for a room of `size`: you + size-1 more users on the PS5, all signed in, you in
 * front, Remote Play set up. Each line ticks by itself (read every 3 s); one not done says what is
 * wrong and the one thing to do, with the steps at the PS5. Then "You are Player 1": the host
 * chooses and confirms their own user (preselected: the Remote Play account's), which is never
 * given to a player. Who plays as which user is chosen on each player's card as they join.
 *
 * `streaming`: Remote Play runs on this PS5 (the room is open), so no user can be added or signed
 * in now and the host's user can't change; a signed-out user is said in one line.
 */
export function RoomReadyChecklist({
  host,
  size,
  ready,
  streaming = false,
}: {
  host: string;
  /** The room's size, 2-4. */
  size: number;
  ready: Readiness;
  streaming?: boolean;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  const { join, info, unread } = ready;
  if (unread && !join) {
    return (
      <p className="text-xs text-[var(--color-warn)]" data-testid="room-setup-unread">
        {tr("pt_set_guests_unread", undefined, "Couldn't read the PS5's profiles. Check that the PS5 is on and the helper is running.")}
      </p>
    );
  }
  if (!join) return <p className="text-xs text-[var(--color-muted)]">…</p>;
  const users = consoleUsers(join, info, ready.stream);
  const c = readyChecks(size, users, !!ready.paired);
  const me = users.find((u) => u.host) ?? null;
  const you = me?.name || tr("room_setup_you", undefined, "You");

  if (streaming) {
    // The room is open: only what can go wrong now, in one line.
    const out = !c.signedOk;
    return (
      <div className="space-y-2" data-testid="room-setup-checklist">
        {join.hostUser ? (
          <p className="text-sm" data-testid="room-setup-p1">
            {tr("room_host_plays_as", { name: you }, `You play as ${you} (Player 1).`)}
          </p>
        ) : (
          // Not chosen before opening: chosen once now (it can't change after).
          <HostUserPick host={host} users={users} me={me} confirmedId={null} reload={ready.reload} />
        )}
        <p className={`text-xs ${out ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`} data-testid="room-setup-streaming">
          {out
            ? tr(
                "room_setup_live_signed_out",
                undefined,
                "Some players' users are signed out, as after a PS5 restart. Stop Remote Play, sign them in at the PS5 (PS button › Switch user), switch back to yourself, then start again.",
              )
            : tr("room_setup_streaming_note", undefined, "To add or sign in users, stop Remote Play first. The PS5 doesn't allow it during Remote Play.")}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="room-setup-checklist">
      <section className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3" data-testid="room-setup-need">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <h4 className="text-sm font-semibold">{tr("room_need_title", undefined, "What you need")}</h4>
          <span
            className={`text-xs font-medium ${c.left === 0 ? "text-[var(--color-good)]" : "text-[var(--color-warn)]"}`}
            data-testid="room-setup-left"
          >
            {c.left === 0
              ? tr("room_need_ready", undefined, "Ready")
              : c.left === 1
                ? tr("room_need_left_one", undefined, "1 thing left")
                : tr("room_need_left", { n: c.left }, `${c.left} things left`)}
          </span>
        </div>
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "room_need_intro",
            { size, n: c.need },
            `For a ${size}-player room: you + ${c.need} more users on the PS5, all signed in. Viewers need nothing.`,
          )}
        </p>
        <ul className="space-y-2.5">
          <NeedLine
            ok={c.remotePlay}
            testId="room-setup-check-rp"
            text={
              c.remotePlay
                ? tr("room_need_rp_ok", undefined, "Remote Play is set up.")
                : tr("room_need_rp_todo", undefined, "Remote Play isn't set up for this PS5. Set it up first:")
            }
          >
            <div className="ps-6">
              <Button size="sm" variant="secondary" onClick={() => navigate("/play/setup")} data-testid="room-setup-check-rp-go">
                {tr("room_setup_check_rp_go", undefined, "Set up Remote Play")}
              </Button>
            </div>
          </NeedLine>
          <NeedLine
            ok={c.usersOk}
            testId="room-setup-check-users"
            text={
              c.usersOk
                ? tr("room_need_users_ok", { have: c.users, need: c.need }, `More users on the PS5: ${c.users} of ${c.need}.`)
                : tr("room_need_users_todo", { n: c.need - c.users }, `Users still to add: ${c.need - c.users}. Add them at the PS5, once:`)
            }
          >
            <AddUserSteps you={you} />
          </NeedLine>
          <NeedLine ok={c.signedOk} testId="room-setup-check-signed" text={signedText(tr, c)}>
            {c.signedOut.length > 0 && <SignInSteps you={you} />}
          </NeedLine>
          <NeedLine ok={c.front.kind === "ok"} testId="room-setup-check-front" text={frontText(tr, c.front)}>
            {c.front.kind === "switch" && <SwitchBackSteps you={c.front.name} />}
          </NeedLine>
        </ul>
        {(!c.usersOk || !c.signedOk || c.front.kind !== "ok") && (
          <p className="text-xs text-[var(--color-muted)]" data-testid="room-setup-why">
            {tr(
              "room_need_why",
              undefined,
              "The PS5 doesn't allow switching users while Remote Play is on, so do this before you open the room.",
            )}
          </p>
        )}
      </section>
      <HostUserPick host={host} users={users} me={me} confirmedId={join.hostUser?.id ?? null} reload={ready.reload} />
    </div>
  );
}

/** "You are Player 1": the host's own user, chosen among the signed-in ones (preselected: the
 *  Remote Play account's), confirmed, and then never given to a player. */
function HostUserPick({
  host,
  users,
  me,
  confirmedId,
  reload,
}: {
  host: string;
  users: ConsoleUserFacts[];
  me: ConsoleUserFacts | null;
  /** The user the host confirmed (the engine keeps it); null: not yet. */
  confirmedId: number | null;
  reload: () => Promise<void>;
}) {
  const tr = useTr();
  const signed = users.filter((u) => u.signedIn && u.name);
  const [pick, setPick] = useState<string>(me ? String(me.id) : "");
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (me) setPick((p) => p || String(me.id));
  }, [me]);
  const confirmed = !!me && !editing && confirmedId === me.id;
  if (confirmed && me) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="room-setup-p1">
        <UserRound size={16} aria-hidden className="shrink-0 text-[var(--color-good)]" />
        <span>{tr("room_host_plays_as", { name: me.name }, `You play as ${me.name} (Player 1).`)}</span>
        <Button size="sm" variant="ghost" onClick={() => setEditing(true)} data-testid="room-setup-p1-change">
          {tr("room_host_change", undefined, "Change")}
        </Button>
      </div>
    );
  }
  const save = async () => {
    const id = Number(pick);
    if (!Number.isFinite(id) || !pick) return;
    setBusy(true);
    const r = await joinApi.hostUser(host, id);
    setWhy(r.error);
    await reload();
    setBusy(false);
    if (!r.error) setEditing(false);
  };
  return (
    <div className="space-y-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3" data-testid="room-setup-p1">
      <p className="text-sm font-medium">{tr("room_host_q", undefined, "You are Player 1. Which PS5 user are you?")}</p>
      <div className="flex flex-wrap items-end gap-2">
        <Select
          label={tr("room_host_user", undefined, "Your PS5 user")}
          value={pick}
          disabled={busy}
          onChange={(e) => setPick(e.target.value)}
          data-testid="room-setup-p1-pick"
        >
          {!pick && <option value="">…</option>}
          {signed.map((u) => (
            <option key={u.id} value={String(u.id)}>
              {u.name}
            </option>
          ))}
        </Select>
        <Button size="sm" variant="primary" disabled={busy || !pick} onClick={() => void save()} data-testid="room-setup-p1-ok">
          {tr("room_host_confirm", undefined, "This is me")}
        </Button>
      </div>
      <p className="text-xs text-[var(--color-muted)]">
        {tr("room_host_note", undefined, "Use the user your Remote Play is set up with. It's never given to another player.")}
      </p>
      {why && (
        <p className="text-xs text-[var(--color-warn)]" data-testid="room-setup-p1-failed">
          {`${tr("pt_set_failed", undefined, "The engine didn't take this setting. Try again.")} (${why})`}
        </p>
      )}
    </div>
  );
}

/** The same checklist in Room settings while the room is open (Remote Play runs: nothing can be
 *  added or signed in now). Reads the PS5 only while it shows. */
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
