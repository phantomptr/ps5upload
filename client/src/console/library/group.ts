/**
 * The Library's games (#526): every copy, update, DLC and backport a scan found, grouped into one
 * entry per game the way the PC app's Collection groups its index (one game per base title id,
 * engine/crates/ps5upload-engine/src/collection): the same game on two shares, as a folder and
 * as a package, or with its update and DLC next to it is ONE card, and its detail lists the parts.
 *
 * No I/O here (tested directly). The key is the platform and the base title id ("PPSA01234"): the
 * item's own, else one in its name, else one in the folders it is in; an item with none anywhere
 * groups by its name instead. The rules are written down in docs/library-rules.md and checked
 * against the shared cases in tests/library-cases (cases.test.ts), which the PC app's reader and
 * the console's scan run too.
 */
import type { CollectionLocation } from "../../api/collection";
import { copySets } from "../../lib/extraCopies";
import { CONSOLE_SOURCE, displayName, type Entry } from "./model";

/** What a part is to its game. */
export type Role = "base" | "update" | "dlc" | "backport" | "app" | "other";

/** How a part is kept. */
export type Format = "folder" | "pkg" | "fpkg" | "exfat" | "ffpkg" | "ffpfs" | "image" | "archive";

export interface Part {
  entry: Entry;
  role: Role;
  format: Format;
  /** A backported copy, or an update or add-on kept as one (its role stays what the package is). */
  backport: boolean;
}

export interface GameGroup {
  key: string;
  title: string;
  titleId: string;
  platform: string;
  /** The part whose cover the card shows (the base game's when it has one), or null. */
  cover: Entry | null;
  /** Base copies first, then updates (newest first), backports, DLC, the rest. */
  parts: Part[];
  /** The game's size: its largest base copy (all parts added up when it has none), as known so far. */
  size: number;
  /** A part that counts towards `size` has no size yet (a folder is 0 until counted). */
  sizeUnknown: boolean;
  /** The highest system software any part asks for ("7.50"), "" when none says. */
  fw: string;
  /** The SDK a part was built with ("4.50"), "" when none says. */
  sdk: string;
  formats: Format[];
  /** Where its parts were found (source names, in order). */
  places: string[];
  hasBase: boolean;
  updates: number;
  dlc: number;
  backports: number;
  fake: boolean;
  /**
   * No part names the game and a disk image among them could not be read on the console (#963):
   * the card shows the title id (or the file name) and says the title was not read. The first such
   * image's cause ("img_compressed", ...), "" when the title is known or nothing says why.
   */
  titleUnread: string;
}

const TITLE_ID = /^[A-Z]{4}\d{5}$/;
const BACKPORT = /back[\s._-]?port/i;

export function formatOf(e: Pick<Entry, "kind" | "name" | "fake">): Format {
  if (e.kind === "folder") return "folder";
  if (e.kind === "pkg") return e.fake ? "fpkg" : "pkg";
  if (e.kind === "archive") return "archive";
  const ext = /\.([a-z]+)$/i.exec(e.name)?.[1]?.toLowerCase() ?? "";
  if (ext === "exfat") return "exfat";
  if (ext === "ffpkg") return "ffpkg";
  if (ext === "ffpfs" || ext === "ffpfsc") return "ffpfs";
  return "image";
}

/** Named or filed as a backport ("Game backport.pkg", "backport (5.xx to 10.xx)/x.pkg"), or holding fakelib/. */
export function isBackport(e: Pick<Entry, "name" | "path" | "backport">): boolean {
  return e.backport || BACKPORT.test(e.name) || BACKPORT.test(e.path);
}

/**
 * An update or an add-on is that wherever it is kept (#1001): an update package in a game's
 * "backport" folder was called a backported copy of the game, so it counted as the game itself
 * (its size, "has the game") and never said it was an update. Only a whole game is a backport.
 */
export function roleOf(e: Pick<Entry, "type" | "name" | "path" | "backport"> & { kind?: Entry["kind"] }): Role {
  // an archive is not the game until it is unpacked: it never counts as the game itself (R4)
  if (e.kind === "archive") return "other";
  if (e.backport) return "backport";
  if (e.type === "patch") return "update";
  if (e.type === "dlc") return "dlc";
  if (isBackport(e)) return "backport";
  if (e.type === "app") return "app";
  if (e.type === "game") return "base";
  return "other";
}

