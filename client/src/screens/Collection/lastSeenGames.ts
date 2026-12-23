// The games a PS5 had when it was last read, for the Games grid while it is off: the engine
// remembers them, and only the command palette asked.
import { useEffect, useState } from "react";

import type { CollectionGame } from "../../api/collection";
import { gamesApi, type InstalledGame } from "../../api/games";
import { hostOf } from "../../lib/addr";

/** A game with nothing of it on this computer: known by its title ID and name only. */
export function bareGame(titleId: string, title?: string | null): CollectionGame {
  return {
    game_id: titleId,
    title: title || titleId,
    platform: /^CUSA/i.test(titleId) ? "PS4" : "PS5",
    sources: [],
    locations: [],
    total_size_bytes: 0,
    copies: 0,
    is_duplicate: false,
    added_ts: 0,
  };
}

/** Of the remembered games, those on `host` (every saved console's while none is selected), each
 *  with the consoles it was on. The console's own system titles are left out. */
export function lastSeenOn(
  games: readonly InstalledGame[],
  host: string,
): Array<InstalledGame & { on: string[] }> {
  const want = host ? hostOf(host) : "";
  return games
    .filter((g) => !/^NPXS/i.test(g.title_id))
    .map((g) => ({ ...g, on: want ? g.hosts.filter((h) => hostOf(h) === want) : g.hosts }))
    .filter((g) => g.on.length > 0);
}

/** What the engine remembers of every saved console, asked while `wanted`; nothing otherwise. */
export function useLastSeenGames(wanted: boolean): readonly InstalledGame[] {
  const [games, setGames] = useState<readonly InstalledGame[]>([]);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    gamesApi
      .installed()
      .then((l) => live && setGames(Array.isArray(l) ? l : []))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [wanted]);
  return wanted ? games : NONE;
}

const NONE: readonly InstalledGame[] = [];
