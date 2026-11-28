// The web UI (a browser on a self-hosted engine) after the engine was updated under it.
//
// A page that is opened gets the current build: the engine sends index.html with `no-cache` and
// the hashed files for good (engine webui.rs). A page that was never closed is the gap: a window
// saved to a phone's Home Screen is kept by the phone for days, and after `docker compose pull`
// it still runs the old build against the new engine. So when the page is looked at again it
// asks the engine its version, and a different answer than the first one reloads the page:
// once per version, and never under running work or a stream (the next look asks again).
// A screen whose code is already gone reloads itself sooner (lib/lazyWithReload.ts).

import { getEngineUrl } from "../state/engine";
import { recordAppEvent } from "./appJournal";
import { APP_VERSION } from "./room/version";
import { safeGetItem, safeSetItem } from "./safeStorage";

const KEY = "ps5upload.webui-reloaded-for";
/** Looked at again sooner than this after the last ask: no new ask. */
export const STALE_ASK_EVERY_MS = 60_000;

/** What to do with the engine's version: "reload" when it is not the one this page started with. */
export function staleStep(o: { first: string | null; now: string | null; reloadedFor: string | null; busy: boolean }): "keep" | "wait" | "reload" {
  if (!o.first || !o.now || o.now === o.first) return "keep";
  // Reloaded for this version already and still the old page: a cache in between; not again.
  if (o.reloadedFor === o.now) return "keep";
  return o.busy ? "wait" : "reload";
}

interface Deps {
  version: () => Promise<string | null>;
  busy: () => boolean;
  reload: () => void;
  now: () => number;
  get: (k: string) => string | null;
  set: (k: string, v: string) => void;
  /** This page's own build. Without it, the engine's first answer stands in: wrong when the
   *  engine was updated before that first answer (a cached page, or the engine down at first). */
  page?: string;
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
      first ??= deps.page ?? now;
      const step = staleStep({ first, now, reloadedFor: deps.get(KEY), busy: deps.busy() });
      // Under running work: ask again at the next look, however soon.
      if (step === "wait") asked = -Infinity;
      if (step === "reload" && now) {
        deps.set(KEY, now);
        recordAppEvent({ cat: "app", level: "info", code: "webui_reload", msg: `reloaded: the engine is now ${now} (this page was ${first})` });
        deps.reload();
      }
    } finally {
      asking = false;
    }
  };
}

/** Start it (the web UI only; the caller checks). Returns the stop. */
export function startWebUiStaleWatch(busy: () => boolean): () => void {
  const step = staleWatch({
    version: engineVersion,
    page: APP_VERSION,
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
