import type { CollectionLocation, CollectionOffer } from "../../api/collection";
import type { ExternalPkg, PkgConsoleMetadata } from "../../api/ps5";
import type { PkgEntry } from "../../state/pkgLibrary";
import type { InstallRequest } from "../../state/consoleQueueBridge";
import { compareVersions } from "../../lib/versionNumbers";
import { addonLabel, type InstalledAddon } from "./installedAddons";

/** Where a package for this game sits, nearest to the console first. */
export type PackageSourceKind = "console" | "library" | "computer";

/** One file that installs an add-on or an update. */
export type PackageSource =
  | {
      kind: "console";
      /** The drive it is on (`/mnt/usb1`). */
      drive: string;
      version: string;
      size: number;
      path: string;
      pkg: ExternalPkg;
    }
  | {
      kind: "library";
      version: string;
      size: number;
      path: string;
      entry: PkgEntry;
    }
  | {
      kind: "computer";
      version: string;
      size: number;
      path: string;
      offer: CollectionOffer;
    };

/** The queue request installing `s` makes (GamePackages' `install`), so its row can find that
 *  install in the queue. */
export function sourceRequest(s: PackageSource): InstallRequest {
  switch (s.kind) {
    case "library":
      return { via: "library", path: s.entry.path };
    case "console":
      return { via: "external", pkg: s.pkg };
    case "computer":
      return { via: "stream", source: s.offer.path };
  }
}

const ORDER: Record<PackageSourceKind, number> = {
  console: 0,
  library: 1,
  computer: 2,
};

/** Newest version first; at one version, the copy nearest the console first. */
export function sortSources(sources: PackageSource[]): PackageSource[] {
  return [...sources].sort(
    (a, b) =>
      compareVersions(b.version, a.version) ||
      ORDER[a.kind] - ORDER[b.kind] ||
      a.path.localeCompare(b.path),
  );
}

/** The kinds a list of sources covers, in order and once each ("есть на: …"). */
export function sourceKinds(sources: PackageSource[]): PackageSourceKind[] {
  const seen = new Set(sources.map((s) => s.kind));
  return (["console", "library", "computer"] as const).filter((k) =>
    seen.has(k),
  );
}

const CONTENT_ID = /[A-Z]{2}\d{4}-[A-Z]{4}\d{5}_\d{2}-[A-Z0-9]{16}/i;

/** A package's content ID: its header's, else the one in its file name, else "". */
export function contentIdOf(name: string, header?: string): string {
  if (header?.trim()) return header.trim();
  const m = CONTENT_ID.exec(name);
  return m ? m[0].toUpperCase() : "";
}

/** `dlc` / `patch` / `base` for a PARAM.SFO category (`ac` / `gp` / `gd`), else "". */
function kindOfCategory(category: string | undefined): string {
  switch ((category ?? "").toLowerCase()) {
    case "ac":
      return "dlc";
    case "gp":
      return "patch";
    case "gd":
      return "base";
    default:
      return "";
  }
}

export interface FoundPackage {
  /** `dlc` | `patch` | `base` | "" (not known). */
  kind: string;
  contentId: string;
  title: string;
  source: PackageSource;
}

/** A game's copy in the collection as the offer the install queue takes. */
export function offerOfCopy(c: CollectionLocation): CollectionOffer {
  const kind = c.pkg?.kind ?? "";
  return {
    path: c.absolute_path,
    name: c.name,
    version: c.pkg?.version ?? "",
    content_id: c.pkg?.content_id ?? "",
    title: c.pkg?.title ?? "",
    size_bytes: c.size_bytes,
    category: kind === "dlc" ? "ac" : kind === "patch" ? "gp" : "gd",
  };
}

/**
 * Every package file this game has where ps5upload can see one: the console's USB/extended drives
 * (`external`, with `meta` read from their headers where it came back), ps5upload's own package
 * library on the console (`library`) and the collection on the computer (`copies`). Only complete,
 * readable collection packages count: the rest cannot be installed.
 */
