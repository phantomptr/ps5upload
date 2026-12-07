import { compareVersions } from "./versionNumbers";

/** How one package file stands against the console: what it would install is there
 *  (`installed`), an older update than the one there (`older`), not there (`missing`), or not
 *  known (`unknown`: the console was not read, or the file's kind or version is not known). */
export type PkgInstallState = "installed" | "older" | "missing" | "unknown";

/** What the console has of one title. `null` fields were not read. */
export interface TitleOnConsole {
  /** The game (its appinfo.db row) is on the console. */
  installed: boolean | null;
  /** Its installed version (`01.010.000`), when the console gave one. */
  version: string | null;
  /** The labels of its installed add-ons (`LEGOBATMANCP0001`). */
  dlcLabels: string[] | null;
}

/** The add-on label of a content ID (`UP1018-PPSA16833_00-LEGOBATMANCP0001` -> `LEGOBATMANCP0001`). */
export function addonLabelOf(contentId: string): string {
  const i = contentId.lastIndexOf("-");
  return i >= 0 ? contentId.slice(i + 1).toUpperCase() : "";
}

/**
 * Where a package file stands against what the console has of its title. `kind` is the
 * collection's (`base` / `patch` / `dlc`); a base package counts as installed whatever version the
 * console runs, since an update raises that version.
 */
export function pkgInstallState(
  pkg: { kind: string; version?: string | null; contentId?: string | null },
  t: TitleOnConsole | null | undefined,
): PkgInstallState {
  if (!t || t.installed === null) return "unknown";
  switch (pkg.kind) {
    case "base":
      return t.installed ? "installed" : "missing";
    case "patch": {
      if (!t.installed) return "missing";
      const v = (pkg.version ?? "").trim();
      if (!v || !t.version) return "unknown";
      const d = compareVersions(v, t.version);
      return d === 0 ? "installed" : d < 0 ? "older" : "missing";
    }
    case "dlc": {
      if (!t.installed) return "missing";
      const label = addonLabelOf(pkg.contentId ?? "");
      if (!label || !t.dlcLabels) return "unknown";
      return t.dlcLabels.some((l) => l.toUpperCase() === label)
        ? "installed"
        : "missing";
    }
    default:
      return "unknown";
  }
}

/** The collection's kind for a PARAM.SFO category (`gd` / `gp` / `ac`), else "". */
export function kindOfCategory(category: string | null | undefined): string {
  switch ((category ?? "").toLowerCase()) {
    case "gd":
      return "base";
    case "gp":
      return "patch";
    case "ac":
      return "dlc";
    default:
      return "";
  }
}

/** A console read of a game (`/api/games/<id>`'s entry) as `TitleOnConsole`. The engine lists
 *  as `dlc_missing` each add-on package of the collection the console lacks, so an add-on label
 *  among `dlcCopies` that is not there is installed. */
export function titleFromConsoleEntry(
  e: {
    installed: boolean;
    version?: string | null;
    dlc_missing: { content_id: string }[];
  } | null | undefined,
  dlcCopies: { content_id?: string | null }[],
): TitleOnConsole | null {
  if (!e) return null;
  const missing = new Set(e.dlc_missing.map((o) => addonLabelOf(o.content_id)));
  return {
    installed: e.installed,
    version: e.version ?? null,
    dlcLabels: e.installed
      ? dlcCopies
          .map((c) => addonLabelOf(c.content_id ?? ""))
          .filter((l) => l && !missing.has(l))
      : [],
  };
}
