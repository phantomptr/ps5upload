// Which copies of a game are extra: one module with no other imports, so the console page (Minion)
// uses the app's rule without pulling the app's screens and state into its bundle.

import type { CollectionGame, CollectionLocation } from "../api/collection";

/** A game's full copies beyond the largest of each release: what "Reclaimable" counts (never
 *  an add-on). Copies are one release only when they carry the same content ID, as the
 *  engine decides: a package under the game's ID with another content ID (a DLC read as a
 *  game) is never offered for the Trash (#638). A copy with no content ID (an archive) is
 *  counted with the largest release, as the engine does. */
export function extraCopies(
  g: Pick<CollectionGame, "locations">,
): CollectionLocation[] {
  const sets = new Map<string, CollectionLocation[]>();
  const unknown: CollectionLocation[] = [];
  for (const l of g.locations) {
    if (l.pkg?.kind === "patch" || l.pkg?.kind === "dlc") continue;
    const cid = (l.pkg?.content_id ?? "").trim().toUpperCase();
    if (!cid) unknown.push(l);
    else sets.set(cid, [...(sets.get(cid) ?? []), l]);
  }
  const groups = [...sets.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, ls]) => ls);
  if (unknown.length) {
    let largest = -1;
    groups.forEach((ls, i) => {
      if (largest < 0 || ls.length > groups[largest].length) largest = i;
    });
    if (largest < 0) groups.push(unknown);
    else groups[largest] = groups[largest].concat(unknown);
  }
  return groups.flatMap((ls) =>
    [...ls].sort((a, b) => b.size_bytes - a.size_bytes).slice(1),
  );
}
