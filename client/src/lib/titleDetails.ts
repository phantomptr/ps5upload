// Best-effort title metadata fetch for a PS5 title id. Scrapes
// public title pages — PROSPEROPatches for PS5 (PPSA#####) and
// ORBISPatches for PS4 (CUSA#####, runnable on PS5 via BC). Both
// sites use the same shape: `<title>TITLEID: Name [| sitename]</title>`
// plus a `<meta name="twitter:image">` cover URL pointing at their
// respective CDN. The Library's Game Details modal renders the
// cover thumbnail + display title alongside whatever local
// sce_sys/param.json we have.
//
// **Prefix routing** (per https://www.psdevwiki.com/ps5/Title_ID
// and https://www.psdevwiki.com/ps4/Title_ID):
//   - PPSA##### → PS5 → prosperopatches.com
//   - CUSA##### → PS4 → orbispatches.com
//   - Anything else → null (PSP/Vita/system apps don't run on PS5)
//
// **Why these calls go through Tauri**: a cross-origin fetch would not
// satisfy the webview's CORS policy. We invoke a Rust-side
// `title_meta_fetch` command — the request is issued from the
// desktop process (no CORS), and a hostname
// allowlist there acts as SSRF defense in case a compromised
// renderer tries to pivot through this command. The web UI's shim
// sends it to the engine (POST /api/title-meta/fetch), which allows
// only a title page on the same two sites.
//
// **Two at a time, what is on the screen first** (#1406): a list asks for every game it shows,
// and over HTTP/1.1 a browser has about six connections to the engine. Without internet each
// request held one for 5 s, and nothing else got through. A site that can't be reached is not
// asked again until the time the engine names; lists that miss a name then ask once more.
//
// Persisted cache: localStorage `ps5upload.titleinfo.cache` keyed
// by titleId, value is `{ ts, info | null }` where ts is the fetch
// timestamp. Cache lifetime is 7 days — long enough to skip the
// fetch on every modal open, short enough that a corrected title
// shows up within a week.

import { invoke } from "./invokeLogged";
import { onScreen } from "./onScreen";
import { safeGetItem, safeSetItem } from "./safeStorage";

const CACHE_KEY = "ps5upload.titleinfo.cache";
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Per-platform metadata source. The cover-host regex strictly
 *  whitelists URLs we'll accept from the page's `<meta>` tag, so
 *  even if the upstream got tampered with we won't render an
 *  attacker-supplied URL into our `<img src>`. */
interface MetaSource {
  /** Title page URL on the upstream. */
  url: string;
  /** User-facing site name for the "View on …" button label. */
  siteName: "PROSPEROPatches" | "ORBISPatches";
  /** Restrict accepted cover-image URLs to this CDN. */
  coverHostRe: RegExp;
}

/** Decide which upstream site to query for a given title id. */
export function metaSourceForTitleId(titleId: string): MetaSource | null {
  if (titleId.startsWith("PPSA")) {
    return {
      url: `https://prosperopatches.com/${titleId}`,
      siteName: "PROSPEROPatches",
      coverHostRe: /^https:\/\/cdn\.prosperopatches\.com\//,
    };
  }
  if (titleId.startsWith("CUSA")) {
    return {
      url: `https://orbispatches.com/${titleId}`,
      siteName: "ORBISPatches",
      coverHostRe: /^https:\/\/cdn\.orbispatches\.com\//,
    };
  }
  return null;
}

/** Extract the PS title id (4 letters + 5 digits, e.g. PPSA01342 / CUSA12345)
 *  from a ContentID like "EP4040-PPSA01342_00-DEADSPACEPS5BB00". Returns null
 *  when the id has no recognizable title id (headerless pkg, empty string). */
export function findTitleId(
  contentId: string | null | undefined,
): string | null {
  if (!contentId) return null;
  const m = /[A-Z]{4}\d{5}/.exec(contentId);
  return m ? m[0] : null;
}

/** Map a title id to its console for a PlatformBadge: CUSA → ps4,
 *  PPSA/PCSA → ps5. Null when the prefix isn't recognized. */
export function platformForTitleId(
  titleId: string | null | undefined,
): "ps4" | "ps5" | null {
  if (!titleId) return null;
  if (titleId.startsWith("CUSA")) return "ps4";
  if (titleId.startsWith("PPSA") || titleId.startsWith("PCSA")) return "ps5";
  return null;
}

