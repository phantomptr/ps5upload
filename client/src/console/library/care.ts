/**
 * Library care on the console (R3/R4): a game's duplicate copies, the PS5Upload trash, a share's
 * final delete, Check the copy and Mount. The helper does every step under a lease
 * (payload/include/webui_care.h); this is what the page decides and how it asks.
 *
 * Which copies are duplicates is the app's own rule (lib/extraCopies): per release, every full copy
 * past one; updates and DLC never count; a copy whose content id is not known joins the largest
 * group. Which copy stays is the user's pick, unless the copies are the same bytes (#1096). A copy the console is using (a game registered from it, an image that is
 * mounted) is never offered for removal.
 */
import type { CollectionLocation } from "../../api/collection";
import { duplicateSets, extraCopies, identicalCopies } from "../../lib/extraCopies";
import { ApiError, call } from "../api";
import { t } from "../strings";
import { asLocation, type GameGroup, type Part } from "./group";
import { CONSOLE_SOURCE, type Entry } from "./model";

/** Why a copy is not offered for removal. */
export type InUse = "registered" | "mounted";

/** Paths the console is using: folders and images a game is registered from, mounted images. */
export interface Bound {
  registered: string[];
  mounted: string[];
}

const norm = (p: string) => p.replace(/\/+$/, "").toLowerCase();

/** `a` is `b` or a folder above it, either way (case folded: exFAT drives fold case). */
export function overlaps(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y || y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
}

export function inUseOf(e: Pick<Entry, "at" | "source">, bound: Bound | null): InUse | null {
  if (e.source !== CONSOLE_SOURCE || !bound) return null;
  if (bound.registered.some((p) => overlaps(p, e.at))) return "registered";
  if (bound.mounted.some((p) => overlaps(p, e.at))) return "mounted";
  return null;
}

/** /api/apps/registered and /api/volumes, as Bound. Null when either cannot be read (nothing is offered then). */
export async function loadBound(callFn: typeof call = call): Promise<Bound | null> {
  try {
    const reg = await callFn<{ reply?: { apps?: { src?: unknown }[] } }>("/api/apps/registered");
    const vols = await callFn<{ volumes?: { source_image?: unknown }[] }>("/api/volumes");
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    return {
      registered: (reg?.reply?.apps ?? []).map((a) => str(a.src)).filter((s): s is string => !!s),
      mounted: (vols?.volumes ?? []).map((v) => str(v.source_image)).filter((s): s is string => !!s),
    };
  } catch {
    return null;
  }
}

/** A copy's size as far as it is known: a package's own, a folder's when counted (null while it is not). */
export type SizeOf = (e: Entry) => number | null;

export interface Duplicates {
  /** Copies kept when the first of each set stays (one per release). */
  keep: Entry[];
  /** The other full copies, largest first. */
  extra: Entry[];
  /** What removing every extra copy frees. */
  bytes: number;
  /** A copy's size is not known yet (a folder still being counted): which is largest cannot be said. */
  sizing: boolean;
  /** Each release with more than one full copy, largest first: the user picks one of each to keep. */
  sets: Part[][];
  /** Every set is the same bytes (#1096): one can be kept without asking which. Without a hash of
   *  each copy this is never true, so the page asks. */
  identical: boolean;
}

/** The game's full copies (no update, no DLC, no archive) as the app's rule sees them. */
export function duplicatesOf(g: Pick<GameGroup, "parts">, sizeOf: SizeOf, hashOf?: (e: Entry) => string | null): Duplicates {
  // an update or DLC by its type wherever it is kept (a backport folder of an update is an update)
  const parts = g.parts.filter((p) => p.entry.type !== "patch" && p.entry.type !== "dlc" && p.entry.kind !== "archive");
  const byLoc = new Map<CollectionLocation, Part>();
  let sizing = false;
  const locs = parts.map((p) => {
    const size = sizeOf(p.entry);
    if (size == null) sizing = true;
    // with its version: a whole package at another version is another release, never an extra copy
    const loc = asLocation(p.entry, size ?? 0);
    byLoc.set(loc, p);
    return loc;
  });
  const extraLocs = extraCopies({ locations: locs });
  const extra = extraLocs.map((l) => byLoc.get(l)?.entry).filter((e): e is Entry => !!e);
  const extraSet = new Set(extra);
  const keep = parts.map((p) => p.entry).filter((e) => !extraSet.has(e));
  const bytes = extraLocs.reduce((n, l) => n + l.size_bytes, 0);
  const setLocs = duplicateSets({ locations: locs });
  const sets = setLocs.map((ls) => ls.map((l) => byLoc.get(l)).filter((p): p is Part => !!p));
  const hashOfLoc = (l: CollectionLocation) => {
    const p = byLoc.get(l);
    return p && hashOf ? hashOf(p.entry) : null;
  };
  const identical = !sizing && setLocs.length > 0 && setLocs.every((ls) => identicalCopies(ls, hashOfLoc));
  return { keep, extra, bytes, sizing, sets, identical };
}

