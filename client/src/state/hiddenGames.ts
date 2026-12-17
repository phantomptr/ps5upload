// The titles left out of the Games grid.
//
// The grid lists everything the PS5 has installed, apps included (a media app, a homebrew
// launcher): people hide what is not a game for them. Kept by title ID (upper-cased), the same
// on every console, and shared like the sidebar's hidden screens (lib/sharedPrefs). Not the PS5's
// own "hide icon" (api/hiddenIcons): this only changes what ps5upload shows.

import { create } from "zustand";

import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { registerSettingReload } from "../lib/liveSettings";

export const HIDDEN_GAMES_KEY = "ps5upload.games.hidden.v1";

const norm = (id: string) => id.trim().toUpperCase();

/** The stored list, cleaned: strings only, upper-cased, once each. */
function load(): string[] {
  const raw = safeGetItem(HIDDEN_GAMES_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((v): v is string => typeof v === "string" && v.trim() !== "").map(norm))];
  } catch {
    return [];
  }
}

interface HiddenGamesState {
  /** Upper-cased title IDs. */
  hidden: string[];
  /** Hide a title, or show it again. */
  toggle: (titleId: string) => void;
  /** Hide (or show) several at once: Select mode's bar. */
  setHidden: (titleIds: readonly string[], hide: boolean) => void;
}

export const useHiddenGamesStore = create<HiddenGamesState>((set) => {
  const save = (hidden: string[]) => {
    safeSetItem(HIDDEN_GAMES_KEY, JSON.stringify(hidden));
    return { hidden };
  };
  return {
    hidden: load(),
    toggle: (titleId) =>
      set((s) => {
        const id = norm(titleId);
        return save(s.hidden.includes(id) ? s.hidden.filter((x) => x !== id) : [...s.hidden, id]);
      }),
    setHidden: (titleIds, hide) =>
      set((s) => {
        const ids = new Set(titleIds.map(norm));
        return save(
          hide
            ? [...s.hidden, ...[...ids].filter((id) => !s.hidden.includes(id))]
            : s.hidden.filter((x) => !ids.has(x)),
        );
      }),
  };
});

// A change synced from another device shows at once (lib/liveSettings).
registerSettingReload([HIDDEN_GAMES_KEY], () => useHiddenGamesStore.setState({ hidden: load() }));
