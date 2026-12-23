// A package in parts on the PS5 (#1317): when a file is the first part of a set, and the helper's
// refusals as strings. Pure, shared by the app's Files and the PS5's own page. The helper has the
// last word on what belongs to a set (payload/include/pkg_parts.h): here only names are seen.

const SUFFIX_PART = /^(.*\.pkg)\.\d+$/i;
const NAMED_PART = /^(.*)_(\d+)\.pkg$/i;

/** `name` is a first part with later parts beside it (`Game.pkg` with a `Game.pkg.0`…, `Game_0.pkg`
 *  with a `Game_1.pkg`…), also when some are missing: the helper then says which. */
export function isFirstOfParts(name: string, siblings: readonly { name: string }[]): boolean {
  const lower = name.toLowerCase();
  if (!lower.endsWith(".pkg")) return false;
  const named = NAMED_PART.exec(name);
  const stem = named && Number(named[2]) === 0 ? named[1].toLowerCase() : null;
  return siblings.some((s) => {
    if (SUFFIX_PART.exec(s.name)?.[1].toLowerCase() === lower) return true;
    const m = stem === null ? null : NAMED_PART.exec(s.name);
    return !!m && m[1].toLowerCase() === stem && Number(m[2]) > 0;
  });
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
