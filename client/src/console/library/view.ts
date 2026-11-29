/**
 * What the Library shows (#1003): one place (a share, this console, one of its drives) or all of
 * them, and PS4 games, PS5 games or both. Remembered by this browser, like Files' sort.
 */
import { ALL_PLACES, type PlatformFilter } from "./group";

export interface LibView {
  place: string;
  platform: PlatformFilter;
}

const STORE_KEY = "ps5upload.library.view";
const DEFAULT_VIEW: LibView = { place: ALL_PLACES, platform: "all" };

export function loadLibView(): LibView {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null") as Partial<LibView> | null;
    if (!raw || typeof raw !== "object") return DEFAULT_VIEW;
    return {
      // a place that is gone by now (its share removed) is shown as "all" by the page
      place: typeof raw.place === "string" && raw.place.length <= 256 ? raw.place : ALL_PLACES,
      platform: raw.platform === "ps4" || raw.platform === "ps5" ? raw.platform : "all",
    };
  } catch {
    return DEFAULT_VIEW;
  }
}

export function saveLibView(v: LibView): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ place: v.place, platform: v.platform }));
  } catch {
    /* private mode or blocked storage: the choice just is not remembered */
  }
}
