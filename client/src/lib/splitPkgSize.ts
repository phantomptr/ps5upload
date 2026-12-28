// The bytes a package takes with its split parts, from a listing of the folder it is in. The
// layouts: `Game.pkg` + `Game.pkg.0`, `Game.pkg.1`… (the engine's split-set parser), `Game_0.pkg`,
// `Game_1.pkg`… (sets named by part, with a `Game_sc.pkg` at the end of some) and `Game.pkg.001`, `Game.pkg.002`… A lone package is its own
// size.
import { containerPartOf, countedPart, isFirstOfParts, NAMED_PART, SUFFIX_PART } from "./pkgParts";

export interface ListedFile {
  name: string;
  size: number;
}

/** `name`'s bytes plus its parts among `siblings` (same folder, names only, no paths). Only the
 *  lead of a set carries the parts: `Game.pkg` or `Game_0.pkg`; any other part is its own size,
 *  so a set never counts twice. */
export function splitPkgBytes(name: string, size: number, siblings: readonly ListedFile[]): number {
  let total = Math.max(0, size);
  const counted = countedPart(name);
  if (counted) {
    if (!isFirstOfParts(name, siblings)) return total;
    for (const s of siblings) {
      const m = countedPart(s.name);
      if (m && m.lead === counted.lead && m.width === counted.width && m.n > counted.n) total += Math.max(0, s.size);
    }
    return total;
  }
  const named = NAMED_PART.exec(name);
  if (/\.pkg$/i.test(name) && !named) {
    const lower = name.toLowerCase();
    for (const s of siblings) {
      const m = SUFFIX_PART.exec(s.name);
      if (m && m[1].toLowerCase() === lower) total += Math.max(0, s.size);
    }
    return total;
  }
  if (named && Number(named[2]) === 0) {
    const stem = named[1].toLowerCase();
    for (const s of siblings) {
      const m = NAMED_PART.exec(s.name);
      const later = m ? m[1].toLowerCase() === stem && Number(m[2]) > 0 : containerPartOf(s.name) === stem;
      if (later) total += Math.max(0, s.size);
    }
  }
  return total;
}