/** "PPSA01234" for an item, from its title id or else its content id ("UP9000-PPSA01234_00-…"). */
export function baseTitleId(e: Pick<Entry, "title_id" | "content_id">): string {
  const id = e.title_id.trim().toUpperCase();
  if (TITLE_ID.test(id)) return id;
  const m = /^[A-Z]{2}\d{4}-([A-Z]{4}\d{5})_/.exec(e.content_id.trim().toUpperCase());
  return m ? m[1] : "";
}

/** A name to group by when there is no title id: letters and digits only, version words dropped. */
export function nameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.(pkg|exfat|ffpkg|ffpfsc?)$/, "")
    .replace(/\b(v\d+(\.\d+)*|update|patch|backport(ed)?|dlc|fpkg|ps[45])\b/g, " ")
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * The first title id in `s`: four letters (any case) and five digits with no letter or digit right
 * before or after ("_" and "-" part words, so the one in a content id is found), upper-cased; "" for
 * none. The PC app's collection::game_id_in. No lookbehind: the console's browser is old WebKit.
 */
export function titleIdIn(s: string): string {
  const m = /(?:^|[^A-Za-z0-9])([A-Za-z]{4}\d{5})(?![A-Za-z0-9])/.exec(s);
  return m ? m[1].toUpperCase() : "";
}

/**
 * The game an item belongs to: its own title id, else one in its file name, else the first one in
 * the folders it is kept in (an archive says nothing about itself: "Astro Bot [PPSA01234]/astro.7z"
 * joins its game, as in the PC app). "" when there is none anywhere.
 */
export function gameIdOf(e: Pick<Entry, "title_id" | "content_id" | "name" | "path">): string {
  return baseTitleId(e) || titleIdIn(e.name) || titleIdIn(e.path);
}

export function groupKey(e: Entry): string {
  const id = gameIdOf(e);
  const plat = e.platform || (id.startsWith("CUSA") ? "ps4" : id.startsWith("PPSA") ? "ps5" : "");
  return id ? `${plat}:${id}` : `name:${nameKey(displayName(e)) || e.key}`;
}

const ROLE_ORDER: Record<Role, number> = { base: 0, update: 1, backport: 2, dlc: 3, app: 4, other: 5 };

/** "01.020.000" vs "01.003": by number per dotted part. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

function sortParts(parts: Part[]): Part[] {
  return parts.slice().sort((x, y) => {
    const r = ROLE_ORDER[x.role] - ROLE_ORDER[y.role];
    if (r) return r;
    if (x.role === "update") {
      const v = compareVersions(y.entry.version, x.entry.version);
      if (v) return v;
    }
    // a copy on this console first, then by place and name
    const c = Number(y.entry.source === CONSOLE_SOURCE) - Number(x.entry.source === CONSOLE_SOURCE);
    if (c) return c;
    return x.entry.key.localeCompare(y.entry.key);
  });
}

/**
 * A file name as a title: "007 First Light - PPSA11386 - v1.18.0 - US.exfat" → "007 First Light",
 * "PPSA09999 Venus.exfat" → "Venus" (the title id and what follows a " - " after it dropped).
 */
