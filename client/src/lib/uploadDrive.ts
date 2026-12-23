// Where the Upload screen sends things on each PS5: the drive and folder used last time, kept per
// console (drives differ between them, as for lib/mountDest), and the drive that is really used
// now. A drive that is not there falls back, visibly, to where packages go on that console.

import { fetchVolumes, volumeAllocatableBytes, volumeLikelyFitsBytes, type Volume } from "../api/ps5";
import { consoleAddr, hostOf } from "./addr";
import { imageDrive, type ImageDrive } from "./imageUpload";
import { spaceCheck, type Verdict } from "./packageChecks";
import { isInternalVolume, isPackageDrive } from "./pkgStorage";
import { safeGetItem, safeSetItem } from "./safeStorage";

const STORAGE_KEY = "ps5upload.upload.lastDest";

export interface UploadDest {
  volume: string | null;
  subpath: string;
}

function load(): Record<string, UploadDest> {
  if (typeof window === "undefined") return {};
  try {
    const parsed: unknown = JSON.parse(safeGetItem(STORAGE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, UploadDest>) : {};
  } catch {
    return {};
  }
}

/** The destination last chosen for this console, or null. */
export function loadUploadDest(host: string | null | undefined): UploadDest | null {
  const d = load()[hostOf(host ?? "")];
  if (!d || typeof d.subpath !== "string") return null;
  return { volume: typeof d.volume === "string" && d.volume ? d.volume : null, subpath: d.subpath };
}

export function saveUploadDest(host: string | null | undefined, dest: UploadDest): void {
  const key = hostOf(host ?? "");
  if (!key) return;
  safeSetItem(STORAGE_KEY, JSON.stringify({ ...load(), [key]: dest }));
}

const trimSlash = (p: string) => p.replace(/\/+$/, "") || "/";

/** The drive an upload to `host` goes to. A chosen drive that is there and writable (a mounted
 *  image counts: files can be sent into one) is used, and so is one that can't be checked. None
 *  chosen, or not there now: the console's drive for packages, else internal storage. Pure. */
export function uploadDrive(host: string, chosen: string | null, volumes: Volume[] | null): ImageDrive {
  if (chosen) {
    const want = trimSlash(chosen);
    if (
      isInternalVolume(want) ||
      !volumes?.length ||
      volumes.some((v) => trimSlash(v.path) === want && v.writable && !v.is_placeholder)
    )
      return { volume: want, fellBack: false };
  }
  return { volume: imageDrive(host, null, volumes).volume, fellBack: !!chosen };
}

/** `uploadDrive` with the console's drives as they are now. */
export async function uploadDriveNow(host: string, chosen: string | null): Promise<ImageDrive> {
  return uploadDrive(host, chosen, await fetchVolumes(consoleAddr(hostOf(host))).catch(() => null));
}

export interface DriveFit {
  verdict: Exclude<Verdict, "unknown">;
  /** How much too big it is ("bad" only). */
  shortBy: number;
  /** Another drive that has room, when this one may not. */
  better: string | null;
}

/** Whether `size` bytes fit on `volume`; null when that is not known. Pure. */
export function fitOnDrive(size: number | null, volume: string, volumes: readonly Volume[]): DriveFit | null {
  const v = volumes.find((x) => trimSlash(x.path) === trimSlash(volume));
  if (!v || !size) return null;
  const { verdict, shortBy } = spaceCheck(size, volumeAllocatableBytes(v), volumeLikelyFitsBytes(v));
  if (verdict === "unknown") return null;
  const roomy = volumes
    .filter((x) => x !== v && isPackageDrive(x) && volumeLikelyFitsBytes(x) >= size)
    .sort((a, b) => volumeLikelyFitsBytes(b) - volumeLikelyFitsBytes(a))[0];
  return { verdict, shortBy, better: verdict === "ok" ? null : (roomy?.path ?? null) };
}
