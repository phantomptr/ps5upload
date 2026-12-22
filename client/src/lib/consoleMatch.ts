// "Match another PS5": what one console has that another does not, and which of it can go across.
// Only compares: games are copied by the queue (state/consoleSendQueue), saves by the engine
// (api/saveShare).

import type { InstalledTitle, LibraryEntry, SaveEntry } from "../api/ps5";
import type { SendItem } from "./consoleSend";
import { isSmpMountSource } from "./mountPaths";

/** The games of one console. */
export interface ConsoleGames {
  titles: readonly InstalledTitle[];
  library: readonly LibraryEntry[];
}

export interface MissingGame {
  titleId: string;
  name: string;
  /** Its folder or disk image on the first console, which can be copied across. Null for a game
   *  installed from a package (the PS5 keeps no package to copy) or whose files were not found. */
  item: SendItem | null;
}

const id = (s: string | null | undefined) => (s ?? "").trim().toUpperCase();

/** The copy of a game to send: the one it was registered from, else a folder, else an image.
 *  Never one seen through a mount, which is an image looked into. */
function copyOf(library: readonly LibraryEntry[], title: InstalledTitle): LibraryEntry | undefined {
  const real = library.filter((e) => !isSmpMountSource(e.path));
  const source = title.source.replace(/\/+$/, "");
  const same = real.filter((e) => id(e.titleId) === id(title.titleId));
  return (
    real.find((e) => !!source && e.path === source) ?? same.find((e) => e.kind !== "image") ?? same[0]
  );
}

/** The games on `from` that `to` has neither installed nor lying on a drive, those that can be
 *  copied first. */
export function missingGames(from: ConsoleGames, to: ConsoleGames): MissingGame[] {
  const seen = new Set([
    ...to.titles.map((t) => id(t.titleId)),
    // Copied there already, only not registered yet.
    ...to.library.map((e) => id(e.titleId)),
  ]);
  const out: MissingGame[] = [];
  for (const t of from.titles) {
    const key = id(t.titleId);
    if (!key || t.system || seen.has(key)) continue;
    seen.add(key);
    const copy = copyOf(from.library, t);
    const image = copy?.kind === "image";
    out.push({
      titleId: key,
      name: t.titleName.trim() || key,
      item: copy
        ? {
            path: copy.path,
            name: copy.path.slice(copy.path.lastIndexOf("/") + 1),
            // A folder is not measured here: 0 is "not known" to the send dialog.
            size: image ? copy.size : 0,
            isDir: !image,
          }
        : null,
    });
  }
  return out.sort((a, b) => Number(!a.item) - Number(!b.item) || a.name.localeCompare(b.name));
}

/** `fromUser`'s PS5 saves of games `toUser` has no save of on the other console. A save both have
 *  is never here: which one to keep is a choice (Save Data › Keep in step). */
export function missingSaves(
  from: readonly SaveEntry[],
  fromUser: number,
  to: readonly SaveEntry[],
  toUser: number,
): SaveEntry[] {
  const mine = (l: readonly SaveEntry[], u: number) =>
    l.filter((s) => s.kind === "ps5" && s.user_id >>> 0 === u >>> 0);
  const there = new Set(mine(to, toUser).map((s) => id(s.title_id)));
  return mine(from, fromUser)
    .filter((s) => !there.has(id(s.title_id)))
    .sort((a, b) => a.title_id.localeCompare(b.title_id));
}

/** The user on the other console a user's saves most likely go to: the same name, else the only
 *  one there is. 0 when that is anyone's guess. */
export function likelyUser(
  name: string | null | undefined,
  users: readonly { uid: number; username?: string | null }[],
): number {
  const n = (name ?? "").trim().toLowerCase();
  const same = n ? users.filter((u) => (u.username ?? "").trim().toLowerCase() === n) : [];
  if (same.length === 1) return same[0].uid;
  return users.length === 1 ? users[0].uid : 0;
}
