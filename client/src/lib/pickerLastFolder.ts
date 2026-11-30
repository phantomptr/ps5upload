// The folder each kind of pick last used on this computer (#1040). Without it every file dialog
// opened where the last one left off, whatever it was for: a payload picked on Payloads made the
// next game pick on Upload & Install start in the payload folder, and the other way round. Each
// picker names what it is for (a purpose) and starts in the folder that purpose last used; a
// purpose with no folder yet keeps the old shared behaviour (the system dialog's own default, or
// the first storage root in the in-app browser).
//
// Persisted to localStorage next to the app's other local settings (see fsLastPath.ts). Only
// paths on a disk the app or the engine reads directly are kept: server (`remote://`) and console
// (`ps5://`) picks remember their own folder elsewhere.

import { localParent } from "./placeList";
import { safeGetItem, safeSetItem } from "./safeStorage";

export type PickPurpose =
  | "payloads"
  | "playlists"
  | "upload"
  | "install-package"
  | "files-upload"
  | "files-download"
  | "archive"
  | "workshop-source"
  | "workshop-output"
  | "saves"
  | "sources"
  | "settings"
  | "screenshots"
  | "videos"
  | "disk-image"
  | "extract"
  | "cheats"
  | "accounts"
  | "console-backup"
  | "backport"
  | "game-drive"
  | "mesh-drive";

/** Purposes whose folder picks choose where to save (or hold backups): a folder picked is
 *  reopened itself, not its parent. */
const DESTINATIONS: ReadonlySet<PickPurpose> = new Set<PickPurpose>([
  "files-download",
  "workshop-output",
  "saves",
  "screenshots",
  "videos",
  "extract",
  "console-backup",
  "game-drive",
]);

export const PICKER_LAST_FOLDER_KEY = "ps5upload.picker.lastFolder.v1";

type Folders = Partial<Record<string, string>>;

function load(): Folders {
  try {
    const raw = safeGetItem(PICKER_LAST_FOLDER_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Folders = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.trim()) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** The folder this purpose last used, or undefined (none yet, or no purpose given). */
export function pickerStartFolder(purpose: PickPurpose | undefined): string | undefined {
  if (!purpose) return undefined;
  return load()[purpose];
}

/** A path on this computer (or the engine's), not a server, console or content URI. */
function isLocalPath(p: string): boolean {
  return !!p && !/^[a-z][a-z0-9+.-]*:\/\//i.test(p);
}

/** The folder to reopen after picking `path`: a file's own folder; a picked folder's parent (to
 *  pick its neighbour next), or the folder itself for a purpose that chooses where to save. */
export function folderToRemember(purpose: PickPurpose, path: string, mode: "file" | "folder" | "any"): string | null {
  if (!isLocalPath(path)) return null;
  if (mode === "folder" && DESTINATIONS.has(purpose)) {
    // "C:\" and "/" are kept whole; "/a/b/" loses its trailing slash.
    return /^([A-Za-z]:)?[\\/]$/.test(path) ? path : path.replace(/[\\/]+$/, "");
  }
  return localParent(path);
}

/** Remember the folder of the first local path picked for `purpose`. A cancel (no paths), a
 *  server or console pick, or no purpose leaves the stored folder as it was. */
export function rememberPickerFolder(
  purpose: PickPurpose | undefined,
  paths: readonly (string | null | undefined)[],
  mode: "file" | "folder" | "any",
): void {
  if (!purpose) return;
  const first = paths.find((p): p is string => typeof p === "string" && isLocalPath(p));
  if (!first) return;
  const folder = folderToRemember(purpose, first, mode);
  if (!folder) return;
  const all = load();
  if (all[purpose] === folder) return;
  all[purpose] = folder;
  safeSetItem(PICKER_LAST_FOLDER_KEY, JSON.stringify(all));
}
