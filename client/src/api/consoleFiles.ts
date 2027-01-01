// The console file manager, the PC side (engine /api/ps5/files/*): the folders pinned on the
// console's own Files page, and the "Show on console" / "Show on PC" handoffs between the TV
// page and this app. An older helper answers {supported:false}: callers then hide the features.
// A plain fetch against the engine origin, so the desktop app and the web UI take the same path.

import { getEngineUrl } from "../state/engine";
import { consoleAddr } from "../lib/addr";
import { cleanConsolePath } from "../lib/consolePath";

export interface ConsoleFilesPrefs {
  favorites: string[];
  recent: string[];
  last: string | null;
}

/** null: the helper is older and has no shared prefs. */
export type ConsolePrefsAnswer = ConsoleFilesPrefs | null;

export type PrefsOp = "pin" | "unpin" | "visit";
export type HandoffSide = "console" | "pc";

const paths = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.startsWith("/")) : [];

async function engineJson(route: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(`${getEngineUrl()}${route}`, {
    ...init,
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof body.error === "string" && body.error ? body.error : `request failed (${res.status})`);
  }
  return body;
}

const post = (route: string, body: object) =>
  engineJson(route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function toPrefs(b: Record<string, unknown>): ConsolePrefsAnswer {
  if (b.supported !== true) return null;
  return {
    favorites: paths(b.favorites),
    recent: paths(b.recent),
    last: typeof b.last === "string" && b.last.startsWith("/") ? b.last : null,
  };
}

export async function fetchConsolePrefs(host: string): Promise<ConsolePrefsAnswer> {
  const addr = encodeURIComponent(consoleAddr(host));
  return toPrefs(await engineJson(`/api/ps5/files/prefs?addr=${addr}`));
}

export async function changeConsolePrefs(host: string, op: PrefsOp, path: string): Promise<ConsolePrefsAnswer> {
  return toPrefs(await post("/api/ps5/files/prefs/set", { addr: consoleAddr(host), op, path }));
}

/** Leave `path` for the console page to open. False: the helper is older (no handoffs). */
export async function handoffToConsole(host: string, path: string): Promise<boolean> {
  const b = await post("/api/ps5/files/handoff/put", { addr: consoleAddr(host), to: "console", path });
  return b.supported === true;
}

export type HandoffTake =
  | { supported: false }
  | { supported: true; path: string | null; ageMs: number };

/** Take the handoff the console page left for this app (`path` null: none waiting). */
export async function takeHandoffForPc(host: string): Promise<HandoffTake> {
  const b = await post("/api/ps5/files/handoff/take", { addr: consoleAddr(host), for: "pc" });
  if (b.supported !== true) return { supported: false };
  const path = typeof b.path === "string" && b.path.startsWith("/") ? b.path : null;
  return { supported: true, path, ageMs: typeof b.age_ms === "number" ? b.age_ms : 0 };
}

/** A path as the helper stores it: '//' collapsed, no trailing '/' (except "/"). */
export { cleanConsolePath };

export interface ConsolePathStat {
  kind: string;
  size: number;
  mtime: number;
  mode: number;
  dev: number;
}

/** A stat that answers null for a path that is not there, instead of failing: the engine says
 *  `{exists: false}` (no error logged), and an older engine's ENOENT error counts the same. Any
 *  other failure rejects. */
export async function fetchConsoleStatOrMissing(
  host: string,
  path: string,
): Promise<ConsolePathStat | null> {
  const b = await post("/api/ps5/fs/stat", { addr: consoleAddr(host), path, missing_ok: true });
  if (b.exists === false) return null;
  return checkedStat(b);
}

export async function fetchConsoleStat(
  host: string,
  path: string,
): Promise<ConsolePathStat> {
  return checkedStat(await post("/api/ps5/fs/stat", { addr: consoleAddr(host), path }));
}

function checkedStat(b: Record<string, unknown>): ConsolePathStat {
  if (
    typeof b.kind !== "string" ||
    ![b.size, b.mtime, b.mode, b.dev].every(
      (v) => typeof v === "number" && Number.isFinite(v),
    )
  )
    throw new Error("Invalid file stat reply");
  return b as unknown as ConsolePathStat;
}

export type MinionTileState =
  | { supported: false }
  | {
      supported: true;
      tile: boolean;
      tile_busy: boolean;
      tile_failed: boolean;
      /** "added" | "removed" | "hidden" | "failed" | "" (#480); absent from older helpers. */
      tile_result?: string;
      /** Why the last add/remove failed (a short code, "" when it did not); helpers from 11.6.1. */
      tile_error?: string;
      /** PS5Upload Minion as a whole: off = no tile, no page on the console (#480). Absent from
       *  helpers that predate the on/off switch. */
      enabled?: boolean;
      /** The console page on the LAN too (other devices can open it), not only on the PS5. */
      lan?: boolean;
      /** False when the console has no Minion settings file (defaults: on). */
      saved?: boolean;
      /** The console page's port, and the helper version. */
      port?: number;
      version?: string;
      /** After a remove: how many of Minion's files on the console were deleted. */
      removed?: number;
    };

/** A change to Minion: its home-screen tile, Minion as a whole, its network access, or Remove
 *  (off, plus Minion's own files on the console deleted). */
export interface MinionChange {
  tile?: boolean;
  enabled?: boolean;
  lan?: boolean;
  remove?: true;
}

export async function minionSet(
  host: string,
  change: MinionChange = {},
): Promise<MinionTileState> {
  const b = await post("/api/ps5/minion/tile", {
    addr: consoleAddr(host),
    ...(change.tile === undefined ? {} : { tile: change.tile }),
    ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
    ...(change.lan === undefined ? {} : { lan: change.lan }),
    ...(change.remove ? { remove: true } : {}),
  });
  if (b.supported === false) return { supported: false };
  if (
    b.supported !== true ||
    typeof b.tile !== "boolean" ||
    typeof b.tile_busy !== "boolean" ||
    typeof b.tile_failed !== "boolean"
  )
    throw new Error("Invalid Minion settings reply");
  return {
    supported: true,
    tile: b.tile,
    tile_busy: b.tile_busy,
    tile_failed: b.tile_failed,
    ...(typeof b.tile_result === "string" ? { tile_result: b.tile_result } : {}),
    ...(typeof b.tile_error === "string" && b.tile_error ? { tile_error: b.tile_error } : {}),
    ...(typeof b.enabled === "boolean" ? { enabled: b.enabled } : {}),
    ...(typeof b.lan === "boolean" ? { lan: b.lan } : {}),
    ...(typeof b.saved === "boolean" ? { saved: b.saved } : {}),
    ...(typeof b.port === "number" ? { port: b.port } : {}),
    ...(typeof b.version === "string" ? { version: b.version } : {}),
    ...(typeof b.removed === "number" ? { removed: b.removed } : {}),
  };
}

/** Settings › This PS5 › "Mount registered folder games again after a restart" (#1184). */
export type FolderRebindState =
  | { supported: false }
  | {
      supported: true;
      /** On (the default): the helper binds registered folder games again after a restart. */
      enabled: boolean;
      /** The mount payload the helper sees running now ("" for none): it then leaves every
       *  folder game to that payload. */
      mounter: string;
    };

/** Reads the setting, or sets it when `enabled` is given. An older helper answers
 *  `{ supported: false }`. */
export async function folderRebindSet(host: string, enabled?: boolean): Promise<FolderRebindState> {
  const b = await post("/api/ps5/folder-rebind", {
    addr: consoleAddr(host),
    ...(enabled === undefined ? {} : { enabled }),
  });
  if (b.supported === false) return { supported: false };
  if (b.supported !== true || typeof b.enabled !== "boolean")
    throw new Error("Invalid folder game setting reply");
  return {
    supported: true,
    enabled: b.enabled,
    mounter: typeof b.mounter === "string" ? b.mounter : "",
  };
}

/** What the console holds after "Put the zstd runtime on this PS5". */
export interface ZstdRuntimeOnConsole {
  version: string;
  path: string;
  /** False: that version was already there. */
  written: boolean;
}

/** Puts the zstd runtime Convert on the PS5 needs on the console (the engine fetches the release
 *  it pins on this computer, checks its digest and writes it there). Slow the first time: the
 *  engine may download it first. */
export async function putZstdRuntime(host: string): Promise<ZstdRuntimeOnConsole> {
  const res = await fetch(`${getEngineUrl()}/api/ps5/convert-runtime`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host: consoleAddr(host) }),
    signal: AbortSignal.timeout(180_000),
  });
  const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok)
    throw new Error(typeof b.error === "string" && b.error ? b.error : `request failed (${res.status})`);
  if (typeof b.version !== "string" || typeof b.path !== "string" || typeof b.written !== "boolean")
    throw new Error("Invalid zstd runtime reply");
  return { version: b.version, path: b.path, written: b.written };
}

