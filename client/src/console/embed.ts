/**
 * This page shown inside PS5Upload's Android app (#1226: its Games and Files as the PS5 has them).
 * Only that app can frame it (frame-ancestors, payload/src/webui_api.c). The app says what to open
 * in the address: `#app&open=files&lang=de`.
 */

/** The Android app's own origin: where the "it loaded" message goes, and nowhere else. */
export const APP_ORIGIN = "http://tauri.localhost";
/** What the page sends the app once it is up; the app waits for it (a refused frame looks loaded). */
export const READY_MESSAGE = "ps5upload-console-page-ready";

export interface Embed {
  open: string | null;
  lang: string | null;
}

/** Null when the page is open by itself (the TV, a browser), whatever its address says. */
export function readEmbed(hash: string, framed: boolean): Embed | null {
  if (!framed) return null;
  const q = new URLSearchParams(hash.replace(/^#/, ""));
  if (!q.has("app")) return null;
  return { open: q.get("open"), lang: q.get("lang") };
}

export const embed: Embed | null =
  typeof window === "undefined" ? null : readEmbed(window.location.hash, window.parent !== window);

export function tellApp(): void {
  if (embed) window.parent.postMessage(READY_MESSAGE, APP_ORIGIN);
}