export interface TitleInfo {
  /** Display title scraped from the page's `<title>` tag (after
   *  stripping the "TITLEID: " prefix and " | sitename" suffix). */
  title?: string;
  /** Highest-quality cover-art URL we found. Served from a
   *  whitelisted CDN with no auth. */
  coverImageUrl?: string;
}

interface CacheEntry {
  ts: number;
  info: TitleInfo | null;
}

type CacheMap = Record<string, CacheEntry>;

function loadCache(): CacheMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = safeGetItem(CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as CacheMap;
  } catch {
    return {};
  }
}

function saveCache(map: CacheMap): void {
  if (typeof window === "undefined") return;
  try {
    safeSetItem(CACHE_KEY, JSON.stringify(map));
  } catch {
    // localStorage write can fail (quota, private mode). Title cache
    // is purely an optimisation; swallow.
  }
}

/** Look up a cached result, returning undefined if missing or stale. */
export function readTitleCache(titleId: string): TitleInfo | null | undefined {
  const map = loadCache();
  const entry = map[titleId];
  if (!entry) return undefined;
  if (Date.now() - entry.ts > CACHE_TTL_MS) return undefined;
  return entry.info;
}

/** Persist a result. `null` is a valid value — it means "we fetched
 *  and the source had nothing usable," and we want to remember that
 *  so the modal doesn't retry on every open. */
export function writeTitleCache(titleId: string, info: TitleInfo | null): void {
  const map = loadCache();
  map[titleId] = { ts: Date.now(), info };
  saveCache(map);
}

/** Parse a {prospero,orbis}patches title page. The two pieces we
 *  care about are stable in the static HTML (no JS execution
 *  required):
 *
 *    <title>PPSA01285: Returnal</title>
 *    <title>CUSA57609: Car Dealer Simulator | ORBISPatches.com</title>
 *    <meta name="twitter:image" content="https://cdn.<site>.com/...">
 *
 *  The cover URL is checked against `coverHostRe` — even if the
 *  page were tampered with, we won't accept an `<img src>` that
 *  doesn't point at the platform's own CDN. Returns null when
 *  neither title nor cover were extractable. */
export function parsePatchesHtml(
  html: string,
  coverHostRe: RegExp,
): TitleInfo | null {
  // Use DOMParser when available (renderer); fall back to regex when
  // not (tests sometimes run without a DOM polyfill).
  let title: string | undefined;
  let coverImageUrl: string | undefined;

  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const rawTitle = doc.querySelector("title")?.textContent ?? "";
    title = stripTitleIdPrefix(rawTitle);
    const meta =
      doc.querySelector('meta[name="twitter:image"]') ??
      doc.querySelector('meta[property="og:image"]');
    const content = meta?.getAttribute("content") ?? "";
    if (content && coverHostRe.test(content)) {
      coverImageUrl = content;
    }
  } else {
    const titleMatch = html.match(/<title>([^<]*)<\/title>/i);
    if (titleMatch) title = stripTitleIdPrefix(titleMatch[1]);
    // Match the full <meta…> tag with the right name/property
    // first, then pull `content` out of it. Splitting in two lets
    // the attributes appear in any order (HTML doesn't constrain
    // ordering) — the previous single-regex required name/property
    // to come *before* content and silently missed
    // `<meta content="…" name="twitter:image">` shape. Word
    // boundaries (`\b`) intentionally avoided around `"…"` since
    // those chars are non-word and the boundary wouldn't fire
    // between two non-word chars; relying on `[^>]` and the
    // explicit literal substrings is enough to disambiguate.
    const metaTagRe =
      /<meta(?=\s)[^>]*(?:name="twitter:image"|property="og:image")[^>]*>/i;
    const metaTag = html.match(metaTagRe)?.[0] ?? "";
    const contentMatch = metaTag.match(/content="([^"]+)"/i);
    if (contentMatch && coverHostRe.test(contentMatch[1])) {
      coverImageUrl = contentMatch[1];
    }
  }

  if (!title && !coverImageUrl) return null;
  return { title, coverImageUrl };
}

/** Strip the "TITLEID: " prefix and any trailing " | sitename"
 *  suffix the upstream pages add. Examples:
 *
 *    "PPSA01285: Returnal" → "Returnal"
 *    "CUSA57609: Car Dealer Simulator | ORBISPatches.com" → "Car Dealer Simulator"
 *
 *  Anything not matching the prefix is returned trimmed as-is. */
