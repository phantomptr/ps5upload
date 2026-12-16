// Client-side checks for renaming a copy, matching the engine's rules.

import { CollectionApiError, type CopyNameInfo } from "../../api/collection";
import type { Translator } from "../../state/lang";
import { reasonText } from "../Collection/trashCopies";
import { humanizeCaught } from "../../lib/humanizeError";

/** Characters some file systems reject. */
const RESERVED = /[<>:"/\\|?*]/;

const hasControl = (s: string) => [...s].some((c) => c.charCodeAt(0) < 32);

/** Windows device names, with or without an extension. */
const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Max file name length in UTF-8 bytes (the engine's RENAME_MAX_BYTES). */
const MAX_BYTES = 255;

export type NameProblem = "empty" | "hidden" | "long" | "reserved" | "chars" | "bytes" | null;

/**
 * Checks a new name the way the engine does.
 *
 * @param typed The name as typed; it is trimmed.
 * @param maxChars Max characters, from the engine.
 * @param files The resulting file names, checked against MAX_BYTES.
 * @return The problem, or null if the name is valid.
 */
export function nameProblem(typed: string, maxChars: number, files: string[] = []): NameProblem {
  const stem = typed.trim();
  if (!stem) return "empty";
  if (stem.startsWith(".")) return "hidden";
  if ([...stem].length > maxChars) return "long";
  if (DEVICE.test(stem.split(".")[0].trimEnd())) return "reserved";
  // Odd or doubled whitespace, or a trailing space or dot.
  if (RESERVED.test(stem) || hasControl(stem) || /[^\S ]|\s{2}|[\s.]$/.test(stem)) return "chars";
  const bytes = new TextEncoder();
  if (files.some((f) => bytes.encode(f).length > MAX_BYTES)) return "bytes";
  return null;
}

export function nameProblemText(tr: Translator, p: NameProblem, maxChars: number): string | null {
  switch (p) {
    case "empty":
      return tr("collection.rename_empty", undefined, "Type a name.");
    case "hidden":
      return tr(
        "collection.rename_hidden",
        undefined,
        "A name that starts with a dot is hidden, and the Collection would not see it.",
      );
    case "long":
      return tr("collection.rename_long", { n: maxChars }, "At most {n} characters.");
    case "reserved":
      return tr(
        "collection.rename_reserved",
        undefined,
        "Windows keeps this name for a device (CON, NUL, COM1…). Choose another one.",
      );
    case "bytes":
      return tr(
        "collection.rename_bytes",
        undefined,
        "Too long for a file name: letters outside English take more room. Shorten it.",
      );
    case "chars":
      return tr(
        "collection.rename_chars",
        undefined,
        "A name can't hold < > : \" / \\ | ? *, two spaces in a row, or end in a space or a dot.",
      );
    default:
      return null;
  }
}

/** Returns the copy's file names under `stem`, keeping split part numbering. */
export function renamedFiles(info: Pick<CopyNameInfo, "files" | "stem">, stem: string): string[] {
  const s = stem.trim();
  return info.files.map((f) => (f.startsWith(info.stem) ? s + f.slice(info.stem.length) : f));
}

/** Returns a user-facing message for a failed rename. */
export function renameErrorText(
  tr: Translator,
  e: unknown,
  o: { name: string; server?: string | null; remote: boolean },
): string {
  if (!(e instanceof CollectionApiError) || !e.code) return humanizeCaught(e);
  switch (e.code) {
    case "exists":
      return tr(
        "collection.rename_exists",
        undefined,
        "Something in that folder already has this name. Choose another one.",
      );
    case "joins_set":
      return tr(
        "collection.rename_joins_set",
        undefined,
        "With this name it would be read together with other files in the folder, as parts of one split package. Choose another name.",
      );
    case "bad_name":
      return humanizeCaught(e);
    case "unsupported":
      return tr(
        "collection.rename_unsupported",
        undefined,
        "This is an archive in several volumes. Rename its files where they are stored.",
      );
    case "busy":
      return tr(
        "collection.rename_busy",
        undefined,
        "The organizer is working on something else. Try again in a moment.",
      );
    default:
      return reasonText(tr, e.code, {
        name: e.copy || o.name,
        server: o.server,
        remote: o.remote,
        raw: e.message,
      });
  }
}
