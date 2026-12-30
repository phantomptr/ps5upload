// The openable copy of a backup (engine: save_openable.rs): what to say about one that could not
// be made. The backup itself is fine then.
import type { OpenableCopy } from "../../api/saveBackup";
import type { Translator } from "../../state/lang";

/** "Backed up, but …" with the reason, or null: it was made, or none was wanted. */
export function openableMissing(copy: OpenableCopy | null | undefined, tr: Translator): string | null {
  if (!copy || copy.made) return null;
  const said = tr("saves_openable_missing", undefined, "Backed up, but without a copy that other PS5s can open");
  return copy.why ? `${said}: ${copy.why}` : said;
}

/** Where the copy of the USB backup `zip` that other PS5s can open is, when it has one. */
export function openableCopyOf(zip: string): string {
  return zip.replace(/\.zip$/, "_decrypted.zip");
}
