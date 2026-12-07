import { useEffect, useState } from "react";

import { Button, Select } from "../../../components";
import { safeGetItem, safeSetItem } from "../../../lib/safeStorage";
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
 * On a player's card: which PS5 user they play as. Nobody picks on the TV, so a player has no
 * controller until the host gives them one here: "Alex joined. Choose which PS5 user Alex plays
 * as:" with the signed-in users (the host's own never; ones in use shown with who has them; signed
 * out ones greyed), the one they had last time first for a friend, and nothing given until the
 * host confirms. Then "Alex plays as User1." Their user signed out on the PS5: said in yellow,
 * with another to give. No free user: sign one in, or move them to watching.
 */
export function AssignUser({
  addr,
  guest,
  guests,
  users,
  name,
  onWatch,
}: {
  addr: string;
  guest: JoinGuest;
  guests: JoinGuest[];
  /** The PS5's users (null: not read yet). */
  users: ConsoleUserFacts[] | null;
  /** Their name as shown. */
  name: string;
  /** Move them to watching (null: they can't watch). */
  onWatch: (() => void) | null;
}) {
  const tr = useTr();
  const options = users ? assignOptions(users, guests, guest) : [];
  const need = assignNeed(guest, users ? options : null);
  const first = preselect(options, guest);
  const [pick, setPick] = useState<string>(first != null ? String(first) : "");
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => {
    if (first != null) setPick((p) => p || String(first));
  }, [first]);

  if (guest.playsAs && need.kind === "none") {
    return (
      <p className="truncate text-xs text-[var(--color-muted)]" data-testid="pt-player-plays-as">
        {tr("room_assign_plays_as", { name, user: guest.playsAs }, `${name} plays as ${guest.playsAs}.`)}
      </p>
    );
  }
  if (need.kind === "none") return null;
  if (need.kind === "seating") {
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
  };
  const free = options.some((o) => o.why == null);
  // users on the PS5 that only need signing in (named, so the host knows which)
  const signedOut = options.filter((o) => o.why?.kind === "signed_out").map((o) => o.name);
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
      {need.kind === "no_free" && (
        <p className="text-xs text-[var(--color-warn)]" role="status" data-testid="pt-player-no-free">
          {signedOut.length
            ? tr(
                "room_assign_no_free_out",
                { names: signedOut.join(", ") },
                `Signed out on this PS5: ${signedOut.join(", ")}. To give one: stop Remote Play, sign it in at the PS5 (PS button › Switch user), switch back to yourself, then start again. Or let them watch.`,
              )
            : tr(
                "room_assign_no_free_none",
                undefined,
                "No free user. Add one at the PS5 while Remote Play is stopped (Create room › Get your PS5 ready shows how), or let them watch.",
              )}
        </p>
      )}
      {need.kind === "choose" && (
        <p className="text-xs font-medium" data-testid="pt-player-choose">
          {tr("room_assign_choose", { name }, `${name} joined. Choose which PS5 user ${name} plays as:`)}
        </p>
      )}
      {free && (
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
        </div>
      )}
      {need.kind === "no_free" && onWatch && (
        <Button size="sm" variant="secondary" onClick={onWatch} data-testid="pt-player-to-watch">
          {tr("room_assign_watch", undefined, "Move to viewers")}
        </Button>
      )}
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

const NOTICE_KEY = "ps5upload.room_tv_pick_off_seen.v1";

/** Once: picking on the TV is off for now, and why the host gives each player a user. */
export function TvPickOffNotice() {
  const tr = useTr();
  const [seen, setSeen] = useState(() => safeGetItem(NOTICE_KEY) === "1");
  if (seen) return null;
  return (
    <div className="flex flex-wrap items-start gap-2 rounded-lg border border-[var(--color-border)] p-2 text-xs" data-testid="pt-tv-pick-off">
      <p className="min-w-0 flex-1 text-[var(--color-muted)]">
        {tr(
          "room_tv_pick_off",
          undefined,
          "Choosing a profile on the TV is turned off for now. The host gives each player one of the PS5's users. We'll bring it back when there's a safer way to do it.",
        )}
      </p>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          try {
            safeSetItem(NOTICE_KEY, "1");
          } catch {
            // Not kept: shown again next time.
          }
          setSeen(true);
        }}
        data-testid="pt-tv-pick-off-ok"
      >
        {tr("room_tv_pick_off_ok", undefined, "Got it")}
      </Button>
    </div>
  );
}
