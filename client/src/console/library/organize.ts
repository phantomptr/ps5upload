/**
 * Organize a folder of games on the console (R3), with the app's layout rules
 * (engine/crates/ps5upload-engine/src/collection/organize.rs, ported here so the TV page needs no
 * computer):
 *
 *   <folder>/<PS5|PS4>/<TitleID - Title>/<Title - TitleID - vVersion - Region - KIND>.<ext>
 *
 * A game folder keeps no extension, an image keeps its own; DLC carry their content-id segment; the
 * same release kept twice is filed beside its twin as "… - DUPLICATE"; a name that is taken gets
 * " (2)", " (3)"…; a copy already where it belongs stays. Nothing is overwritten or deleted, and
 * every move stays inside the one folder chosen (one drive, or one share).
 *
 * Planning is pure (tested directly). The helper then looks at every source and destination
 * (preview), re-checks each again just before it moves it (apply), and keeps an undo journal
 * (payload/include/library_care.h).
 */
import { call } from "../api";
import { inUseOf, type Bound } from "./care";
import { CONSOLE_SOURCE, type Entry } from "./model";

export const DUPLICATE_TAG = " - DUPLICATE";
/** The most moves one organize applies (the helper's LC_ORG_MAX). */
export const ORG_MAX = 256;

/** Safe for a file or folder name everywhere: reserved characters become spaces, runs collapse, cut at 120. */
export function sanitize(s: string): string {
  const mapped = Array.from(s)
    .map((c) => ('<>:"/\\|?*'.includes(c) || c.charCodeAt(0) < 32 ? " " : c))
    .join("");
  const joined = mapped.split(/\s+/).filter(Boolean).join(" ");
  const trimmed = joined.replace(/^[ .]+|[ .]+$/g, "");
  const chars = Array.from(trimmed);
  return chars.length > 120 ? chars.slice(0, 120).join("").replace(/[ .]+$/, "") : trimmed;
}

/** The third content-id segment ("UP1001-PPSA14251_00-DONPACK" -> "DONPACK"), when it is a plain name. */
export function contentSuffix(cid: string): string {
  const seg = cid.split("-")[2] ?? "";
  return /^[A-Za-z0-9_]*$/.test(seg) ? seg : "";
}

/** The region a content id says, shortened as the app names it. */
export function regionOf(cid: string): string {
  const pre = cid.trim().slice(0, 2).toUpperCase();
  return { EP: "EU", UP: "US", JP: "JP", HP: "AS" }[pre] ?? pre.replace(/[^A-Z]/g, "");
}

function kindLabel(type: Entry["type"]): string {
  return type === "game" ? "BASE" : type === "patch" ? "PATCH" : type === "dlc" ? "DLC" : "";
}

/** `Title - TitleID - vVersion - Region - KIND`, DLC with its content-id segment. */
export function cleanName(e: Pick<Entry, "title_id" | "version" | "content_id" | "type">, title: string): string {
  const tid = e.title_id.trim();
  const tt = title.trim();
  const parts: string[] = [];
  if (tt && tt !== tid) parts.push(tt);
  if (tid) parts.push(tid);
  if (e.version.trim()) parts.push(`v${e.version.trim()}`);
  const region = regionOf(e.content_id);
  if (region) parts.push(region);
  const kind = kindLabel(e.type);
  if (kind) parts.push(kind);
  const name = sanitize(parts.join(" - "));
  if (e.type === "dlc") {
    const suffix = contentSuffix(e.content_id);
    if (suffix) return sanitize(`${name} (${suffix})`);
  }
  return name;
}

/** `CUSA03041 - Red Dead Redemption 2`, or the id alone. */
export function titleFolder(titleId: string, title: string): string {
  const tid = titleId.trim();
  const tt = title.trim();
  if (tid && tt && tt !== tid) return sanitize(`${tid} - ${tt}`);
  return sanitize(tid || tt);
}