export function foundPackages(
  titleId: string,
  input: {
    external?: ExternalPkg[];
    meta?: Record<string, PkgConsoleMetadata>;
    library?: PkgEntry[];
    copies?: CollectionLocation[];
  },
): FoundPackage[] {
  const id = titleId.toUpperCase();
  const out: FoundPackage[] = [];
  for (const p of input.external ?? []) {
    const m = input.meta?.[p.path];
    const tid = (m?.titleId || p.titleId || "").toUpperCase();
    if (tid !== id) continue;
    out.push({
      kind: kindOfCategory(m?.category),
      contentId: contentIdOf(p.name, m?.contentId || p.contentId),
      title: m?.title ?? "",
      source: {
        kind: "console",
        drive: p.drive,
        version: m?.appVer ?? "",
        size: p.size,
        path: p.path,
        pkg: p,
      },
    });
  }
  for (const e of input.library ?? []) {
    if ((e.titleId ?? "").toUpperCase() !== id) continue;
    out.push({
      kind: kindOfCategory(e.category),
      contentId: contentIdOf(e.originalName || e.name, e.contentId),
      title: e.title ?? "",
      source: {
        kind: "library",
        version: e.appVer ?? "",
        size: e.size,
        path: e.path,
        entry: e,
      },
    });
  }
  for (const c of input.copies ?? []) {
    const p = c.pkg;
    if (c.type !== "pkg" || !p || p.error || p.complete === false) continue;
    if (p.kind !== "dlc" && p.kind !== "patch") continue;
    const offer = offerOfCopy(c);
    out.push({
      kind: p.kind,
      contentId: contentIdOf(c.name, p.content_id),
      title: p.title ?? "",
      source: {
        kind: "computer",
        version: offer.version,
        size: c.size_bytes,
        path: c.absolute_path,
        offer,
      },
    });
  }
  return out;
}

/** One add-on of the game: installed or not, with every file that installs it. */
export interface AddonRow {
  label: string;
  name: string;
  installed: InstalledAddon | null;
  /** Newest first, nearest first. */
  sources: PackageSource[];
}

/**
 * The game's add-ons, one row per add-on label: the installed ones (`installed`, from the
 * console) and the ones only a package file has. A file whose kind is not known yet (its header
 * not read) counts as an add-on when its content ID names one the console or another file has as
 * an add-on, so a slow header read does not drop a row that is already known.
 */
export function addonRows(
  installed: InstalledAddon[],
  found: FoundPackage[],
): { installed: AddonRow[]; missing: AddonRow[] } {
  const rows = new Map<string, AddonRow>();
  for (const a of installed) {
    const key = a.label.toUpperCase();
    if (!rows.has(key))
      rows.set(key, { label: a.label, name: a.name, installed: a, sources: [] });
  }
  const dlcLabels = new Set(rows.keys());
  for (const f of found)
    if (f.kind === "dlc") dlcLabels.add(addonLabel(f.contentId).toUpperCase());
  for (const f of found) {
    const label = addonLabel(f.contentId);
    if (!label) continue;
    const key = label.toUpperCase();
    if (f.kind !== "dlc" && !(f.kind === "" && dlcLabels.has(key))) continue;
    let row = rows.get(key);
    if (!row) {
      row = { label, name: "", installed: null, sources: [] };
      rows.set(key, row);
    }
    if (!row.name && f.title.trim()) row.name = f.title.trim();
    if (!row.sources.some((s) => s.path === f.source.path))
      row.sources.push(f.source);
  }
  const all = [...rows.values()].map((r) => ({
    ...r,
    name: r.name || r.label,
    sources: sortSources(r.sources),
  }));
  all.sort(
    (x, y) => x.name.localeCompare(y.name) || x.label.localeCompare(y.label),
  );
  return {
    installed: all.filter((r) => r.installed),
    missing: all.filter((r) => !r.installed),
  };
}

/** How an update package stands against the version the console has. */
export type UpdateState = "installed" | "newer" | "older" | "unknown";

export interface UpdateRow {
  version: string;
  state: UpdateState;
  /** Nearest first. */
  sources: PackageSource[];
}

/**
 * The game's update packages, one row per version, newest first, each against the version the
 * console has (`consoleVersion`; null or "" when it was not read or the game is not installed).
 */
export function updateRows(
  found: FoundPackage[],
  consoleVersion: string | null | undefined,
): UpdateRow[] {
  const rows = new Map<string, UpdateRow>();
  for (const f of found) {
    if (f.kind !== "patch") continue;
    const v = f.source.version;
    const key = v ? v.replace(/^0+(?=\d)/g, "") : `?${f.source.path}`;
    let row = [...rows.values()].find(
      (r) => r.version && v && compareVersions(r.version, v) === 0,
    );
    if (!row) {
      row = { version: v, state: "unknown", sources: [] };
      rows.set(key, row);
    }
    if (!row.sources.some((s) => s.path === f.source.path))
      row.sources.push(f.source);
  }
  const have = (consoleVersion ?? "").trim();
  const out = [...rows.values()].map((r) => {
    let state: UpdateState = "unknown";
    if (have && r.version) {
      const d = compareVersions(r.version, have);
      state = d === 0 ? "installed" : d > 0 ? "newer" : "older";
    }
    return { ...r, state, sources: sortSources(r.sources) };
  });
  return out.sort((a, b) => compareVersions(b.version, a.version));
}
