// The PS5's screenshots and clips on a phone and in a browser, without downloading them first.
// The desktop app converts a downloaded copy with a program of its own (commands/
// screenshot_convert.rs) and shows it over the asset protocol; here the page reads the file from
// the engine (GET /api/ps5/fs/get, read-only; the engine is inside the phone apps), decodes a
// screenshot itself (jxrWorker.ts), and plays a clip straight from that address, which answers
// ranges. Sharing in the phone apps hands a copy in the app's cache to the system's share sheet
// (src-tauri commands/share_sheet.rs), which removes it afterwards.

import { consoleFileGetUrl } from "../api/consoleFiles";
import { isJxr } from "./jxrPicture";
import { isAndroid, isMobile } from "./platform";
import { canShareToPhotos } from "./rpCapture";
import { isJxrScreenshot } from "./screenshotConvert";
import { isTauriEnv } from "./tauriEnv";
import { basename } from "./uploadDest";

/** The page reads captures from the engine itself: everywhere but in the desktop app. */
export function viewsThroughEngine(): boolean {
  return isMobile() || !isTauriEnv();
}

/** The Android app can hand a picture or clip to the system's share sheet. The iPhone app's part is
 *  written (commands/share_sheet.rs) but was never run on one: no button there until it was. */
export function canShareCaptures(): boolean {
  return isAndroid() && isTauriEnv();
}

/** The address a screenshot or clip is shown from: its media type is right, unlike a download's. */
export function captureUrl(host: string, path: string): string {
  return `${consoleFileGetUrl(host, path)}&inline=1`;
}

/** What a screenshot is called as an ordinary picture: `X.jxr` is `X.jpg`, others keep theirs. */
export function pictureName(name: string): string {
  return isJxrScreenshot(name) ? `${name.replace(/(\.(jxr|jpe?g))+$/i, "")}.jpg` : name;
}

/** A decoder that has not answered by then is stuck on a damaged file, as on the desktop. */
const DECODE_DEADLINE_MS = 60_000;

/** A failure lib/shellError words, as the desktop converter reports its own. */
function coded(code: string): Error {
  return new Error(JSON.stringify({ code }));
}

interface Rgba {
  width: number;
  height: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
}

/** Decodes a .jxr in a worker of its own, ended with it: its memory (over 100 MB) goes too. */
export function decodeJxr(
  bytes: ArrayBuffer,
  signal?: AbortSignal,
  deadline = DECODE_DEADLINE_MS,
): Promise<Rgba> {
  return new Promise((resolve, reject) => {
    if (typeof Worker === "undefined" || typeof WebAssembly !== "object") {
      return reject(coded("screenshot_unsupported"));
    }
    const worker = new Worker(new URL("./jxrWorker.ts", import.meta.url), { type: "module" });
    const end = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      worker.terminate();
      settle();
    };
    const aborted = () => end(() => reject(new DOMException("closed", "AbortError")));
    const timer = setTimeout(() => end(() => reject(coded("screenshot_decoder_timeout"))), deadline);
    signal?.addEventListener("abort", aborted);
    worker.onmessage = (e: MessageEvent<Rgba & { error?: string }>) => {
      if (e.data.error) console.warn("[screenshots] decode failed:", e.data.error);
      end(() => (e.data.error ? reject(coded("screenshot_decoder_crashed")) : resolve(e.data)));
    };
    worker.onerror = (e) => {
      console.warn("[screenshots] the decoder did not start:", e.message);
      end(() => reject(coded("screenshot_unsupported")));
    };
    if (signal?.aborted) return aborted();
    worker.postMessage(bytes, [bytes]);
  });
}

export async function toJpeg({ width, height, rgba }: Rgba): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw coded("screenshot_unsupported");
  ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.95));
  // A phone keeps a dropped canvas's pixels for a while; an empty one costs nothing.
  canvas.width = canvas.height = 0;
  if (!blob) throw coded("screenshot_decoder_crashed");
  return blob;
}

/** One screenshot read from the PS5 as a picture any app can show, in memory. */
export async function loadScreenshot(host: string, path: string, signal?: AbortSignal): Promise<File> {
  const res = await fetch(captureUrl(host, path), { signal });
  if (!res.ok) {
    const why = (await res.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof why?.error === "string" ? why.error : `HTTP ${res.status}`);
  }
  const name = basename(path);
  if (!isJxrScreenshot(name)) {
    const blob = await res.blob();
    return new File([blob], name, { type: blob.type });
  }
  const bytes = await res.arrayBuffer();
  if (!isJxr(new Uint8Array(bytes))) throw coded("screenshot_decoder_crashed");
  const blob = await toJpeg(await decodeJxr(bytes, signal));
  if (signal?.aborted) throw new DOMException("closed", "AbortError");
  return new File([blob], pictureName(name), { type: "image/jpeg" });
}

/** Where on the page a share was asked for: an iPad's share sheet points there. */
export type SheetSpot = { x: number; y: number };

export function sheetSpot(el: Element): SheetSpot {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

/** Resolves once the app is in front: Android opens no share sheet for an app behind another. */
function inFront(): Promise<void> {
  if (document.visibilityState === "visible") return Promise.resolve();
  return new Promise((resolve) => {
    const look = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", look);
      resolve();
    };
    document.addEventListener("visibilitychange", look);
  });
}

async function openSheet(path: string, at: SheetSpot): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await inFront();
  await invoke("share_sheet_open", { path, ...at });
}

/** Whether a loaded screenshot can be shared from here: the phone apps, and a phone's browser that
 *  shares files (over https only; browsers have no share sheet for a plain http page). */
export function canSharePicture(file: File | null): file is File {
  return !!file && (canShareCaptures() || canShareToPhotos(file));
}

/** Hands a loaded screenshot to the share sheet. In a browser, only from the tap itself. */
export async function sharePicture(file: File, at: SheetSpot): Promise<void> {
  if (!isTauriEnv()) {
    return navigator.share({ files: [file] }).catch((e: unknown) => {
      // The sheet was closed without sharing.
      if ((e as Error | null)?.name !== "AbortError") throw e;
    });
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const path = await invoke<string>("share_sheet_put", new Uint8Array(await file.arrayBuffer()), {
    headers: { "x-name": encodeURIComponent(file.name) },
  });
  await openSheet(path, at);
}

/** Hands a clip to the share sheet. `download` puts it in the folder it is given and answers
 *  where it is, or null when it was stopped. */
export async function shareClip(at: SheetSpot, download: (dir: string) => Promise<string | null>): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  const dir = await invoke<string>("share_sheet_dir");
  let path: string | null = null;
  try {
    path = await download(dir);
    if (path) await openSheet(path, at);
  } catch (e) {
    path = null;
    throw e;
  } finally {
    if (!path) void invoke("share_sheet_discard", { dir }).catch(() => {});
  }
}