/** The folder title for one id: a base names it, a patch next; DLC alone share their common prefix. */
export function groupTitle(members: Pick<Entry, "type" | "title">[]): string {
  for (const kind of ["game", "patch"] as const) {
    const titles = members
      .filter((m) => m.type === kind && m.title)
      .map((m) => m.title)
      .sort((a, b) => Array.from(a).length - Array.from(b).length || (a < b ? -1 : a > b ? 1 : 0));
    if (titles.length) return titles[0];
  }
  const titles = [...new Set(members.map((m) => m.title).filter(Boolean))].sort();
  if (titles.length === 0) return "";
  if (titles.length === 1) return titles[0];
  const first = Array.from(titles[0]);
  let n = first.length;
  for (const t of titles.slice(1)) {
    const c = Array.from(t);
    let k = 0;
    while (k < n && k < c.length && c[k] === first[k]) k++;
    n = k;
  }
  const prefix = first.slice(0, n).join("");
  for (const sep of [" - ", ": ", " ("]) {
    const i = prefix.lastIndexOf(sep);
    if (i >= 0) return prefix.slice(0, i).trim();
  }
  const stripped = prefix.replace(/^[ \-:(]+|[ \-:(]+$/g, "");
  return stripped || titles[0];
}

const key = (p: string) => p.normalize("NFC").toLowerCase();
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/"));
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Names for one item: the base, then its content-id variant, then " (2)"... Its current name if it is one of them. */
function uniqueName(dir: string, base: string, cid: string, ext: string, taken: Set<string>, current: string | null): string {
  const stems = [base];
  const suffix = contentSuffix(cid);
  if (suffix) stems.push(`${base} (${suffix})`);
  for (let n = 2; n < 66; n++) stems.push(`${base} (${n})`);
  if (current != null) {
    const want = key(`${dir}/${current}`);
    for (const s of stems) if (key(`${dir}/${s}${ext}`) === want) return `${s}${ext}`;
  }
  for (const s of stems) if (!taken.has(key(`${dir}/${s}${ext}`))) return `${s}${ext}`;
  return `${base} (${Date.now()})${ext}`;
}

export type SkipReason = "no_id" | "archive" | "in_use" | "in_place" | "too_many";

export interface PlannedMove {
  entry: Entry;
  from: string;
  to: string;
  duplicate: boolean;
}

export interface OrgPlan {
  moves: PlannedMove[];
  skipped: { entry: Entry; reason: SkipReason }[];
}

/** Whether `p` is inside the folder `root` (not the folder itself). */
export function inside(root: string, p: string): boolean {
  return p.startsWith(`${root.replace(/\/+$/, "")}/`);
}

/**
 * The plan for the games found under `root` (an absolute console path, or "smb://<id>/<path>").
 * `entries`: the scan's items; those outside `root` are left out. A copy the console uses (a game
 * registered from it, a mounted image) is skipped.
 */
export function planOrganize(entries: Entry[], root: string, bound: Bound | null): OrgPlan {
  const r = root.replace(/\/+$/, "");
  const plan: OrgPlan = { moves: [], skipped: [] };
  const mine = entries.filter((e) => inside(r, e.at));
  const groups = new Map<string, Entry[]>();
  for (const e of mine) {
    if (e.kind === "archive") plan.skipped.push({ entry: e, reason: "archive" });
    else if (!/^[A-Z]{4}\d{5}$/.test(e.title_id.trim().toUpperCase()) || !/^ps[45]$/i.test(e.platform)) plan.skipped.push({ entry: e, reason: "no_id" });
    else if (e.source === CONSOLE_SOURCE && inUseOf(e, bound)) plan.skipped.push({ entry: e, reason: "in_use" });
    else {
      const id = e.title_id.trim().toUpperCase();
      groups.set(id, [...(groups.get(id) ?? []), e]);
    }
  }
  // every name already there is taken (a folder's too: no file lands on it), except what moves
  const taken = new Set<string>();
  for (const e of mine) taken.add(key(e.at));
  for (const ms of groups.values()) for (const e of ms) taken.delete(key(e.at));
  for (const [titleId, members] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const title = groupTitle(members);
    const counts = new Map<string, number>();
    for (const m of members) counts.set(m.platform.toUpperCase(), (counts.get(m.platform.toUpperCase()) ?? 0) + 1);
    const platform = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
    const dir = `${r}/${platform}/${titleFolder(titleId, title)}`;
    taken.add(key(dir));
    // one already in its folder is named first; a "DUPLICATE" never comes before its twin
    const ordered = [...members].sort((a, b) => {
      const ka = [a.type, baseOf(a.at).includes(DUPLICATE_TAG) ? 1 : 0, key(parentOf(a.at)) === key(dir) ? 0 : 1, a.at];
      const kb = [b.type, baseOf(b.at).includes(DUPLICATE_TAG) ? 1 : 0, key(parentOf(b.at)) === key(dir) ? 0 : 1, b.at];
      for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
      return 0;
    });
    const seen = new Set<string>();
    for (const e of ordered) {
      const ext = e.kind === "folder" ? "" : `.${(/\.([^./]+)$/.exec(e.name)?.[1] ?? "pkg").toLowerCase()}`;
      const identity = [e.kind, e.content_id, e.type, e.version, e.size].join("|");
      const duplicate = seen.has(identity);
      seen.add(identity);
      let base = cleanName(e, title || e.title);
      if (!base) {
        plan.skipped.push({ entry: e, reason: "no_id" });
        continue;
      }
      if (duplicate) base += DUPLICATE_TAG;
      const here = key(parentOf(e.at)) === key(dir) ? baseOf(e.at) : null;
      const name = uniqueName(dir, base, e.content_id, ext, taken, here);
      const to = `${dir}/${name}`;
      taken.add(key(to));
      if (key(to) === key(e.at)) {
        plan.skipped.push({ entry: e, reason: "in_place" });
        continue;
      }
      if (plan.moves.length >= ORG_MAX) {
        plan.skipped.push({ entry: e, reason: "too_many" });
        continue;
      }
      plan.moves.push({ entry: e, from: e.at, to, duplicate });
    }
  }
  return plan;
}

/** Where an organize can run: a drive's folder or a share's, as the helper's scope names it. */
export function scopeOf(root: string): string {
  if (root.startsWith("smb://")) {
    const i = root.indexOf("/", 6);
    return i < 0 ? root : root.slice(0, i);
  }
  return /^(\/data|\/mnt\/(?:usb|ext)\d{1,2})(\/|$)/.exec(root)?.[1] ?? "";
}

// ---- the helper ----

export interface OrgMove {
  from: string;
  to: string;
  /** P planned, S skipped, D done, U undone */
  state: "P" | "S" | "D" | "U";
  why: string;
  size: number;
  isDir: boolean;
}

export interface OrgResult {
  token: string;
  scope: string;
  when: number;
  total: number;
  done: number;
  undone: number;
  skipped: number;
  moves: OrgMove[];
}

export function parseOrg(j: unknown): OrgResult | null {
  if (!j || typeof j !== "object") return null;
  const o = j as Record<string, unknown>;
  if (o.none === true || typeof o.scope !== "string" || !Array.isArray(o.moves)) return null;
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  return {
    token: typeof o.token === "string" ? o.token : "",
    scope: o.scope,
    when: num(o.when),
    total: num(o.total),
    done: num(o.done),
    undone: num(o.undone),
    skipped: num(o.skipped),
    moves: (o.moves as Record<string, unknown>[]).map((m) => ({
      from: typeof m?.from === "string" ? m.from : "",
      to: typeof m?.to === "string" ? m.to : "",
      state: (["P", "S", "D", "U"].includes(m?.state as string) ? m.state : "S") as OrgMove["state"],
      why: typeof m?.why === "string" ? m.why : "",
      size: num(m?.size),
      isDir: m?.is_dir === true,
    })),
  };
}

export async function previewOrganize(scope: string, moves: Pick<PlannedMove, "from" | "to">[]): Promise<OrgResult> {
  const r = parseOrg(await call("/api/care/organize/preview", { scope, moves: moves.map((m) => `${m.from}\t${m.to}`) }));
  if (!r) throw new Error("bad_reply");
  return r;
}

export async function applyOrganize(token: string): Promise<void> {
  await call("/api/care/organize/apply", { token });
}

export async function undoOrganize(): Promise<void> {
  await call("/api/care/organize/undo");
}

export interface OrgStatus {
  running: boolean;
  undo: boolean;
  result: OrgResult | null;
}

export async function readOrganize(): Promise<OrgStatus> {
  const r = await call<Record<string, unknown>>("/api/care/organize/status");
  return { running: r?.running === true, undo: r?.undo === true, result: parseOrg(r?.result) };
}

export async function lastOrganize(): Promise<OrgResult | null> {
  return parseOrg(await call("/api/care/organize/last"));
}
