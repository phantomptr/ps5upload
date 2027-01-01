import { captureThumbPath } from "../../lib/captureThumb";
import { humanizeCaught } from "../../lib/humanizeError";
/**
 * Deleting captures from the Captures screen.
 *
 * Besides the file itself the console keeps a small preview of it under
 * /user/av_contents/thumbnails (lib/captureThumb.ts). The payload lists a
 * screenshot's preview when the original is gone, so deleting only the listed
 * file would leave the shot in the list. Both go, for clips as well; a missing
 * preview is not a failure.
 */

/** The listed path first, then its preview, if it has one. */
export function captureDeletePaths(path: string): string[] {
  const thumb = path.startsWith("/user/av_contents/") ? captureThumbPath(path) : null;
  return thumb ? [path, thumb] : [path];
}

export interface CaptureDeleteResult {
  /** Listed paths that are gone now. */
  deleted: string[];
  /** Listed paths that could not be deleted, with the reason. */
  failed: { path: string; error: string }[];
}

/**
 * Delete each listed capture (and its thumbnail), one after another. A failure
 * of one never stops the rest; the caller keeps the failed ones selected.
 */
export async function deleteCaptures(
  paths: readonly string[],
  deleter: (path: string) => Promise<void>,
): Promise<CaptureDeleteResult> {
  const out: CaptureDeleteResult = { deleted: [], failed: [] };
  for (const listed of paths) {
    const [main, ...extra] = captureDeletePaths(listed);
    try {
      await deleter(main);
    } catch (e) {
      out.failed.push({ path: listed, error: humanizeCaught(e) });
      continue;
    }
    for (const p of extra) {
      // Best effort: the thumbnail may never have been written.
      await deleter(p).catch(() => undefined);
    }
    out.deleted.push(listed);
  }
  return out;
}
