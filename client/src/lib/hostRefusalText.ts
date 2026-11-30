// The engine's `host_not_local` refusal of a web UI page, in the user's language: the routes that
// answer this computer and the devices it lets in (Play Together, Go live) refused the name this
// page was opened by. It happens behind a reverse proxy, and with the engine in Docker Desktop on a
// Mac or Windows, where every device looks like the engine's own computer. The fix is one setting
// with this page's own name in it, so the sentence names both.

import type { useTr } from "../state/lang";

type Tr = ReturnType<typeof useTr>;

/** The name this page was opened by (no port), or null where there is none to name. */
export function pageHostName(loc: Pick<Location, "hostname"> | undefined = typeof location === "undefined" ? undefined : location): string | null {
  const h = loc?.hostname?.replace(/^\[|\]$/g, "").trim();
  return h ? h : null;
}

/** What to do about `host_not_local`, naming `host` (the page's name; the engine's `host` when it sent one). */
export function hostNotLocalText(tr: Tr, host: string | null = pageHostName()): string {
  const name = host || "this page's name";
  return tr(
    "host_not_local_named",
    { host: name },
    `The engine refused this page's name, ${name}. On the engine, add PS5UPLOAD_ALLOW_HOST=${name} and restart it. This is needed behind a reverse proxy, and for an engine in Docker Desktop on a Mac or Windows, which makes every device look like the engine's own computer. Tailscale names (….ts.net) and .local names work without it on engine 13.0.12 and later.`,
  );
}
