// Free space on the drive the PS5 installs a game to.
//
// The PS5 installs a package to the drive its own Settings › Storage › Installation location
// names, not to the roomiest one. A 13.60 user with 509 GB free on internal storage could not
// install a large game because that setting pointed at an M.2 drive without room, and the PS5
// answered 0x80B21104, which we explained as "this package is not accepted". The helper cannot
// read that setting (no known registry entry or file for it), so every drive a game can install
// to is checked, and a short one is named with the setting to look at.
//
// This only ever warns: the size is an estimate (see `installNeedBytes`), and a gate that refuses
// must encode only what is certainly impossible.

import type { Volume } from "../api/ps5";
import { formatBytes } from "./format";
import { trStatic } from "./trStatic";

export type InstallDriveKind = "internal" | "m2" | "usb";

export interface InstallDrive {
  path: string;
  kind: InstallDriveKind;
  /** Bytes a new write may take there (the volume's allocatable bytes). */
  freeBytes: number;
}

const GIB = 1024 ** 3;

/** `volumeAllocatableBytes` of api/ps5, kept here so this module imports only types from it. */
function allocatable(v: Volume): number {
  return Math.max(0, v.allocatable_bytes ?? v.free_bytes);
}

/** The drives a game package can install to, as the helper reports them: internal storage
 *  (`/user`, or `/data` on consoles that list that instead; one partition either way), the M.2
 *  drive (`/mnt/ext1`) and USB extended storage (`/mnt/ext0`). A plain USB drive (`/mnt/usb*`)
 *  is never an install target. */
export function installDrives(volumes: readonly Volume[]): InstallDrive[] {
  const real = volumes.filter((v) => !v.is_placeholder && v.total_bytes > 0);
  const internal = real.find((v) => v.path === "/user") ?? real.find((v) => v.path === "/data");
  const out: InstallDrive[] = [];
  if (internal) {
    out.push({ path: internal.path, kind: "internal", freeBytes: allocatable(internal) });
  }
  for (const v of real) {
    const m = /^\/mnt\/ext(\d+)$/.exec(v.path);
    if (!m || v.fs_type === "nullfs") continue;
    out.push({ path: v.path, kind: m[1] === "0" ? "usb" : "m2", freeBytes: allocatable(v) });
  }
  return out;
}

/** About how much free space installing a `pkgBytes` package takes on the target drive: 1.2x
 *  the package plus 1 GiB. The installed copy is about the package's size (measured: equal, or a
 *  little smaller). On internal storage the PS5 also holds back about a fifth more as data is
 *  written (measured 1.16x-1.20x on two consoles), and players report a 216 GB package needing
 *  260 GB+ free on its drive, which is the same 1.2x. The 1 GiB covers the console's own working
 *  room. An estimate for a warning, never for refusing. */
export function installNeedBytes(pkgBytes: number): number {
  return Math.ceil(pkgBytes * 1.2) + GIB;
}

/** The drives with less free space than installing the package needs. `extraInternalBytes` is
 *  written to internal storage first (a copy staged there), so it counts against internal only. */
export function shortInstallDrives(
  drives: readonly InstallDrive[],
  pkgBytes: number,
  extraInternalBytes = 0,
): InstallDrive[] {
  if (!(pkgBytes > 0)) return [];
  const need = installNeedBytes(pkgBytes);
  return drives.filter(
    (d) => d.freeBytes < need + (d.kind === "internal" ? Math.max(0, extraInternalBytes) : 0),
  );
}

/** Whether a short drive is worth stopping to ask about. Which drive the PS5 installs to is not
 *  known, so with room on any of them it may well fit: that is said, not asked, or a nearly full
 *  M.2 drive stopped every install meant for internal storage (#1213). Asked when no drive has
 *  room, or internal storage can't even hold the copy written there first. */
export function spaceNeedsAsking(
  drives: readonly InstallDrive[],
  pkgBytes: number,
  extraInternalBytes = 0,
): boolean {
  const short = shortInstallDrives(drives, pkgBytes, extraInternalBytes);
  if (short.length === 0) return false;
  if (short.length === drives.length) return true;
  return extraInternalBytes > 0 && short.some((d) => d.kind === "internal" && d.freeBytes < extraInternalBytes);
}

/** The drive's name as the PS5's Storage screen says it. */
export function installDriveName(kind: InstallDriveKind): string {
  if (kind === "internal") return trStatic("pkg.space_drive_internal", "Internal storage");
  if (kind === "m2") return trStatic("pkg.space_drive_m2", "M.2 drive");
  return trStatic("pkg.space_drive_usb", "USB extended storage");
}

/** "M.2 drive (40.0 GB free), Internal storage (12.0 GB free)" */
export function driveList(short: readonly InstallDrive[]): string {
  return short
    .map((d) =>
      trStatic("pkg.space_drive_free", "{drive} ({free} free)", {
        drive: installDriveName(d.kind),
        free: formatBytes(d.freeBytes),
      }),
    )
    .join(", ");
}

