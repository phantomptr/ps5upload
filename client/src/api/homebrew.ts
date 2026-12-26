// The public catalogue of PS5 homebrew (engine GET /api/homebrew/catalog): its signature is checked
// by the engine, and no console is asked.

import { getEngineUrl } from "../state/engine";
import { discardBody } from "../lib/discardBody";

export interface HomebrewApp {
  id: string;
  name: string;
  description?: string;
  author?: string;
  version?: string;
  category?: string;
  /** "coming_soon": listed, with nothing to download yet. */
  status?: string;
  size?: number | null;
  updated?: string | null;
}

export interface HomebrewCatalog {
  apps: HomebrewApp[];
  /** Unix seconds: when the site last confirmed this list. */
  checked_at: number;
  /** The site couldn't be asked: this is the last good copy. */
  offline: boolean;
}

/** Throws when there is no list at all, not even a kept one. */
export async function homebrewCatalog(refresh = false): Promise<HomebrewCatalog> {
  const res = await fetch(`${getEngineUrl()}/api/homebrew/catalog${refresh ? "?refresh=1" : ""}`, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    await discardBody(res);
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as HomebrewCatalog;
}

/** The app's own page. An id is a title ID, or `<title ID>-<owner>`; the page goes by it. */
export function homebrewPage(id: string): string {
  return `https://prosperostore.net/app/${encodeURIComponent(id)}/`;
}
