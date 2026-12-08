/**
 * Name on the PS5 for a package on the console (#1140): the helper reads the names a fake PS5
 * package holds (/api/pkg/name) and changes them in the package file itself (/api/pkg/rename,
 * payload/src/pkg_name.c), the way the app's Upload & Install › Name on the PS5 does on a computer.
 * The install dialogs (Files' package preview, the Library's Install confirm) change the name just
 * before the install starts.
 */
import type { PkgNames } from "../../api/pkgName";
import { ApiError, call } from "../api";
import { t } from "../strings";

/** /api/pkg/name: the engine's answer, and whether the file can be written where it is. */
export interface ConsolePkgNames extends PkgNames {
  writable?: boolean;
  /** A package on a network share (#1140): the name is changed in what the console reads as it
   *  installs, not in the file there (Install carries it: shareRename). */
  on_share?: boolean;
}

export interface PkgRenameReply {
  previous: string;
  name: string;
  changed: number;
  written_bytes: number;
  warning?: string;
}

export async function readPkgNames(path: string): Promise<ConsolePkgNames> {
  const r = await call<ConsolePkgNames>("/api/pkg/name", { path });
  if (!r || typeof r.name !== "string" || !Array.isArray(r.entries)) throw new ApiError(500, "bad_reply");
  return r;
}

export async function renamePkg(path: string, name: string, allLanguages: boolean): Promise<PkgRenameReply> {
  const r = await call<PkgRenameReply>("/api/pkg/rename", allLanguages ? { path, name, all_languages: true } : { path, name });
  if (!r || typeof r.changed !== "number") throw new ApiError(500, "bad_reply");
  return r;
}

/** A package on a network share: not a file the console can change in place. */
export function onShare(path: string): boolean {
  return /^smb:\/\//i.test(path);
}

const utf8 = new TextEncoder();
export const utf8Bytes = (s: string): number => utf8.encode(s).length;

/** The room for `value` (bytes, as the helper counts them), or null when it can't be changed. */
export function nameRoom(names: ConsolePkgNames | null, value: string, all: boolean): { limit: number; left: number } | null {
  if (!names || names.refusal) return null;
  const every = all && names.other_names > 0;
  const room = names.room ? (every ? names.room.all_languages : names.room.default_name) : names.max_bytes;
  const limit = Math.min(names.max_bytes, room);
  return { limit, left: limit - utf8Bytes(value.trim()) };
}

/** What Install would change first, or null (no change, or nothing to change). */
export function pendingName(names: ConsolePkgNames | null, value: string, all: boolean): { name: string; all: boolean } | null {
  if (!names || names.refusal || names.writable === false) return null;
  const name = value.trim();
  const every = all && names.other_names > 0;
  if (!name || (name === names.name && !every)) return null;
  return { name, all: every };
}

/** A package on a share (#1140): the name its install carries (the file there is not changed), or
 *  null (no change, or not on a share). */
export function shareRenameOf(names: ConsolePkgNames | null, value: string, all: boolean): { name: string; all: boolean } | null {
  return names?.on_share ? pendingName(names, value, all) : null;
}

/** Why Install can't go on with the name in the field, or null (pure: the field and tests ask). */
export function nameBlocker(names: ConsolePkgNames | null, value: string, all: boolean): string | null {
  if (!names || names.refusal || names.writable === false) return null;
  if (!value.trim()) return t("cw_pkg_name_empty");
  const room = nameRoom(names, value, all);
  if (room && room.left < 0) return t("cw_pkg_name_too_long", { limit: room.limit, count: -room.left });
  return null;
}

