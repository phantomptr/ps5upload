import { safeGetItem, safeSetItem } from "./safeStorage";

/** The screen the user was last on, so the app reopens there.
 *
 *  Restored by the landing redirect ("/"), not by a separate effect: when the
 *  landing moved from What's New to Home, the landing's own redirect started
 *  winning the race against the old restore effect, and "reopen where you
 *  left off" silently stopped working — while the leftover "/whats-new"
 *  trigger hijacked anyone opening What's New by its address. */
const LAST_ROUTE_KEY = "ps5upload.last_route";

/** Never saved, so never reopened: the landing itself, the setup wizard
 *  (re-entered through Settings), release notes (a place you visit, not
 *  work in), and TV mode's home (TV mode opens on it by itself; the full app
 *  reopens where it was left). */
const NOT_SAVED = new Set(["/", "/first-run", "/whats-new", "/tv"]);

export function isSavableRoute(pathname: string): boolean {
  return pathname.startsWith("/") && !pathname.startsWith("//") && !NOT_SAVED.has(pathname);
}

/** The saved route (path plus query, e.g. `/games?tab=files`), or null. */
export function readLastRoute(): string | null {
  const stored = safeGetItem(LAST_ROUTE_KEY);
  if (!stored) return null;
  const pathname = stored.split(/[?#]/)[0];
  return isSavableRoute(pathname) ? stored : null;
}

export function saveLastRoute(pathname: string, search: string): void {
  if (!isSavableRoute(pathname)) return;
  safeSetItem(LAST_ROUTE_KEY, `${pathname}${search}`);
}

/** Where the app opens. A fresh install (no console yet) goes to Connection, where a PS5 is
 *  added (or "I only want to join friends" goes to Play's Rooms). A returning user goes back to
 *  the screen they were last on, or Home; but never back to Connection by itself. Connection is
 *  where someone goes when a console looked down, so reopening there on the next start (while
 *  the first check still runs) read as "the app sent me to Connection" with the helper running fine. */
export function landingRoute(hasConsole: boolean, saved: string | null = readLastRoute()): string {
  // No console, but left on Play last time: someone who only joins friends' rooms or watches
  // (no PS5 needed) reopens there, not on Add a PS5 every start.
  if (!hasConsole) return saved && /^\/play(?:[/?#]|$)/.test(saved) ? saved : "/connection";
  if (!saved || saved.split(/[?#]/)[0] === "/connection") return "/home";
  return saved;
}