function stripTitleIdPrefix(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Drop trailing " | <site>" suffix if present.
  const noSuffix = trimmed.replace(/\s*\|\s*[^|]+$/, "").trim();
  const m = noSuffix.match(/^[A-Z]{4}\d{5}:\s*(.+?)\s*$/);
  return m ? m[1] : noSuffix;
}

/** How soon a caller needs a title: 0 is on the screen now, 1 may be, 2 is not (a list's whole
 *  length, for its search and its order). Asked when a place is free, as the user scrolls. */
export type TitleRank = () => 0 | 1 | 2;

const SOMEWHERE: TitleRank = () => 1;

/** The rank of what `el` shows. */
export function rankOnScreen(el: Element | null | undefined): 0 | 1 | 2 {
  if (!el) return 1;
  return onScreen(el) ? 0 : 2;
}

/** One title being looked up, for everyone who wants it: rows of the same game share it. */
interface Lookup {
  titleId: string;
  source: MetaSource;
  wantedBy: Map<symbol, TitleRank>;
  /** Asked for by hand: goes out even while its site is left alone. */
  retry: boolean;
  result: Promise<TitleInfo | null>;
  settle: (info: TitleInfo | null) => void;
}

/** Connections are left for everything else a page asks of the engine. */
const LOOKUPS_AT_ONCE = 2;

const lookups = new Map<string, Lookup>();
const waiting: Lookup[] = [];
let running = 0;

/** Site → until when it is not asked: the engine could not reach it. */
const offlineUntil = new Map<string, number>();
/** Sites to ask for by hand: their next request goes out whatever the engine remembers. */
const askAnyway = new Set<string>();

/** Goes up when titles that could not be fetched are worth asking for again. */
let round = 0;
const roundListeners = new Set<() => void>();
let roundTimer: ReturnType<typeof setTimeout> | null = null;

export function titleLookupRound(): number {
  return round;
}
export function onTitleLookupRound(listener: () => void): () => void {
  roundListeners.add(listener);
  return () => roundListeners.delete(listener);
}
function nextRound(): void {
  if (roundTimer) clearTimeout(roundTimer);
  roundTimer = null;
  round += 1;
  for (const l of [...roundListeners]) l();
}

/** The user pressed Refresh: ask for the missing names and covers now, internet or not. */
export function retryTitleLookups(): void {
  offlineUntil.clear();
  for (const id of ["PPSA", "CUSA"]) askAnyway.add(siteOf(metaSourceForTitleId(id)!));
  nextRound();
}

function siteOf(source: MetaSource): string {
  return source.siteName;
}

function isOffline(source: MetaSource): boolean {
  return Date.now() < (offlineUntil.get(siteOf(source)) ?? 0);
}

/** What was known of a title before it got too old to trust: better than its bare ID while the
 *  sites can't be asked. */
function lastKnown(titleId: string): TitleInfo | null {
  return loadCache()[titleId]?.info ?? null;
}

function finish(l: Lookup, info: TitleInfo | null): void {
  lookups.delete(l.titleId);
  l.settle(info);
}

function startLookups(): void {
  while (running < LOOKUPS_AT_ONCE && waiting.length > 0) {
    let best = 0;
    let bestRank = 3;
    waiting.forEach((l, i) => {
      const rank = Math.min(...[...l.wantedBy.values()].map((r) => r()));
      if (rank < bestRank) [best, bestRank] = [i, rank];
    });
    const [l] = waiting.splice(best, 1);
    running += 1;
    void lookUp(l).finally(() => {
      running -= 1;
      startLookups();
    });
  }
}

