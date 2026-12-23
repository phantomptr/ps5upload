// The code of a screen is loaded when it is first opened, which on a slow computer or phone is a
// wait after the click. It is fetched a moment earlier instead: when the pointer or the keyboard
// reaches a link to it, and, once the app has settled, for the screens most people open.
// Loaded that way, a screen is on show at once, without the "loading" step (lib/lazyWithReload).

/** Route -> the screen there, as App.tsx has it. */
type Screens = Record<string, { preload: () => Promise<void> }>;
let screens: Screens = {};
/** Opened by most people in most visits. */
const USUAL = ["/games", "/send", "/files", "/play"];

/** The screen a link goes to, or null for one this file doesn't know (or another site's). */
export function screenOf(href: string, origin: string, known: Record<string, unknown> = screens): string | null {
  try {
    const u = new URL(href, origin);
    if (u.origin !== origin) return null;
    const first = `/${u.pathname.split("/")[1] ?? ""}`;
    return Object.prototype.hasOwnProperty.call(known, first) ? first : null;
  } catch {
    return null;
  }
}

const asked = new Set<string>();
function warm(screen: string): Promise<unknown> {
  if (asked.has(screen) || !screens[screen]) return Promise.resolve();
  asked.add(screen);
  // A failed load is told when the screen is opened (lib/lazyWithReload); here it is only early.
  return screens[screen].preload().catch(() => asked.delete(screen));
}

/** Starts it; once, for the app's window. */
export function startWarmingScreens(all: Screens): void {
  screens = all;
  if (typeof document === "undefined") return;
  const reach = (e: Event) => {
    const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
    const screen = link && screenOf((link as HTMLAnchorElement).href, window.location.origin);
    if (screen) void warm(screen);
  };
  for (const type of ["pointerover", "focusin", "touchstart"]) {
    document.addEventListener(type, reach, { passive: true });
  }
  // Someone who asked their browser to save data pays for what they open only.
  const saves = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
  if (saves) return;
  const idle: (f: () => void) => void =
    "requestIdleCallback" in window ? (f) => window.requestIdleCallback(f, { timeout: 5000 }) : (f) => setTimeout(f, 300);
  // One after another, in quiet moments: never in the way of the page on show.
  const next = (left: string[]) => {
    const [screen, ...rest] = left;
    if (screen) idle(() => void warm(screen).then(() => next(rest)));
  };
  setTimeout(() => next(USUAL), 2500);
}
