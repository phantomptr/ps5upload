/**
 * The official PS5Upload hub's names. It is one hub (one service) answering on each of them, so a
 * link, invite or hand-off naming any of them names the same hub. The first is the default the
 * apps use. Exact names only: `hub.phantomptr.com.evil.example` is not one of them.
 */
export const OFFICIAL_HUB_HOSTS = ["hub.phantomptr.com", "ps5hub.phantomptr.com"] as const;

/** The official hub's name the apps use by default. */
export const DEFAULT_HUB_HOST: string = OFFICIAL_HUB_HOSTS[0];

/** `host` (a host, or `host:443`, any case) is one of the official hub's names. */
export function isOfficialHubHost(host: string | null | undefined): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase().replace(/:443$/, "");
  return (OFFICIAL_HUB_HOSTS as readonly string[]).includes(h);
}

/** Two hub hosts name the same hub: the same host (any case), or both official names. */
export function sameHubHost(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase() || (isOfficialHubHost(a) && isOfficialHubHost(b));
}
