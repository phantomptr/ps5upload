// Where one installed game is stored on the PS5 (#1445): the drive and the path of each copy.
//
// Only what the console or its drives' scan said. A mount point is not a place a game is stored,
// so an image that was not found leaves `unknown` set instead of naming a drive.

import type { InstalledTitle, Volume } from "../../api/ps5";
import { driveNameFor } from "../../lib/driveNames";
import { driveOf } from "../../lib/mounter";
import { SMP_MOUNT_ROOT } from "../../lib/mountPaths";
import type { Translator } from "../../state/lang";
import { entryTitleId, findOwningImage, type LibrarySlot } from "../../state/library";
import { shownGamePath } from "./gamePath";

export type LocationKind = "package" | "folder" | "image";

export interface GameLocation {
  kind: LocationKind;
  path: string;
}

const IMAGE = /\.(exfat|ffpkg|ffpfs|ffpfsc|ffpkgc|ufs|img)$/i;
const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

function kindOf(path: string): LocationKind {
  if (/\.pkg$/i.test(path)) return "package";
  return IMAGE.test(path) ? "image" : "folder";
}

/** Under a folder images are mounted in, not on a drive's own files. */
function isMountPoint(path: string): boolean {
  return [SMP_MOUNT_ROOT, "/mnt/ps5upload"].some((r) => path === r || path.startsWith(`${r}/`));
}

export function gameLocations(
  app: Pick<InstalledTitle, "titleId" | "source" | "imageBacked">,
  slot: Pick<LibrarySlot, "entries" | "mountMap" | "pendingMounts" | "registeredBySource">,
  /** Its installed package, and the file or folder Kraken Mount mounts it from. */
  found: { pkg?: string | null; kraken?: string | null },
): { places: GameLocation[]; unknown: boolean } {
  const places: GameLocation[] = [];
  const add = (path: string, kind: LocationKind = kindOf(path)) => {
    const p = trimSlash(path);
    if (p && !places.some((x) => x.path === p)) places.push({ kind, path: p });
  };

  if (found.pkg) add(found.pkg, "package");
  if (found.kraken) add(found.kraken);

  // What the home screen starts: the folder, or the image behind the mount.
  const source = trimSlash(app.source ?? "");
  let lost = false;
  if (source) {
    const real = findOwningImage(slot, source) ?? shownGamePath(undefined, app, slot.entries, slot.mountMap);
    if (isMountPoint(real)) lost = true;
    else add(real);
  }

  // Its other copies on the drives. A folder inside a mounted image is that image.
  const want = app.titleId.toUpperCase();
  for (const e of slot.entries ?? []) {
    if (entryTitleId(e, slot)?.toUpperCase() !== want) continue;
    if (e.kind === "image") {
      add(e.path, "image");
      lost = false;
    } else if (!isMountPoint(e.path) && !findOwningImage(slot, e.path)) {
      add(e.path, "folder");
    }
  }

  return { places, unknown: lost || (!source && !found.pkg && !found.kraken) };
}

/** The folder to open in Files: the game's own, or the one holding its image or package. */
export function folderOf(place: GameLocation): string {
  if (place.kind === "folder") return place.path;
  return place.path.slice(0, place.path.lastIndexOf("/")) || "/";
}

/** "Internal storage", "M.2 drive", "USB drive (/mnt/usb0)", after the drive's own name when the
 *  user gave it one: "Games SSD · M.2 drive". Null for a path on no drive the app knows. */
export function driveWords(
  path: string,
  volumes: readonly Volume[] | null | undefined,
  tr: Translator,
): string | null {
  const drive = path.startsWith("/user/") ? "/data" : driveOf(path);
  if (!drive) return null;
  const words =
    drive === "/data"
      ? tr("pkg.space_drive_internal", undefined, "Internal storage")
      : drive === "/mnt/ext1"
        ? tr("pkg.space_drive_m2", undefined, "M.2 drive")
        : drive === "/mnt/ext0"
          ? tr("pkg.space_drive_usb", undefined, "USB extended storage")
          : drive.startsWith("/mnt/usb")
            ? tr("saves_auto_console_drive_usb", { path: drive }, "USB drive ({path})")
            : drive;
  const name = driveNameFor(path, volumes);
  return name ? `${name} · ${words}` : words;
}
