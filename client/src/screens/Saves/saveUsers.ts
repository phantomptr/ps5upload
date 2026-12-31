// Which console user a save belongs to, by name, and where that user's USB backups live.
//
// Saves sit under /user/home/<uid hex>/…; the helper reports `user_id` as a signed 32-bit
// number and the profile list (`profileInfo`) names every local user. On a shared console the
// Save data screen shows one user's saves at a time and labels them by name.
//
// USB backups used to be `<base>/<title_id>/<timestamp>/<title_id>.zip` for every user, so
// "Restore all from USB" on a shared console could put one user's latest backup into another
// user's save of the same game. New backups go to `<base>/<title_id>/<name>-<uid hex>/<timestamp>/`.
import type { ProfileUser, SaveEntry } from "../../api/ps5";

/** The 8-digit lowercase hex of a user id, as in /user/home/<hex>. */
export function userHex(id: number): string {
  return (id >>> 0).toString(16).padStart(8, "0");
}

/** The local user's name for `id`, or null when the console didn't name it. */
export function userName(id: number, users: readonly ProfileUser[]): string | null {
  const hex = userHex(id);
  const u = users.find((x) => userHex(x.uid) === hex);
  const name = u?.username.trim();
  return name ? name : null;
}

/** The users that own at least one save, named where possible, in first-seen order. */
export function saveOwners(
  saves: readonly SaveEntry[],
  users: readonly ProfileUser[],
): Array<{ id: number; name: string | null }> {
  const seen = new Map<string, { id: number; name: string | null }>();
  for (const s of saves) {
    const hex = userHex(s.user_id);
    if (!seen.has(hex)) seen.set(hex, { id: s.user_id, name: userName(s.user_id, users) });
  }
  return [...seen.values()];
}

/** "all", or the hex of the user whose saves are shown. */
export type UserFilter = "all" | string;

/** The starting filter: the user at the console when they own saves, else every user. */
export function defaultUserFilter(saves: readonly SaveEntry[], foregroundUid: number): UserFilter {
  if (!foregroundUid) return "all";
  const hex = userHex(foregroundUid);
  return saves.some((s) => userHex(s.user_id) === hex) ? hex : "all";
}

export function filterSaves(saves: readonly SaveEntry[], filter: UserFilter): SaveEntry[] {
  return filter === "all" ? [...saves] : saves.filter((s) => userHex(s.user_id) === filter);
}

/** A name made safe for a file or folder name on exFAT/FAT32 and every host OS. */
export function safeName(name: string): string {
  const visible = Array.from(name, (c) => (c.charCodeAt(0) < 32 ? "_" : c)).join("");
  return visible
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 40)
    .trim();
}

/** This user's backup folder name under `<base>/<title_id>/`. */
export function usbUserDir(id: number, name: string | null): string {
  const safe = name ? safeName(name) : "";
  return safe ? `${safe}-${userHex(id)}` : userHex(id);
}

/** The default .zip name for a backup on this computer: `PPSA01234-Game Name-User[-stamp].zip`. */
export function backupZipName(
  titleId: string,
  name: string | null,
  stamp?: string,
  gameName?: string | null,
): string {
  const who = name ? safeName(name) : "";
  const game = gameName ? safeName(gameName.replace(/[™®©]/g, "")).slice(0, 60).trim() : "";
  return [titleId, game, who, stamp].filter(Boolean).join("-") + ".zip";
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}_\d{6}$/;

/**
 * The newest USB backup of a title for one user, as a path relative to `<base>/<title_id>/`.
 *
 * `listDir(rel)` lists folder names under `<base>/<title_id>/<rel>` ("" = the title folder).
 * The user's own folder wins (matched by uid, so a renamed user still finds it). Backups from
 * before per-user folders (timestamps straight under the title) are used only when
 * `onlyUserOfTitle` — this user is the only one with a save of the title on the console — since
 * nothing says whose they are.
 *
 * `holdsZip(rel)`: whether that folder has the backup's zip. One cut short (the drive pulled out,
 * the PS5 off) leaves the newest folder without it, and the good one before it is the newest.
 */
export async function latestUsbBackup(
  listDir: (rel: string) => Promise<string[]>,
  id: number,
  onlyUserOfTitle: boolean,
  holdsZip: (rel: string) => Promise<boolean>,
): Promise<string | null> {
  const newest = async (names: string[], dir: string): Promise<string | null> => {
    for (const n of names.filter((x) => TIMESTAMP.test(x)).sort().reverse()) {
      if (await holdsZip(dir + n)) return dir + n;
    }
    return null;
  };
  const hex = userHex(id);
  const top = await listDir("");
  const mine = top.find((n) => n.toLowerCase() === hex || n.toLowerCase().endsWith(`-${hex}`));
  const own = mine ? await newest(await listDir(mine), `${mine}/`) : null;
  if (own || !onlyUserOfTitle) return own;
  return newest(top, "");
}

/** A user folder's name under `<base>/<title_id>/`: `<name>-<uid hex>` or just `<uid hex>`. */
export function parseUsbUserDir(dir: string): { hex: string; name: string | null } | null {
  const m = /^(?:(.*)-)?([0-9a-fA-F]{8})$/.exec(dir);
  if (!m) return null;
  const name = m[1]?.trim();
  return { hex: m[2].toLowerCase(), name: name ? name : null };
}

