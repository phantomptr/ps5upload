/**
 * What the Library shows (#1003): one place (a share, this console, one of its drives) or all of
 * them, PS4 games, PS5 games or both, and (#1073) all games, installed ones, not installed ones or
 * ones with an update. Remembered by this browser, like Files' sort.
 */
import { ALL_PLACES, type PlatformFilter } from "./group";
import type { ShowFilter } from "./store";

export interface LibView {
  place: string;
  platform: PlatformFilter;
  show: ShowFilter;
  /** #1096: a backported copy counts as an update of an installed game (off: never suggested). */
  backportUpdates: boolean;
}

const STORE_KEY = "ps5upload.library.view";
const DEFAULT_VIEW: LibView = { place: ALL_PLACES, platform: "all", show: "all", backportUpdates: false };
const SHOWS: readonly ShowFilter[] = ["all", "installed", "not_installed", "updates"];

export function loadLibView(): LibView {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null") as Partial<LibView> | null;
    if (!raw || typeof raw !== "object") return DEFAULT_VIEW;
    return {
      // a place that is gone by now (its share removed) is shown as "all" by the page
      place: typeof raw.place === "string" && raw.place.length <= 256 ? raw.place : ALL_PLACES,
      platform: raw.platform === "ps4" || raw.platform === "ps5" ? raw.platform : "all",
      show: SHOWS.includes(raw.show as ShowFilter) ? (raw.show as ShowFilter) : "all",
      backportUpdates: raw.backportUpdates === true,
    };
  } catch {
    return DEFAULT_VIEW;
  }
}

export function saveLibView(v: LibView): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ place: v.place, platform: v.platform, show: v.show, backportUpdates: v.backportUpdates }));
  } catch {
    /* private mode or blocked storage: the choice just is not remembered */
  }
}
