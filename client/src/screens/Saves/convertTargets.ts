// Where a PS4 save can be converted to (engine save_copy.rs `convert_title`).
import type { SaveEntry } from "../../api/ps5";
import { userHex } from "./saveUsers";

export interface ConvertTarget {
  save: SaveEntry;
  /** Its game has the source's name: likely another version of the same game. */
  sameGame: boolean;
}

/** A game's name without case, ™ ® © or punctuation. */
export function comparableName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[™®©]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The same user's PS4 saves of other title IDs, those with `from`'s game name first. */
export function convertTargets(
  saves: readonly SaveEntry[],
  from: SaveEntry,
  nameOf: (titleId: string) => string | null,
): ConvertTarget[] {
  const fromName = nameOf(from.title_id.toUpperCase());
  const want = fromName ? comparableName(fromName) : null;
  const seen = new Set([from.title_id.toUpperCase()]);
  const out: ConvertTarget[] = [];
  for (const s of saves) {
    const id = s.title_id.toUpperCase();
    if (s.kind !== "ps4" || userHex(s.user_id) !== userHex(from.user_id) || seen.has(id)) continue;
    seen.add(id);
    const name = nameOf(id);
    out.push({ save: s, sameGame: want !== null && name !== null && comparableName(name) === want });
  }
  return out.sort((a, b) => Number(b.sameGame) - Number(a.sameGame) || a.save.title_id.localeCompare(b.save.title_id));
}
