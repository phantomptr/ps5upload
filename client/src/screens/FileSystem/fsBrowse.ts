import { compareNames } from "../../lib/collate";

// File-manager browsing helpers for the Files screen: column sorting and the keyboard map.
// Pure, so the screen stays a thin wiring layer and these stay tested.

export type SortKey = "name" | "size" | "mtime";
export interface SortState {
  key: SortKey;
  desc: boolean;
}

interface Sortable {
  name: string;
  kind: string;
  size: number;
  mtime?: number;
}

/** Folders first (as every file manager does), then by the chosen column; ties by name.
 *  By size, a folder sorts by its known size (`dirSize`, #974); a folder whose size is not known
 *  goes after the known ones whichever way the column runs. */
export function sortEntries<T extends Sortable>(
  entries: T[],
  sort: SortState,
  dirSize?: (name: string) => number | undefined,
): T[] {
  const dir = sort.desc ? -1 : 1;
  const byName = (a: T, b: T) => compareNames(a.name, b.name);
  return [...entries].sort((a, b) => {
    const ad = a.kind === "dir" ? 0 : 1;
    const bd = b.kind === "dir" ? 0 : 1;
    if (ad !== bd) return ad - bd;
    if (sort.key === "size" && ad === 0) {
      const as = dirSize?.(a.name);
      const bs = dirSize?.(b.name);
      if (as === undefined || bs === undefined) {
        if (as !== undefined) return -1;
        if (bs !== undefined) return 1;
        return byName(a, b);
      }
      return as === bs ? byName(a, b) : (as - bs) * dir;
    }
    const c =
      sort.key === "size"
        ? a.size - b.size
        : sort.key === "mtime"
          ? (a.mtime ?? 0) - (b.mtime ?? 0)
          : byName(a, b);
    // Equal on the column (two folders by size): by name A to Z whichever way the column runs.
    return c === 0 ? byName(a, b) : c * dir;
  });
}

/** Clicking a column: the same column flips the order, a new one starts ascending. */
export function nextSort(cur: SortState, key: SortKey): SortState {
  return cur.key === key ? { key, desc: !cur.desc } : { key, desc: false };
}

export type FsKeyAction =
  | "select-all"
  | "copy"
  | "cut"
  | "paste"
  | "delete"
  | "rename"
  | "refresh"
  | "up"
  | "open"
  | "clear";

/** The browser's key event, trimmed to what the map reads. */
export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * The Files screen's keyboard map. Ctrl on Windows/Linux, ⌘ on macOS. Plain Backspace goes up
 * a folder (as FTP clients' remote panes do); Delete and ⌘⌫ delete the selection.
 */
export function fsKeyAction(e: KeyLike): FsKeyAction | null {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (mod && !e.altKey) {
    if (k === "a") return "select-all";
    if (k === "c") return "copy";
    if (k === "x") return "cut";
    if (k === "v") return "paste";
    if (k === "r") return "refresh";
    if (e.metaKey && k === "Backspace") return "delete";
    return null;
  }
  if (e.altKey) return null;
  switch (k) {
    case "Delete":
      return "delete";
    case "F2":
      return "rename";
    case "F5":
      return "refresh";
    case "Backspace":
      return "up";
    case "Enter":
      return "open";
    case "Escape":
      return "clear";
    default:
      return null;
  }
}

/** True when keystrokes belong to a text field, an open dialog, or a part of the page that keeps
 *  its own keys (`data-keys-own`: the other side of the two panes), not the file list. */
export function keysBelongElsewhere(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable) return true;
  return !!el.closest('[role="dialog"],[role="menu"],[data-keys-own]');
}

/** Normalizes a typed path: absolute (a missing first slash is added), single slashes, no trailing
 *  slash (except "/"). Null for what is no PS5 path: nothing, `C:\games`, `smb://nas`. */
export function normalizeTypedPath(raw: string): string | null {
  const typed = raw.trim();
  if (!typed || typed.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(typed)) return null;
  const t = `/${typed}`;
  const collapsed = t.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/$/, "") : "/";
}

/** What the path box suggests: folders opened lately, pinned ones, then the drives, each once. */
export function pathSuggestions(...lists: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(lists.flat())];
}
