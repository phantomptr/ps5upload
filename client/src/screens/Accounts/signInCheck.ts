// After the restart: did the offline sign-in take, and if not, why most likely.
//
// np-fake-signin writes its files at once, and the PS5 uses them from the next boot. Most people
// whose sign-in "didn't work" (the PS5 still asks to sign in to PlayStation Network, Enable Remote
// Play stays greyed out) are at one of a few points the app can read: the helper isn't back after
// the restart, the PS5 hasn't restarted yet, another user (or nobody) is signed in, no account has
// the signed-in user's name (np-fake-signin looks the account up by name), the account lost its
// account ID, or the copy sent was old. This reads them in that order. Pure, so the checklist and
// the tests agree.

import type { NpState } from "../../api/ps5";
import { versionOk } from "./npFetch";
import type { NpSignInReadiness } from "./npSignIn";
import { npSignedIn, type SignInMark, type SignInPhase } from "./signInMark";

export type SignInCheckRow = "helper" | "restarted" | "user" | "account" | "signed_in";

/** Each cause the app can tell, most likely first. */
export type SignInCause =
  /** The helper does not answer: after the restart the jailbreak and the helper go again. */
  | "helper_away"
  /** The console has not restarted since the sign-in ran. */
  | "not_restarted"
  /** Nobody is signed in on the PS5. */
  | "no_user"
  /** Someone other than the user the sign-in was run for is signed in. */
  | "other_user"
  /** No account carries the signed-in user's name, so np-fake-signin can't find it. */
  | "no_slot"
  /** The account lost its account ID (a restart can drop it). */
  | "not_activated"
  /** The copy sent is older than the first release that signs in on a PS5. */
  | "old_version"
  /** The copy sent was a file picked by hand: its version can't be told. */
  | "file_version"
  /** None of the above: the PS5 dropped it. */
  | "not_kept";

export interface SignInCheckInput {
  mark: SignInMark;
  /** The engine and the helper both answer. */
  connected: boolean;
  phase: SignInPhase;
  /** npSignInReadiness of what the helper reads now. */
  readiness: NpSignInReadiness;
  /** The user the app would sign in now (npBackupTarget), when known. */
  targetUid: number | null;
  /** The signed-in user's PSN state now, or null when unread. */
  np: NpState | null;
}

export interface SignInCheck {
  /** Each row: true done, false not, null can't be told yet. */
  rows: Record<SignInCheckRow, boolean | null>;
  causes: SignInCause[];
  /** The PS5 restarted and shows the account as signed in: nothing left to check. */
  done: boolean;
}

export const SIGN_IN_CHECK_ROWS: readonly SignInCheckRow[] = ["helper", "restarted", "user", "account", "signed_in"];

export function signInCheck(i: SignInCheckInput): SignInCheck {
  const { mark, connected, phase, readiness } = i;
  const restarted = !connected || phase.kind === "none" ? null : phase.kind !== "restart";
  let user: boolean | null = null;
  if (connected && readiness.kind !== "loading") {
    if (readiness.kind === "no_user") user = false;
    else if (i.targetUid !== null && i.targetUid !== 0) user = i.targetUid >>> 0 === mark.uid >>> 0;
    else user = readiness.username === mark.name;
  }
  const account: boolean | null =
    !connected || readiness.kind === "loading" || readiness.kind === "no_user" ? null : readiness.kind === "ready";
  // The state read is the signed-in user's: about the sign-in run only when that is its user.
  const signedIn: boolean | null = restarted !== true || !i.np || user !== true ? null : npSignedIn(i.np);
  const rows = { helper: connected, restarted, user, account, signed_in: signedIn };

  const causes: SignInCause[] = [];
  if (!connected) causes.push("helper_away");
  else if (restarted === false) causes.push("not_restarted");
  else if (restarted === true) {
    if (readiness.kind === "no_user") causes.push("no_user");
    else if (user === false) causes.push("other_user");
    if (readiness.kind === "no_slot") causes.push("no_slot");
    if (readiness.kind === "not_activated") causes.push("not_activated");
    // A cause above explains it already: the sign-in can't be judged until it is fixed.
    if (signedIn === false && causes.length === 0) {
      if (mark.version && !versionOk(mark.version)) causes.push("old_version");
      else if (mark.from === "file") causes.push("file_version");
      causes.push("not_kept");
    }
  }
  return { rows, causes, done: restarted === true && signedIn === true };
}
