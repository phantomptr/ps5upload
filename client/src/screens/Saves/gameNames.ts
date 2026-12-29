import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";

import type { InstalledTitle } from "../../api/ps5";
import { iconTitleId } from "../../lib/titleId";
import { fetchTitleInfo, onTitleLookupRound, titleLookupRound } from "../../lib/titleDetails";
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
 *  knows it. `shownIn`: the row that shows it ({@link useTitleInfo}). */
export function useSaveGameName(folder: string, shownIn?: RefObject<Element | null>): {
  name: string | null;
  coverUrl: string | null;
  /** The game the folder belongs to: its own title ID, or the installed edition that shares it. */
  gameId: string;
} {
  const names = useContext(ConsoleNamesContext);
  const games = useContext(SaveGamesContext);
  const id = (iconTitleId(folder) ?? folder).toUpperCase();
  const gameId = games.get(id) ?? id;
  const info = useTitleInfo(gameId, shownIn);
  return { name: saveGameName(folder, names, info?.title), coverUrl: info?.coverImageUrl ?? null, gameId };
}

/** Save folder → game name, for every folder in the list at once: what the search and the
 *  sort by name go by. The same names the rows show ({@link useSaveGameName}): the console's
 *  first, then the online ones, which come from the same cache and arrive as they are found.
 *  Takes the console's names itself: the screen that provides them as context calls it. */
export function useSaveNames(
  folders: readonly string[],
  names: ConsoleNames,
  games: SaveGames,
): ReadonlyMap<string, string> {
  const [online, setOnline] = useState<ReadonlyMap<string, string>>(() => new Map());
  // The game each folder looks its name up by (the installed edition that shares it, #1119).
  const lookups = useMemo(() => {
    const out = new Map<string, string>();
    for (const f of folders) {
      const id = (iconTitleId(f) ?? f).toUpperCase();
      out.set(f, games.get(id) ?? id);
    }
    return out;
  }, [folders, games]);
  const round = useSyncExternalStore(onTitleLookupRound, titleLookupRound, titleLookupRound);
  const wanted = useMemo(() => [...new Set(lookups.values())].sort().join(" "), [lookups]);
  useEffect(() => {
    const ids = wanted ? wanted.split(" ") : [];
    const controller = new AbortController();
    const found = new Map<string, string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    // A list of 100+ games: hand the names over a few times a second, not once each.
    const flush = () => {
      timer = null;
      if (!controller.signal.aborted) setOnline(new Map(found));
    };
    for (const id of ids) {
      // For the search and the order only: the rows on the screen come first.
      void fetchTitleInfo(id, controller.signal, { rank: () => 2 })
        .then((info) => {
          const title = info?.title?.trim();
          if (!title || controller.signal.aborted) return;
          found.set(id, title);
          timer ??= setTimeout(flush, 250);
        })
        .catch(() => {
          // Offline or unknown: the folder keeps its ID.
        });
    }
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [wanted, round]);
  return useMemo(() => {
    const out = new Map<string, string>();
    for (const [folder, game] of lookups) {
      const n = saveGameName(folder, names, online.get(game));
      if (n) out.set(folder, n);
    }
    return out;
  }, [lookups, names, online]);
}
