// Save files (`sdimg_…`) that are in no backup of this app's (engine: save_loose.rs).
import type { LooseSave } from "../../api/saveBackup";

/** The drive of the save path: where save files on the PS5 are looked for. The internal storage
 *  is full of games and homebrew, so there only the save path itself is looked through. */
export function looseSearchRoot(base: string): string {
  return /^\/mnt\/[^/]+/.exec(base)?.[0] ?? base;
}

/** The found ones to show: with `titleId`, that game's and those that name no game. */
export function looseFor(found: readonly LooseSave[], titleId?: string): LooseSave[] {
  return titleId ? found.filter((f) => !f.title_id || f.title_id === titleId.toUpperCase()) : [...found];
}

/** The games save files that name none can be said to be of: PS5 titles only, by name. */
export function looseGames(
  titleIds: Iterable<string>,
  nameOf: (titleId: string) => string,
): { value: string; label: string }[] {
  const ids = new Set([...titleIds].map((t) => t.toUpperCase()).filter((t) => /^PPSA\d{5}$/.test(t)));
  return [...ids]
    .map((id) => {
      const name = nameOf(id);
      return { value: id, label: name === id ? id : `${name} (${id})` };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}