/** A backup found on the USB drive: `<base>/<titleId>/<rel>/<titleId>.zip`. */
export interface UsbBackup {
  titleId: string;
  /** Relative to `<base>/<titleId>/`: `<user dir>/<stamp>`, or `<stamp>` for one made before
   *  backups had a folder per user. */
  rel: string;
  stamp: string;
  /** The hex id of the user whose save it is, from its folder; null when nothing says. */
  ownerHex: string | null;
  /** The name that user had when the backup was made, from its folder. */
  ownerName: string | null;
}

/** Whether a backup's folder has its zip. One that was cut short (the drive pulled out, the PS5
 *  off) has none, or an empty one. */
export function holdsBackupZip(folder: readonly { name: string; kind: string; size: number }[], titleId: string): boolean {
  return folder.some((e) => e.name === `${titleId}.zip` && e.kind !== "dir" && e.size > 0);
}

/** A title folder's name: four capitals and five digits (PPSA01234, CUSA01234). */
const TITLE_DIR = /^[A-Z]{4}\d{5}$/;

/**
 * Every backup on the USB drive, of every game and every user, newest first within a game.
 *
 * `listDir(rel)` lists folder names under `<base>/<rel>` ("" = the base). Nothing here is
 * filtered by the users the console has now: after a factory reset every user has a new id, so a
 * backup's user is often one this console no longer has, and it still has to be found.
 * `titleId` limits the search to one game.
 */
export async function listUsbBackups(
  listDir: (rel: string) => Promise<string[]>,
  titleId?: string,
): Promise<UsbBackup[]> {
  const titles = titleId ? [titleId] : (await listDir("")).filter((n) => TITLE_DIR.test(n)).sort();
  const out: UsbBackup[] = [];
  for (const t of titles) {
    const found: UsbBackup[] = [];
    for (const n of await listDir(t)) {
      if (TIMESTAMP.test(n)) {
        found.push({ titleId: t, rel: n, stamp: n, ownerHex: null, ownerName: null });
        continue;
      }
      const who = parseUsbUserDir(n);
      if (!who) continue;
      for (const s of await listDir(`${t}/${n}`)) {
        if (TIMESTAMP.test(s)) {
          found.push({ titleId: t, rel: `${n}/${s}`, stamp: s, ownerHex: who.hex, ownerName: who.name });
        }
      }
    }
    found.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0));
    out.push(...found);
  }
  return out;
}

/** Whose a USB backup is, as far as this console can tell: a user it has now, a user it no
 *  longer has (another account: a factory reset makes new ones), or nobody known. */
export type UsbBackupOwner =
  | { kind: "here"; uid: number; name: string | null }
  | { kind: "other"; hex: string; name: string | null }
  | { kind: "unknown" };

export function usbBackupOwner(b: UsbBackup, users: readonly ProfileUser[]): UsbBackupOwner {
  if (!b.ownerHex) return { kind: "unknown" };
  const u = users.find((x) => userHex(x.uid) === b.ownerHex);
  return u
    ? { kind: "here", uid: u.uid, name: userName(u.uid, users) ?? b.ownerName }
    : { kind: "other", hex: b.ownerHex, name: b.ownerName };
}

/** Where `uid`'s save of `titleId` goes when they have none yet. */
export function newSavePath(uid: number, titleId: string): string {
  const dir = titleId.toUpperCase().startsWith("CUSA") ? "savedata" : "savedata_prospero";
  return `/user/home/${userHex(uid)}/${dir}/${titleId}`;
}

/** A user a USB backup can be restored to, with their save of the game if they have one. */
export interface UsbRestoreTarget {
  uid: number;
  name: string | null;
  save: SaveEntry | null;
  /** As {@link ProfileUser.activated}: missing when it isn't known. */
  activated?: boolean;
}

/** The users a USB backup can be restored to: every local user (and any other owner of a save,
 *  should the profile list miss one), each with their save of the game if they have one; those
 *  with one first. Unlike Copy to another user, the backup's own user is a target too. */
export function usbRestoreTargets(
  users: readonly ProfileUser[],
  saves: readonly SaveEntry[],
  titleId: string,
): UsbRestoreTarget[] {
  const title = titleId.toUpperCase();
  const onConsole = (s: SaveEntry) => s.kind === "ps5" || s.kind === "ps4";
  const seen = new Map<string, UsbRestoreTarget>();
  const add = (uid: number) => {
    const hex = userHex(uid);
    if (hex === "00000000" || seen.has(hex)) return;
    const save =
      saves.find((s) => onConsole(s) && userHex(s.user_id) === hex && s.title_id.toUpperCase() === title) ?? null;
    seen.set(hex, { uid, name: userName(uid, users), save, activated: users.find((u) => userHex(u.uid) === hex)?.activated });
  };
  for (const u of users) add(u.uid);
  for (const s of saves) if (onConsole(s)) add(s.user_id);
  const all = [...seen.values()];
  return [...all.filter((t) => t.save), ...all.filter((t) => !t.save)];
}