/** Puts ampr_emu on the console, on request only, so Convert on the PS5 can keep an AMPR emulator
 *  when it unpacks asset packs (the engine fetches the release the app installs into games, from
 *  its cache or the internet, checks its digest and writes it there). Answers like
 *  putZstdRuntime. */
export async function putAmprEmu(host: string): Promise<ZstdRuntimeOnConsole> {
  const res = await fetch(`${getEngineUrl()}/api/ps5/convert-ampr-emu`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host: consoleAddr(host) }),
    signal: AbortSignal.timeout(180_000),
  });
  const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok)
    throw new Error(typeof b.error === "string" && b.error ? b.error : `request failed (${res.status})`);
  if (typeof b.version !== "string" || typeof b.path !== "string" || typeof b.written !== "boolean")
    throw new Error("Invalid AMPR emulator reply");
  return { version: b.version, path: b.path, written: b.written };
}

export async function importLocalCheat(
  host: string,
  path: string,
): Promise<{ path: string }> {
  const b = await post("/api/ps5/cheats/import", {
    addr: consoleAddr(host),
    path,
  });
  if (b.ok !== true || typeof b.path !== "string")
    throw new Error(
      typeof b.error === "string" ? b.error : "Cheat import failed",
    );
  return { path: b.path };
}

