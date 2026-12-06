// Which copies of a game are extra: one module with no other imports, so the console page (Minion)
// uses the app's rule without pulling the app's screens and state into its bundle.

import type { CollectionGame, CollectionLocation } from "../api/collection";

/** The engine's `normalize_version`: "01.000.300" and "1.0.300" are one version. */
function normalVersion(v: string | undefined): string {
  return (v ?? "")
    .trim()
    .split(".")
    .map((s) => s.trim())
    .map((s, i) => (/^\d+$/.test(s) && (i === 0 || s.length > 2) ? s.replace(/^0+/, "") || "0" : s))
    .filter((s) => s !== "")
    .join(".");
}

/** The largest list, the first on a tie; -1 when there is none. */
function largest(groups: CollectionLocation[][]): number {
  let at = -1;
  groups.forEach((ls, i) => {
    if (at < 0 || ls.length > groups[at].length) at = i;
  });
  return at;
}

/** `extra` joins the largest of `groups` (or is one of its own when there is none). */
function joinLargest(groups: CollectionLocation[][], extra: CollectionLocation[]): void {
  if (!extra.length) return;
  const at = largest(groups);
  if (at < 0) groups.push(extra);
  else groups[at] = groups[at].concat(extra);
}

/** A location the engine counts as a full copy: not an add-on, and not an item read as no
 *  kind at all (a package not read yet, cut short, or no package): that is not known to be
 *  the game (#1093). An archive, which is never read, still counts. */
function isCopy(l: CollectionLocation): boolean {
  if (!l.pkg) return true;
  const k = l.pkg.kind ?? "";
  return k !== "patch" && k !== "dlc" && k !== "";
}

/** A `zip`, `7z` or `rar`: never read, so it names nothing. */
function isArchive(l: CollectionLocation): boolean {
  return !l.pkg && (l.type === "zip" || l.type === "7z" || l.type === "rar");
}

/** The engine's `archive_too_small` (#1093): an archive under a quarter of the game's largest
 *  other copy is not the game (game data barely compresses) but an add-on pack or an unlock kept
 *  beside it, so it is never an extra copy to remove. */
function archiveTooSmall(l: CollectionLocation, biggest: number): boolean {
  return isArchive(l) && l.size_bytes < Math.floor(biggest / 4);
}

/** A game's full copies, one list per release, as the engine's `group::copy_sets` makes them
 *  (docs/library-rules.md): copies are one release only when they carry the same content ID and
 *  version. A package under the game's ID with another content ID (a DLC read as a game) is
 *  another release (#638), as is one at another version (an update built as a whole package,
 *  #1093). A copy with no version joins the version stored most; one with no content ID (an
 *  archive) is counted with the largest release. Add-ons and archives too small to be the game
 *  are in none. The game's copy count is the longest list. */
export function copySets(g: Pick<CollectionGame, "locations">): CollectionLocation[][] {
  const sets = new Map<string, CollectionLocation[]>();
  const unknown: CollectionLocation[] = [];
  let biggest = 0;
  for (const l of g.locations)
    if (isCopy(l) && !isArchive(l)) biggest = Math.max(biggest, l.size_bytes);
  for (const l of g.locations) {
    if (!isCopy(l) || archiveTooSmall(l, biggest)) continue;
    const cid = (l.pkg?.content_id ?? "").trim().toUpperCase();
    if (!cid) unknown.push(l);
    else sets.set(cid, [...(sets.get(cid) ?? []), l]);
  }
  const byId = [...sets.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, ls]) => ls);
  const groups: CollectionLocation[][] = [];
  for (const ls of byId) {
    const versions = new Map<string, CollectionLocation[]>();
    const blank: CollectionLocation[] = [];
    for (const l of ls) {
      const v = normalVersion(l.pkg?.version);
      if (!v) blank.push(l);
      else versions.set(v, [...(versions.get(v) ?? []), l]);
    }
    const own = [...versions.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([, vs]) => vs);
    joinLargest(own, blank);
    groups.push(...own);
  }
  joinLargest(groups, unknown);
  return groups;
}

/** A game's full copies beyond the largest of each release ([`copySets`]): what "Reclaimable"
 *  counts (never an add-on). */
export function extraCopies(
  g: Pick<CollectionGame, "locations">,
): CollectionLocation[] {
  return copySets(g).flatMap((ls) =>
    [...ls].sort((a, b) => b.size_bytes - a.size_bytes).slice(1),
  );
}

/** A game's releases with more than one full copy ([`copySets`]), each list largest first:
 *  where duplicate cleanup has something to offer. */
export function duplicateSets(
  g: Pick<CollectionGame, "locations">,
): CollectionLocation[][] {
  return copySets(g)
    .filter((ls) => ls.length > 1)
    .map((ls) => [...ls].sort((a, b) => b.size_bytes - a.size_bytes));
}

/** A copy's content hash when one is known ("" or null: not known). */
export type HashOf = (l: CollectionLocation) => string | null | undefined;

/** Whether duplicate cleanup may keep one of `copies` by itself (#1096): only when they are the
 *  same bytes, so it does not matter which one stays. That needs one kind, one size and the same
 *  known content hash for every copy. A package beside a game image, two sizes, or any copy whose
 *  hash is not known: the user picks the copy to keep. Neither the app nor the console page has a
 *  hash of a whole copy today, so both ask; a caller that has hashes passes `hashOf`. */
export function identicalCopies(
  copies: CollectionLocation[],
  hashOf: HashOf = () => null,
): boolean {
  if (copies.length < 2) return false;
  const [first] = copies;
  const want = (hashOf(first) ?? "").trim().toLowerCase();
  if (!want) return false;
  return copies.every(
    (l) =>
      l.type === first.type &&
      l.size_bytes === first.size_bytes &&
      (hashOf(l) ?? "").trim().toLowerCase() === want,
  );
}
