// Install selected (#1121): several packages picked in a file list, installed one after another.
// Shared by the app's Files screen and the Minion page's Files. Pure: the screens read the
// packages and queue the installs through their own single-install path.
import { isInstallPackagePath } from "./pkgDropDedupe";
import { countedPart, hasCountedFirst, isCountedFirst, isFirstOfParts, NAMED_PART, SUFFIX_PART } from "./pkgParts";
import { splitPkgBytes } from "./splitPkgSize";

export interface ListedEntry {
  name: string;
  /** "dir" is a folder; anything else counts as a file. */
  kind: string;
  size: number;
}

/** Why a selected item is left out. */
export type SkipReason = "folder" | "not_pkg" | "split_part";

export interface BulkPkg {
  name: string;
  /** Bytes with the package's split parts, when the folder has them. */
  size: number;
  /** The first part of a set: all its parts install as one (#1317). */
  parts?: true;
}

/** What a package is, from the package info the app reads (PARAM.SFO CATEGORY). */
export type PkgKind = "base" | "update" | "dlc" | "unknown";

export interface BulkPlan {
  pkgs: BulkPkg[];
  skipped: { name: string; reason: SkipReason }[];
}

/** A later part of a split package whose first part is in the same folder: it installs with
 *  that one, never on its own. `names`: the folder's files, in lower case. */
export function isLaterPart(name: string, names: ReadonlySet<string>): boolean {
  const suffix = SUFFIX_PART.exec(name);
  if (suffix) return names.has(suffix[1].toLowerCase());
  const counted = countedPart(name);
  if (counted) return hasCountedFirst(counted, names);
  const named = NAMED_PART.exec(name);
  if (!named || Number(named[2]) === 0) return false;
  // `_0`, or `_00`, `_000` beside `_01`, `_001`: the Collection and the installer take both.
  return ["0", "00", "000"].some((zero) => names.has(`${named[1]}_${zero}.pkg`.toLowerCase()));
}

/** A package in a folder of the PS5, also one whose name is a set's first part (`Game.pkg.001`). */
export function isListedPackage(name: string): boolean {
  return isInstallPackagePath(name) || isCountedFirst(name);
}

/** The selected items of a folder listing, split into the packages to install and the rest, each
 *  with why it is left out. Packages keep the order the selection lists them in. */
export function planBulkInstall(
  selected: readonly string[],
  entries: readonly ListedEntry[],
  isPackage: (name: string) => boolean = isListedPackage,
): BulkPlan {
  const byName = new Map(entries.map((e) => [e.name, e]));
  const names = new Set(entries.filter((e) => e.kind !== "dir").map((e) => e.name.toLowerCase()));
  const pkgs: BulkPkg[] = [];
  const skipped: BulkPlan["skipped"] = [];
  for (const name of selected) {
    const e = byName.get(name);
    if (!e) continue;
    if (e.kind === "dir") skipped.push({ name, reason: "folder" });
    else if (isLaterPart(name, names)) skipped.push({ name, reason: "split_part" });
    else if (!isPackage(name)) skipped.push({ name, reason: "not_pkg" });
    else {
      pkgs.push({
        name,
        size: splitPkgBytes(name, e.size, entries),
        ...(isFirstOfParts(name, entries) ? { parts: true as const } : {}),
      });
    }
  }
  return { pkgs, skipped };
}

/** The plan once the packages were read: the ones that turned out to be the last file of a set
 *  (`Game_sc.pkg`, #1391) are skipped as its other parts are. Its name alone does not say so. */
export function withoutReadParts<T extends { name: string }>(
  pkgs: readonly T[],
  skipped: BulkPlan["skipped"],
  parts: ReadonlySet<string>,
): { pkgs: T[]; skipped: BulkPlan["skipped"] } {
  const found = pkgs.filter((p) => parts.has(p.name));
  return {
    pkgs: pkgs.filter((p) => !parts.has(p.name)),
    skipped: [...skipped, ...found.map((p) => ({ name: p.name, reason: "split_part" as const }))],
  };
}

/** Whether `name` in a folder of one PS5 can be installed on another from there: a package, or the
 *  first of its parts. Not a set counted from `Game.pkg.001`. */
export function installableElsewhere(name: string, entries: readonly ListedEntry[]): boolean {
  return isInstallPackagePath(name) && hasInstallable([name], entries);
}

