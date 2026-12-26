// What the Homebrew list shows for a search and a shelf.

import type { HomebrewApp } from "../api/homebrew";

const plain = (s: string | undefined): string =>
  (s ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** The shelves there are, the fullest first. */
export function shelves(apps: readonly HomebrewApp[]): string[] {
  const n = new Map<string, number>();
  for (const a of apps) if (a.category) n.set(a.category, (n.get(a.category) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c);
}

/** Every word has to be somewhere in the name, the author, the description or the title ID. Names
 *  that match come first, then the newest. */
export function homebrewMatches(
  apps: readonly HomebrewApp[],
  query: string,
  shelf: string | null,
): HomebrewApp[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  const inName = (a: HomebrewApp) => words.length > 0 && words.every((w) => plain(a.name).includes(w));
  return apps
    .filter((a) => !shelf || a.category === shelf)
    .filter((a) => {
      const all = plain([a.name, a.author, a.description, a.id].join(" "));
      return words.every((w) => all.includes(w));
    })
    .sort((a, b) => Number(inName(b)) - Number(inName(a)) || (b.updated ?? "").localeCompare(a.updated ?? ""));
}

/** A shelf nobody named here yet, readable: "retro-tools" → "Retro tools". */
export function shelfFallback(id: string): string {
  const s = id.replace(/-/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
