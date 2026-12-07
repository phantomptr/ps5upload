import { useState } from "react";

import { Button } from "../../../components";
import { useTr } from "../../../state/lang";
import type { JoinGuest } from "../playTogetherState";
import type { ConsoleUserFacts } from "./roomSetup";
import { AssignUser } from "./AssignUser";
import type { RoomActions } from "./useRoomActions";

type Tr = ReturnType<typeof useTr>;

/** One plain line about a player's controller (engine `pick`); null when there is nothing to say
 *  (an older engine, the host's own controller). */
export function pickLine(
  tr: Tr,
  g: Pick<JoinGuest, "pick" | "pickedUser" | "playsAs" | "queuePos" | "leftover" | "autoGiven">,
  name: string,
): string | null {
  // The engine gave them a free PS5 user by itself: no picker on their side.
  const given = g.autoGiven ? (g.playsAs ?? g.pickedUser?.name ?? null) : null;
  if (given && (g.pick === "user" || g.pick === "playing" || !g.pick))
    return tr("room_auto_given", { name, user: given }, `${name} plays as ${given} (given automatically).`);
  switch (g.pick) {
    case "picking":
      return tr("room_pick_choosing", { name }, `${name} is choosing who they are on the PS5…`);
    case "queued":
      return g.queuePos && g.queuePos > 1
        ? tr("room_pick_queued_n", { name, n: g.queuePos }, `${name} is waiting their turn (#${g.queuePos}).`)
        : tr("room_pick_queued", { name }, `${name} is waiting their turn.`);
    case "playing":
      return g.pickedUser?.name
        ? tr("room_assign_plays_as", { name, user: g.pickedUser.name }, `${name} plays as ${g.pickedUser.name}.`)
        : tr("room_pick_quick", { name }, `${name} plays as a Quick Play guest.`);
    case "user":
      if (!g.playsAs) return null;
      return g.leftover
        ? tr("room_pick_leftover", { name, user: g.playsAs }, `${name} plays as ${g.playsAs} (left free by an earlier player).`)
        : tr("room_assign_plays_as", { name, user: g.playsAs }, `${name} plays as ${g.playsAs}.`);
    case "waiting_user":
      return tr("room_assign_seating", { name }, `Giving ${name} the user. This takes a few seconds.`);
    case "host_pick":
      return tr("room_pick_host", { name }, `${name} picked your profile. PS5Upload put their controller back; they're choosing again.`);
    case "taken_user":
      return tr(
        "room_pick_taken_user",
        { name },
        `${name} picked a user someone else is using. PS5Upload put their controller back; they're choosing again.`,
      );
    case "stopped":
      return tr("room_pick_stopped", { name }, `${name} picked your profile 3 times. Their controller is off until you give it back.`);
    case "taken_back":
      return tr("room_pick_taken_back", { name }, `You took ${name}'s controller back. They can still watch.`);
    case "timed_out":
      return tr("room_pick_timed_out", { name }, `${name} hasn't picked yet.`);
    default:
      return null;
  }
}

/** The line's colour: yellow where the host may want to act. */
function warns(g: Pick<JoinGuest, "pick">): boolean {
  return g.pick === "host_pick" || g.pick === "taken_user" || g.pick === "stopped" || g.pick === "timed_out";
}

/** Which controller button the card shows: none, take back, or give back. */
export function controllerButton(g: Pick<JoinGuest, "pick" | "status" | "streamSeat">): "take" | "give" | null {
  if (g.status === "left" || g.streamSeat || !g.pick || g.pick === "stream_seat") return null;
  return g.pick === "stopped" || g.pick === "taken_back" ? "give" : "take";
}

/**
 * On a player's card: what they are doing with their controller in one line, Take back controller
 * / Give controller back, and a small "Give a PS5 user instead" (optional: for a host who wants a
 * friend's saves kept with one user). Nothing is asked of the host by default. An older engine
 * (no `pick`) still gets the user list while a player waits for one.
 */
export function PlayerPick({
  addr,
  guest,
  guests,
  users,
  name,
  actions,
}: {
  addr: string;
  guest: JoinGuest;
  guests: JoinGuest[];
  users: ConsoleUserFacts[] | null;
  name: string;
  actions: RoomActions;
}) {
  const tr = useTr();
  const [give, setGive] = useState(false);
  const [busy, setBusy] = useState(false);
  if (guest.status === "left" || guest.streamSeat) return null;
  const line = pickLine(tr, guest, name);
  const button = controllerButton(guest);
  // An older engine: a player waiting for a user gets the list as before.
  const oldWait = !guest.pick && (guest.waitProfile || guest.userGone);
  const run = async (f: () => Promise<boolean>) => {
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1.5" data-testid="pt-player-pick" data-pick={guest.pick ?? ""}>
      {line && (
        <p className={`text-xs ${warns(guest) ? "text-[var(--color-warn)]" : "text-[var(--color-muted)]"}`} role="status" data-testid="pt-player-pick-line">
          {line}
        </p>
      )}
      {!guest.pick && guest.playsAs && !oldWait && !guest.autoGiven && (
        <p className="truncate text-xs text-[var(--color-muted)]" data-testid="pt-player-plays-as">
          {tr("room_assign_plays_as", { name, user: guest.playsAs }, `${name} plays as ${guest.playsAs}.`)}
        </p>
      )}
      {(button || guest.pick === "timed_out") && (
        <div className="flex flex-wrap gap-1.5">
          {guest.pick === "timed_out" && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(() => actions.retryPick(guest.id))} data-testid="pt-player-retry-pick">
              {tr("room_pick_retry", undefined, "Try again")}
            </Button>
          )}
          {button === "take" && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(() => actions.takeBack(guest.id))} data-testid="pt-player-take-back">
              {tr("room_take_back_controller", undefined, "Take back controller")}
            </Button>
          )}
          {button === "give" && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(() => actions.giveBack(guest.id))} data-testid="pt-player-give-back">
              {tr("room_give_back_controller", undefined, "Give controller back")}
            </Button>
          )}
        </div>
      )}
      {oldWait || give ? (
        <AssignUser addr={addr} guest={guest} guests={guests} users={users} name={name} onDone={oldWait ? null : () => setGive(false)} />
      ) : (
        guest.pick &&
        guest.pick !== "stream_seat" && (
          <button
            type="button"
            className="text-xs text-[var(--color-muted)] underline hover:text-[var(--color-fg)]"
            onClick={() => setGive(true)}
            data-testid="pt-player-give-user"
          >
            {tr("room_give_user_instead", undefined, "Give a PS5 user instead")}
          </button>
        )
      )}
    </div>
  );
}
