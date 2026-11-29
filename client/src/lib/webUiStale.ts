// The web UI (a browser on a self-hosted engine) after the engine was updated under it.
//
// A page that is opened gets the current build: the engine sends index.html with `no-cache` and
// the hashed files for good (engine webui.rs). A page that was never closed is the gap: a window
// saved to a phone's Home Screen is kept by the phone for days, and after `docker compose pull`
// it still runs the old build against the new engine. So when the page is looked at again it
// asks the engine its version, and a different answer than the first one reloads the page:
// once per version, and never under running work or a stream (the next look asks again).
// A screen whose code is already gone reloads itself sooner (lib/lazyWithReload.ts).
//
// A page the browser brought back from its own cache after the update (a restored tab, a Home
// Screen window started again from what the phone kept) is the other gap: it is the old build,
// and the engine's first answer to it is already the new version, so the version never changes
// under it. For that the page asks the place it was loaded from for its own index.html, fresh,
// and looks at the scripts that page starts with: when its own are not among them, the place
// now serves another build, and the page reloads (once per build, never under running work).
// This compares the page with the page its own origin serves now, never with the engine's
// version: a page pointed at an engine of another version (Settings › Engine URL), a dev
// server and a test's page are all the build their origin serves, and stay.

import { getEngineUrl } from "../state/engine";
import { recordAppEvent } from "./appJournal";
import { pageBasePath } from "./basePath";
import { safeGetItem, safeSetItem } from "./safeStorage";

const KEY = "ps5upload.webui-reloaded-for";
const BUILD_KEY = "ps5upload.webui-reloaded-for-build";
/** Looked at again sooner than this after the last ask: no new ask. */
export const STALE_ASK_EVERY_MS = 60_000;

/** What to do with the engine's version: "reload" when it is not the one this page started with. */
export function staleStep(o: { first: string | null; now: string | null; reloadedFor: string | null; busy: boolean }): "keep" | "wait" | "reload" {
  if (!o.first || !o.now || o.now === o.first) return "keep";
  // Reloaded for this version already and still the old page: a cache in between; not again.
  if (o.reloadedFor === o.now) return "keep";
  return o.busy ? "wait" : "reload";
}

/** The scripts a page starts with (`<script type="module" src>`), by file name: a build's has
 *  its hash in it, so two builds never share one. */
export function entryScripts(html: string): string[] {
  const out: string[] = [];
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    if (!/\btype\s*=\s*["']?module\b/i.test(tag)) continue;
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const name = scriptName(src?.[1] ?? src?.[2] ?? src?.[3] ?? "");
    if (name) out.push(name);
  }
  return out;
}

/** A script address without its folders, query or fragment. */
export function scriptName(src: string): string {
  return src.replace(/[?#].*$/, "").replace(/^.*\//, "");
}

/** What to do with the page its origin serves now: "reload" when that page starts with other
 *  scripts than this one did. `served` null or empty: not asked, no answer, or not this app's
 *  page (a sign-in page in front of it), which is no new build. */
export function buildStep(o: { own: string[]; served: string[] | null; reloadedFor: string | null; busy: boolean }): "keep" | "wait" | "reload" {
  if (!o.served?.length || !o.own.length) return "keep";
  if (o.own.some((s) => o.served!.includes(s))) return "keep";
  // Reloaded for this build already and still the old page: a cache in between; not again.
  if (o.reloadedFor === buildKey(o.served)) return "keep";
  return o.busy ? "wait" : "reload";
}

const buildKey = (served: string[]) => served.join(",");

interface Deps {
  version: () => Promise<string | null>;
  /** This page's entry scripts, and the ones the page its origin serves now starts with (null:
   *  no answer). Absent: not asked. */
  build?: () => Promise<{ own: string[]; served: string[] | null }>;
  busy: () => boolean;
  reload: () => void;
  now: () => number;
  get: (k: string) => string | null;
  set: (k: string, v: string) => void;
}

async function engineVersion(): Promise<string | null> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 4000);
  try {
    const r = await fetch(`${getEngineUrl()}/api/version`, { signal: ac.signal, cache: "no-store" });
    if (!r.ok) return null;
    const v = ((await r.json()) as { version?: unknown }).version;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** The watch's one step, apart from the page's events (the test drives it). */
export function staleWatch(deps: Deps): () => Promise<void> {
  let first: string | null = null;
  let asked = -Infinity;
  let asking = false;
  return async () => {
    if (asking || deps.now() - asked < STALE_ASK_EVERY_MS) return;
    asking = true;
    asked = deps.now();
    try {
      const now = await deps.version();
      // The engine's first answer, not this page's own build: a page may be pointed at an engine
      // of another version on purpose (Settings › Engine URL), and must not reload for that.
      first ??= now;
      const step = staleStep({ first, now, reloadedFor: deps.get(KEY), busy: deps.busy() });
      // Under running work: ask again at the next look, however soon.
      if (step === "wait") asked = -Infinity;
      if (step === "reload" && now) {
        deps.set(KEY, now);
        recordAppEvent({ cat: "app", level: "info", code: "webui_reload", msg: `reloaded: the engine is now ${now} (this page was ${first})` });
        deps.reload();
        return;
      }
      if (!deps.build) return;
      const { own, served } = await deps.build();
      const built = buildStep({ own, served, reloadedFor: deps.get(BUILD_KEY), busy: deps.busy() });
      if (built === "wait") asked = -Infinity;
      if (built === "reload" && served) {
        deps.set(BUILD_KEY, buildKey(served));
        recordAppEvent({ cat: "app", level: "info", code: "webui_reload", msg: `reloaded: this page was an older build (${own.join(" ")}) than the one served now (${served.join(" ")})` });
        deps.reload();
      }
    } finally {
      asking = false;
    }
  };
}

/** This page's entry scripts as it was loaded, and those of its index.html asked for again from
 *  the same place, past every cache. */
async function pageBuild(): Promise<{ own: string[]; served: string[] | null }> {
  const own = Array.from(document.querySelectorAll('script[type="module"][src]'))
    .map((s) => scriptName(s.getAttribute("src") ?? ""))
    .filter(Boolean);
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 4000);
  try {
    const r = await fetch(`${pageBasePath()}/index.html`, { signal: ac.signal, cache: "no-store" });
    const html = r.ok && (r.headers.get("content-type") ?? "").includes("text/html") ? await r.text() : "";
    // This app's page, not whatever answers in front of it.
    return { own, served: /\bid\s*=\s*["']?root\b/.test(html) ? entryScripts(html) : null };
  } catch {
    return { own, served: null };
  } finally {
    clearTimeout(t);
  }
}

/** Start it (the web UI only; the caller checks). Returns the stop. */
export function startWebUiStaleWatch(busy: () => boolean): () => void {
  const step = staleWatch({
    version: engineVersion,
    build: pageBuild,
    busy,
    reload: () => window.location.reload(),
    now: () => Date.now(),
    get: safeGetItem,
    set: safeSetItem,
  });
  const look = () => {
    if (document.visibilityState === "visible") void step();
  };
  look();
  document.addEventListener("visibilitychange", look);
  // A page brought back whole from the browser's back/forward cache.
  window.addEventListener("pageshow", look);
  return () => {
    document.removeEventListener("visibilitychange", look);
    window.removeEventListener("pageshow", look);
  };
}
