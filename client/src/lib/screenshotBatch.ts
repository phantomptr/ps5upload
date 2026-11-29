// What "Download N" and "Convert N to PNG" on the Screenshots screen do with each selected file.
//
// Kept apart from the screen so the per-file decisions are testable without React or a Tauri
// runtime. Until 13.0.7 the batch only ever downloaded: someone who picked a PNG kind in
// "Convert as" and pressed "Download N" got the raw .jxr files, which most apps cannot open
// (#1008). Converting existed per row only.

import { basename } from "./uploadDest";
import { isJxrScreenshot, joinDir, pngNameForJxr } from "./screenshotConvert";

/** Where one screenshot lands in `dest`, and the PNG it is turned into (null: kept as it is). */
export interface BatchStep {
  /** The file's path on the console. */
  path: string;
  /** The downloaded file. */
  local: string;
  /** The PNG to write from `local`; null when the file is downloaded and left as it is. */
  png: string | null;
}

/** One file's plan. Only a JPEG XR capture (.jxr, also the doubled .jxr.jxr) is converted, and
 *  only when converting was asked for: a .jpg or .png capture already opens anywhere, and the
 *  decoder refuses it ("not a JPEG XR file"). Same names as the single Convert button. */
export function batchStep(path: string, dest: string, convert: boolean): BatchStep {
  const name = basename(path);
  return {
    path,
    local: joinDir(dest, name),
    png: convert && isJxrScreenshot(name) ? joinDir(dest, pngNameForJxr(name)) : null,
  };
}

export interface BatchDeps {
  /** Download the console file `path` into the folder; resolves when it is on disk. */
  download: (path: string) => Promise<void>;
  /** Write `png` from the downloaded `local` file and remove `local` (as the single Convert
   *  button does). */
  convert: (local: string, png: string) => Promise<void>;
  /** Told about each failure, for the log. */
  onError?: (path: string, stage: "download" | "convert", error: unknown) => void;
}

export interface BatchResult {
  /** Files that arrived in the folder (converted or not). */
  downloaded: number;
  /** Of those, how many were written as PNG. */
  converted: number;
  /** Console paths whose download or conversion failed, in the order given. A file whose
   *  conversion failed is on disk as downloaded; it is listed here so a retry does it again. */
  failed: string[];
}

/** Download each file, and convert the JPEG XR ones when `convert` is set. One file failing
 *  (a network drop, an unreadable capture) never stops the rest. */
export async function runScreenshotBatch(
  paths: Iterable<string>,
  dest: string,
  convert: boolean,
  deps: BatchDeps,
): Promise<BatchResult> {
  const result: BatchResult = { downloaded: 0, converted: 0, failed: [] };
  for (const path of paths) {
    const step = batchStep(path, dest, convert);
    try {
      await deps.download(step.path);
    } catch (e) {
      result.failed.push(path);
      deps.onError?.(path, "download", e);
      continue;
    }
    result.downloaded++;
    if (!step.png) continue;
    try {
      await deps.convert(step.local, step.png);
      result.converted++;
    } catch (e) {
      result.failed.push(path);
      deps.onError?.(path, "convert", e);
    }
  }
  return result;
}

/** Which sentence tells the result: the key and its numbers (the screen has the words). */
export function batchSummary(
  r: BatchResult,
  convert: boolean,
): { key: "done" | "done_converted" | "partial" | "partial_converted"; ok: number; converted: number; failed: number } {
  const failed = r.failed.length;
  // "converted" is said whenever converting was asked for and any file was a JPEG XR one, also
  // when every conversion failed (0 converted is the news then).
  const say = convert && (r.converted > 0 || failed > 0);
  return {
    key: failed > 0 ? (say ? "partial_converted" : "partial") : say ? "done_converted" : "done",
    ok: r.downloaded,
    converted: r.converted,
    failed,
  };
}
