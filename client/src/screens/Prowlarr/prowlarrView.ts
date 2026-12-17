// Pure helpers for the Prowlarr screen: category presets, sorting, ages and labels.

import type {
  ProwlarrCategory,
  ProwlarrImportKind,
  ProwlarrImportStatus,
  ProwlarrRelease,
} from "../../api/prowlarr";
import type { BadgeTone } from "../../components/Badge";

export interface CategoryPreset {
  id: number;
  /** i18n key; the English fallback is `label`. */
  key: string;
  label: string;
}

/** The Newznab categories console releases are filed under. There is no separate PS5 category
 *  in the standard tree: trackers usually file PS5 releases under Console (1000) or
 *  Console/PS3 (1080), and PS4 releases under Console/PS4 (1180). The engine has no category
 *  setting of its own; these ids are passed to Prowlarr's search. */
export const CATEGORY_PRESETS: CategoryPreset[] = [
  { id: 1000, key: "prowlarr_cat_console", label: "Console (all)" },
  { id: 1080, key: "prowlarr_cat_ps3", label: "PS3 / PS5 releases" },
  { id: 1180, key: "prowlarr_cat_ps4", label: "PS4 releases" },
];

/** The categories chosen for a new user: the console ones, so results are games, not films. */
export const DEFAULT_CATEGORIES: number[] = CATEGORY_PRESETS.map((p) => p.id);

export type ReleaseSort = "seeders" | "size" | "date" | "title" | "indexer";

/** The first category with a name, else the first id as `#123`, else empty. */
export function categoryName(categories: ProwlarrCategory[]): string {
  const named = categories.find((c) => c.name.trim() !== "");
  if (named) return named.name;
  const first = categories[0];
  return first ? `#${first.id}` : "";
}

function seedersOf(release: ProwlarrRelease): number {
  return release.seeders ?? -1;
}

function dateMs(release: ProwlarrRelease): number {
  const parsed = release.publish_date ? Date.parse(release.publish_date) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/** A new array in the chosen order. Ties fall back to title, so the order is stable. */
export function sortReleases(releases: ProwlarrRelease[], sort: ReleaseSort): ProwlarrRelease[] {
  const copy = [...releases];
  const byTitle = (a: ProwlarrRelease, b: ProwlarrRelease) => a.title.localeCompare(b.title);
  switch (sort) {
    case "seeders":
      return copy.sort(
        (a, b) => seedersOf(b) - seedersOf(a) || dateMs(b) - dateMs(a) || byTitle(a, b),
      );
    case "size":
      return copy.sort((a, b) => b.size - a.size || byTitle(a, b));
    case "date":
      return copy.sort((a, b) => dateMs(b) - dateMs(a) || byTitle(a, b));
    case "title":
      return copy.sort(byTitle);
    case "indexer":
      return copy.sort(
        (a, b) => a.indexer.localeCompare(b.indexer) || byTitle(a, b),
      );
  }
}

/** `34m`, `5h`, `3d`, `2y`; empty for a missing or unreadable date. */
export function formatAge(publishDate: string | null, nowMs: number = Date.now()): string {
  if (!publishDate) return "";
  const parsed = Date.parse(publishDate);
  if (!Number.isFinite(parsed)) return "";
  const minutes = Math.floor(Math.max(0, nowMs - parsed) / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 365) return `${days}d`;
  return `${Math.floor(days / 365)}y`;
}

export function importStatusTone(status: ProwlarrImportStatus): BadgeTone {
  switch (status) {
    case "done":
    case "extracted":
      return "good";
    case "extracting":
      return "accent";
    case "failed":
      return "bad";
    case "queued":
      return "accent";
    case "ready":
      return "warn";
    case "ignored":
      return "neutral";
  }
}

export function importKindLabel(kind: ProwlarrImportKind): string {
  switch (kind) {
    case "pkg":
      return "PKG";
    case "archive":
      return "Archive";
    case "other":
      return "File";
    case "folder":
      return "Folder";
  }
}

/** Minimum seeders from the form: empty is 0, digits up to 1000; `null` for anything else. */
export function parseMinSeeders(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return 0;
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? Math.min(1000, value) : null;
}

/** Release key for React lists and the in-flight grab. */
export function releaseKey(release: Pick<ProwlarrRelease, "indexer_id" | "guid">): string {
  return `${release.indexer_id}:${release.guid}`;
}

/** Search choices remembered between visits (categories, indexers, sort order). */
export interface SearchPrefs {
  categories: number[];
  indexers: number[];
  /** Category ids the user typed in (not one of the console presets). */
  customCategories: number[];
  sort: ReleaseSort;
}

const SORTS: ReleaseSort[] = ["seeders", "size", "date", "title", "indexer"];

/** Reads saved search choices; anything unknown or invalid falls back to the defaults. */
export function loadSearchPrefs(raw: string | null | undefined): SearchPrefs {
  const fallback: SearchPrefs = {
    categories: [...DEFAULT_CATEGORIES],
    indexers: [],
    customCategories: [],
    sort: "seeders",
  };
  if (!raw) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (!parsed || typeof parsed !== "object") return fallback;
  const data = parsed as Record<string, unknown>;
  const known = new Set(CATEGORY_PRESETS.map((p) => p.id));
  const categories = Array.isArray(data.categories)
    ? data.categories.filter((id): id is number => typeof id === "number" && known.has(id))
    : [...DEFAULT_CATEGORIES];
  const indexers = Array.isArray(data.indexers)
    ? data.indexers.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0)
    : [];
  const customCategories = Array.isArray(data.customCategories)
    ? data.customCategories.filter(
        (id): id is number =>
          typeof id === "number" && Number.isInteger(id) && id > 0 && !known.has(id),
      )
    : [];
  const sort = SORTS.includes(data.sort as ReleaseSort) ? (data.sort as ReleaseSort) : "seeders";
  return {
    categories: [...new Set(categories)],
    indexers: [...new Set(indexers)],
    customCategories: [...new Set(customCategories)],
    sort,
  };
}

/** The saved form of search choices, for localStorage. */
export function saveSearchPrefs(prefs: SearchPrefs): string {
  return JSON.stringify({
    categories: prefs.categories,
    indexers: prefs.indexers,
    customCategories: prefs.customCategories,
    sort: prefs.sort,
  });
}

/** Custom Newznab category ids typed by the user: comma- or space-separated positive whole
 *  numbers, duplicates dropped, preset ids left to their chips. Anything else is ignored. */
export function parseCategoryIds(raw: string): number[] {
  const out: number[] = [];
  for (const part of raw.split(/[,\s]+/)) {
    const text = part.trim();
    if (!/^\d+$/.test(text)) continue;
    const id = Number(text);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    if (CATEGORY_PRESETS.some((preset) => preset.id === id)) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** How long ago an event at `ms` was: `just now`, `12m`, `3h`, `2d`. */
export function formatSince(ms: number, nowMs: number = Date.now()): string {
  const minutes = Math.floor(Math.max(0, nowMs - ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** The folder that holds `path` (both `/` and `\\` separators understood). */
export function parentDir(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut <= 0) return cut === 0 ? "/" : "";
  return trimmed.slice(0, cut);
}
