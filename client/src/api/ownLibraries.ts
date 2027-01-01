// A system library the person brings themselves, for one game (engine: own_library_api.rs). It goes
// in the game's `fakelib` folder, which the PS5Upload helper puts over the system's libraries when
// the game starts. What was added is written down in that folder on the PS5, so every device shows
// the same list.

import { consoleAddr } from "../lib/addr";
import { ENGINE_LONG_TIMEOUT_MS, engineFetch } from "../lib/engineFetch";
import { errorWithApiCode } from "../lib/apiError";
import { getEngineUrl } from "../state/engine";

/** The largest library the engine takes (MAX_LIBRARY). */
export const OWN_LIBRARY_MAX_BYTES = 32 * 1024 * 1024;

export interface OwnLibrary {
  name: string;
  size: number;
  /** The game had one by this name, which Remove puts back. */
  replaced: boolean;
  /** Something else changed it since. */
  changed: boolean;
}

export interface OwnLibraries {
  supported: boolean;
  /** Why the game can't take one: `package`, `image`, `not_a_folder`, `other_folder`. */
  reason: string | null;
  libraries: OwnLibrary[];
}

export type GameAsks = "yes" | "no" | "unknown";

export interface OwnLibraryLook {
  /** The name it gets in the game. */
  name: string;
  exists: boolean;
  asks: GameAsks;
}

/** The engine's reason code for not doing it, or "" when it gave none. */
export function ownLibraryReason(e: unknown): string {
  const reason = e && typeof e === "object" ? (e as { reason?: unknown }).reason : undefined;
  return typeof reason === "string" ? reason : "";
}

async function read(res: Response): Promise<Record<string, unknown>> {
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok) return body;
  const text = typeof body.error === "string" && body.error ? body.error : `request failed (${res.status})`;
  throw Object.assign(errorWithApiCode(text, body.code), { reason: body.reason });
}

export async function ownLibraries(host: string, titleId: string): Promise<OwnLibraries> {
  const q = new URLSearchParams({ addr: consoleAddr(host), title_id: titleId });
  const b = await read(await engineFetch(`${getEngineUrl()}/api/ps5/game-libraries?${q}`, { timeoutMs: 60_000 }));
  const rows = Array.isArray(b.libraries) ? (b.libraries as Record<string, unknown>[]) : [];
  return {
    supported: b.supported === true,
    reason: typeof b.reason === "string" ? b.reason : null,
    libraries: rows.map((l) => ({
      name: String(l.name ?? ""),
      size: Number(l.size ?? 0),
      replaced: l.replaced === true,
      changed: l.changed === true,
    })),
  };
}

async function send(host: string, titleId: string, file: File, more: Record<string, string>) {
  const q = new URLSearchParams({ addr: consoleAddr(host), title_id: titleId, name: file.name, ...more });
  return read(
    await engineFetch(`${getEngineUrl()}/api/ps5/game-libraries/add?${q}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file,
      timeoutMs: ENGINE_LONG_TIMEOUT_MS,
    }),
  );
}

/** Looks at the file and the game, and changes nothing. */
export async function lookAtOwnLibrary(host: string, titleId: string, file: File): Promise<OwnLibraryLook> {
  const b = await send(host, titleId, file, {});
  return {
    name: String(b.name ?? file.name),
    exists: b.exists === true,
    asks: b.asks === "yes" || b.asks === "no" ? b.asks : "unknown",
  };
}

/** Adds it. `replace`: the person was told that one is there by this name. */
export async function addOwnLibrary(host: string, titleId: string, file: File, replace: boolean): Promise<void> {
  await send(host, titleId, file, { confirm: "1", replace: replace ? "1" : "0" });
}

export async function removeOwnLibrary(host: string, titleId: string, name: string): Promise<void> {
  await read(
    await engineFetch(`${getEngineUrl()}/api/ps5/game-libraries/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ addr: consoleAddr(host), title_id: titleId, name }),
      timeoutMs: ENGINE_LONG_TIMEOUT_MS,
    }),
  );
}

/** Whether the person added libraries to this game: a backport put in or undone over them would
 *  take away what Remove puts back. One that cannot be read holds nothing up, nor does one that
 *  something else has replaced since: there Remove waits for the undo. */
export async function hasOwnLibraries(host: string, titleId: string): Promise<boolean> {
  return ownLibraries(host, titleId).then(
    (r) => r.libraries.some((l) => !l.changed),
    () => false,
  );
}
