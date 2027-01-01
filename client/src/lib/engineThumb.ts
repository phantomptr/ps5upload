// The small preview pictures in the lists of screenshots and clips, on phones and in a browser. The
// engine hands out the PS5's own small picture and keeps it (GET /api/ps5/captures/thumb); the page
// only decodes it. The desktop app has its own way (screens/Captures/CaptureThumb.tsx).

import { captureThumbUrl } from "../api/consoleFiles";
import { decodeJxr, toJpeg } from "./captureView";
import { isJxr } from "./jxrPicture";
import { isMobile } from "./platform";

/** A preview takes a fraction of a second; a damaged one must not hold up the others. */
const DECODE_DEADLINE_MS = 10_000;

/** "none": there is no picture to show. "later": the PS5 is busy or does not answer. */
export type EngineThumb = Blob | "none" | "later";

const stopped = () => new DOMException("closed", "AbortError");

let active = 0;
const waiting: (() => void)[] = [];

/** Runs `work` when it is its turn: one at a time on a phone, two in a computer's browser. One
 *  aborted while it waits leaves the line at once. */
async function inTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw stopped();
  if (active < (isMobile() ? 1 : 2)) {
    active += 1;
  } else {
    // Whoever is done hands its place over, so `active` stays as it is.
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        signal.removeEventListener("abort", leave);
        resolve();
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(go), 1);
        reject(stopped());
      };
      signal.addEventListener("abort", leave, { once: true });
      waiting.push(go);
    });
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }
}

/** The preview of one screenshot or clip. Rejects only when `signal` ends it. */
export function loadEngineThumb(
  host: string,
  item: { path: string; size: number; mtime: number },
  signal: AbortSignal,
): Promise<EngineThumb> {
  return inTurn(signal, async () => {
    const got = await read(captureThumbUrl(host, item), signal).catch(() => "none" as const);
    if (signal.aborted) throw stopped();
    return got;
  });
}

async function read(url: string, signal: AbortSignal): Promise<EngineThumb> {
  const res = await fetch(url, { signal }).catch(() => null);
  if (!res || res.status >= 500) return "later";
  if (res.status !== 200) return "none";
  const blob = await res.blob();
  const bytes = await blob.arrayBuffer();
  if (!isJxr(new Uint8Array(bytes))) return blob;
  return toJpeg(await decodeJxr(bytes, signal, DECODE_DEADLINE_MS));
}
