/** The web UI over HTTPS (the engine's own self-signed certificate, engine/https_serve.rs).
 *
 *  A page from `http://<LAN address>` is not a secure context, and browsers hide controllers
 *  (the Gamepad API), the microphone and WebCodecs from it. An engine with HTTPS on reports its
 *  port and its certificate's SHA-256 in `GET /api/version`; this turns that into a link to the
 *  same page over https. */

import { getEngineUrl } from "../state/engine";
import type { HttpsInfo } from "../api/generated/engine";

/** The engine's HTTPS: `port`, the certificate's `sha256` (`AB:CD:…`, as browsers show it) and
 *  the `names` it covers (generated from the engine's `HttpsInfo`). */
export type EngineHttps = HttpsInfo;

/** The `https` block of `/api/version`, or null when the engine has HTTPS off (or is older). */
export function parseEngineHttps(body: unknown): EngineHttps | null {
  const h = (body as { https?: unknown } | null)?.https as Partial<EngineHttps> | null | undefined;
  if (!h || typeof h.port !== "number" || !Number.isInteger(h.port) || h.port < 1 || h.port > 65535) {
    return null;
  }
  return {
    port: h.port,
    sha256: typeof h.sha256 === "string" ? h.sha256 : "",
    names: Array.isArray(h.names) ? h.names.filter((n): n is string => typeof n === "string") : [],
  };
}

export async function fetchEngineHttps(signal?: AbortSignal): Promise<EngineHttps | null> {
  const r = await fetch(`${getEngineUrl()}/api/version`, { signal, cache: "no-store" });
  if (!r.ok) return null;
  return parseEngineHttps(await r.json());
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
}

/** Where to send a page that came over plain http from another device: the same host and path
 *  on the HTTPS port. Null when the page is already secure, is on this computer (a loopback
 *  page is a secure context already), or the engine has no HTTPS. */
export function secureVersionUrl(
  loc: Pick<Location, "protocol" | "hostname" | "pathname" | "search" | "hash">,
  https: Pick<EngineHttps, "port"> | null,
): string | null {
  if (!https || loc.protocol !== "http:" || isLoopbackHost(loc.hostname)) return null;
  const host = loc.hostname.includes(":") && !loc.hostname.startsWith("[") ? `[${loc.hostname}]` : loc.hostname;
  const port = https.port === 443 ? "" : `:${https.port}`;
  return `https://${host}${port}${loc.pathname}${loc.search}${loc.hash}`;
}
