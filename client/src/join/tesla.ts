// The pages in a Tesla's browser (Chromium; its user agent says "Tesla"). Its address bar stays on
// screen over a page's own full screen; a page opened through a YouTube redirect link, with "Go to
// Site" tapped on YouTube's page, comes up in the car's own full-screen view. So Full screen there
// goes out through one and comes back. The link's #fragment holds the invite or room secret: it
// never goes into that link. It waits in this browser's storage for a few minutes; the page comes
// back through `/car/full/` (an address with nothing in it to encode) or, on a page the engine
// serves at home, as `?resume=tesla`, takes it out (once) and goes on as if opened normally.
//
// Nobody documents the car's side. What is measured here: whether the bar is really gone (the
// page's height against the screen's). What is not assumed: that the full-screen view has this
// browser's storage. Without it the page says so and starts clean.

const KEY = "ps5upload.join.tesla_resume";
/** Kept this long at most: the trip to YouTube and back takes seconds. */
export const TESLA_RESUME_MS = 10 * 60 * 1000;
/** Set in this tab once the page came back from the trip: where the sizes say nothing, Full
 *  screen then uses the browser's own (another trip would only reload the page). */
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

/** The website's pages (and a self-hosted hub's) have `/car/full/` beside them; the engine's own
 *  page on the home network (`/join`, no slash) does not. */
const hasReturnPage = (u: URL) => /\/(join|car|play|me)\/$/.test(u.pathname);

/**
 * Keeps the fragment of `href` (and which page it is) for the trip and answers the YouTube link
 * that brings the page back full screen. The link carries an address of this site and nothing
 * else: on the website one that needs no encoding (other sites' working links are like that;
 * whether the car minds is not known).
 */
export function teslaFullscreenUrl(href: string, store: Store | null = local(), now: number = Date.now()): string {
  const u = new URL(href);
  try {
    store?.setItem(KEY, JSON.stringify({ frag: u.hash, go: u.searchParams.get("go") ?? "", at: now }));
  } catch {
    // No storage: the page comes back without its link (the car's home, or the code box).
  }
  if (hasReturnPage(u)) return `https://www.youtube.com/redirect?q=${new URL("../car/full/", bare(href)).href.replace(/[?#].*$/, "")}`;
  const back = bare(href);
  back.searchParams.set(PARAM, "tesla");
  return `https://www.youtube.com/redirect?q=${encodeURIComponent(back.toString())}`;
}

/** Back from the trip: the address to go on with, and whether this view still had what was kept
 *  (a full-screen view with storage of its own has not). */
export interface TeslaReturn {
  href: string;
  kept: boolean;
}

/**
 * On a page opened as `?resume=tesla` (`/car/full/` opens it so): its address as it was (the kept
 * fragment put back, when it is fresh), and the kept one is removed either way. Null: not a
 * return from the trip.
 */
export function readTeslaReturn(href: string, store: Store | null = local(), now: number = Date.now()): TeslaReturn | null {
  const u = new URL(href);
  if (u.searchParams.get(PARAM) !== "tesla") return null;
  let frag = "";
  let go: string | null = null;
  let kept = false;
  try {
    const raw = store?.getItem(KEY);
    store?.removeItem(KEY);
    const v = raw ? (JSON.parse(raw) as { frag?: unknown; go?: unknown; at?: unknown }) : null;
    if (v && typeof v.frag === "string" && (v.frag === "" || v.frag.startsWith("#")) && typeof v.at === "number" && now - v.at >= 0 && now - v.at < TESLA_RESUME_MS) {
      frag = v.frag;
      kept = true;
      if (typeof v.go === "string") go = v.go;
    }
  } catch {
    // Unreadable: the page goes on without it.
  }
  const out = bare(href);
  out.hash = frag;
  if (go === "car" || go === "me") out.searchParams.set("go", go);
  else if (go === "" && frag) out.searchParams.delete("go");
  return { href: out.toString(), kept };
}

export function teslaResume(href: string, store: Store | null = local(), now: number = Date.now()): string | null {
  return readTeslaReturn(href, store, now)?.href ?? null;
}

