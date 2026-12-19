/** TorBox on the console: the library list and the rules for sending a file to the PS5. */

/** The three kinds of download TorBox keeps, as the web UI's routes name them. */
export type TorboxKind = "torrents" | "webdl" | "usenet";

export const TORBOX_KINDS: readonly TorboxKind[] = ["torrents", "webdl", "usenet"];

/** Where a file sent from TorBox lands on the PS5. The page makes the folder first. */
export const TORBOX_DIR = "/data/torbox";

export interface TorboxFile {
  id: number;
  name: string;
  size: number;
}

export interface TorboxItem {
  id: number;
  name: string;
  finished: boolean;
  files: TorboxFile[];
}

/** The answer of /api/torbox/signin/start: the code the user types on TorBox's page. */
export interface TorboxSignin {
  user_code: string;
  verify_url: string;
  expires_in: number;
  interval: number;
}

/** What the sign-in poll says. */
export type TorboxPoll = "pending" | "slow_down" | "expired" | "denied" | "signed_in";

/** The items TorBox's library answer ({"success", "data": [...]}) holds. Malformed entries are skipped. */
export function parseLibrary(body: unknown): TorboxItem[] {
  const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) return [];
  const items: TorboxItem[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    if (typeof o.id !== "number" || typeof o.name !== "string") continue;
    const files: TorboxFile[] = [];
    if (Array.isArray(o.files)) {
      for (const f of o.files) {
        if (!f || typeof f !== "object") continue;
        const g = f as Record<string, unknown>;
        if (typeof g.id !== "number" || typeof g.name !== "string") continue;
        files.push({ id: g.id, name: g.name, size: typeof g.size === "number" ? g.size : 0 });
      }
    }
    items.push({ id: o.id, name: o.name, finished: o.download_finished === true, files });
  }
  return items;
}

/** A package file: the only kind the PS5 is sent from TorBox (as on the PC app). */
export function isPackage(name: string): boolean {
  return /\.pkg$/i.test(name);
}

/** Why a file can or cannot be sent to the PS5 yet. */
export type SendState = "send" | "unfinished" | "notPackage";

export function sendState(item: TorboxItem, file: TorboxFile): SendState {
  if (!item.finished) return "unfinished";
  if (!isPackage(file.name)) return "notPackage";
  return "send";
}

/** Seconds between two sign-in polls, longer after TorBox asks to slow down (at most 30 s). */
export function nextPollMs(intervalS: number, slowDowns: number): number {
  const base = Math.max(1, intervalS) + slowDowns * 5;
  return Math.min(base, 30) * 1000;
}