/** The engine link that serves one console file as a download (GET /api/ps5/fs/get): the web UI
 *  hands it to the browser, which saves the file on the device it runs on. Read-only. */
export function consoleFileGetUrl(host: string, path: string): string {
  const q = new URLSearchParams({ addr: consoleAddr(host), path });
  return `${getEngineUrl()}/api/ps5/fs/get?${q}`;
}

/** The engine link to the PS5's own small preview of a screenshot or clip, kept by the engine. Size
 *  and time are the capture's from its list: a replaced file is another picture. */
export function captureThumbUrl(host: string, item: { path: string; size: number; mtime: number }): string {
  const q = new URLSearchParams({
    addr: consoleAddr(host),
    path: item.path,
    size: String(item.size),
    mtime: String(item.mtime),
  });
  return `${getEngineUrl()}/api/ps5/captures/thumb?${q}`;
}

/** Opens a game's Game Hub page on the PS5's screen. False: the helper on that PS5 is too old to
 *  open console links. Throws with the reason when the PS5 refuses or its firmware cannot. */
export async function openGameHub(host: string, titleId: string): Promise<boolean> {
  try {
    await post("/api/ps5/app/hub", { addr: consoleAddr(host), title_id: titleId });
    return true;
  } catch (e) {
    if (e instanceof Error && e.message === "unsupported") return false;
    throw e;
  }
}

/** The PS5's page at this phone's own address (the engine passes it on): Android lets the app load
 *  plain http from nowhere else (#1226). Its address, ending in "/". */
export async function minionRelay(host: string, port?: number): Promise<string> {
  const b = await post("/api/ps5/minion/relay", { addr: consoleAddr(host), ...(port ? { port } : {}) });
  if (typeof b.url !== "string" || !b.url.startsWith("http://127.0.0.1:")) throw new Error("no address for the PS5's page");
  return b.url;
}
