// A package in parts on the PS5 (#1317): when a file is the first part of a set, and the helper's
// refusals as strings. Pure, shared by the app's Files and the PS5's own page. The helper has the
// last word on what belongs to a set (payload/include/pkg_parts.h): here only names are seen.

/** `Game.pkg.0`, `Game.pkg.1`…: later parts of `Game.pkg`. Not `.001`, which is counted. */
export const SUFFIX_PART = /^(.*\.pkg)\.(0|[1-9]\d*)$/i;
export const NAMED_PART = /^(.*)_(\d+)\.pkg$/i;
/** `Game_sc.pkg`: the last file of some sets named by part, after `Game_0.pkg`, `Game_1.pkg`… (#1391). */
const CONTAINER_PART = /^(.*)_sc\.pkg$/i;
/** `Game.pkg.001`, `Game.pkg.002`…: a set counted with at least two digits, from 1 or from 0. */
const COUNTED_PART = /^(.*\.pkg)\.(\d{2,9})$/i;

/** The set `name` (`Game_sc.pkg`) is the last file of, in lower case; null for any other name. */
export function containerPartOf(name: string): string | null {
  return CONTAINER_PART.exec(name)?.[1].toLowerCase() ?? null;
}

/** `name` is what a set's `Game_sc.pkg` is called, with the first part (`Game_0.pkg`) beside it. A
 *  name only: it can be a package of its own, which its header then says (isLonePart). */
export function isContainerPart(name: string, siblings: readonly { name: string }[]): boolean {
  const stem = containerPartOf(name);
  if (stem === null) return false;
  return siblings.some((s) => {
    const m = NAMED_PART.exec(s.name);
    return !!m && m[1].toLowerCase() === stem && Number(m[2]) === 0;
  });
}

/** The counted part `name` is: its package's name in lower case, its number and the digits. */
export function countedPart(name: string): { lead: string; n: number; width: number } | null {
  const m = COUNTED_PART.exec(name);
  return m ? { lead: m[1].toLowerCase(), n: Number(m[2]), width: m[2].length } : null;
}

/** `name` alone says it is the first part of a counted set (`Game.pkg.001`, `Game.pkg.000`). */
export function isCountedFirst(name: string): boolean {
  return /\.pkg\.0+[01]$/i.test(name);
}

/** The first part of the counted set `part` belongs to is among `names` (lower case). */
export function hasCountedFirst(part: { lead: string; n: number; width: number }, names: ReadonlySet<string>): boolean {
  return [0, 1].some((k) => k < part.n && names.has(`${part.lead}.${String(k).padStart(part.width, "0")}`));
}

/** `name` is a first part with later parts beside it (`Game.pkg` with a `Game.pkg.0`…, `Game_0.pkg`
 *  with a `Game_1.pkg`… or a `Game_sc.pkg`), also when some are missing: the helper then says which. A `Game.pkg.001`
 *  is one by its name. */
export function isFirstOfParts(name: string, siblings: readonly { name: string }[]): boolean {
  const lower = name.toLowerCase();
  const counted = countedPart(name);
  if (counted)
    return isCountedFirst(name) && !hasCountedFirst(counted, new Set(siblings.map((s) => s.name.toLowerCase())));
  if (!lower.endsWith(".pkg")) return false;
  const named = NAMED_PART.exec(name);
  const stem = named && Number(named[2]) === 0 ? named[1].toLowerCase() : null;
  return siblings.some((s) => {
    if (SUFFIX_PART.exec(s.name)?.[1].toLowerCase() === lower) return true;
    if (stem !== null && containerPartOf(s.name) === stem) return true;
    const m = stem === null ? null : NAMED_PART.exec(s.name);
    return !!m && m[1].toLowerCase() === stem && Number(m[2]) > 0;
  });
}

const inFolder = (path: string) => {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  return { dir: path.slice(0, at), name: path.slice(at).toLowerCase() };
};

