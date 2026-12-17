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

/** Newznab categories most releases for a PS5 fall under, plus the usual media ones. */
export const CATEGORY_PRESETS: CategoryPreset[] = [
  { id: 1000, key: "prowlarr_cat_console", label: "Console" },
  { id: 1080, key: "prowlarr_cat_ps3", label: "PS3 (many PS5 releases)" },
  { id: 1180, key: "prowlarr_cat_ps4", label: "Console/PS4" },
  { id: 4000, key: "prowlarr_cat_pc", label: "PC" },
  { id: 4050, key: "prowlarr_cat_pc_games", label: "PC/Games" },
  { id: 2000, key: "prowlarr_cat_movies", label: "Movies" },
  { id: 5000, key: "prowlarr_cat_tv", label: "TV" },
  { id: 3000, key: "prowlarr_cat_audio", label: "Audio" },
  { id: 7000, key: "prowlarr_cat_books", label: "Books" },
];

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
      return "good";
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
