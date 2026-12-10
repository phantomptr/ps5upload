// The payload catalogue by what a payload is for, so the list reads as a few short ones instead of
// one long one. A payload this build does not know (a newer engine's, a list the user added) goes
// last, under "Other".

export type CatalogGroupId = "start" | "kstuff" | "enablers" | "games" | "boot" | "online" | "files" | "dev" | "other";

export const CATALOG_GROUPS: ReadonlyArray<{ id: CatalogGroupId; ids: readonly string[] }> = [
  // In the order to load them.
  { id: "start", ids: ["elfldr", "kstuff-lite-drakmor", "shadowmountplus", "nanodns"] },
  { id: "kstuff", ids: ["kstuff-ng", "kstuff-echostretch"] },
  { id: "enablers", ids: ["etahen", "nexhen", "onionhen"] },
  {
    id: "games",
    ids: ["itemzflow", "cheatrunner", "garlic-savemgr", "garlic-worker", "backpork", "ps5-app-dumper", "lz4-compression", "ps5-mvfg"],
  },
  { id: "boot", ids: ["payload-manager", "webkit-autoloader"] },
  { id: "online", ids: ["remoteplay-unlock", "hush", "np-fake-signin"] },
  { id: "files", ids: ["ftpsrv", "websrv"] },
  { id: "dev", ids: ["shsrv", "klogsrv", "ps5debug-ng"] },
];

/** `list` as groups, empty ones left out. */
export function groupCatalog<P extends { id: string }>(list: readonly P[]): Array<{ id: CatalogGroupId; items: P[] }> {
  const left = new Map(list.map((p) => [p.id, p]));
  const out: Array<{ id: CatalogGroupId; items: P[] }> = [];
  for (const g of CATALOG_GROUPS) {
    const items: P[] = [];
    for (const id of g.ids) {
      const p = left.get(id);
      if (!p) continue;
      items.push(p);
      left.delete(id);
    }
    if (items.length) out.push({ id: g.id, items });
  }
  const rest = list.filter((p) => left.has(p.id));
  if (rest.length) out.push({ id: "other", items: rest });
  return out;
}
