// The join page in a Tesla's browser (Chromium; its user agent says "Tesla"). Its address bar
// stays on screen unless the page is opened through a YouTube redirect link, so Full screen there
// goes out through one and comes back. The link's #fragment holds the invite or room secret: it
// never goes into that link. It waits in this browser's storage for a few minutes, the page comes
// back as `?resume=tesla`, takes it out (once) and goes on as if opened normally.

const KEY = "ps5upload.join.tesla_resume";
/** Kept this long at most: the trip to YouTube and back takes seconds. */
export const TESLA_RESUME_MS = 10 * 60 * 1000;
/** Set in this tab once the page came back full screen: Full screen then uses the browser's own
 *  (the address bar is already gone; another trip would only reload the page). */
const DONE_KEY = "ps5upload.join.tesla_full";
const PARAM = "resume";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const local = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};
const session = (): Store | null => {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
};

/** A Tesla's in-car browser. */
export function isTesla(ua: string = typeof navigator === "undefined" ? "" : navigator.userAgent || ""): boolean {
  return /\bTesla\b/i.test(ua);
}

/** The page's address without its fragment and without `resume`. */
function bare(href: string): URL {
  const u = new URL(href);
  u.hash = "";
  u.searchParams.delete(PARAM);
  return u;
}

/**
 * Keeps the fragment of `href` for the trip and answers the YouTube link that brings the page back
 * full screen. The link carries the page's address without its fragment, plus `?resume=tesla`.
 */
export function teslaFullscreenUrl(href: string, store: Store | null = local(), now: number = Date.now()): string {
  const frag = new URL(href).hash;
  try {
    if (frag) store?.setItem(KEY, JSON.stringify({ frag, at: now }));
    else store?.removeItem(KEY);
  } catch {
    // No storage: the page comes back without its link (the code box, or the home network's page).
  }
  const back = bare(href);
  back.searchParams.set(PARAM, "tesla");
  return `https://www.youtube.com/redirect?q=${encodeURIComponent(back.toString())}`;
}

/**
 * On a page opened as `?resume=tesla`: its address as it was (the kept fragment put back, when
 * it is fresh), and the kept one is removed either way. Null: not a return from the trip.
 */
export function teslaResume(href: string, store: Store | null = local(), now: number = Date.now()): string | null {
  const u = new URL(href);
  if (u.searchParams.get(PARAM) !== "tesla") return null;
  let frag = "";
  try {
    const raw = store?.getItem(KEY);
    store?.removeItem(KEY);
    const v = raw ? (JSON.parse(raw) as { frag?: unknown; at?: unknown }) : null;
    if (v && typeof v.frag === "string" && v.frag.startsWith("#") && typeof v.at === "number" && now - v.at >= 0 && now - v.at < TESLA_RESUME_MS) {
      frag = v.frag;
    }
  } catch {
    // Unreadable: the page goes on without it.
  }
  const out = bare(href);
  out.hash = frag;
  return out.toString();
}

/** Run first thing on the page: a return from the trip gets its address back (no reload). */
export function restoreTeslaFragment(): void {
  if (typeof location === "undefined") return;
  const back = teslaResume(location.href);
  if (back === null) return;
  try {
    session()?.setItem(DONE_KEY, "1");
  } catch {
    // Without it Full screen takes the trip again: harmless.
  }
  history.replaceState(history.state, "", back);
}

/** Full screen on this browser goes out through YouTube (not after it came back that way). */
export function teslaTripWanted(ua?: string): boolean {
  if (!isTesla(ua)) return false;
  try {
    return session()?.getItem(DONE_KEY) !== "1";
  } catch {
    return true;
  }
}

/** Full screen in a Tesla: out through the YouTube link and back. */
export function teslaFullscreen(): void {
  location.assign(teslaFullscreenUrl(location.href));
}