/** The warning before an install when a drive it can land on is short, else null. */
export function installSpaceWarningText(
  label: string,
  drives: readonly InstallDrive[],
  pkgBytes: number,
  extraInternalBytes = 0,
): string | null {
  const short = shortInstallDrives(drives, pkgBytes, extraInternalBytes);
  if (short.length === 0) return null;
  const vars = { label, need: formatBytes(installNeedBytes(pkgBytes)), drives: driveList(short) };
  return short.length === drives.length
    ? trStatic(
        "pkg.space_short_all",
        "{label} needs about {need} free on the drive your PS5 installs games to, and no drive has that much: {drives}. Free space on the drive set in Settings › Storage › Installation location on the PS5, then install. This is an estimate, so it may still fit.",
        vars,
      )
    : trStatic(
        "pkg.space_short_some",
        "{label} needs about {need} free on the drive your PS5 installs games to. Not enough on: {drives}. If Settings › Storage › Installation location on the PS5 is set to that drive, the install will fail: free space there, or set it to a drive with room. This is an estimate, so it may still fit.",
        vars,
      );
}

/** 0x80B224xx hands on a web server's answer (0x80B22404 is a 404), so this is most likely our own
 *  "410 Gone": the engine gives it once an install was stopped. It was read as the PS5's "not
 *  enough storage space" since #1050, whose M.2 drive really was full. Not proven: 410 is in no
 *  table of Sony's codes we found, so a short drive is still named first. */
export const SOURCE_GONE = 0x80b22410;

/** Sony codes a full install drive has been seen to give: 0x80A30002 is the installer's own
 *  NOSPACE; 0x80B21104 came back for a game whose install drive (Settings › Storage ›
 *  Installation location) was short, with room on another drive; `SOURCE_GONE` came
 *  with a full M.2 drive. */
export const SPACE_SUSPECT_CODES: ReadonlySet<number> = new Set([0x80a30002, 0x80b21104, SOURCE_GONE]);

function hexCode(code: number): string {
  return `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

/** The message after an install failed with one of `SPACE_SUSPECT_CODES` while a drive it can
 *  install to is short, else null (the caller keeps its own message). `SOURCE_GONE` is explained
 *  without a short drive too, as what it most likely is. */
export function installSpaceFailureText(
  code: number,
  drives: readonly InstallDrive[],
  pkgBytes: number,
): string | null {
  if (!SPACE_SUSPECT_CODES.has(code >>> 0)) return null;
  const short = shortInstallDrives(drives, pkgBytes);
  if (short.length === 0) {
    if ((code >>> 0) !== SOURCE_GONE) return null;
    return trStatic("pkg.source_gone", "The PS5 ended this install ({code}). Most likely it could no longer get the package from PS5Upload, for example because the install was stopped while it was starting. Install it again, and keep PS5Upload open until it's done. If it keeps happening, check the free space on the drive set in Settings › Storage › Installation location on the PS5.", { code: hexCode(code) });
  }
  return trStatic(
    "pkg.space_failed",
    "The PS5 would not install this package ({code}), most likely for lack of space: it needs about {need} free on the drive the PS5 installs games to. Not enough on: {drives}. Check Settings › Storage › Installation location on the PS5, then free space on that drive or set it to one with room, and install again.",
    {
      code: hexCode(code),
      need: formatBytes(installNeedBytes(pkgBytes)),
      drives: driveList(short),
    },
  );
}

/** The drives with less free space than the `appSizeInGib` a game's `param.json` declares. */
function shortOfAppSize(drives: readonly InstallDrive[], appSizeGib: number | null | undefined): InstallDrive[] {
  if (!(typeof appSizeGib === "number" && appSizeGib > 0)) return [];
  return drives.filter((d) => d.freeBytes < appSizeGib * GIB);
}

/** A note before an install when the game declares a larger size (`appSizeInGib`) than a drive
 *  it can install to has free, else null. Whether the PS5's installer reserves that size is not
 *  proven (#1050), so this only ever informs: the install goes ahead either way. */
export function appSizeHintText(
  label: string,
  drives: readonly InstallDrive[],
  appSizeGib: number | null | undefined,
): string | null {
  const short = shortOfAppSize(drives, appSizeGib);
  if (short.length === 0 || !appSizeGib) return null;
  return trStatic(
    "pkg.space_app_size_hint",
    "{label} asks the PS5 for up to {size}; the PS5 may refuse it with less free space than that on the drive set in Settings › Storage › Installation location. Less than that on: {drives}.",
    { label, size: formatBytes(appSizeGib * GIB), drives: driveList(short) },
  );
}

/** One log line for the space check before an install: what was estimated, what each install
 *  drive has, and whether the person was asked and what they answered. */
export function spaceCheckLogLine(
  label: string,
  pkgBytes: number,
  drives: readonly InstallDrive[] | null,
  appSizeGib: number | null | undefined,
  prompt: "not_shown" | "install_anyway" | "declined",
  hinted: boolean,
): string {
  const ds = drives
    ? drives.map((d) => `${d.kind} ${d.path} usable=${d.freeBytes}`).join("; ") || "none listed"
    : "unreadable";
  const need = pkgBytes > 0 ? installNeedBytes(pkgBytes) : "?";
  return `install space check for ${label}: pkg=${pkgBytes > 0 ? pkgBytes : "?"} estimate=${need} app_size_gib=${appSizeGib ?? "?"} drives: ${ds}; space prompt ${prompt}; app size hint ${hinted ? "shown" : "not shown"}`;
}
