import { useEffect, useState } from "react";

import { Button, Select } from "../../../components";
import { useTr } from "../../../state/lang";
import { joinApi, type JoinGuest } from "../playTogetherState";
import { assignNeed, assignOptions, preselect, type AssignOption, type ConsoleUserFacts } from "./roomSetup";

type Tr = ReturnType<typeof useTr>;

/** One choice of the list, in words: "User2", "User2 · playing: Bea", "User3 · sign it in on the
 *  PS5". */
export function optionText(tr: Tr, o: AssignOption, friend: (n: string) => string): string {
  if (!o.why) return o.name;
  if (o.why.kind === "playing") {
    const by = friend(o.why.by);
    return tr("room_assign_in_use", { user: o.name, name: by }, `${o.name} · playing: ${by}`);
  }
  return tr("room_assign_signed_out", { user: o.name }, `${o.name} · sign it in on the PS5`);
}

/**
 * A player's PS5 user, given by the host (optional: players pick Quick Play on the PS5 by
 * themselves). The signed-in users (the host's own never; ones in use shown with who has them;
 * signed-out ones greyed), the one they had last time first for a friend, and nothing given until
 * the host confirms. Their user signed out on the PS5: said in yellow, with another to give.
 * `onDone`: Cancel (and after giving); null for an older engine's player who waits for a user.
 */
export function AssignUser({
  addr,
  guest,
  guests,
  users,
  name,
  onDone,
}: {
  addr: string;
  guest: JoinGuest;
  guests: JoinGuest[];
  /** The PS5's users (null: not read yet). */
  users: ConsoleUserFacts[] | null;
  /** Their name as shown. */
  name: string;
  onDone: (() => void) | null;
}) {
  const tr = useTr();
  const options = users ? assignOptions(users, guests, guest) : [];
  const need = assignNeed(guest);
  const first = preselect(options, guest);
  const [pick, setPick] = useState<string>(first != null ? String(first) : "");
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => {
    if (first != null) setPick((p) => p || String(first));
  }, [first]);

  if (!onDone && need.kind === "none") return null;
  if (!onDone && need.kind === "seating") {
    return (
      <p className="text-xs text-[var(--color-muted)]" role="status" data-testid="pt-player-assign" data-need="seating">
        {tr("room_assign_seating", { name }, `Giving ${name} the user. This takes a few seconds.`)}
      </p>
    );
  }

  const give = async () => {
    const id = Number(pick);
    if (!pick || !Number.isFinite(id)) return;
    setBusy(true);
    const r = await joinApi.assign(addr, guest.id, id);
    setWhy(r.error ?? null);
    setBusy(false);
    if (!r.error) onDone?.();
  };
  return (
    <div className="space-y-1.5" data-testid="pt-player-assign" data-need={need.kind}>
      {need.kind === "signed_out" && (
        <p className="text-xs text-[var(--color-warn)]" role="status" data-testid="pt-player-user-gone">
          {tr(
            "room_assign_gone",
            { user: need.name, name },
            `${need.name} signed out on the PS5. Sign it in again there, or choose another user. ${name} waits until then.`,
          )}
        </p>
      )}
      {!onDone && need.kind === "choose" && (
        <p className="text-xs font-medium" data-testid="pt-player-choose">
          {tr("room_assign_choose", { name }, `${name} joined. Choose which PS5 user ${name} plays as:`)}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <Select
          label={tr("room_assign_label", undefined, "PS5 user")}
          value={pick}
          disabled={busy}
          onChange={(e) => setPick(e.target.value)}
          data-testid={`pt-player-assign-pick-${guest.id}`}
        >
          <option value="">{tr("room_assign_none", undefined, "Choose a user")}</option>
          {options.map((o) => (
            <option key={o.id} value={String(o.id)} disabled={o.why != null}>
              {optionText(tr, o, (n) => n || tr("pt_friend_fallback", undefined, "Friend"))}
            </option>
          ))}
        </Select>
        <Button size="sm" variant="primary" disabled={busy || !pick} onClick={() => void give()} data-testid="pt-player-assign-ok">
          {tr("room_assign_ok", undefined, "Give this user")}
        </Button>
        {onDone && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDone} data-testid="pt-player-assign-cancel">
            {tr("cancel", undefined, "Cancel")}
          </Button>
        )}
      </div>
      {why && (
        <p className="text-xs text-[var(--color-warn)]" data-testid="pt-player-assign-failed" data-why={why}>
          {assignWhyText(tr, why)}
        </p>
      )}
    </div>
  );
}

/** Why the engine didn't give that user, in words. */
export function assignWhyText(tr: Tr, why: string): string {
  switch (why) {
    case "signed_out":
      return tr("room_assign_err_signed_out", undefined, "That user isn't signed in on the PS5. Sign it in there first.");
    case "in_use":
      return tr("room_assign_err_in_use", undefined, "Another player has that user. Choose another one.");
    case "host_user":
      return tr("room_assign_err_host", undefined, "That's your own user. Choose another one.");
    case "host_unknown":
      return tr("room_assign_err_host_unknown", undefined, "Choose your own PS5 user first: Room settings › Get your PS5 ready.");
    default:
      return `${tr("pt_set_failed", undefined, "The engine didn't take this setting. Try again.")} (${why})`;
  }
}
