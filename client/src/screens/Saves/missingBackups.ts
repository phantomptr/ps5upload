// Backups with no save to go back into on the connected PS5: after a reset, on a new PS5, or of a
// save that was deleted. Restore… sits on a save, so these had no way back once connected.
import type { ProfileUser, SaveEntry } from "../../api/ps5";
import { shownUnder } from "../GameHub/SaveBackupsList";
import { usbRestoreTargets, userHex, type UsbRestoreTarget } from "./saveUsers";

/** The emulators whose cards and states are listed (and restored) in their own section. */
const EMULATORS = new Set(["PPSA99249", "PPSA99203", "PPSA99248"]);

/** A PS4 or PS5 game's save: not a Switch game's, nor an emulator's memory cards. */
export function isConsoleSaveTitle(titleId: string): boolean {
  return /^[A-Z]{4}\d{5}$/i.test(titleId) && !EMULATORS.has(titleId.toUpperCase());
}

export const isPs4 = (titleId: string) => titleId.toUpperCase().startsWith("CUSA");

/** Whether a backup shows under none of this PS5's saves (Restore… on a save lists the rest). */
export function hasNoSaveHere(
  b: { title_id: string; user_id: number },
  saves: readonly SaveEntry[],
  users: readonly ProfileUser[],
): boolean {
  const title = b.title_id.toUpperCase();
  return (
    isConsoleSaveTitle(title) &&
    !saves.some((s) => s.title_id.toUpperCase() === title && shownUnder(s, users, b.user_id))
  );
}

/** Why a backup can't be restored here: a PS4 save only goes into its own user's save of the game
 *  (the engine refuses to make one another user's, or to add one), and a console just reset lists
 *  no user to give one to. */
export type RestoreRefusal = "ps4-no-save" | "ps4-other-user" | "no-users";

/** The users a backup can be restored to, or why there is none. */
export function backupRestoreTargets(
  b: { title_id: string; user_id: number },
  users: readonly ProfileUser[],
  saves: readonly SaveEntry[],
): { targets: UsbRestoreTarget[]; refused: RestoreRefusal | null } {
  const all = usbRestoreTargets(users, saves, b.title_id);
  if (all.length === 0) return { targets: [], refused: "no-users" };
  if (!isPs4(b.title_id)) return { targets: all, refused: null };
  const own = all.find((t) => userHex(t.uid) === userHex(b.user_id));
  if (!own) return { targets: [], refused: "ps4-other-user" };
  return own.save ? { targets: [own], refused: null } : { targets: [], refused: "ps4-no-save" };
}
