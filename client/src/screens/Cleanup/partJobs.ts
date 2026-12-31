// Which parts of a game can be ticked in Clean up's list, and what removing the ticked ones means.
// Pure: only calls the app already has are ever named here (state/partsRun.ts runs them), and a part
// without one gets no tick box but the place where it can be removed.
import type { CleanupItem } from "../../api/cleanup";
import type { InstalledPkgArtifact, InstalledTitle, UninstallSource } from "../../api/ps5";
import { isRemovable } from "../../lib/cleanupModel";
import { isSmpMountSource } from "../../lib/mountPaths";
import type { PartJob } from "../../state/partsRun";
import { installedAddons } from "../GameHub/installedAddons";
import { capturesOf, type PartKind, type Parts, type UserFiles } from "./gameParts";

/** tick: here. page: on the game's own page. ps5: in the PS5's settings. saves: the app never
 *  deletes a save. wait: not known yet, or its size could not be read. */
export type Where = "tick" | "page" | "ps5" | "saves" | "wait";

/** One game of the list. `title` null: it isn't installed. */
export interface GameRow {
  titleId: string;
  name: string;
  title: InstalledTitle | null;
  parts: Parts;
  /** Its installed package files. */
  files: readonly InstalledPkgArtifact[];
}

export interface PartsContext {
  /** The finished clean-up scan: it names the updates that can be removed. Null while it runs. */
  scan: { id: number; items: readonly CleanupItem[]; cut?: boolean } | null;
  /** Whether the helper can remove an add-on; null while asked. */
  canAddons: boolean | null;
  /** Titles Kraken Mount keeps on the home screen (upper case); null while asked. */
  kraken: ReadonlySet<string> | null;
  userFiles: UserFiles | null;
}

export const partId = (titleId: string, kind: PartKind) => `${titleId}:${kind}`;

function updatesOf(titleId: string, scan: PartsContext["scan"]): CleanupItem[] {
  return (scan?.items ?? []).filter(
    (i) => i.cat === "A" && i.title_id?.toUpperCase() === titleId.toUpperCase() && isRemovable(i),
  );
}

export function whereToRemove(row: GameRow, kind: PartKind, ctx: PartsContext): Where {
  switch (kind) {
    case "saves":
      return "saves";
    case "game": {
      const t = row.title;
      if (!t) return "wait";
      if (!ctx.kraken) return "wait";
      // What another mounter put on the home screen, its page removes in that one's way.
      if (ctx.kraken.has(t.titleId.toUpperCase())) return "page";
      if (t.origin === "registered") return t.source && !isSmpMountSource(t.source) ? "tick" : "page";
      return row.files.some((f) => f.kind === "base") ? "tick" : "page";
    }
    case "update":
      if (!ctx.scan) return "wait";
      return updatesOf(row.titleId, ctx.scan).length > 0 ? "tick" : "ps5";
    case "addons":
      return ctx.canAddons === null ? "wait" : ctx.canAddons ? "tick" : "ps5";
    default:
      return row.parts[kind] ? "tick" : "wait";
  }
}

export interface PreparedPart {
  job: PartJob;
  /** Said with it in the question: the folder that goes, or the one that stays. */
  path?: { goes?: string; stays?: string };
}

/** What Uninstall means for the game itself, once the engine said what it runs from (`source`: only
 *  asked for a registered one); null when its page has to do it. */
export function gameJob(row: GameRow, source: UninstallSource | null, kept: (path: string, isDir: boolean) => boolean): PreparedPart | null {
  const t = row.title;
  if (!t) return null;
  const base = row.files.filter((f) => f.kind === "base").reduce((n, f) => n + f.size, 0);
  const job = (bytes: number, deleteSource?: string): PartJob => ({
    id: partId(t.titleId, "game"),
    titleId: t.titleId,
    name: row.name,
    kind: "game",
    bytes,
    action: { do: "uninstall", ...(deleteSource ? { deleteSource } : {}) },
  });
  if (t.origin === "pkg") return { job: job(base) };
  if (source?.offer && source.path) {
    if (kept(source.path, source.kind === "folder")) return null;
    return { job: job(source.bytes ?? row.parts.game?.bytes ?? 0, source.path), path: { goes: source.path } };
  }
  // Installed from a package as well (#1416): that goes, and the folder stays.
  if (source?.reason === "package_installed") return { job: job(base), path: { stays: t.source } };
  // Its folder or image is gone already: only the title is left.
  if (source?.reason === "gone") return { job: job(0) };
  return null;
}

/** The other parts. Null when nothing is left to remove. */
export function partJob(row: GameRow, kind: Exclude<PartKind, "game" | "saves">, ctx: PartsContext): PartJob | null {
  const base = { id: partId(row.titleId, kind), titleId: row.titleId, name: row.name, kind, bytes: row.parts[kind]?.bytes ?? 0 };
  if (kind === "update") {
    const items = updatesOf(row.titleId, ctx.scan).map((i) => ({ id: i.id, path: i.path }));
    return items.length > 0 && ctx.scan ? { ...base, action: { do: "update", scanId: ctx.scan.id, items } } : null;
  }
  if (kind === "addons") {
    const addons = installedAddons([...row.files]).map((a) => ({ label: a.label, name: a.name }));
    return addons.length > 0 ? { ...base, action: { do: "addons", addons } } : null;
  }
  const list = kind === "screenshots" ? ctx.userFiles?.screenshots : ctx.userFiles?.clips;
  const paths = capturesOf({ titleId: row.titleId, titleName: row.title ? row.name : "" }, list ?? []).map((c) => c.path);
  return paths.length > 0 ? { ...base, action: { do: "captures", paths } } : null;
}

/** A failed update to try again: the same files, by their ids in the scan made since. Null once the
 *  scan no longer has them: they are gone. */
export function updateAgain(job: PartJob, scan: NonNullable<PartsContext["scan"]>): PartJob | null {
  if (job.action.do !== "update") return job;
  const was = new Set(job.action.items.map((i) => i.path));
  const items = updatesOf(job.titleId, scan).filter((i) => was.has(i.path)).map((i) => ({ id: i.id, path: i.path }));
  return items.length > 0 ? { ...job, action: { do: "update", scanId: scan.id, items } } : null;
}
