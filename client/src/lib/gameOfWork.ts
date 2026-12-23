// Which game a running job is about, so it can be shown with that game's picture. A job carries a
// label ("Copper Canyon.pkg") and often a path; the Collection knows games by title ID and name.

const ID = /(?:PPSA|CUSA)\d{5}/i;

/** A name as it is compared: no folder, file ending, brackets or punctuation, in lower case. */
export function workName(text: string): string {
  const base = text.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return base
    .replace(/\.(?:f?pkg|exfat|ffpfsc?|ffpkg|zip|rar|7z)(?:\.\d{1,3})?$/i, "")
    .replace(/[([{].*?[)\]}]/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The game among `games` that `texts` (label, path, details, best first) name, or null. By title
 *  ID; else by its whole name, alone or followed by something ("copper canyon update 01 02"). A
 *  short name has to match alone: "Go" is not every upload that starts with "go". */
export function gameOfWork<G extends { game_id: string; title: string }>(
  texts: ReadonlyArray<string | null | undefined>,
  games: readonly G[],
): G | null {
  const said = texts.filter((t): t is string => !!t);
  for (const t of said) {
    const id = ID.exec(t)?.[0].toUpperCase();
    const hit = id && games.find((g) => g.game_id.toUpperCase() === id);
    if (hit) return hit;
  }
  let best: G | null = null;
  let length = 0;
  for (const t of said) {
    const name = workName(t);
    if (!name) continue;
    for (const g of games) {
      const title = workName(g.title);
      if (!title || title.length <= length) continue;
      if (name === title || (title.length >= 5 && name.startsWith(`${title} `))) {
        best = g;
        length = title.length;
      }
    }
    if (best) return best;
  }
  return null;
}