export function titleFromFileName(name: string, titleId: string): string {
  let n = name.replace(/\.(pkg|exfat|ffpkg|ffpfsc?)$/i, "").trim();
  if (titleId) {
    const at = n.toUpperCase().indexOf(titleId.toUpperCase());
    if (at >= 0) {
      const before = n.slice(0, at);
      // the name before the id ("Game - PPSA01234 - v1.00"), else after it ("[PPSA01234] Game")
      n = /[\p{L}\p{N}]/u.test(before) ? before : n.slice(at + titleId.length);
    }
  }
  n = n.replace(/^[\s\-_[\]().]+|[\s\-_[(]+$/g, "").trim();
  return n || name;
}

/**
 * The name of the game's main file or folder on the drive (#1140), when it says something the title
 * doesn't: "Elden Ring [CUSA...]" next to a title in another language. "" when they match.
 */
export function fileLabel(parts: readonly Part[], title: string): string {
  if (!parts.length) return "";
  const main = parts.find((p) => p.role === "base") ?? parts[0];
  const name = (main.entry.name || "").trim();
  if (!name) return "";
  const plain = (x: string) => x.toLowerCase().replace(/\.[a-z0-9]{2,6}$/, "").replace(/[\s._-]+/g, "");
  return plain(name) === plain(title) ? "" : name;
}

function bestTitle(parts: Part[]): string {
  const base = parts.find((p) => p.role === "base" && p.entry.title);
  const any = base ?? parts.find((p) => p.entry.title && p.role !== "dlc") ?? parts.find((p) => p.entry.title);
  if (any) return any.entry.title;
  const e = parts[0].entry;
  const id = baseTitleId(e);
  const fromName = titleFromFileName(e.name, id);
  // a file named by its title id alone ("PPSA23012.exfat") shows as the id, not as the file name
  if (id && fromName === e.name && nameKey(e.name) === id.toLowerCase()) return id;
  return fromName || displayName(e);
}

/** Why the game's title is not known: an unread disk image's cause (GameGroup.titleUnread). */
function unreadCause(parts: Part[]): string {
  if (parts.some((p) => p.entry.title)) return "";
  const img = parts.find((p) => p.entry.kind === "image" && p.entry.meta && p.entry.meta !== "read");
  return img ? img.entry.meta : "";
}

const maxFw = (a: string, b: string) => (!a ? b : !b ? a : compareVersions(a, b) >= 0 ? a : b);

/** One entry per game, sorted by title. */
export function groupEntries(entries: Entry[]): GameGroup[] {
  const by = new Map<string, Part[]>();
  for (const e of entries) {
    const k = groupKey(e);
    const list = by.get(k);
    const part: Part = { entry: e, role: roleOf(e), format: formatOf(e), backport: isBackport(e) };
    if (list) list.push(part);
    else by.set(k, [part]);
  }
  const out: GameGroup[] = [];
  for (const [key, raw] of Array.from(by.entries())) {
    const parts = sortParts(raw);
    const withIcon = parts.find((p) => p.role === "base" && p.entry.icon) ?? parts.find((p) => p.role !== "dlc" && p.entry.icon) ?? parts.find((p) => p.entry.icon);
    const formats: Format[] = [];
    const places: string[] = [];
    let fw = "";
    let sdk = "";
    for (const p of parts) {
      if (!formats.includes(p.format)) formats.push(p.format);
      if (!places.includes(p.entry.sourceName)) places.push(p.entry.sourceName);
      if (p.role !== "dlc") fw = maxFw(fw, p.entry.fw);
      if (p.role === "base" || p.role === "backport") sdk = maxFw(sdk, p.entry.sdk);
    }
    const first = parts[0].entry;
    const { bytes: size, partial: sizeUnknown } = gameSize(parts, new Map());
    out.push({
      key,
      title: bestTitle(parts),
      titleId: baseTitleId(first) || parts.map((p) => gameIdOf(p.entry)).find(Boolean) || "",
      platform: parts.map((p) => p.entry.platform).find(Boolean) ?? "",
      cover: withIcon ? withIcon.entry : null,
      parts,
      size,
      sizeUnknown,
      fw,
      sdk,
      formats,
      places,
      hasBase: parts.some((p) => p.role === "base" || p.role === "backport"),
      updates: parts.filter((p) => p.role === "update").length,
      dlc: parts.filter((p) => p.role === "dlc").length,
      backports: parts.filter((p) => p.backport).length,
      fake: parts.some((p) => p.entry.fake),
      titleUnread: unreadCause(parts),
    });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * What the game takes: its largest base copy (a backport counts as one), with folder sizes from
 * `counted` (by entry key) where the scan left them at 0; all parts added up when there is no base.
 * `partial`: a part that counts has no size yet.
 */
export function gameSize(parts: Part[], counted: ReadonlyMap<string, { bytes: number; done: boolean }>): { bytes: number; partial: boolean } {
  const sizeOf = (p: Part) => {
    if (p.entry.size > 0) return { bytes: p.entry.size, known: true };
    const c = counted.get(p.entry.key);
    return { bytes: c?.bytes ?? 0, known: !!c?.done };
  };
  const bases = parts.filter((p) => p.role === "base" || p.role === "backport");
  if (bases.length) {
    let bytes = 0;
    let partial = false;
    for (const p of bases) {
      const s = sizeOf(p);
      bytes = Math.max(bytes, s.bytes);
      if (!s.known) partial = true;
    }
    // a known copy at least as big as any uncounted one could be is not waited for
    return { bytes, partial: partial && !bases.some((p) => p.entry.size > 0) };
  }
  let bytes = 0;
  let partial = false;
  for (const p of parts) {
    const s = sizeOf(p);
    bytes += s.bytes;
    if (!s.known) partial = true;
  }
  return { bytes, partial };
}

/**
 * A part as the PC app's Collection sees it (an `api/collection` location), for the app's own copy
 * rule: an archive is never read; anything else is a base, an update or an add-on by its type, with
 * its content id and version.
 */
export function asLocation(e: Entry, size = e.size): CollectionLocation {
  const ext = /\.(zip|7z|rar)(\.\d{3})?$/i.exec(e.name)?.[1]?.toLowerCase() ?? "zip";
  return {
    root: "",
    container: "",
    name: e.name,
    type: e.kind === "archive" ? ext : e.kind,
    path: e.path,
    absolute_path: e.at,
    size_bytes: size,
    added_ts: 0,
    pkg:
      e.kind === "archive"
        ? undefined
        : { kind: e.type === "patch" ? "patch" : e.type === "dlc" ? "dlc" : "base", content_id: e.content_id, version: e.version },
  };
}

/**
 * How many copies of the game the card says it has (its "N copies" tag; more than one is a
 * duplicate): the PC app's rule (lib/extraCopies copySets, the engine's collection::group,
 * docs/library-rules.md). An update or DLC is never a copy, wherever it is kept; an archive under a
 * quarter of the game's largest other copy is an add-on pack or an unlock, not a copy (#1093); and
 * copies are one release: a whole package of the game at another version (a backport's 1.0.301
 * beside 1.0.300) is no spare copy.
 */
export function copiesOf(parts: Part[]): number {
  return copySets({ locations: parts.map((p) => asLocation(p.entry)) }).reduce((m, s) => Math.max(m, s.length), 0);
}

export function filterGroups(list: GameGroup[], query: string): GameGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  // by the folder a part is kept in too: an update is often named only by it ("backport (5.xx to 10.xx)/update.pkg").
  // Only that one folder, not the whole path: "ps5" must not match every game under "Games/PS5".
  const folder = (path: string) => path.split("/").slice(-2, -1)[0] ?? "";
  return list.filter((g) => `${g.title} ${g.titleId} ${g.parts.map((p) => `${p.entry.name} ${folder(p.entry.path)}`).join(" ")}`.toLowerCase().includes(q));
}

/** The newest update among the parts (its version), "" when there is none. */
export function newestUpdate(g: GameGroup): string {
  return g.parts.find((p) => p.role === "update")?.entry.version ?? "";
}

/* ---- which place, which platform (#1003) ---- */

/** Every place at once. */
export const ALL_PLACES = "all";

export type PlatformFilter = "all" | "ps4" | "ps5";

/** A place the Library can be narrowed to. */
export interface Place {
  /** ALL_PLACES, a source's id ("console", a share's), or "console:<drive>" for one drive of this console. */
  id: string;
  kind: "all" | "console" | "drive" | "share";
  /** A share's name; "" for the others (the page names them in its language). */
  name: string;
  /** A drive's top folder ("/data", "/mnt/usb0"); "" for the others. */
  path: string;
}

/** The drive a path on this console is on: "/mnt/usb0" for "/mnt/usb0/homebrew/x", "/data" for "/data/x". */
export function driveOf(path: string): string {
  const m = /^\/mnt\/[^/]+/.exec(path);
  if (m) return m[0];
  return /^\/[^/]+/.exec(path)?.[0] ?? "";
}

/** The one-drive place an entry on this console belongs to ("console:/mnt/usb0"); a share's entry belongs to its share. */
export function placeOf(e: Pick<Entry, "source" | "path">): string {
  return e.source === CONSOLE_SOURCE ? `${CONSOLE_SOURCE}:${driveOf(e.path)}` : e.source;
}

/**
 * The places to choose from: all, this console, each of its drives that holds a game (only when
 * more than one does: with one, "this console" is that drive), then each share.
 */
export function placesOf(sources: readonly { id: string; name: string }[], entries: readonly Entry[]): Place[] {
  const out: Place[] = [{ id: ALL_PLACES, kind: "all", name: "", path: "" }];
  const drives: string[] = [];
  for (const e of entries) {
    if (e.source !== CONSOLE_SOURCE) continue;
    const d = driveOf(e.path);
    if (d && !drives.includes(d)) drives.push(d);
  }
  drives.sort();
  for (const s of sources) {
    if (s.id !== CONSOLE_SOURCE) {
      out.push({ id: s.id, kind: "share", name: s.name, path: "" });
      continue;
    }
    out.push({ id: s.id, kind: "console", name: "", path: "" });
    if (drives.length > 1) for (const d of drives) out.push({ id: `${CONSOLE_SOURCE}:${d}`, kind: "drive", name: "", path: d });
  }
  return out;
}

/**
 * What Scan walks for `place` (#1001): only the share chosen, only this console for it or one of its
 * drives (the console is scanned as one), and every source for ALL_PLACES or a place that is gone.
 */
export function sourcesToScan<S extends { id: string }>(sources: readonly S[], place: string): S[] {
  if (place === ALL_PLACES) return [...sources];
  const id = place === CONSOLE_SOURCE || place.startsWith(`${CONSOLE_SOURCE}:`) ? CONSOLE_SOURCE : place;
  const one = sources.filter((s) => s.id === id);
  return one.length ? one : [...sources];
}

/** The entries kept in `place` (all of them for ALL_PLACES). */
export function entriesIn(entries: Entry[], place: string): Entry[] {
  if (place === ALL_PLACES) return entries;
  return entries.filter((e) => e.source === place || placeOf(e) === place);
}

/**
 * "ps4" or "ps5" for a game: what the scan read from the package or folder (a PS5 package's own
 * header, else the title id it carries), and for a game the scan could not tell, its title id
 * (CUSA is a PS4 title, PPSA a PS5 one). "" when neither says (homebrew ids like ALEM00001, an
 * image the scan could not read): such a game shows under every filter, never under none (#1096).
 */
export function platformOf(g: Pick<GameGroup, "platform" | "titleId">): "ps4" | "ps5" | "" {
  if (g.platform === "ps4" || g.platform === "ps5") return g.platform;
  if (g.titleId.startsWith("CUSA")) return "ps4";
  if (g.titleId.startsWith("PPSA")) return "ps5";
  return "";
}

/** A filter keeps a game of its platform, and a game whose platform is not known (#1096). */
export function platformKept(of: "ps4" | "ps5" | "", platform: PlatformFilter): boolean {
  return platform === "all" || of === "" || of === platform;
}

export function filterPlatform(list: GameGroup[], platform: PlatformFilter): GameGroup[] {
  return list.filter((g) => platformKept(platformOf(g), platform));
}

/** The game's DLC packages for "Install all DLC" (#1096): every .pkg add-on, one copy per add-on
 *  (by content id; the highest version when there are several), leaving out the ones `skip` says
 *  are queued or installing already. In the order the parts list shows them. */
export function dlcToInstall(parts: readonly Part[], skip: (e: Entry) => boolean): Entry[] {
  const best = new Map<string, Entry>();
  for (const part of parts) {
    const e = part.entry;
    if (part.role !== "dlc" || e.kind !== "pkg" || skip(e)) continue;
    const id = e.content_id || e.key;
    const had = best.get(id);
    if (!had || compareVersions(e.version, had.version) > 0) best.set(id, e);
  }
  const keep = new Set(best.values());
  return parts.map((p) => p.entry).filter((e) => keep.has(e));
}

