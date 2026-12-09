/**
 * The Games grid (#1073): the console's installed titles and the Library's games (shares and the
 * console's drives, grouped by group.ts) in ONE list, one card per game, each saying whether it is
 * installed, has a newer update in the library, is being installed, or is not installed.
 *
 * No I/O here (tested directly). Versions compare by their numbers (lib/versionNumbers).
 */
import { compareVersions } from "../../lib/versionNumbers";
import type { Queue, QueueItem } from "../queue/queue";
import { ALL_PLACES, platformKept, platformOf, type GameGroup, type Part } from "./group";

/** What this console has of a title. `name` is the console's own name for it ("" when unknown). */
export interface InstalledTitle {
  version: string | null;
  name?: string;
}

/** One card of the grid: a library game (with or without an installed copy), or an installed title the library has no copy of. */
export interface StoreGame {
  key: string;
  title: string;
  titleId: string;
  platform: "ps4" | "ps5" | "";
  /** The library's game, null for an installed title it has no copy of. */
  group: GameGroup | null;
  /** The console's copy, null when it is not installed (or when that is not known). */
  installed: InstalledTitle | null;
}

export type Badge =
  | { kind: "installing"; pct: number | null }
  | { kind: "queued" }
  | { kind: "update"; from: string; to: string }
  | { kind: "installed"; version: string | null }
  | { kind: "not_installed" }
  /** Whether it is installed is not known yet (the console's list was not read). */
  | { kind: "unknown" };

export type ShowFilter = "all" | "installed" | "not_installed" | "updates";

const TITLE_PLATFORM = (id: string): "ps4" | "ps5" | "" => (id.startsWith("CUSA") ? "ps4" : id.startsWith("PPSA") ? "ps5" : "");

/**
 * The grid's games: every library group, with its installed copy joined by title id, then every
 * installed title no group names (only when the whole library is shown: an installed title is not
 * "on" a share or a drive). Sorted by title. `installed` null: not read, nothing is joined.
 */
