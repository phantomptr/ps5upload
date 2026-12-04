import { Check, Circle, X } from "lucide-react";
import { useNavigate } from "react-router";

import { Button, Callout } from "../../../components";
import { SendHelperButton } from "../../../components/SendHelperButton";
import { useTr } from "../../../state/lang";
import { NP_MIN_VERSION } from "../../Accounts/npFetch";
import {
  SIGN_IN_CHECK_ROWS,
  type SignInCause,
  type SignInCheck,
  type SignInCheckRow,
} from "../../Accounts/signInCheck";
import type { SignInMark } from "../../Accounts/signInMark";
import type { SetupKey } from "./playSetup";

type Tr = ReturnType<typeof useTr>;

/** A cause in the user's words. `now`: the user signed in on the PS5 now. */
function causeText(tr: Tr, cause: SignInCause, mark: SignInMark, now: string): string {
  const user = mark.name;
  switch (cause) {
    case "helper_away":
      return tr(
        "play_setup_cause_helper",
        undefined,
        "The app can't reach the helper. After a restart, run your jailbreak on the PS5, then send the helper again. The checks run by themselves once it answers.",
      );
    case "not_restarted":
      return tr(
        "play_setup_signin_restart_body",
        { user },
        `The offline sign-in for ${user} is on the PS5, but the PS5 only uses it after a restart. Restart the PS5, run your jailbreak and send the helper again: this step ticks once the console is back. Until then Enable Remote Play stays greyed out on the PS5 and pairing is refused (80108b03).`,
      );
    case "no_user":
      return tr(
        "play_setup_cause_no_user",
        { user },
        `Nobody is signed in on the PS5 yet. Choose ${user} on the PS5's own screen.`,
      );
    case "other_user":
      return tr(
        "play_setup_cause_other_user",
        { user, now },
        `${now} is signed in on the PS5, but the sign-in was run for ${user}. Switch to ${user} on the PS5, or run the sign-in again for ${now}.`,
      );
    case "no_slot":
      return tr(
        "play_setup_cause_no_slot",
        { user: now || user },
        `No account on the PS5 is named ${now || user}, and np-fake-signin finds the account by the signed-in user's name. Make the two names match in Accounts, then run the sign-in again.`,
      );
    case "not_activated":
      return tr(
        "play_setup_cause_no_id",
        { user },
        `${user} has no account ID any more (a restart can drop it). Open step 3 to put it back, then run the sign-in again and restart.`,
      );
    case "old_version":
      return tr(
        "play_setup_cause_old",
        { version: mark.version ?? "?", min: NP_MIN_VERSION },
        `np-fake-signin ${mark.version ?? "?"} was sent, and the PS5 needs ${NP_MIN_VERSION} or later. Press Sign in to send the newest PS5 build, then restart.`,
      );
    case "file_version":
      return tr(
        "play_setup_cause_file",
        undefined,
        "It was sent from a file whose version the app can't tell. Press Sign in to send the newest PS5 build from its project page instead, then restart.",
      );
    case "not_kept":
      return tr(
        "play_setup_signin_not_kept_body",
        { user },
        `The PS5 has restarted, and it no longer holds the sign-in for ${user}. Run the sign-in once more with ${user} signed in on the PS5, then restart again. If it is the same after that, this app cannot sign this user in on this PS5 yet: save a report on the Bug Report page, it carries the readings below.`,
      );
  }
}

function rowText(tr: Tr, row: SignInCheckRow, user: string): string {
  switch (row) {
    case "helper":
      return tr("play_setup_check_row_helper", undefined, "The helper answers");
    case "restarted":
      return tr("play_setup_check_row_restarted", undefined, "The PS5 has restarted since the sign-in");
    case "user":
      return tr("play_setup_check_row_user", { user }, `${user} is signed in on the PS5`);
    case "account":
      return tr("play_setup_check_row_account", { user }, `${user}'s account has an account ID`);
    case "signed_in":
      return tr("play_setup_check_row_signed_in", { user }, `The PS5 shows ${user} as signed in`);
  }
}

/**
 * The offline sign-in this app ran, checked after the restart: each fact the app can read, ticked
 * or not, and the most likely cause first when the sign-in is not there. Stays until the PS5 shows
 * the account signed in (the mark is cleared then).
 */
export function SignInCheckPanel({
  check,
  mark,
  now,
  onOpen,
}: {
  check: SignInCheck;
  mark: SignInMark;
  /** The user signed in on the PS5 now ("" when unknown). */
  now: string;
  onOpen: (step: SetupKey) => void;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  if (check.done) return null;
  const [first, ...rest] = check.causes;
  return (
    <Callout tone="warn" title={tr("play_setup_check_title", undefined, "After the restart: checking the sign-in")}>
      <div className="space-y-2" data-testid="play-setup-signin-check">
        <ul className="space-y-0.5 text-xs">
          {SIGN_IN_CHECK_ROWS.map((row) => {
            const v = check.rows[row];
            return (
              <li key={row} className="flex items-center gap-2" data-row={row} data-ok={v === null ? "?" : v ? "1" : "0"}>
                {v === true ? (
                  <Check size={12} className="shrink-0 text-[var(--color-good)]" aria-hidden />
                ) : v === false ? (
                  <X size={12} className="shrink-0 text-[var(--color-bad)]" aria-hidden />
                ) : (
                  <Circle size={12} className="shrink-0 text-[var(--color-muted)]" aria-hidden />
                )}
                <span>{rowText(tr, row, mark.name)}</span>
              </li>
            );
          })}
        </ul>
        {first && (
          <div data-testid="play-setup-signin-cause" data-cause={first}>
            <p className="font-medium">{tr("play_setup_check_likely", undefined, "Most likely:")}</p>
            <p>{causeText(tr, first, mark, now)}</p>
          </div>
        )}
        {rest.length > 0 && (
          <div data-testid="play-setup-signin-more">
            <p className="font-medium">{tr("play_setup_check_also", undefined, "Also check:")}</p>
            <ul className="list-disc space-y-0.5 ps-5">
              {rest.map((c) => (
                <li key={c} data-cause={c}>
                  {causeText(tr, c, mark, now)}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {first === "helper_away" && <SendHelperButton size="sm" />}
          {check.causes.includes("not_activated") && (
            <Button size="sm" variant="secondary" onClick={() => onOpen("account")}>
              {tr("play_setup_pair_check_account", undefined, "Open the account ID step")}
            </Button>
          )}
          {check.causes.includes("no_slot") && (
            <Button size="sm" variant="secondary" onClick={() => navigate("/accounts")}>
              {tr("remotePlay_show_accounts", undefined, "Show accounts")}
            </Button>
          )}
          {(first === "old_version" || first === "file_version" || first === "not_kept" || first === "other_user") && (
            <Button size="sm" variant="secondary" onClick={() => onOpen("signin")} data-testid="play-setup-open-signin">
              {tr("play_setup_open_signin", undefined, "Open the sign-in step")}
            </Button>
          )}
        </div>
      </div>
    </Callout>
  );
}
