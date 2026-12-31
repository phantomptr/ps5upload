/** One of the cheat files a game's cheats come from, as the helper lists them (#1453). */
export interface CheatFileInfo {
  name: string;
  /** How many cheats are this file's: positions follow each other, file after file. */
  cheats: number;
  /** In PS5Upload's own folder, so it can be removed. */
  ours: boolean;
}

export interface CheatGroup<M> {
  /** null: the helper didn't say which file these are from. */
  file: CheatFileInfo | null;
  mods: M[];
}

/** A game's cheats under the files they come from. A file without any is listed too (it can be
 *  removed); a list without `files` (an older helper) is one group, as before. */
export function groupCheats<M extends { index: number }>(mods: M[], files: CheatFileInfo[] | undefined): CheatGroup<M>[] {
  const groups: CheatGroup<M>[] = [];
  let from = 0;
  for (const file of files ?? []) {
    const to = from + file.cheats;
    groups.push({ file, mods: mods.filter((m) => m.index >= from && m.index < to) });
    from = to;
  }
  const rest = mods.filter((m) => m.index >= from);
  if (rest.length > 0) groups.push({ file: null, mods: rest });
  return groups;
}
