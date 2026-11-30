/** The file types a link may end in, the same list as the engine's link finder: keep in sync
 *  with engine/crates/ps5upload-engine/src/link_extract.rs `FILE_TYPES`. */
export const FILE_TYPES: ReadonlySet<string> = new Set([
  "pkg", "ffpkg", "exfat", "ffpfs", "elf", "bin", "iso", "img", "zip", "7z", "rar", "tar", "gz",
  "tgz", "xz", "bz2", "zst", "lz4", "exe", "msi", "dmg", "apk", "ipa", "deb", "rpm", "appimage",
  "jar", "txt", "pdf", "epub", "mp4", "mkv", "mp3",
]);

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Whether a path segment is a file name the engine's link finder offers: it ends in one of
 *  `FILE_TYPES`, or is a split archive's numbered part (`.001`, `.r00`). The same rule as
 *  link_extract.rs `file_name_of`. */
export function isFileName(segment: string): boolean {
  const dot = segment.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = segment.slice(dot + 1).toLowerCase();
  return FILE_TYPES.has(ext) || /^(\d{3}|r\d{2})$/.test(ext);
}

/** The file name a link suggests: its last path segment, or the one before a final `download`
 *  (`/files/7z2301-x64.exe/download` suggests `7z2301-x64.exe`), when that is a file name;
 *  else its last segment as it is. */
export function suggestedFileName(url: URL | null): string {
  const segments = (url?.pathname ?? "").split("/").map(decodeSegment);
  const last = segments[segments.length - 1] ?? "";
  const named = last === "download" && segments.length > 1 ? segments[segments.length - 2] : last;
  return isFileName(named) ? named : last;
}