export function mergeStore(groups: readonly GameGroup[], installed: ReadonlyMap<string, InstalledTitle> | null, place: string = ALL_PLACES): StoreGame[] {
  const out: StoreGame[] = [];
  const named = new Set<string>();
  for (const g of groups) {
    if (g.titleId) named.add(g.titleId);
    out.push({ key: g.key, title: g.title, titleId: g.titleId, platform: platformOf(g), group: g, installed: (g.titleId && installed?.get(g.titleId)) || null });
  }
  if (installed && place === ALL_PLACES) {
    for (const [id, inst] of Array.from(installed.entries())) {
      if (named.has(id)) continue;
      out.push({ key: `app:${id}`, title: inst.name || id, titleId: id, platform: TITLE_PLATFORM(id), group: null, installed: inst });
    }
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

/** The newest update package of the game in the library (its part), or null. */
export function newestUpdatePart(g: GameGroup | null, withBackports = true): Part | null {
  if (!g) return null;
  let best: Part | null = null;
  for (const p of g.parts) {
    if (p.role !== "update" || p.entry.kind !== "pkg" || !p.entry.version) continue;
    if (!withBackports && p.backport) continue;
    if (!best || compareVersions(p.entry.version, best.entry.version) > 0) best = p;
  }
  return best;
}

/** The game's full copy as a package (an install source), the one with the highest version; null when it has none. */
export function basePackage(g: GameGroup | null): Part | null {
  if (!g) return null;
  let best: Part | null = null;
  for (const p of g.parts) {
    if (p.role !== "base" || p.entry.kind !== "pkg") continue;
    if (!best || compareVersions(p.entry.version, best.entry.version) > 0) best = p;
  }
  return best;
}

/** The version a card shows: the installed one, else the library's newest (update, then full copy). */
export function cardVersion(s: StoreGame): string {
  if (s.installed?.version) return s.installed.version;
  const up = newestUpdatePart(s.group);
  if (up) return up.entry.version;
  const base = s.group?.parts.find((p) => p.role === "base" && p.entry.version);
  return base?.entry.version ?? "";
}

/** The queue's unfinished install of one of the game's parts (the running one first), or null. */
export function installItemFor(s: StoreGame, queue: Queue | null): QueueItem | null {
  if (!queue || !s.group) return null;
  const keys = new Set(s.group.parts.map((p) => p.entry.key));
  let pending: QueueItem | null = null;
  for (const i of queue.items) {
    if (i.kind !== "install" || !keys.has(i.key)) continue;
    if (i.state === "running") return i;
    if (i.state === "pending" && !pending) pending = i;
  }
  return pending;
}

/**
 * What the library has that is newer than the installed copy (#1073): its newest update package, or a
 * full copy with a higher version, which replaces the installed game (Sony removes it first). The
 * higher of the two; an update when they are the same version (nothing is removed then). Null when
 * the installed version is not known or nothing is newer.
 */
export interface Upgrade {
  part: Part;
  /** A full copy: the installed game is removed first. */
  replace: boolean;
  from: string;
  to: string;
}

/** Whether an update kept as a backport (named or filed as one) counts as an update of the
 *  installed game (#1096). Off by default: a backport is for older firmware, so it is not suggested
 *  unless the Library's "Backports count as updates" is on (Library sets this from its saved
 *  view). Its own row still installs it. */
let backportUpdates = false;
export function setBackportUpdates(on: boolean): void {
  backportUpdates = on;
}

export function upgradeOf(s: Pick<StoreGame, "group" | "installed">): Upgrade | null {
  const have = s.installed?.version;
  if (!have) return null;
  const up = newestUpdatePart(s.group, backportUpdates);
  const base = basePackage(s.group); // a whole-game backport is never the base (roleOf)
  const upNewer = up && compareVersions(up.entry.version, have) > 0 ? up : null;
  const baseNewer = base && base.entry.version && compareVersions(base.entry.version, have) > 0 ? base : null;
  if (upNewer && (!baseNewer || compareVersions(upNewer.entry.version, baseNewer.entry.version) >= 0)) {
    return { part: upNewer, replace: false, from: have, to: upNewer.entry.version };
  }
  if (baseNewer) return { part: baseNewer, replace: true, from: have, to: baseNewer.entry.version };
  return null;
}

/**
 * What a part's own Install does (#1073): installs it, replaces the installed game with it (a full
 * copy with a higher version), or is refused because the game is installed already (a full copy of
 * the same or a lower version, or one whose versions are not known: `version` the installed one).
 * Updates and add-ons always install; so does anything while the console's list is not read.
 */
export type PartOffer =
  | { kind: "install" }
  | { kind: "replace"; from: string; to: string }
  /** #1096: the installed version itself: Reinstall (the installed copy is removed first, as for a newer one) */
  | { kind: "same"; version: string }
  | { kind: "installed"; version: string | null };

export function partOffer(part: Part, installed: InstalledTitle | null): PartOffer {
  if (part.role !== "base" || part.entry.kind !== "pkg" || !installed) return { kind: "install" };
  const have = installed.version;
  if (have && part.entry.version) {
    const c = compareVersions(part.entry.version, have);
    if (c > 0) return { kind: "replace", from: have, to: part.entry.version };
    if (c === 0) return { kind: "same", version: have };
  }
  return { kind: "installed", version: have };
}

/** An add-on's label, the end of its content id (`UP9000-PPSA01650_00-DLC0000000000001` ->
 *  `DLC0000000000001`), upper case; "" without one. The console's add-on folders are named by it. */
export function addonLabel(contentId: string): string {
  const i = contentId.lastIndexOf("-");
  return i >= 0 ? contentId.slice(i + 1).trim().toUpperCase() : "";
}

/**
 * Whether the console has this package already (#1096): "same" when it is the installed version (a
 * full copy, or an update at the installed version) or an add-on whose folder is on the console;
 * "newer" when a higher version is installed; null when it is not there or nothing says.
 * `addons`: the labels of the game's installed add-ons, null when not read.
 */
export function onConsole(part: Part, installed: InstalledTitle | null, addons: ReadonlySet<string> | null): "same" | "newer" | null {
  const e = part.entry;
  if (e.kind !== "pkg") return null;
  if (e.type === "dlc") {
    const label = addonLabel(e.content_id);
    return label && addons?.has(label) ? "same" : null;
  }
  if (e.type !== "game" && e.type !== "patch" && e.type !== "app") return null;
  const have = installed?.version;
  if (!have || !e.version) return null;
  const c = compareVersions(e.version, have);
  return c === 0 ? "same" : c < 0 ? "newer" : null;
}

/**
 * Whether another device's install (the console's install lock, its label "Installing <name>")
 * is this game's: the label names its title id, or its title.
 */
export function lockedBy(s: Pick<StoreGame, "title" | "titleId">, lockLabel: string | null | undefined): boolean {
  if (!lockLabel) return false;
  const l = lockLabel.toLowerCase();
  if (s.titleId && l.includes(s.titleId.toLowerCase())) return true;
  return s.title.trim().length >= 3 && l.includes(s.title.trim().toLowerCase());
}

/** The card's badge. An update is offered only when the installed version is known and lower: an
 *  update package's, or a full copy's (upgradeOf).
 *  `lockLabel`: what another device is installing on the console now (#1073), or null. */
export function badgeOf(s: StoreGame, queue: Queue | null, installedKnown: boolean, lockLabel: string | null = null): Badge {
  const item = installItemFor(s, queue);
  if (item?.state === "running") {
    return { kind: "installing", pct: item.bytes_total > 0 ? Math.min(100, Math.floor((item.bytes_done / item.bytes_total) * 100)) : null };
  }
  if (lockedBy(s, lockLabel)) return { kind: "installing", pct: null };
  if (item) return { kind: "queued" };
  if (!installedKnown) return { kind: "unknown" };
  if (!s.installed) return { kind: "not_installed" };
  const up = upgradeOf(s);
  if (up) return { kind: "update", from: up.from, to: up.to };
  return { kind: "installed", version: s.installed.version };
}

/** The grid narrowed to Installed, Not installed or Updates (a game being installed counts as not installed yet). */
export function filterShow(list: readonly StoreGame[], show: ShowFilter, queue: Queue | null, installedKnown: boolean): StoreGame[] {
  if (show === "all") return [...list];
  return list.filter((s) => {
    const b = badgeOf(s, queue, installedKnown);
    if (show === "updates") return b.kind === "update";
    if (show === "installed") return !!s.installed;
    return !s.installed;
  });
}

/** By name, title id, content id, file name or path (any part's). */
export function searchStore(list: readonly StoreGame[], query: string): StoreGame[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...list];
  return list.filter((s) => {
    const parts = s.group?.parts.map((p) => `${p.entry.title} ${p.entry.title_id} ${p.entry.content_id} ${p.entry.name} ${p.entry.path}`).join(" ") ?? "";
    return `${s.title} ${s.titleId} ${s.installed?.name ?? ""} ${parts}`.toLowerCase().includes(q);
  });
}

/** By platform (an installed title by its id). A homebrew app's id (ALEM00001) says neither PS4 nor
 *  PS5: its card stays under both, it no longer disappears (#1096). */
export function filterStorePlatform(list: readonly StoreGame[], platform: "all" | "ps4" | "ps5"): StoreGame[] {
  return list.filter((s) => platformKept(s.platform === "ps4" || s.platform === "ps5" ? s.platform : "", platform));
}

/** How many cards are drawn at once; "Show more" adds this many. */
export const PAGE_SIZE = 48;

/**
 * What an install of the game queues, in order: the full copy and then the newer update when the
 * game is not installed ("Install game + update"); over an older installed version, what upgradeOf
 * offers (the update, or the newer full copy, which replaces it: "Reinstall with version b"). Empty
 * when there is nothing to offer.
 */
export function installPlan(s: StoreGame): Part[] {
  if (s.installed) {
    const up = upgradeOf(s);
    return up ? [up.part] : [];
  }
  const up = newestUpdatePart(s.group);
  const base = basePackage(s.group);
  if (!base) return [];
  return up && compareVersions(up.entry.version, base.entry.version) > 0 ? [base, up] : [base];
}

/* ---- automatic scans ---- */

/** A cached scan older than this is scanned again when Games or Home opens. */
export const AUTO_SCAN_AGE_S = 24 * 60 * 60;

/**
 * The sources to scan by themselves (#1073): one never scanned or last scanned AUTO_SCAN_AGE_S ago.
 * This console's drives are scanned by themselves only when a share is set up too (with nothing but
 * the console, the page offers to add a share or plug in a drive instead). A share an install is
 * reading from now (a running queue install whose package is on it) is left alone.
 */
export function autoScanSources<S extends { id: string }>(
  sources: readonly S[],
  scans: ReadonlyMap<string, { scanned: number } | null>,
  nowS: number,
  queue: Queue | null,
  consoleId = "console",
): S[] {
  const shares = sources.some((s) => s.id !== consoleId);
  const busy = new Set<string>();
  for (const i of queue?.items ?? []) {
    const m = i.kind === "install" && i.state === "running" ? /^smb:\/\/([^/]+)\//.exec(i.src) : null;
    if (m) busy.add(m[1]);
  }
  return sources.filter((s) => {
    if (busy.has(s.id)) return false;
    if (s.id === consoleId && !shares) return false;
    const scan = scans.get(s.id);
    if (!scan) return true;
    return !(scan.scanned > 0) || nowS - scan.scanned >= AUTO_SCAN_AGE_S;
  });
}
