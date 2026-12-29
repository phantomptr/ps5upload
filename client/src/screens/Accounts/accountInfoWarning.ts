import type { Translator } from "../../state/lang";

/** #971: on a region-locked PS5 (a Japan model in the report) whose system language was changed,
 *  changing a user's account information while the console is not in its original language made
 *  the PS5 remove that user. That covers setting the account ID and the offline sign-in (it
 *  writes the account's PSN settings), so both confirmations say it, and so does Play › Set up. */
export const ACCOUNT_INFO_LANGUAGE_WARNING_EN =
  "If this PS5 is from a region-locked market (such as Japan) and its system language was changed, switch it back to the language it was sold with before changing this user's account information (the account ID or the offline sign-in). Otherwise the PS5 removes the user. You can switch the language back afterwards.";

export function accountInfoLanguageWarning(tr: Translator): string {
  return tr("profile.accountId.region_language_warning", undefined, ACCOUNT_INFO_LANGUAGE_WARNING_EN);
}

/** The confirmation before an account ID is written to a slot. */
export function accountIdConfirmMessage(
  tr: Translator,
  { slot, current, next }: { slot: number; current: string | null; next: string },
): string {
  const body = current
    ? tr(
        "profile.accountId.confirm_replace",
        { slot: String(slot), old: current, next },
        `Slot ${slot} already has account ID ${current}.\n\nChanging it to ${next} means saves made under ${current} will no longer be recognised as belonging to this profile. They are not deleted — putting ${current} back restores access.\n\nWrite it down before continuing. Change the account ID?`,
      )
    : tr(
        "profile.accountId.confirm_set",
        { slot: String(slot), next },
        `Set slot ${slot}'s account ID to ${next}?\n\nThis activates the offline account. Saves made from now on are tied to this ID — if you change it later they will stop being recognised until you set it back.`,
      );
  // A user whose bought videos and games were locked after the ID was replaced (2026-12-28).
  const bought = current
    ? tr("profile.accountId.bought", { old: current }, `Games and videos bought with ${current} can stop working too.`)
    : null;
  return [body, bought, accountInfoLanguageWarning(tr)].filter(Boolean).join("\n\n");
}

/** The confirmation before np-fake-signin is sent (from Accounts and from Play › Set up, which
 *  shows the same section). */
export function npSignInConfirmMessage(
  tr: Translator,
  { user, slotWarn, build }: { user: string; slotWarn: string | null; build?: string | null },
): string {
  return [
    // Which copy goes: its version and checksum, before anything about what it does.
    build,
    tr(
      "profile.np.confirm_body_v2",
      { user },
      "np-fake-signin writes PlayStation Network sign-in files and settings for {user} on the PS5. Nothing is sent to Sony. Restart the PS5 afterwards.",
    ),
    slotWarn,
    accountInfoLanguageWarning(tr),
    tr(
      "profile.np.side_effect",
      undefined,
      'Known side effect: afterwards some consoles ask to "Temporarily Disable PS5 Console Restrictions" before any game opens, and Settings > Users and Accounts > Other > Sign out can stay greyed out. The app first keeps a copy of everything np-fake-signin changes on the PS5, so Undo sign-in here puts it back.',
    ),
  ]
    .filter((s): s is string => !!s)
    .join("\n\n");
}
