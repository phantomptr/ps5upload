// How much room each installed game takes on the PS5, for Clean up's list. A package's files are
// read one game at a time; a game run from a folder or an image uses the size already known (a
// folder is measured only when asked, in Files). Unknown stays unknown, never 0.
import { folderSizesApi } from "../../api/folderSizes";
import { pkgInstalledInventory, type InstalledTitle, type LibraryEntry } from "../../api/ps5";
import { transferAddr } from "../../lib/addr";
import { driveToken, volumeOfPath } from "../../lib/spacePlan";

export interface InstalledSize {
  bytes: number;
  /** A file or folder of it on the PS5: says which drive it is on. */
  path: string;
}

export interface SizeSources {
  inventory: (titleId: string) => Promise<{ path: string; size: number; kind: string }[]>;
  /** Known sizes of the folders in `dir`, by name. */
  foldersIn: (dir: string) => Promise<Record<string, { bytes: number }>>;
  library: readonly Pick<LibraryEntry, "path" | "size" | "kind">[];
}

export function consoleSizeSources(host: string, library: SizeSources["library"]): SizeSources {
  const addr = transferAddr(host);
  return {
    inventory: (id) => pkgInstalledInventory(addr, id),
    foldersIn: async (dir) => (await folderSizesApi.get(addr, dir)).children,
    library,
  };
}

/** What one game takes, or null when that can't be told without measuring. */
export async function installedSize(
  t: Pick<InstalledTitle, "titleId" | "origin" | "source">,
  from: SizeSources,
): Promise<InstalledSize | null> {
  if (t.origin === "pkg") {
    const files = await from.inventory(t.titleId);
    const bytes = files.reduce((n, f) => n + f.size, 0);
    const main = files.find((f) => f.kind === "base") ?? files[0];
    return main && bytes > 0 ? { bytes, path: main.path } : null;
  }
  const path = t.source.replace(/\/+$/, "");
  if (!path) return null;
  const image = from.library.find((e) => e.kind === "image" && e.path === path);
  if (image) return image.size > 0 ? { bytes: image.size, path } : null;
  const cut = path.lastIndexOf("/");
  const known = (await from.foldersIn(path.slice(0, cut) || "/"))[path.slice(cut + 1)];
  return known && known.bytes > 0 ? { bytes: known.bytes, path } : null;
}

export interface SizedTitle {
  title: InstalledTitle;
  /** undefined: not read yet; null: not known. */
  size: InstalledSize | null | undefined;
  lastPlayedMs: number | null;
}

/** Largest first; those with no size after them, the longest unplayed first. */
export function bySize(a: SizedTitle, b: SizedTitle): number {
  return (
    (b.size?.bytes ?? 0) - (a.size?.bytes ?? 0) ||
    (a.lastPlayedMs ?? 0) - (b.lastPlayedMs ?? 0) ||
    a.title.titleName.localeCompare(b.title.titleName)
  );
}

/** Whether a game is on `drive` (a volume path); one whose place is not known is left out. */
export function isOnDrive(size: InstalledSize | null | undefined, drive: string, volumes: string[]): boolean {
  const at = size && volumeOfPath(size.path, volumes);
  return !!at && driveToken(at) === driveToken(drive);
}
