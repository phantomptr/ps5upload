// Which PS5 user a stream plays as, and playing on the PS5 itself while it streams (#1041).
//
// A pairing is made for one PS5 user, and a stream always signs in as that user. When a controller
// at the PS5 picks the same user, the PS5 ends the stream ("Server shutting down"). So to play on
// the couch while friends watch (Go live) or join (a Play Room), the stream has to run as a second
// paired user. Pure, so the Play page, Set up and the tests agree.

import type { RemotePlayReadiness } from "../../api/ps5";
import { chosenRpUser, rpUsersOf } from "../../lib/rpUsers";
import type { PS5Profile, RpUser } from "../../state/roster";
import type { RpTarget } from "../../state/remotePlay";

type Keys = Pick<PS5Profile, "wake_credential" | "wake_regist_key" | "wake_rp_key" | "rp_users">;

/** The paired user Start plays as, or null when the console is not paired. */
export function streamUserOf(p: Keys | null | undefined): RpUser | null {
  const chosen = chosenRpUser(p);
  if (!chosen) return null;
  return rpUsersOf(p).find((u) => u.wake_regist_key === chosen) ?? null;
}

/** The name to show for "Streams as", or null when the pairing has none (a pairing from before
 *  names were kept, or keys typed in by hand): the label is then left out. */
export function streamsAsName(p: Keys | null | undefined): string | null {
  return streamUserOf(p)?.name?.trim() || null;
}

/** What a stream's start carries about its user: the account id for the engine to compare and the
 *  name for the end message. Empty values are left out (an older pairing has neither). */
export function streamUserTarget(p: Keys | null | undefined): Pick<RpTarget, "accountId" | "userName"> {
  const u = streamUserOf(p);
  const accountId = u?.account_id?.trim();
  const userName = u?.name?.trim();
  return { ...(accountId ? { accountId } : {}), ...(userName ? { userName } : {}) };
}

/** The account id (base64) of the user in front on the PS5, only when the helper read it for that
 *  very user: with nobody in front it names another signed-in user's (`account_via`), and an
 *  older helper or a refused read names none. Same rule as the engine's rp_user_watch.rs. */
export function frontAccount(r: RemotePlayReadiness | null | undefined): string | null {
  if (!r) return null;
  const fgRead = r.fg_rc === undefined || r.fg_rc === 0;
  const id = (r.account_id_b64 ?? "").trim();
  return fgRead &&
    r.foreground_uid > 0 &&
    r.account_via === "foreground" &&
    r.account_uid === r.foreground_uid &&
    r.account_id_raw !== 0 &&
    id
    ? id
    : null;
}

/** Where the "Add another PS5 user" guide stands, from the console's readiness:
 *  - unknown: the helper can't say who is in front (none, an older one, a refused read);
 *  - nobody: nobody is in front on the PS5;
 *  - no_account: the user in front has no account ID yet (Set up's own steps cover it);
 *  - paired_in_front: the user in front is already paired (`name` when the pairing has one);
 *    switch to the other user on the PS5;
 *  - new_in_front: a user not paired yet is in front: pair now;
 *  - added: the user in front was paired since the guide opened (`before`). */
export type AddUserStep =
  | { kind: "unknown" }
  | { kind: "nobody" }
  | { kind: "no_account" }
  | { kind: "paired_in_front"; name: string | null }
  | { kind: "new_in_front" }
  | { kind: "added"; name: string | null };

export function addUserStep(
  r: RemotePlayReadiness | null | undefined,
  users: readonly RpUser[],
  before: readonly string[],
): AddUserStep {
  if (!r) return { kind: "unknown" };
  if (r.fg_rc !== undefined && r.fg_rc !== 0) return { kind: "unknown" };
  if (!(r.foreground_uid > 0)) return { kind: "nobody" };
  const acct = frontAccount(r);
  if (!acct) return { kind: "no_account" };
  const u = users.find((x) => !!x.account_id && x.account_id.trim() === acct);
  if (!u) return { kind: "new_in_front" };
  const name = u.name?.trim() || null;
  return before.includes(acct) ? { kind: "paired_in_front", name } : { kind: "added", name };
}

/** The account ids of a console's paired users (for `addUserStep`'s `before`); a pairing from
 *  before accounts were kept has none. */
export function pairedAccounts(users: readonly RpUser[]): string[] {
  return users.map((u) => (u.account_id ?? "").trim()).filter(Boolean);
}

/** The heads-up before someone picks the stream's user on the couch: the engine saw that user in
 *  front on the PS5 when the stream started, the picture is off here (the way to play on the TV),
 *  and a Play Room or Go live is open on this stream. Only ever a note: nothing waits on it. */
export function showSameUserHeadsUp(o: { sameUserInFront: boolean; pictureHere: boolean; couch: boolean }): boolean {
  return o.sameUserInFront && !o.pictureHere && o.couch;
}

/** Play › Set up, opened at the "Add another PS5 user" guide. */
export const ADD_USER_PATH = "/play/setup?add=user";