/** The user's pick of one copy per set: the picked ones stay, every other copy of the sets goes. */
export function keepChoice(sets: Part[][], picked: Entry[]): { keep: Entry[]; extra: Entry[] } {
  const chosen = new Set(picked);
  const all = sets.flat().map((p) => p.entry);
  return { keep: all.filter((e) => chosen.has(e)), extra: all.filter((e) => !chosen.has(e)) };
}

/** One line of the removal confirmation. */
export interface RemovalItem {
  entry: Entry;
  size: number | null;
  /** On a share: deleted for good (there is no trash there). */
  final: boolean;
  inUse: InUse | null;
  /** Ticked for removal: every extra copy that is not in use. */
  selected: boolean;
}

export function removalPlan(extra: Entry[], sizeOf: SizeOf, bound: Bound | null): RemovalItem[] {
  return extra.map((e) => {
    const inUse = inUseOf(e, bound);
    return { entry: e, size: sizeOf(e), final: e.source !== CONSOLE_SOURCE, inUse, selected: inUse == null && (bound != null || e.source !== CONSOLE_SOURCE) };
  });
}

/** The drive a console path is on ("/data", "/mnt/usb0"), "" for anything else. */
export function driveOf(path: string): string {
  const m = /^(\/data|\/mnt\/(?:usb|ext)\d{1,2})\//.exec(path);
  return m ? m[1] : "";
}

/** Whether a console copy can go to the trash: on one of the console's own drives. */
export function trashable(e: Pick<Entry, "at" | "source">): boolean {
  return e.source === CONSOLE_SOURCE && driveOf(e.at) !== "";
}

// ---- the helper's answers ----

/** A refusal as a sentence for `name` (lease tokens of leases.h, the care routes' own), null when not one of them. */
export function careErrorText(e: unknown, name: string): string | null {
  if (!(e instanceof ApiError)) return null;
  switch (e.code) {
    case "path_writing":
      return t("cw_care_err_writing", { name });
    case "path_reading":
      return t("cw_care_err_reading", { name });
    case "path_changing":
    case "in_use":
      return t("cw_care_err_changing", { name });
    case "install_busy":
    case "title_busy":
      return t("cw_care_err_installing", { name });
    case "bound_registered":
      return t("cw_care_err_registered", { name });
    case "bound_mounted":
      return t("cw_care_err_mounted");
    case "cross_device":
      return t("cw_care_err_cross");
    case "not_on_drive":
      return t("cw_care_err_not_on_drive");
    case "origin_taken":
      return t("cw_care_err_origin_taken", { name });
    case "missing":
    case "not_found":
      return t("cw_care_err_missing", { name });
    case "preview_stale":
    case "fence":
      return t("cw_care_err_stale");
    case "remote_off":
      return t("cw_care_err_remote_off");
    case "organize_running":
      return t("cw_org_running");
    case "check_running":
      return t("cw_check_running_other");
    default:
      return null;
  }
}

export async function trashCopy(e: Entry, title: string): Promise<string> {
  const r = await call<{ id?: unknown }>("/api/care/trash", { path: e.at, title });
  return typeof r?.id === "string" ? r.id : "";
}

/** A share's copy, deleted for good: the daemon's job id. */
export async function deleteShareCopy(e: Entry): Promise<string> {
  const r = await call<{ job?: unknown }>("/api/care/delete", { path: e.at });
  if (typeof r?.job !== "string") throw new ApiError(500, "bad_reply");
  return r.job;
}

export interface TrashItem {
  id: string;
  drive: string;
  name: string;
  origin: string;
  /** Unix seconds when it was trashed. */
  when: number;
  title: string;
  size: number;
  isDir: boolean;
}

export function parseTrash(j: unknown): TrashItem[] {
  const items = (j as { items?: unknown })?.items;
  if (!Array.isArray(items)) return [];
  const out: TrashItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    if (typeof o.id !== "string" || typeof o.drive !== "string" || typeof o.origin !== "string") continue;
    out.push({
      id: o.id,
      drive: o.drive,
      name: typeof o.name === "string" ? o.name : "",
      origin: o.origin,
      when: typeof o.when === "number" ? o.when : 0,
      title: typeof o.title === "string" ? o.title : "",
      size: typeof o.size === "number" ? o.size : 0,
      isDir: o.is_dir === true,
    });
  }
  return out.sort((a, b) => b.when - a.when);
}

