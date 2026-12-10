import { sameHubHost } from "../lib/officialHub";

/**
 * A self-hosted join page's hub (#1150): `hub.json` beside the page names the hub that holds its
 * rooms, so the page can look room codes up there. The hub built into the engine serves
 * `{"hub": null}` (this page's own address is the hub); a page on another web host names it:
 * `{"hub": "hub.example.com"}` (a `wss://…/ws` or `https://…` address works too). The Rooms page
 * reads its own `hub.json` the same way (#1166).
 *
 * The hub's host (with a port when it has one), or null when the file names no usable hub.
 */
export function hubOfConfig(json: unknown, here: string): string | null {
  if (!json || typeof json !== "object" || !("hub" in json)) return null;
  const v = (json as { hub: unknown }).hub;
  if (v === null || v === "") return here || null;
  if (typeof v !== "string") return null;
  const host = v
    .trim()
    .replace(/^(wss?|https?):\/\//i, "")
    .replace(/\/.*$/, "");
  // A host name or address, with an optional port: nothing that could make the page talk elsewhere
  // than a hub (no user info, no spaces).
  return /^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:]+\](:\d{1,5})?$/.test(host) ? host : null;
}

/** Reads `hub.json` beside this page (a short wait: a page without one goes on at once). */
export async function readHubConfig(here: string, waitMs = 1500): Promise<string | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), waitMs);
  try {
    const r = await fetch("hub.json", { cache: "no-store", signal: ctl.signal });
    if (!r.ok) return null;
    return hubOfConfig(await r.json(), here);
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Where a page asks a hub over HTTP (its room list, room codes, consoles): this page's own origin
 *  when the hub is served with it (the engine's built-in hub), else the hub's https address. */
export function hubHttpBase(hub: string, page: { host: string; origin: string }): string {
  return hub.toLowerCase() === page.host.toLowerCase() ? page.origin : `https://${hub}`;
}

/** The Rooms page's hub (#1166): the public one on the website and wherever no `hub.json` names
 *  another (as before); on a self-hosted page, the hub its `hub.json` names. */
export function roomsPageHub(origin: string, site: string, configured: string | null, fallback: string): string {
  return origin === site ? fallback : (configured ?? fallback);
}

/**
 * "Play on my PS5 / PS4" on a self-hosted join page (#1166): stays on this page, with its own hub,
 * when the page's `hub.json` names a hub, the invite's room is on that same hub (PS5Upload Play
 * finds a room on the hub its own waiting room is on, never the one a link names) and this page
 * can seal the hand-off (WebCrypto: https, or this computer). Null: hand over to the website, as
 * before.
 */
export function selfHostedHandoffHub(configured: string | null, linkHub: string | null | undefined, secure: boolean): string | null {
  if (!configured || !linkHub || !secure) return null;
  return sameHubHost(configured, linkHub) ? configured : null;
}