let returned: { kept: boolean } | null = null;
/** This page came back from the trip (null: it did not), and whether this view had what was
 *  kept for it. */
export const teslaReturned = (): { kept: boolean } | null => returned;

/** Run first thing on the page: a return from the trip gets its address back (no reload). */
export function restoreTeslaFragment(): void {
  if (typeof location === "undefined") return;
  const back = readTeslaReturn(location.href);
  // Opened straight from YouTube's page (an older link, or a favorite of it).
  const fromTrip = isTesla() && typeof document !== "undefined" && /^https:\/\/(www\.)?youtube\.com\//.test(document.referrer);
  if (!back && !fromTrip) return;
  returned = { kept: back?.kept ?? true };
  try {
    session()?.setItem(DONE_KEY, "1");
  } catch {
    // Without it Full screen takes the trip again: harmless.
  }
  if (back) history.replaceState(history.state, "", back.href);
}

// ── Is the address bar gone? ─────────────────────────────────────────────────────────────────

export interface Sizes {
  /** The page. */
  w: number;
  h: number;
  /** The screen. */
  sw: number;
  sh: number;
}

export function sizesNow(): Sizes {
  if (typeof window === "undefined") return { w: 0, h: 0, sw: 0, sh: 0 };
  return { w: window.innerWidth, h: window.innerHeight, sw: window.screen?.width ?? 0, sh: window.screen?.height ?? 0 };
}

/** The bar takes at least this much height: a page that grew by it lost the bar. */
const BAR_PX = 36;
/** The page fills the screen when it has this much of its height (rounding, a thin system edge). */
const FULL_SHARE = 0.97;

/**
 * Whether the page has the whole screen, as far as its sizes tell: it is as tall as the screen,
 * or it grew by a bar's height since `before`. Null: the sizes say nothing (no screen size, or a
 * page taller than the screen: it is zoomed out).
 */
export function barGone(now: Sizes, before?: Sizes | null): boolean | null {
  if (before && before.w > 0 && now.h - before.h >= BAR_PX) return true;
  if (now.h <= 0 || now.sh <= 0 || now.h > now.sh * 1.02) return null;
  return now.h >= now.sh * FULL_SHARE;
}

/** Full screen here goes out through YouTube: a Tesla whose bar is there, as measured (where the
 *  sizes say nothing: until the page came back from the trip once). */
export function teslaTripWanted(ua?: string, sizes: Sizes = sizesNow()): boolean {
  if (!isTesla(ua)) return false;
  const gone = barGone(sizes);
  if (gone !== null) return !gone;
  try {
    return session()?.getItem(DONE_KEY) !== "1";
  } catch {
    return true;
  }
}

/** Full screen in a Tesla: out through the YouTube link and back. Call it in the tap itself. */
export function teslaFullscreen(): void {
  const url = teslaFullscreenUrl(location.href);
  // (As the links that are known to work do it.)
  if (!window.open(url, "_self")) location.href = url;
}

// ── What happened, for a photo ───────────────────────────────────────────────────────────────

const TRIED_KEY = "ps5upload.tesla.tried";

/** Remembers the last way Full screen was tried here ("page", "video", "youtube"). */
export function noteTried(way: string): void {
  try {
    session()?.setItem(TRIED_KEY, way);
  } catch {
    // Only a note.
  }
}

/** One line for a support photo: the way tried, sizes, whether the bar is gone and whether the
 *  storage came along. Nothing about the person or their PS5. Not words: the same in every
 *  language. */
export function troubleLine(s: Sizes = sizesNow(), back: { kept: boolean } | null = returned, version = ""): string {
  let tried = "-";
  try {
    tried = session()?.getItem(TRIED_KEY) ?? "-";
  } catch {
    // Not kept.
  }
  const gone = barGone(s);
  return [
    `full:${tried}`,
    `back:${back ? "yes" : "no"}`,
    `kept:${back ? (back.kept ? "yes" : "no") : "-"}`,
    `page:${s.w}x${s.h}`,
    `screen:${s.sw}x${s.sh}`,
    `bar:${gone === null ? "?" : gone ? "gone" : "there"}`,
    ...(version ? [`v${version}`] : []),
  ].join(" · ");
}