/** Days left before an item is removed by itself (7 days after it was trashed), at least 0. */
export function daysLeft(item: Pick<TrashItem, "when">, nowS: number): number {
  return Math.max(0, Math.ceil((item.when + 7 * 86400 - nowS) / 86400));
}

export async function listTrash(): Promise<TrashItem[]> {
  return parseTrash(await call("/api/care/trash/list"));
}

export async function restoreTrash(item: Pick<TrashItem, "drive" | "id">): Promise<void> {
  await call("/api/care/trash/restore", { drive: item.drive, id: item.id });
}

export async function emptyTrash(drive: string, id?: string): Promise<number> {
  const r = await call<{ removed?: unknown }>("/api/care/trash/empty", id ? { drive, id } : { drive });
  return typeof r?.removed === "number" ? r.removed : 0;
}

// ---- check the copy ----

export type CheckKind = "pkg" | "folder" | "image" | "archive";

export interface CheckStatus {
  state: "none" | "running" | "done" | "failed" | "cancelled";
  path: string;
  method: "bytes" | "files" | "";
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  damage: { kind: string; have: number; need: number } | null;
  problems: { file: string; what: string }[];
  error: string;
}

export function parseCheck(j: unknown): CheckStatus {
  const o = (j && typeof j === "object" ? j : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  const states = ["none", "running", "done", "failed", "cancelled"];
  const d = o.damage as Record<string, unknown> | null | undefined;
  return {
    state: (states.includes(o.state as string) ? o.state : "none") as CheckStatus["state"],
    path: typeof o.path === "string" ? o.path : "",
    method: o.method === "bytes" || o.method === "files" ? o.method : "",
    bytesDone: num(o.bytes_done),
    bytesTotal: num(o.bytes_total),
    filesDone: num(o.files_done),
    filesTotal: num(o.files_total),
    damage: d && typeof d.kind === "string" ? { kind: d.kind, have: num(d.have), need: num(d.need) } : null,
    problems: Array.isArray(o.problems)
      ? (o.problems as Record<string, unknown>[]).map((p) => ({ file: typeof p?.file === "string" ? p.file : "", what: typeof p?.what === "string" ? p.what : "" }))
      : [],
    error: typeof o.error === "string" ? o.error : "",
  };
}

export function checkKindOf(e: Pick<Entry, "kind">): CheckKind {
  return e.kind === "pkg" ? "pkg" : e.kind === "folder" ? "folder" : e.kind === "archive" ? "archive" : "image";
}

export async function startCheck(e: Entry): Promise<void> {
  await call("/api/care/check/start", { path: e.at, kind: checkKindOf(e) });
}

export async function readCheck(): Promise<CheckStatus> {
  return parseCheck(await call("/api/care/check/status"));
}

export async function cancelCheck(): Promise<void> {
  await call("/api/care/check/cancel");
}

/**
 * The verdict in the app's words (its copy check's verdict texts): cut short, or problems found, or
 * no problems with how it was checked.
 */
export function checkVerdict(s: CheckStatus, size: (n: number) => string): { ok: boolean; text: string; fix: string | null } {
  const how = t(s.method === "files" ? "cw_check_how_files" : "cw_check_how_bytes");
  if (s.damage?.kind === "truncated")
    return { ok: false, text: t("cw_check_v_truncated", { have: size(s.damage.have), need: size(s.damage.need) }), fix: t("cw_check_fix_truncated") };
  if (s.problems.length > 0) return { ok: false, text: t("cw_check_v_other", { count: s.problems.length }), fix: t("cw_check_fix_other") };
  return { ok: true, text: t("cw_check_ok", { how }), fix: null };
}

// ---- mount ----

export interface MountResult {
  mountPoint: string;
  layoutValid: boolean;
  readOnly: boolean;
}

export async function mountImage(image: string, mountPoint: string, readOnly: boolean): Promise<MountResult> {
  const r = await call<Record<string, unknown>>("/api/fs/mount", { image, mount_point: mountPoint, read_only: readOnly });
  return {
    mountPoint: typeof r?.mount_point === "string" ? r.mount_point : mountPoint,
    layoutValid: r?.layout_valid !== false,
    readOnly: r?.read_only === true || r?.kernel_ro === true,
  };
}

export async function unmountImage(mountPoint: string, image: string): Promise<void> {
  await call("/api/care/unmount", { path: mountPoint, image });
}

/** Where an image is mounted now (from /api/volumes), or null. */
export function mountOf(image: string, volumes: { path: string; source_image?: string }[]): string | null {
  const v = volumes.find((x) => x.source_image && norm(x.source_image) === norm(image));
  return v ? v.path : null;
}