/** Whether a selection holds at least one package to install. */
export function hasInstallable(
  selected: readonly string[],
  entries: readonly ListedEntry[],
  isPackage: (name: string) => boolean = isListedPackage,
): boolean {
  return planBulkInstall(selected, entries, isPackage).pkgs.length > 0;
}

/** PARAM.SFO CATEGORY as a kind: gd (and the gd* app kinds) a base, gp an update, ac an add-on.
 *  Anything else, or no answer, is unknown. */
export function kindOfCategory(category: string | null | undefined): PkgKind {
  const c = (category ?? "").trim().toLowerCase();
  if (c === "gp") return "update";
  if (c === "ac") return "dlc";
  if (c.startsWith("gd")) return "base";
  return "unknown";
}

const RANK: Record<PkgKind, number> = { base: 0, update: 1, dlc: 2, unknown: 3 };

const byName = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** The order offered first: base games, then updates, then DLC, each by name. A package whose
 *  kind could not be read goes last, by name: it is not guessed from its file name. */
export function defaultInstallOrder<T extends { name: string }>(
  items: readonly T[],
  kindOf: (item: T) => PkgKind,
): T[] {
  return [...items].sort((a, b) => RANK[kindOf(a)] - RANK[kindOf(b)] || byName(a.name, b.name));
}

/** `items` with the one at `from` moved by `delta` places (clamped); the same list when it
 *  cannot move. */
export function moveItem<T>(items: readonly T[], from: number, delta: number): T[] {
  const to = Math.max(0, Math.min(items.length - 1, from + delta));
  if (from < 0 || from >= items.length || to === from) return [...items];
  const next = [...items];
  const [it] = next.splice(from, 1);
  next.splice(to, 0, it);
  return next;
}

export function totalBytes(items: readonly { size: number }[]): number {
  return items.reduce((n, it) => n + Math.max(0, it.size || 0), 0);
}

/** One package's outcome. */
export interface BulkOutcome {
  name: string;
  ok: boolean;
  /** The PS5 took it, but the install could not be confirmed. */
  unverified?: boolean;
  message?: string;
}

interface InstallLike {
  ok: boolean;
  unverified?: boolean;
  message?: string;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e ?? ""));

/** Queue every package at once, in order (each `start` must add its install before it returns,
 *  as the app's queue does), and wait for them all. Each settles on its own: a failure, or a
 *  `start` that throws, never stops the others. Outcomes come back in the order given. */
export async function installAllInOrder<T extends { name: string }>(
  items: readonly T[],
  start: (item: T) => Promise<InstallLike>,
): Promise<BulkOutcome[]> {
  const runs = items.map((it) => {
    try {
      return start(it);
    } catch (e) {
      return Promise.reject(e);
    }
  });
  const settled = await Promise.allSettled(runs);
  return settled.map((s, i) => {
    const name = items[i].name;
    if (s.status === "rejected") return { name, ok: false, message: errText(s.reason) };
    const r = s.value;
    return {
      name,
      ok: !!r.ok,
      ...(r.ok && r.unverified ? { unverified: true } : {}),
      ...(r.message ? { message: r.message } : {}),
    };
  });
}

/** Add each package to a queue that keeps arrival order (the Minion page's: the console's own
 *  queue), one after another so the order holds. An add that fails is reported and the rest are
 *  still added. */
export async function addAllInOrder<T extends { name: string }>(
  items: readonly T[],
  add: (item: T) => Promise<unknown>,
): Promise<{ added: string[]; failed: { name: string; message: string }[] }> {
  const added: string[] = [];
  const failed: { name: string; message: string }[] = [];
  for (const it of items) {
    try {
      await add(it);
      added.push(it.name);
    } catch (e) {
      failed.push({ name: it.name, message: errText(e) });
    }
  }
  return { added, failed };
}

export interface BulkSummary {
  total: number;
  installed: number;
  unverified: BulkOutcome[];
  failed: BulkOutcome[];
}

export function summarizeOutcomes(outcomes: readonly BulkOutcome[]): BulkSummary {
  return {
    total: outcomes.length,
    installed: outcomes.filter((o) => o.ok && !o.unverified).length,
    unverified: outcomes.filter((o) => o.ok && o.unverified),
    failed: outcomes.filter((o) => !o.ok),
  };
}
