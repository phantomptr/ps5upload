/**
 * A self-hosted join page's hub (#1150): `hub.json` beside the page names the hub that holds its
 * rooms, so the page can look room codes up there. The hub built into the engine serves
 * `{"hub": null}` (this page's own address is the hub); a page on another web host names it:
 * `{"hub": "hub.example.com"}` (a `wss://…/ws` or `https://…` address works too).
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
