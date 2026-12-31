// A file on a saved server travels through the app as `remote://<connection-id>/<path>`. Only the
// engine reads it; the app passes it along like any path and shows it by the server's name.

const SCHEME = "remote://";

export function isRemotePath(p: string | null | undefined): boolean {
  return typeof p === "string" && p.startsWith(SCHEME);
}

export function parseRemotePath(p: string): { connectionId: string; path: string } | null {
  if (!p.startsWith(SCHEME)) return null;
  const rest = p.slice(SCHEME.length);
  const slash = rest.indexOf("/");
  const connectionId = slash < 0 ? rest : rest.slice(0, slash);
  if (!connectionId) return null;
  const path = slash < 0 ? "/" : rest.slice(slash) || "/";
  return { connectionId, path: decodePercent(path) };
}

export function remotePath(connectionId: string, path: string): string {
  // The engine percent-decodes paths, so a literal % in a name travels as %25.
  const inner = path.replace(/^\/+|\/+$/g, "").replace(/%/g, "%25");
  return inner ? `${SCHEME}${connectionId}/${inner}` : `${SCHEME}${connectionId}`;
}

const CONSOLE_SCHEME = "ps5://";

/** A file on a PS5, named with that PS5 (`ps5://<host>/<path>`): an install on another one reads it
 *  there (#1439). The path is as it is on the PS5, not percent-encoded. */
export function consoleFilePath(host: string, path: string): string {
  return `${CONSOLE_SCHEME}${host}${path}`;
}

export function parseConsoleFilePath(p: string | null | undefined): { console: string; path: string } | null {
  if (!p?.startsWith(CONSOLE_SCHEME)) return null;
  const rest = p.slice(CONSOLE_SCHEME.length);
  const slash = rest.indexOf("/");
  return slash > 0 ? { console: rest.slice(0, slash), path: rest.slice(slash) } : null;
}

/** `p` is a file on this computer: not on a saved server, not on a PS5. */
export function isOnThisComputer(p: string): boolean {
  return !isRemotePath(p) && !p.startsWith(CONSOLE_SCHEME);
}

function decodePercent(p: string): string {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/** "NAS › games/ps5/Minecraft.pkg"; a local path comes back unchanged. */
export function displayPath(p: string, nameOf: (id: string) => string | undefined): string {
  const parsed = parseRemotePath(p);
  if (!parsed) return p;
  const server = nameOf(parsed.connectionId) ?? parsed.connectionId;
  const inner = parsed.path.replace(/^\/+|\/+$/g, "");
  return inner ? `${server} › ${inner}` : server;
}
