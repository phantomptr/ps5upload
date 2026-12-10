// The Upload screen's own destination folders (#986): folders a person saves next to the built-in
// ones ("homebrew", "exfat"…), kept across restarts and shared like the other upload settings.

import { NOOP_RELOAD, registerSettingReload } from "./liveSettings";
import { safeGetItem, safeSetItem } from "./safeStorage";

export const UPLOAD_FOLDERS_KEY = "ps5upload.upload_folders";
/** A row of chips, not a file manager. */
export const UPLOAD_FOLDERS_MAX = 12;

/** "  /ps5upload//pkg_library/ " as "ps5upload/pkg_library"; null when it names no folder. */
export function cleanFolder(raw: string): string | null {
  const parts = raw
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) return null;
  const path = parts.join("/");
  return path.length <= 255 ? path : null;
}

/** The saved folders, in the order they were saved. Anything unreadable is left out. */
export function readUploadFolders(): string[] {
  try {
    const list: unknown = JSON.parse(safeGetItem(UPLOAD_FOLDERS_KEY) ?? "[]");
    if (!Array.isArray(list)) return [];
    const out: string[] = [];
    for (const v of list) {
      const f = typeof v === "string" ? cleanFolder(v) : null;
      if (f && !out.includes(f) && out.length < UPLOAD_FOLDERS_MAX) out.push(f);
    }
    return out;
  } catch {
    return [];
  }
}

function write(list: string[]): string[] {
  safeSetItem(UPLOAD_FOLDERS_KEY, JSON.stringify(list));
  return list;
}

/** Whether `raw` can be saved: a folder, not a built-in one, not saved yet, and room for it. */
export function canSaveFolder(raw: string, saved: readonly string[], builtIn: readonly string[]): boolean {
  const f = cleanFolder(raw);
  return f !== null && !saved.includes(f) && !builtIn.includes(f) && saved.length < UPLOAD_FOLDERS_MAX;
}

export function saveUploadFolder(raw: string): string[] {
  const list = readUploadFolders();
  const f = cleanFolder(raw);
  if (!f || list.includes(f) || list.length >= UPLOAD_FOLDERS_MAX) return list;
  return write([...list, f]);
}

export function removeUploadFolder(folder: string): string[] {
  return write(readUploadFolders().filter((f) => f !== folder));
}

// Read when the screen opens: nothing to reload (lib/liveSettings).
registerSettingReload([UPLOAD_FOLDERS_KEY], NOOP_RELOAD);
