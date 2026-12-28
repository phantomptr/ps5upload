import type { ProfileUser } from "../../api/ps5";
import type { Translator } from "../../state/lang";

/** Said beside a user a save is about to go to, when the console says their account is not activated:
 *  a user reported that such a save looked corrupted until it was. Undefined for an activated user,
 *  and when it isn't known. */
export function notActivatedNote(user: Pick<ProfileUser, "activated"> | undefined, tr: Translator): string | undefined {
  return user?.activated === false
    ? tr(
        "saves_target_not_activated",
        undefined,
        "This user isn't activated: the save may show as damaged on the PS5 until you activate this user in Accounts.",
      )
    : undefined;
}