const EXT = /\.(pkg|fpkg|ffpkg|ffpfs|ffpfsc|exfat|img|iso|zip|rar|7z)$/i;
const TITLE_ID = /\b[A-Z]{4}\d{5}\b/gi;
const CONTENT_ID = /\b[A-Z]{2}\d{4}-[A-Z]{4}\d{5}_\d{2}-[A-Z0-9]{16}\b/gi;
// v1.00, v01.000, V1.02.003, 01.000.000, A0101-V0100
const VERSION = /\b(?:v\.?\s?\d+(?:\.\d+){0,2}|\d{2}\.\d{3}(?:\.\d{3})?|A\d{4}(?:-V\d{4})?)\b/gi;
// Tags that are never part of a game's name, dropped wherever they stand.
const REGION = /\b(?:USA|EUR|JPN|ASIA|NTSC|PAL|FPKG)\b/gi;
// Inside brackets only ("Among Us" keeps its "Us"): any region, language or release tag.
const TAG_WORD =
  /(?:USA|US|EUR|EU|UK|JPN|JP|JAP|ASIA|AS|KOR|KR|CHN|CN|HK|TW|RUS|AUS|NTSC|PAL|MULTI\d*|ENG|EN|FAKE|FPKG|PS5|PS4|BACKPORT(?:ED)?|PATCH(?:ED)?|UPDATE|DLC|REPACK|DUPLEX)/;
const TAG_INSIDE = new RegExp(
  `^(?:${[
    String.raw`[A-Z]{4}\d{5}`,
    String.raw`[A-Z]{2}\d{4}-[A-Z]{4}\d{5}_\d{2}-[A-Z0-9]{16}`,
    String.raw`v\.?\s?\d+(?:\.\d+){0,2}`,
    String.raw`\d{2}\.\d{3}(?:\.\d{3})?`,
    String.raw`A\d{4}(?:-V\d{4})?`,
    TAG_WORD.source,
    String.raw`[\s,._+-]`,
  ].join("|")})+$`,
  "i",
);

/**
 * A name made from a file or folder name: the extension, the title id, a content id, version tags
 * (v01.000), region and release tags dropped, separators made spaces. "" when nothing is left.
 * "Astro_Bot_[PPSA01234]_v01.000_(USA).pkg" -> "Astro Bot".
 */
export function suggestName(raw: string): string {
  let s = raw.replace(/[\\/]+$/, "");
  s = s.slice(s.lastIndexOf("/") + 1);
  s = s.replace(EXT, "");
  // a bracketed group that holds only tags goes whole: [PPSA01234], (USA), {v1.00}
  s = s.replace(/[[({]([^\])}]*)[\])}]/g, (all, inner: string) => (TAG_INSIDE.test(inner.trim()) ? " " : all));
  s = s.replace(CONTENT_ID, " ");
  s = s.replace(TITLE_ID, " ");
  // separators: underscores always; dots when the name has no spaces (Astro.Bot)
  s = s.replace(/_+/g, " ");
  if (!/\s/.test(s.trim())) s = s.replace(/\.+/g, " ");
  s = s.replace(VERSION, " ").replace(REGION, " ");
  s = s.replace(/[[({]\s*[\])}]/g, " ");
  s = s.replace(/\s+/g, " ").replace(/^[\s\-–—.,+]+|[\s\-–—.,+]+$/g, "");
  return s.trim();
}

/** The folder a path is in, by its name ("" at a drive's top or the root). */
export function folderOf(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return "";
  const dir = parts[parts.length - 2];
  // a drive's own folder names nothing about the game
  if (/^(data|mnt|usb\d+|ext\d+|homebrew|pkg|pkgs|packages|games|ps5|user)$/i.test(dir)) return "";
  return dir;
}

/** Why /api/pkg/name or /api/pkg/rename refused, as a sentence. */
export function pkgNameErrorText(err: unknown, fallback: (e: unknown) => string | null): string | null {
  if (err instanceof ApiError) {
    const detail = typeof (err.body as { detail?: unknown } | null)?.detail === "string" ? (err.body as { detail: string }).detail : "";
    if (err.code === "pkg_name_share") return t("cw_pkg_name_share");
    if (err.code === "pkg_name_read_only") return t("cw_pkg_name_read_only");
    if (err.code === "pkg_name_busy") return t("cw_pkg_name_busy");
    if ((err.code === "pkg_name_refused" || err.code === "pkg_name_failed" || err.code === "pkg_name_journal" || err.code === "pkg_name_unreadable") && detail)
      return t("cw_pkg_name_failed", { reason: detail });
  }
  const why = fallback(err);
  return why ? t("cw_pkg_name_failed", { reason: why }) : null;
}
