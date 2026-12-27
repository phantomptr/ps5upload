import { toPng } from "html-to-image";
import { invoke } from "./invokeLogged";

import { log } from "../state/logs";

/**
 * Capture the current app view to a PNG and persist it for bug reports.
 *
 * DOM → image (in JS) is deliberate: it's the ONE capture path that works
 * identically across every webview the app runs in — WKWebView (macOS),
 * WebView2 (Windows), WebKitGTK (Linux) and Android WebView — with no native
 * screenshot API (Tauri has none, least of all on Android) and no OS
 * permission prompt. It captures the app's own UI, which is exactly what a bug
 * report wants to show.
 *
 * Saved to `~/.ps5upload/bug-screenshots/` (app-private dir on mobile) with a
 * datetime name; the file's real path then flows into the bug-report zip like
 * any other attachment.
 */

/** Fired on `window` with the SavedShot as `detail` after each capture, so an open Bug report
 *  can add it without a reload. */
export const SCREENSHOT_EVENT = "ps5upload:screenshot";

export interface SavedShot {
  name: string;
  path: string;
  bytes: number;
  /** data:image/png;base64,… for an instant thumbnail. */
  data_url: string;
}

/** `screenshot-YYYYMMDD-HHMMSS-mmm.png` in local time. The millis suffix keeps
 *  two captures in the same second from colliding. */
function fileName(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `screenshot-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}` +
    `-${p(d.getMilliseconds(), 3)}.png`
  );
}

/** A 1x1 see-through PNG: what a picture that cannot be read again is drawn as. */
const BLANK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/**
 * How the app is drawn.
 *
 * pixelRatio 1: capture at CSS-pixel size, not the 2–3× device ratio, which keeps the PNG to a
 * few hundred KB instead of multiple MB on hi-dpi. skipFonts dodges a class of cross-origin
 * font-inlining failures that can otherwise reject the whole capture in WebKit.
 *
 * Every <img> on screen is fetched again to be put into the capture. One that cannot be fetched
 * (cover art from a console that went to rest, a picture the page may not read) used to end the
 * whole capture: its copy got an empty address, its `error` event rejected the capture, and the
 * log said "capture failed: [object Event]" (#1008). Such a picture is now drawn blank
 * (imagePlaceholder), and one that still does not load is left out (onImageErrorHandler) while
 * the rest of the screen is captured.
 *
 * No cacheBust: it adds "?<time>" to every address, which no `blob:` address survives, so every
 * picture held in memory (a thumbnail, a preview) failed that way each time. What it was for
 * (WebKit handing a script the copy it cached for an <img>, which a script may not read) is
 * asked for without touching the address: `cache: "reload"`.
 */
export const CAPTURE_OPTIONS: NonNullable<Parameters<typeof toPng>[1]> = {
  pixelRatio: 1,
  skipFonts: true,
  fetchRequestInit: { cache: "reload" },
  imagePlaceholder: BLANK_PNG,
  onImageErrorHandler: () => undefined,
};

/** The colour behind the app. It belongs to the page, not to the drawn element: without it the
 *  picture was see-through, and a dark design's light text stood on white (#1378). */
function pageColour(): string {
  const seen = (el: Element) => getComputedStyle(el).backgroundColor;
  const clear = (c: string) => !c || c === "transparent" || /,\s*0\)$|\/\s*0\)$/.test(c);
  return [document.body, document.documentElement].map(seen).find((c) => !clear(c)) ?? "#000";
}

/** A picture taller than this is cut: the memory for drawing it grows with its height. */
const MAX_HEIGHT = 12_000;

/** Makes the app as tall as the page that scrolls inside it, so the drawing has all of it and not
 *  only the part on screen (#1378). Returns what puts it back, the scroll position included. */
function unrolled(root: HTMLElement): () => void {
  const page = [...root.querySelectorAll<HTMLElement>(".tab-room")].find((e) => e.clientHeight > 0);
  const more = page ? page.scrollHeight - page.clientHeight : 0;
  if (!page || more <= 0) return () => {};
  const { height, minHeight } = root.style;
  const top = page.scrollTop;
  const tall = `${Math.min(root.clientHeight + more, MAX_HEIGHT)}px`;
  root.style.height = tall;
  root.style.minHeight = tall;
  return () => {
    root.style.height = height;
    root.style.minHeight = minHeight;
    page.scrollTop = top;
  };
}

/** A capture failure in words. What is thrown is an Error, a string, or the DOM `error` Event of
 *  a picture (or of the finished drawing) that did not load, which prints "[object Event]". */
export function captureErrorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  if (typeof e === "string" && e) return e;
  if (e && typeof e === "object") {
    const o = e as { message?: unknown; type?: unknown; target?: unknown };
    if (typeof o.message === "string" && o.message) return o.message;
    if (typeof o.type === "string") {
      const t = (o.target ?? null) as { tagName?: unknown; src?: unknown } | null;
      const src = typeof t?.src === "string" ? t.src : "";
      // A data: address is the whole picture: only its kind goes in the log.
      const shown = src.startsWith("data:") ? `${src.split(/[;,]/, 1)[0]}…` : src.slice(0, 120);
      const where = shown ? ` (${shown})` : "";
      return typeof t?.tagName === "string" && t.tagName.toLowerCase() === "img"
        ? `a picture on the screen could not be loaded${where}`
        : `the page reported "${o.type}" while it was drawn${where}`;
    }
  }
  return "unknown error";
}

/**
 * Capture the whole app (the #root subtree, falling back to body) and save it: the open page from
 * its top to its end, on the design's own background.
 * Throws on failure (the caller shows feedback); logs either way so the action
 * itself appears in the bug log.
 */
export async function captureAppScreenshot(): Promise<SavedShot> {
  const node =
    (typeof document !== "undefined" &&
      (document.getElementById("root") || document.body)) ||
    null;
  if (!node) throw new Error("no DOM to capture");

  let dataUrl: string;
  const rollUp = unrolled(node as HTMLElement);
  try {
    dataUrl = await toPng(node as HTMLElement, { ...CAPTURE_OPTIONS, backgroundColor: pageColour() });
  } catch (e) {
    const text = captureErrorText(e);
    log.error("screenshot", `capture failed: ${text}`);
    // What the drawing rejects with is often a picture's `error` Event, not an Error.
    throw e instanceof Error ? e : new Error(text);
  } finally {
    rollUp();
  }

  const base64 = dataUrl.split(",", 2)[1] ?? "";
  if (!base64) {
    log.error("screenshot", "capture produced empty image");
    throw new Error("capture produced empty image");
  }
  const name = fileName(new Date());
  try {
    const shot = await invoke<SavedShot>("screenshot_save", {
      name,
      base64Png: base64,
    });
    log.info(
      "screenshot",
      `captured ${name} (${Math.round(shot.bytes / 1024)} KB)`,
    );
    window.dispatchEvent(new CustomEvent<SavedShot>(SCREENSHOT_EVENT, { detail: shot }));
    return shot;
  } catch (e) {
    log.error("screenshot", `saving capture failed: ${captureErrorText(e)}`);
    throw e;
  }
}
