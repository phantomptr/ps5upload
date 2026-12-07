import type { InstalledPkgArtifact } from "../../api/ps5";
import type { CollectionLocation } from "../../api/collection";

/** One add-on the console has installed for a title, as the Add-ons tab lists it. */
export interface InstalledAddon {
  /** The add-on's label: the end of its content ID (`LEGOBATMANCP0001`), else its folder. */
  label: string;
  /** Its own name: the package header's, else a copy in the collection's, else the label. */
  name: string;
  contentId: string;
  size: number;
  path: string;
  /** The extended drive it is on (`/mnt/ext1`), or "" for internal storage. */
  drive: string;
}

/** The label of a content ID (`UP1018-PPSA16833_00-LEGOBATMANCP0001` -> `LEGOBATMANCP0001`). */
export function addonLabel(contentId: string): string {
  const i = contentId.lastIndexOf("-");
  return i >= 0 ? contentId.slice(i + 1) : "";
}

/** `<root>/user/addcont/<id>/<label>/…`: the root (`/mnt/ext1`, "" internal) and the label folder. */
function placeOf(path: string): { drive: string; folder: string } {
  const m = /^(.*?)\/user\/addcont\/[^/]+\/([^/]+)\//.exec(path);
  return m ? { drive: m[1], folder: m[2] } : { drive: "", folder: "" };
}

/**
 * The add-ons among a title's installed package files (`pkgInstalledInventory`), one row per
 * add-on, sorted by name. `copies` are the game's copies in the collection: an add-on whose
 * header gave no name takes the name of a DLC package there with the same label.
 */
export function installedAddons(
  artifacts: InstalledPkgArtifact[],
  copies: CollectionLocation[] = [],
): InstalledAddon[] {
  const named = new Map<string, string>();
  for (const c of copies) {
    if (c.pkg?.kind !== "dlc" || !c.pkg.title) continue;
    const label = addonLabel(c.pkg.content_id ?? "").toUpperCase();
    if (label && !named.has(label)) named.set(label, c.pkg.title);
  }
  const rows = new Map<string, InstalledAddon>();
  for (const a of artifacts) {
    if (a.kind !== "dlc") continue;
    const { drive, folder } = placeOf(a.path);
    const label = addonLabel(a.contentId) || folder;
    if (!label) continue;
    const key = `${drive}\u0000${label.toUpperCase()}`;
    if (rows.has(key)) continue;
    rows.set(key, {
      label,
      name: (a.title ?? "").trim() || named.get(label.toUpperCase()) || label,
      contentId: a.contentId,
      size: a.size,
      path: a.path,
      drive,
    });
  }
  return [...rows.values()].sort(
    (x, y) => x.name.localeCompare(y.name) || x.label.localeCompare(y.label),
  );
}
