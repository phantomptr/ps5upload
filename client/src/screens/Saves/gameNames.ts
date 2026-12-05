import { createContext, useContext } from "react";

import type { InstalledTitle } from "../../api/ps5";
import { iconTitleId } from "../../lib/titleId";
import { fetchTitleInfo } from "../../lib/titleDetails";
import { useTitleInfo } from "../../lib/useTitleInfo";

/** Title ID (upper case) → the name the console's app.db gives it, as Games shows it. */
export type ConsoleNames = ReadonlyMap<string, string>;

/** The names the console knows for its titles. A title app.db has no name for (its name is
 *  just the id again) is left out, so the online name can still fill it in. */
export function consoleNames(titles: readonly InstalledTitle[] | null | undefined): ConsoleNames {
  const out = new Map<string, string>();
  for (const t of titles ?? []) {
    const name = t.titleName?.trim();
    if (name && name.toUpperCase() !== t.titleId.toUpperCase()) out.set(t.titleId.toUpperCase(), name);
  }
  // A save folder another edition's ID names (#1119) takes the installed game's name, unless a
  // game with that very ID is installed too.
  for (const [save, game] of saveGames(titles)) {
    const name = out.get(game);
    if (name && !out.has(save)) out.set(save, name);
  }
  return out;
}

/** Save folder title ID (upper case) → the installed game that keeps its saves there, when the
 *  game's own ID is another (#1119: editions of one game share one save folder). An installed
 *  game with the folder's own ID wins; else the first edition in the list. */
export type SaveGames = ReadonlyMap<string, string>;

export function saveGames(titles: readonly InstalledTitle[] | null | undefined): SaveGames {
  const own = new Set((titles ?? []).map((t) => t.titleId.toUpperCase()));
  const out = new Map<string, string>();
  for (const t of titles ?? []) {
    const save = t.saveTitleId?.toUpperCase();
    if (save && !own.has(save) && !out.has(save)) out.set(save, t.titleId.toUpperCase());
  }
  return out;
}

export const SaveGamesContext = createContext<SaveGames>(new Map());

/** A save folder's game name: the console's own name first (what Games and Recent games show),
 *  then the online one, then the title ID itself. A backup folder (`PPSA17221.bak`) is named
 *  after its game. */
export function saveGameName(
  folder: string,
  names: ConsoleNames,
  online?: string | null,
): string | null {
  const id = (iconTitleId(folder) ?? folder).toUpperCase();
  return names.get(id) ?? (online?.trim() || null);
}

export const ConsoleNamesContext = createContext<ConsoleNames>(new Map());

/** A save folder's game name outside a component (a notification): as `useSaveGameName` finds
 *  it, else the title ID itself. Never throws. */
export async function saveGameNameNow(
  folder: string,
  names: ConsoleNames,
  lookup: (titleId: string) => Promise<{ title?: string | null } | null> = fetchTitleInfo,
): Promise<string> {
  const info = await lookup(iconTitleId(folder) ?? folder).catch(() => null);
  return saveGameName(folder, names, info?.title) ?? folder;
}

/** The game's name for a save folder, or null while neither the console nor the online lookup
 *  knows it. */
export function useSaveGameName(folder: string): {
  name: string | null;
  coverUrl: string | null;
  /** The game the folder belongs to: its own title ID, or the installed edition that shares it. */
  gameId: string;
} {
  const names = useContext(ConsoleNamesContext);
  const games = useContext(SaveGamesContext);
  const id = (iconTitleId(folder) ?? folder).toUpperCase();
  const gameId = games.get(id) ?? id;
  const info = useTitleInfo(gameId);
  return { name: saveGameName(folder, names, info?.title), coverUrl: info?.coverImageUrl ?? null, gameId };
}
