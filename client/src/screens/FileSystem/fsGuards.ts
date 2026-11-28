// Small decisions the Files screen makes around its async work. Pure, so each is tested.

/** One folder of one console: what a listing was asked for, or what is on screen now. */
export interface FsPlace {
  host: string | null | undefined;
  path: string;
}

/**
 * Whether a listing asked for `probed` may still be painted, given what the screen shows
 * `now`. The rows' actions join the path on screen with a row's name, so a listing of another
 * folder (or another console) under that path makes Delete act on the wrong item.
 */
export function listingIsCurrent(probed: FsPlace, now: FsPlace): boolean {
  return (probed.host ?? "") === (now.host ?? "") && probed.path === now.path;
}

/** What a drag of rows carries: the folder they are in, and their names. */
export function fsDragPayload(from: FsPlace, names: string[]): string {
  return JSON.stringify({ host: from.host ?? "", path: from.path, names });
}

/**
 * The names a dropped drag moves, or null when it isn't this pane's own drag. A drop joins the
 * names with the folder on screen, so a drag from another tab, window or pane (another console
 * or folder) would move this folder's items of the same names.
 */
export function fsDragNames(raw: string, now: FsPlace): string[] | null {
  let p: unknown;
  try {
    p = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const { host, path, names } = p as { host?: unknown; path?: unknown; names?: unknown };
  if (typeof path !== "string" || typeof host !== "string") return null;
  if (!listingIsCurrent({ host, path }, now)) return null;
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string")) return null;
  return names as string[];
}

/** What an extract reports about entries that did not come out. */
export interface ExtractLeftovers {
  skipped: number;
  unsafe: number;
  links: number;
}

/**
 * "Delete the archive after extracting" holds only when every entry came out. A skipped file
 * (one already there, left as it was) is still only in the archive in its archived form.
 */
export function archiveFullyExtracted(out: ExtractLeftovers): boolean {
  return out.skipped === 0 && out.unsafe === 0 && out.links === 0;
}

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);
const joinDir = (dir: string, name: string): string =>
  dir === "/" ? `/${name}` : `${trimSlash(dir)}/${name}`;

export interface PastePlan<T> {
  /** Items the paste goes on with. */
  ok: T[];
  /** Already at the place the paste would put them: pasting would "replace" them by themselves. */
  same: T[];
  /** A folder pasted into itself or a folder inside it. */
  intoItself: T[];
}

/** Sort a paste's items into what can go into `into` and what never can. */
export function planPaste<T extends { path: string; name: string }>(
  items: T[],
  into: string,
): PastePlan<T> {
  const dest = trimSlash(into);
  const plan: PastePlan<T> = { ok: [], same: [], intoItself: [] };
  for (const item of items) {
    const src = trimSlash(item.path);
    if (dest === src || dest.startsWith(`${src}/`)) plan.intoItself.push(item);
    else if (joinDir(dest, item.name) === src) plan.same.push(item);
    else plan.ok.push(item);
  }
  return plan;
}
