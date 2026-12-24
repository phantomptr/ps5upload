// Where a switch of console lands. The page on show stays, now about the other console: picking one
// says "this, but there" (14.0.0). Settings can bring back the way of 8.4 to 13 (#518): the page
// last used with that console, as browser tabs do. Kept on this device (not a shared setting): it
// is about this window. Keyed by the console's host, at most a few dozen consoles.

import { hostOf } from "./addr";
import { safeGetItem, safeSetItem } from "./safeStorage";

const KEY = "ps5upload.console_routes.v1";
/** Play's last tab (screens/Play). */
export const PLAY_TAB_KEY = "ps5upload.play.tab";
const MAX = 32;

/** "stay": the page on show stays. "last": back to the page last used with that console. */
export type SwitchMode = "stay" | "last";
const MODE_KEY = "ps5upload.console_switch";
export function switchMode(): SwitchMode {
  return safeGetItem(MODE_KEY) === "last" ? "last" : "stay";
}
export function setSwitchMode(mode: SwitchMode): void {
  safeSetItem(MODE_KEY, mode);
}

/** What of an address is about the view, not about one console's things: these go along. A game to
 *  start, a folder or a file named in it belongs to the console it was opened for. */
const VIEW_PARAMS = ["tab", "where", "view", "log", "section"];

/** The address to go to when the console changes while `route` is on show, or null to leave it.
 *  `remembered` is where that console was left. */
export function routeAfterSwitch(route: string, remembered: string | null, mode: SwitchMode = switchMode()): string | null {
  if (staysOnConsoleSwitch(route)) return null;
  if (mode === "last") return remembered && remembered !== route ? remembered : null;
  const split = (r: string) => {
    const q = r.indexOf("?");
    const all = new URLSearchParams(q < 0 ? "" : r.slice(q + 1));
    const view = new URLSearchParams();
    for (const k of VIEW_PARAMS) if (all.has(k)) view.set(k, all.get(k)!);
    return { path: q < 0 ? r : r.slice(0, q), view: view.toString() };
  };
  const here = split(route);
  // The same page and view was used there before: with its own folder and picks.
  if (remembered) {
    const there = split(remembered);
    if (there.path === here.path && there.view === here.view) return remembered === route ? null : remembered;
  }
  const next = here.view ? `${here.path}?${here.view}` : here.path;
  return next === route ? null : next;
}

type Routes = Record<string, { route: string; at: number }>;

function load(): Routes {
  try {
    const v = JSON.parse(safeGetItem(KEY) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Routes) : {};
  } catch {
    return {};
  }
}

const keyOf = (host: string) => hostOf(host) || host;

/** Remembers `route` (path and query) as where `host` was left. */
export function rememberRoute(host: string, route: string, now = Date.now()): void {
  if (!host) return;
  const routes = load();
  routes[keyOf(host)] = { route, at: now };
  // Oldest first out, so a long list of consoles that come and go stays small.
  const kept = Object.entries(routes)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX);
  safeSetItem(KEY, JSON.stringify(Object.fromEntries(kept)));
}

/** Where `host` was left, or null the first time it is used here. */
export function recallRoute(host: string): string | null {
  if (!host) return null;
  return load()[keyOf(host)]?.route ?? null;
}

/** Whether a switch of console keeps the screen on show instead of going back to where the new
 *  console was left: the Consoles page (Connection's first tab) shows the console picked at the
 *  top, so picking another chip there is how another console's card is opened. The same for
 *  Settings › This PS5 and Play › Another device, which have no console picker of their own. */
export function staysOnConsoleSwitch(route: string): boolean {
  const q = route.indexOf("?");
  const path = q < 0 ? route : route.slice(0, q);
  const params = new URLSearchParams(q < 0 ? "" : route.slice(q + 1));
  const tab = params.get("tab");
  if (path === "/settings") return tab === "ps5";
  // (With something in the address, a game to start say, it is about the console it was opened for.)
  if (path === "/play") return params.size === 0 && safeGetItem(PLAY_TAB_KEY) === "device";
  if (path !== "/connection") return false;
  return tab !== "devices" && tab !== "health";
}