/** The place of `name` in a package in parts, and whose: 0 is the first part. Null for any other name. */
function partOf(name: string): { set: string; at: number } | null {
  const suffix = SUFFIX_PART.exec(name);
  if (suffix) return { set: suffix[1], at: Number(suffix[2]) + 1 };
  const counted = countedPart(name);
  if (counted) return { set: `${counted.lead}.`, at: counted.n };
  const container = containerPartOf(name);
  if (container !== null) return { set: `${container}_`, at: Infinity };
  const named = NAMED_PART.exec(name);
  return named ? { set: `${named[1]}_`, at: Number(named[2]) } : null;
}

/** `name` is what a later part of a package is called. A name only: `Game_2.pkg` can be a package. */
export function namedAsLaterPart(name: string): boolean {
  const part = partOf(name.toLowerCase());
  return !!part && part.at > (countedPart(name) ? 1 : 0);
}

/** The file at `path`, picked on its own, is a later part and no package: it has no package header, or
 *  it is a PS5 package's `_sc.pkg`, whose header (`head`) is only the container's (#1391). */
export function isLonePart(
  path: string,
  head: { content_id?: string; platform?: string; kind?: unknown } | undefined,
): boolean {
  const name = path.split(/[/\\]/).pop() ?? path;
  if (!head?.content_id) return namedAsLaterPart(name);
  const container = (head.kind as { kind?: string } | undefined)?.kind === "cnt_container";
  return containerPartOf(name) !== null && container && head.platform?.toLowerCase() === "ps5";
}

/** What was read of the file `name` on a PS5 says that it is only a PS5 package's container: a whole
 *  PS5 package has a header around it that says how it is signed. */
export function readAsContainer(
  name: string,
  meta: { platform?: string; authenticity?: string } | null,
): boolean {
  const signed = meta?.authenticity === "fake_debug" || meta?.authenticity === "retail";
  return containerPartOf(name) !== null && meta?.platform === "ps5" && !signed;
}

/** `path` is one of the later parts of the package that starts at `first` and has `parts` files. */
export function isPartOf(path: string, first: string, parts: number): boolean {
  const a = inFolder(path);
  const b = inFolder(first);
  if (parts < 2 || a.dir !== b.dir || a.name === b.name || namedAsLaterPart(b.name)) return false;
  const later = partOf(a.name);
  if (!later) return false;
  const lead = partOf(b.name);
  if (!lead) return later.set === b.name && later.at < parts;
  if (later.at === Infinity) return later.set === lead.set;
  return later.set === lead.set && later.at > lead.at && later.at - lead.at < parts;
}

export interface PartsText {
  key:
    | "cw_pkg_err_part_missing"
    | "cw_pkg_err_part_size"
    | "cw_pkg_err_part_foreign"
    | "cw_pkg_err_parts_stopped"
    | "cw_pkg_err_parts_start"
    | "cw_pkg_err_parts_no_space";
  vars: Record<string, string>;
}

/** What went wrong with a set, from the helper's message (or an error that has it inside), as a
 *  string key and its values. Null when it is about something else. */
export function partsErrorText(message: string): PartsText | null {
  const part = /pkg_part_(missing|size|foreign): *([^\r\n]+)/.exec(message);
  if (part) {
    return {
      key: `cw_pkg_err_part_${part[1] as "missing" | "size" | "foreign"}`,
      vars: { file: part[2].trim() },
    };
  }
  if (message.includes("pkg_install_parts_stopped")) return { key: "cw_pkg_err_parts_stopped", vars: {} };
  if (message.includes("pkg_install_parts_no_space")) return { key: "cw_pkg_err_parts_no_space", vars: {} };
  const start = /pkg_install_parts_unavailable(?:: *([^\r\n]+))?/.exec(message);
  if (start) return { key: "cw_pkg_err_parts_start", vars: { reason: start[1]?.trim() || "?" } };
  return null;
}
