// What one installed game takes on the PS5 in all: the game, its update, its add-ons, its saves, and
// its screenshots and clips. Read from what the PS5 lists; a folder's size is the one already known
// (measured only when asked). Unknown stays unknown, never 0.
import {
  savesList,
  screenshotsList,
  videosList,
  type InstalledTitle,
  type SaveEntry,
  type ScreenshotEntry,
} from "../../api/ps5";
import { iconTitleId } from "../../lib/titleId";
import { mediaOf } from "../Share/shareModel";
import type { InstalledSize } from "./installedSizes";

export type PartKind = "game" | "update" | "addons" | "saves" | "screenshots" | "clips";

/** One part's size. `atLeast`: some of it could not be read, so it may be larger. */
export interface Part {
  bytes: number;
  atLeast?: boolean;
}

/** null: not known. A part the game doesn't have is left out. */
export type Parts = Partial<Record<PartKind, Part | null>>;

export const PART_ORDER: readonly PartKind[] = ["game", "update", "addons", "saves", "screenshots", "clips"];

/** The game itself, its update and its add-ons. */
export function programParts(
  t: Pick<InstalledTitle, "origin">,
  /** Its folder or image, when it runs from one and the size is known. */
  folder: InstalledSize | null,
  /** Its installed package files; null when they could not be read. */
  files: readonly { kind: string; size: number }[] | null,
): Parts {
  const of = (kind: string) => (files ?? []).filter((f) => f.kind === kind).reduce((n, f) => n + f.size, 0);
  const base = of("base");
  // A folder or image, and its package too when it was installed from one as well (#1416).
  const bytes = base + (folder?.bytes ?? 0);
  const missing = files === null || (t.origin !== "pkg" && !folder);
  const parts: Parts = { game: bytes > 0 ? { bytes, ...(missing ? { atLeast: true } : {}) } : null };
  const update = of("patch");
  const addons = of("dlc");
  if (update > 0) parts.update = { bytes: update };
  if (addons > 0) parts.addons = { bytes: addons };
  return parts;
}

export interface UserFiles {
  /** null: the list could not be read. */
  saves: readonly Pick<SaveEntry, "title_id" | "size">[] | null;
  screenshots: readonly Pick<ScreenshotEntry, "path" | "size">[] | null;
  clips: readonly Pick<ScreenshotEntry, "path" | "size">[] | null;
  /** The PS5's list was too long to send whole. */
  cut?: { saves?: boolean; screenshots?: boolean; clips?: boolean };
}

/** Every user's saves, screenshots and clips, as the PS5 lists them. */
export async function readUserFiles(addr: string): Promise<UserFiles> {
  const [s, p, v] = await Promise.all([
    savesList(addr, 0).catch(() => null),
    screenshotsList(addr).catch(() => null),
    videosList(addr).catch(() => null),
  ]);
  const cut = (r: unknown) => (r as { truncated?: boolean } | null)?.truncated === true;
  return {
    saves: s?.saves ?? null,
    screenshots: p?.items ?? null,
    clips: v?.items ?? null,
    cut: { saves: cut(s), screenshots: cut(p), clips: cut(v) },
  };
}

/** One game's own among `list` (screenshots or clips). */
export function capturesOf(
  t: Pick<InstalledTitle, "titleId" | "titleName">,
  list: NonNullable<UserFiles["clips"]>,
): NonNullable<UserFiles["clips"]> {
  // By the title ID alone: the PS5 files captures in a folder named with it
  // (/user/av_contents/photo/NPXS40087/<TITLE ID>/…, seen on FW 13.60). A name can be two
  // editions' at once, and what is listed here can be deleted.
  const own = new Set(mediaOf([...list], t.titleId, ""));
  return list.filter((e) => own.has(e.path));
}

/** The title a capture was taken in, from its folder; null for the PS5's own (NPXS…). */
function captureTitle(path: string): string | null {
  return path.split("/").find((s) => /^[A-Z]{4}\d{5}$/.test(s) && !s.startsWith("NPXS")) ?? null;
}

/** Title IDs with saves or captures on the PS5 and no game installed for them. `titles`: every
 *  installed title, system ones too; an edition's shared save folder counts as installed (#1119). */
export function notInstalledIds(titles: readonly Pick<InstalledTitle, "titleId" | "saveTitleId">[], files: UserFiles): string[] {
  const here = new Set(titles.flatMap((t) => [t.titleId.toUpperCase(), ...(t.saveTitleId ? [t.saveTitleId.toUpperCase()] : [])]));
  const found = new Set([
    ...(files.saves ?? []).map((s) => iconTitleId(s.title_id)),
    ...[...(files.screenshots ?? []), ...(files.clips ?? [])].map((c) => captureTitle(c.path)),
  ]);
  return [...found].filter((id): id is string => !!id && !here.has(id) && !id.startsWith("NPXS")).sort();
}

/** The saves, screenshots and clips of one game. `saveIds`: the save folders that are its own (an
 *  edition of a game can keep its saves under another one's ID, #1119). */
export function userParts(
  t: Pick<InstalledTitle, "titleId" | "titleName">,
  saveIds: ReadonlySet<string>,
  files: UserFiles,
): Parts {
  const parts: Parts = {};
  const put = (kind: PartKind, sizes: number[] | null, cut?: boolean) => {
    const bytes = sizes?.reduce((n, b) => n + b, 0) ?? 0;
    if (!sizes) parts[kind] = null;
    else if (bytes > 0) parts[kind] = { bytes, ...(cut ? { atLeast: true } : {}) };
  };
  put("saves", files.saves && files.saves.filter((s) => saveIds.has(s.title_id.toUpperCase())).map((s) => s.size), files.cut?.saves);
  const media = (list: UserFiles["clips"]) => list && capturesOf(t, list).map((e) => e.size);
  put("screenshots", media(files.screenshots), files.cut?.screenshots);
  put("clips", media(files.clips), files.cut?.clips);
  return parts;
}

/** All of it together; null while the game itself is not known (its saves alone would say little). */
export function totalOf(parts: Parts): Part | null {
  if (!parts.game) return null;
  const all = Object.values(parts);
  return {
    bytes: all.reduce((n, p) => n + (p?.bytes ?? 0), 0),
    ...(all.some((p) => p === null || p?.atLeast) ? { atLeast: true } : {}),
  };
}