/** Ask for one title. Runs to its end, and fills the cache, even if nobody waits any more. */
async function lookUp(l: Lookup): Promise<void> {
  const site = siteOf(l.source);
  const retry = askAnyway.delete(site) || l.retry;
  try {
    const html = await invoke<string>("title_meta_fetch", { url: l.source.url, ...(retry ? { retry } : {}) });
    // The site is back: whoever was told to wait for it need not.
    if (offlineUntil.delete(site)) nextRound();
    const parsed = parsePatchesHtml(html, l.source.coverHostRe);
    writeTitleCache(l.titleId, parsed);
    finish(l, parsed);
  } catch (e) {
    // Cache only *definitive* misses — a real HTTP 404 means the title
    // genuinely isn't there; transient errors (DNS/TLS hiccup, allowlist
    // violation) must NOT poison the 7-day cache.
    const msg = e instanceof Error ? e.message : String(e);
    if (/title-meta http 404/i.test(msg)) {
      writeTitleCache(l.titleId, null);
      finish(l, null);
      return;
    }
    finish(l, lastKnown(l.titleId));
    // The engine's word for "no answer from the site, and I won't ask again for so long".
    const wait = /title-meta offline for (\d+) s/i.exec(msg);
    if (!wait || askAnyway.has(site)) return;
    offlineUntil.set(site, Date.now() + Number(wait[1]) * 1000);
    for (const w of waiting.filter((w) => siteOf(w.source) === site && !w.retry)) {
      waiting.splice(waiting.indexOf(w), 1);
      finish(w, lastKnown(w.titleId));
    }
    // A moment past it, so that the engine's own pause is over too.
    if (roundTimer) clearTimeout(roundTimer);
    roundTimer = setTimeout(nextRound, Math.max(...offlineUntil.values()) - Date.now() + 500);
  }
}

/** Fetch title metadata for a title id. Hits the cache first, then
 *  scrapes the platform-appropriate upstream. Returns null on miss
 *  (and the result is cached so subsequent calls don't re-fetch).
 *  Concurrent identical lookups are coalesced into one fetch. While the
 *  site can't be reached, what was last known of the title, or null.
 *
 *  `rank`: how soon it is needed, see {@link TitleRank}. `retry`: the user
 *  asked for this title, so the site is asked even if it gave no answer a
 *  moment ago. */
export async function fetchTitleInfo(
  titleId: string,
  signal?: AbortSignal,
  { rank = SOMEWHERE, retry = false }: { rank?: TitleRank; retry?: boolean } = {},
): Promise<TitleInfo | null> {
  if (!titleId || typeof titleId !== "string") return null;
  const trimmed = titleId.trim();
  // Title id format check — PS4/PS5 ids are 4 letters + 5 digits.
  if (!/^[A-Z]{4}\d{5}$/.test(trimmed)) return null;

  const source = metaSourceForTitleId(trimmed);
  // Unknown platform prefix — no upstream to query, don't waste a
  // network round-trip and don't pollute the cache with negatives
  // for ids we'd never resolve anyway.
  if (!source) return null;

  const cached = readTitleCache(trimmed);
  if (cached !== undefined) return cached;
  if (signal?.aborted) return null;

  if (!retry && isOffline(source)) return lastKnown(trimmed);

  let shared = lookups.get(trimmed);
  if (!shared) {
    let settle!: Lookup["settle"];
    const result = new Promise<TitleInfo | null>((r) => (settle = r));
    shared = { titleId: trimmed, source, wantedBy: new Map(), retry: false, result, settle };
    lookups.set(trimmed, shared);
    waiting.push(shared);
  }
  const lookup = shared;
  const me = Symbol(trimmed);
  lookup.wantedBy.set(me, rank);
  lookup.retry ||= retry;
  // After this turn: a list's rows all ask in the same one, and the first of them asks first.
  queueMicrotask(startLookups);

  if (!signal) return lookup.result;
  // This caller's abort ends its own wait. The lookup goes on for the others, and is dropped
  // when nobody else wants it and it has not been sent yet.
  return new Promise<TitleInfo | null>((resolve) => {
    const onAbort = () => {
      resolve(null);
      lookup.wantedBy.delete(me);
      const at = waiting.indexOf(lookup);
      if (lookup.wantedBy.size > 0 || at < 0) return;
      waiting.splice(at, 1);
      finish(lookup, null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void lookup.result.then((r) => {
      signal.removeEventListener("abort", onAbort);
      resolve(r);
    });
  });
}

/** Build the URL the user can click through to view the full title
 *  page (patch list, content IDs, etc.) on the upstream site. */
export function patchesSiteUrl(titleId: string): string | null {
  const source = metaSourceForTitleId(titleId);
  return source?.url ?? null;
}

/** User-facing label for the "View on …" button — site name varies
 *  by platform. Returns null when we don't know which upstream to
 *  link, so the caller can hide the button entirely. */
export function patchesSiteName(titleId: string): string | null {
  const source = metaSourceForTitleId(titleId);
  return source?.siteName ?? null;
}
