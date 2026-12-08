// Names the user gives the console's drives (#1161): "Games SSD", "Backup HDD", "M.2 SSD".
//
// The engine keeps them, filed under each drive's own id, and puts `drive_name` on the volume
// list only for a drive it can tell apart from the others. So /mnt/usb0 and /mnt/usb1 swapping
// when the drives are plugged in in another order swaps their names with them, and a drive that
// can't be identified shows its path alone, never another drive's name.

import type { Volume } from "../api/ps5";
import { engineFetch } from "./engineFetch";
import { getEngineUrl } from "../state/engine";

/** Longest name the engine keeps (characters); the input stops there too. */
export const DRIVE_NAME_MAX = 40;

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** The volume that holds `path`: the longest mount path that is `path` or a folder above it. */
export function volumeHolding(path: string, volumes: readonly Volume[] | null | undefined): Volume | null {
  if (!path || !volumes) return null;
  const p = trimSlash(path);
  let best: Volume | null = null;
  for (const v of volumes) {
    const m = trimSlash(v.path);
    if (!m || m === "/") continue;
    if ((p === m || p.startsWith(`${m}/`)) && (!best || m.length > trimSlash(best.path).length)) best = v;
  }
  return best;
}

/** The name of the drive holding `path`, or null (no name, or no drive known). */
export function driveNameFor(path: string, volumes: readonly Volume[] | null | undefined): string | null {
  const name = volumeHolding(path, volumes)?.drive_name?.trim();
  return name ? name : null;
}

/** "Backup HDD (/mnt/usb0)" for a named drive's mount path, else the mount path itself. */
export function driveLabel(volume: Pick<Volume, "path" | "drive_name">): string {
  const name = volume.drive_name?.trim();
  return name ? `${name} (${volume.path})` : volume.path;
}

/** "Backup HDD (/mnt/usb0)" for the named drive holding `path`, or null when it has no name. */
export function namedDriveOf(path: string, volumes: readonly Volume[] | null | undefined): string | null {
  const v = volumeHolding(path, volumes);
  return v?.drive_name?.trim() ? driveLabel(v) : null;
}

/** Whether a drive can be named: the helper sent an id for it. */
export function canNameDrive(volume: Volume): boolean {
  return !!volume.drive_id?.trim();
}

/** Names the drive (an empty name forgets it). Resolves with the name as the engine kept it. */
export async function setDriveName(addr: string, driveId: string, name: string): Promise<string> {
  const res = await engineFetch(`${getEngineUrl()}/api/ps5/drive-name`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ addr, drive_id: driveId, name }),
  });
  const text = await res.text();
  let parsed: { name?: string; error?: string } | null;
  try {
    parsed = text ? (JSON.parse(text) as { name?: string; error?: string }) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) throw new Error(parsed?.error ?? `HTTP ${res.status}`);
  return parsed?.name ?? "";
}
