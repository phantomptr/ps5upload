import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import {
  Check,
  ChevronUp,
  File as FileIcon,
  Folder,
  HardDrive,
  Lock,
  PackagePlus,
  RefreshCw,
  Send,
  X,
  ScanSearch,
} from "lucide-react";

import { Button } from ".";
import { localFs, storageAccessUsesPrompt, type LocalSort } from "../api/localFs";
import { RemoteApiError } from "../api/remote";
import { parentOf, fmtSize } from "../lib/pathBrowser";
import { displayPath, remotePath } from "../lib/remotePath";
import { hostOf } from "../lib/addr";
import { createLatest, settleLatest } from "../lib/latest";
import { CONSOLE_ROOTS, listPlace, serverParent, type Place } from "../lib/placeList";
import { useConnectionsStore } from "../state/connections";
import { useLocalPickerStore } from "../state/localPicker";
import { usePackageViewer } from "../state/packageViewer";
import { activateFocusTrap } from "../lib/focusTrap";
import { useTr } from "../state/lang";
import { humanizeCaught } from "../lib/humanizeError";
import { childToReveal, REVEAL_MS } from "../lib/revealChild";
import { pickerStartFolder } from "../lib/pickerLastFolder";

/**
 * Global in-app file/folder browser. Mounted once at the app root; driven
 * by the localPicker store (screens call `pickLocalPath({ mode })`).
 *
 * Two jobs. On Android, scoped storage makes `plugin-dialog`'s directory
 * picker a no-op and its file picker return `content://` URIs, neither of
 * which the engine (it walks real `std::fs` paths) can use; with all-files
 * access granted we browse the real filesystem via `local_list_dir` instead.
 * And on every platform it browses a saved server (SMB, FTP, SFTP) through
 * the engine, resolving with a `remote://` path.
 */

export interface PickerEntry {
  name: string;
  /** Local: the full path. Server: the server path ("/games/a.pkg"). */
  path: string;
  is_dir: boolean;
  size: number;
}

export interface PickerViewProps {
  title: string;
  mode: "file" | "folder" | "any";
  entries: PickerEntry[];
  cwdLabel: string;
  canGoUp: boolean;
  loading: boolean;
  error: string | null;
  hint: string | null;
  hasMore: boolean;
  filters?: { name: string; extensions: string[] }[];
  /** Android grant state (local only). */
  granted: boolean | null;
  roots: string[];
  currentRoot?: string;
  remote: boolean;
  actions: boolean;
  onOpenDir: (path: string) => void;
  onPickFile: (path: string) => void;
  onUp: () => void;
  onUseFolder: () => void;
  onLoadMore: () => void;
  onRetry: () => void;
  /** Reads the folder shown again, from the server itself (servers and cloud drives). */
  onRefresh?: () => void;
  onEditConnection: () => void;
  onInstall: (path: string) => void;
  /** Open a file in the package viewer (Connections → Browse). */
  onView?: (path: string) => void;
  onSend: (path: string) => void;
  onCancel: () => void;
  onRoot: (root: string) => void;
  onRequestAccess: () => void;
  /** Several at once: pickable rows get a checkbox, kept across folders. */
  multiple?: boolean;
  selected?: string[];
  onToggle?: (path: string) => void;
  onAddSelected?: () => void;
  /** The folder just come back out of (its name): focused and lit for a moment. */
  revealed?: string | null;
  /** This device's folders only (#1159): by name or newest first; absent hides the switch. */
  sort?: LocalSort;
  onSort?: (sort: LocalSort) => void;
}

function passes(name: string, filters?: { extensions: string[] }[]): boolean {
  const exts = (filters ?? []).flatMap((f) => f.extensions.map((e) => e.toLowerCase()));
  if (exts.length === 0 || exts.includes("*")) return true;
  const dot = name.lastIndexOf(".");
  return dot > 0 && exts.includes(name.slice(dot + 1).toLowerCase());
}

export function PickerView(p: PickerViewProps) {
  const tr = useTr();
  const shown = p.entries.filter((e) => e.is_dir || passes(e.name, p.filters));
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCancelRef = useRef(p.onCancel);
  useEffect(() => {
    onCancelRef.current = p.onCancel;
  });
  // Keep Tab inside the picker while it is up; Escape cancels. Both go through
  // the shared modal stack, so with the package viewer (a Drawer) or a confirm
  // open on top, Escape is theirs and the picker underneath stays put.
  // Back out of a folder: the folder left comes into view with focus, so Enter opens it again.
  useEffect(() => {
    if (!p.revealed) return;
    const row = panelRef.current?.querySelector<HTMLElement>(
      `[data-picker-name="${CSS.escape(p.revealed)}"]`,
    );
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    row.focus({ preventScroll: true });
  }, [p.revealed]);
  useEffect(
    () =>
      activateFocusTrap(() => panelRef.current, window, {
        onEscape: (e) => {
          e.preventDefault();
          onCancelRef.current();
        },
      }),
    [],
  );
  return (
    // z-[55]: above a Modal (z-50) that opened the picker — Collection's folders dialog opened it
    // behind itself — and below the confirm/prompt layer (z-[60]).
    <div
      className="anim-scrim scrim fixed inset-0 z-[55] flex items-end justify-center sm:items-center"
      style={{ paddingTop: "var(--safe-top)", paddingBottom: "var(--safe-bottom)" }}
      onClick={p.onCancel}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={p.title}
        tabIndex={-1}
        className="anim-sheet glass-float elev-3 flex max-h-[88dvh] w-full max-w-lg flex-col rounded-t-[var(--radius-panel)] sm:max-h-[80dvh] sm:rounded-[var(--radius-panel)]"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center gap-2 border-b border-[var(--color-border)] px-4 py-3">
          <span className="flex-1 truncate text-sm font-semibold">{p.title}</span>
          <button
            type="button"
            aria-label={tr("cancel", undefined, "Cancel")}
            className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface)]"
            onClick={p.onCancel}
          >
            <X size={18} />
          </button>
        </header>

        {p.granted === false ? (
          <div className="flex flex-col items-center gap-3 px-5 py-8 text-center">
            <Lock size={28} className="text-[var(--color-muted)]" />
            <p className="text-sm font-medium">
              {tr("picker_grant_title", undefined, "Allow access to your files")}
            </p>
            <p className="text-xs text-[var(--color-muted)]">
              {storageAccessUsesPrompt()
                ? tr(
                    "picker_grant_hint_prompt",
                    undefined,
                    "To upload a game folder or .zip, PS5Upload needs permission to read your files. Tap Allow, say yes in the prompt, then tap Retry.",
                  )
                : tr(
                    "picker_grant_hint",
                    undefined,
                    "To upload a game folder or .zip, PS5Upload needs permission to read your files. Tap below, enable “Allow access to manage all files”, then come back and tap Retry.",
                  )}
            </p>
            <div className="mt-2 flex gap-2">
              <Button variant="primary" size="sm" onClick={p.onRequestAccess}>
                {storageAccessUsesPrompt()
                  ? tr("picker_allow", undefined, "Allow")
                  : tr("picker_open_settings", undefined, "Open settings")}
              </Button>
              <Button variant="ghost" size="sm" onClick={p.onRetry}>
                <RefreshCw size={14} />
                {tr("picker_retry", undefined, "Retry")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 border-b border-[var(--color-border)] px-3 py-2">
              <button
                type="button"
                disabled={!p.canGoUp}
                aria-label={tr("picker_up", undefined, "Up one level")}
                className="rounded p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface)] disabled:opacity-30"
                onClick={p.onUp}
              >
                <ChevronUp size={18} />
              </button>
              <span className="flex-1 truncate text-xs text-[var(--color-muted)]">{p.cwdLabel}</span>
              {p.onRefresh && (
                <button
                  type="button"
                  aria-label={tr("refresh", undefined, "Refresh")}
                  title={tr("refresh", undefined, "Refresh")}
                  disabled={p.loading}
                  className="rounded p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface)] disabled:opacity-30"
                  onClick={p.onRefresh}
                  data-testid="picker-refresh"
                >
                  <RefreshCw size={16} />
                </button>
              )}
              {p.sort && p.onSort && (
                <button
                  type="button"
                  aria-pressed={p.sort === "newest"}
                  className="shrink-0 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-2 py-0.5 text-xs"
                  onClick={() => p.onSort?.(p.sort === "newest" ? "name" : "newest")}
                >
                  {p.sort === "newest"
                    ? tr("picker_sort_newest", undefined, "Newest first")
                    : tr("picker_sort_name", undefined, "A to Z")}
                </button>
              )}
              {!p.remote && p.roots.length > 1 && (
                <select
                  className="max-w-[40%] truncate rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-1 py-0.5 text-xs"
                  value={p.currentRoot ?? ""}
                  onChange={(e) => e.target.value && p.onRoot(e.target.value)}
                >
                  <option value="" disabled>
                    {tr("picker_roots", undefined, "Storage")}
                  </option>
                  {p.roots.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {p.loading && shown.length === 0 ? (
                <div className="px-4 py-8 text-center text-xs text-[var(--color-muted)]">
                  {tr("picker_loading", undefined, "Loading…")}
                </div>
              ) : p.error ? (
                <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-xs">
                  <span className="text-[var(--color-bad)]">{p.error}</span>
                  {p.hint && <span className="text-[var(--color-muted)]">{p.hint}</span>}
                  <div className="mt-1 flex gap-2">
                    <Button variant="ghost" size="sm" onClick={p.onRetry}>
                      <RefreshCw size={14} />
                      {tr("picker_retry", undefined, "Retry")}
                    </Button>
                    {p.remote && (
                      <Button variant="ghost" size="sm" onClick={p.onEditConnection}>
                        {tr("picker_edit_connection", undefined, "Edit connection")}
                      </Button>
                    )}
                  </div>
                </div>
              ) : shown.length === 0 ? (
                <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-xs text-[var(--color-muted)]">
                  <HardDrive size={20} />
                  {tr("picker_empty", undefined, "This folder is empty.")}
                </div>
              ) : (
                <ul>
                  {shown.map((e) => {
                    const selectable = e.is_dir || p.mode !== "folder";
                    const isPkg = !e.is_dir && e.name.toLowerCase().endsWith(".pkg");
                    const tickable = p.multiple && (e.is_dir ? p.mode !== "file" : p.mode !== "folder");
                    return (
                      <li
                        key={e.path}
                        className={"flex flex-wrap items-center" + (e.is_dir && p.revealed === e.name ? " fs-reveal" : "")}
                      >
                        {tickable && (
                          <input
                            type="checkbox"
                            className="ms-4 h-4 w-4 shrink-0"
                            checked={p.selected?.includes(e.path) ?? false}
                            onChange={() => p.onToggle?.(e.path)}
                            aria-label={tr("batch_include", { name: e.name }, "Include {name}")}
                          />
                        )}
                        <button
                          type="button"
                          disabled={!selectable && !p.actions}
                          // With actions beside it, the row (icon, name, size) asks for 20rem, so
                          // the name keeps about 12rem; with less room the buttons go under it.
                          className={
                            "flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-start hover:bg-[var(--color-surface)] disabled:opacity-40" +
                            (p.actions ? " basis-[20rem]" : " basis-[12rem]")
                          }
                          data-picker-name={e.name}
                          onClick={() => {
                            if (e.is_dir) p.onOpenDir(e.path);
                            else if (p.mode !== "folder" && !p.actions) {
                              if (p.multiple) p.onToggle?.(e.path);
                              else p.onPickFile(e.path);
                            }
                          }}
                        >
                          {e.is_dir ? (
                            <Folder size={18} className="shrink-0 text-[var(--color-accent)]" />
                          ) : (
                            <FileIcon size={18} className="shrink-0 text-[var(--color-muted)]" />
                          )}
                          <span className="flex-1 truncate text-sm">{e.name}</span>
                          {!e.is_dir && (
                            <span className="shrink-0 text-xs text-[var(--color-muted)]">
                              {fmtSize(e.size)}
                            </span>
                          )}
                        </button>
                        {/* On a phone the actions go under the name: beside it they left the
                            name no room at all (#1068). */}
                        {p.actions && !e.is_dir && (
                          <span className="ms-auto flex shrink-0 flex-wrap justify-end gap-1 pe-3" data-picker-actions>
                            {p.onView && /\.(f?pkg|exfat|ffpkg|ffpfsc)$/i.test(e.name) && (
                              <Button variant="ghost" size="sm" onClick={() => p.onView!(e.path)}>
                                <ScanSearch size={14} />
                                {tr("viewer_related_view", undefined, "View")}
                              </Button>
                            )}
                            {isPkg && (
                              <Button variant="ghost" size="sm" onClick={() => p.onInstall(e.path)}>
                                <PackagePlus size={14} />
                                {tr("picker_install", undefined, "Install")}
                              </Button>
                            )}
                            <Button variant="ghost" size="sm" onClick={() => p.onSend(e.path)}>
                              <Send size={14} />
                              {tr("picker_send", undefined, "Send to PS5")}
                            </Button>
                          </span>
                        )}
                      </li>
                    );
                  })}
                  {p.hasMore && (
                    <li>
                      <button
                        type="button"
                        disabled={p.loading}
                        className="w-full px-4 py-3 text-center text-xs text-[var(--color-accent)] hover:bg-[var(--color-surface)]"
                        onClick={p.onLoadMore}
                      >
                        {p.loading
                          ? tr("picker_loading", undefined, "Loading…")
                          : tr("picker_load_more", undefined, "Load more")}
                      </button>
                    </li>
                  )}
                </ul>
              )}
            </div>

            {(p.mode !== "file" || p.multiple) && !p.actions && (
              <footer className="flex flex-wrap items-center gap-2 border-t border-[var(--color-border)] px-4 py-3">
                <span
                  className={`min-w-0 flex-1 basis-[12rem] text-xs text-[var(--color-muted)] ${p.mode !== "file" ? "truncate" : ""}`}
                >
                  {p.mode !== "file" ? (
                    <>
                      {tr("picker_use_this", undefined, "Use the open folder:")}{" "}
                      <span className="font-medium text-[var(--color-text)]">{p.cwdLabel}</span>
                    </>
                  ) : (
                    tr("picker_tick_hint", undefined, "Tick files in any folder, then add them together.")
                  )}
                </span>
                {/* With folders ticked, "Use this folder" would drop them: Add is the one action. */}
                {p.mode !== "file" && !(p.multiple && p.selected?.length) && (
                  <Button variant={p.multiple ? "secondary" : "primary"} size="sm" onClick={p.onUseFolder}>
                    <Check size={14} />
                    {tr("picker_use_folder", undefined, "Use this folder")}
                  </Button>
                )}
                {p.multiple && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!p.selected?.length}
                    onClick={p.onAddSelected}
                  >
                    <Check size={14} />
                    {tr("picker_add_selected", { count: p.selected?.length ?? 0 }, "Add {count}")}
                  </Button>
                )}
              </footer>
            )}
          </>
        )}
      </div>
    </div>
  );
}

const LAST_DIR_KEY = "ps5upload.remoteLastDir.";

const SORT_KEY = "ps5upload.picker.sort";

/** The order last chosen for this device's folders, kept across pickers. */
function readSort(): LocalSort {
  try {
    return window.localStorage.getItem(SORT_KEY) === "newest" ? "newest" : "name";
  } catch {
    return "name";
  }
}

function writeSort(sort: LocalSort) {
  try {
    window.localStorage.setItem(SORT_KEY, sort);
  } catch {
    /* private mode: the choice lasts this picker only */
  }
}

function readLastDir(id: string): string | null {
  try {
    return window.localStorage.getItem(LAST_DIR_KEY + id);
  } catch {
    return null;
  }
}

function writeLastDir(id: string, dir: string) {
  try {
    window.localStorage.setItem(LAST_DIR_KEY + id, dir);
  } catch {
    /* a remembered folder is a convenience */
  }
}


/** A pick on the console, as the converter reads it: `ps5://<host><path>`. */
export function consolePickResult(host: string, path: string): string {
  return `ps5://${hostOf(host)}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Whether the picker steps aside for the package viewer. It does only for a View pressed in
 *  the picker itself, and only while that viewer is open: closing the viewer returns to the
 *  picker in the folder it was left in, instead of making the user find the folder again. */
export function pickerHiddenForViewer(viewingFromPicker: boolean, viewerOpen: boolean): boolean {
  return viewingFromPicker && viewerOpen;
}

export function LocalPathPicker() {
  const tr = useTr();
  const viewerOpen = usePackageViewer((s) => s.request !== null);
  const [viewingFromPicker, setViewingFromPicker] = useState(false);
  const navigate = useNavigate();
  const pending = useLocalPickerStore((s) => s.pending);
  const settle = useLocalPickerStore((s) => s.settle);
  const settleMany = useLocalPickerStore((s) => s.settleMany);
  const connections = useConnectionsStore((s) => s.connections);

  const source = pending?.source;
  const purpose = pending?.purpose;
  const connectionId = source && source !== "local" && "connectionId" in source ? source.connectionId : null;
  const consoleHost = source && source !== "local" && "console" in source ? source.console : null;
  const connection = connectionId ? connections.find((c) => c.id === connectionId) : undefined;

  const [granted, setGranted] = useState<boolean | null>(null);
  const [roots, setRoots] = useState<string[]>([]);
  const [cwd, setCwd] = useState<string | null>(null);
  const [entries, setEntries] = useState<PickerEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  /** A multi-pick's ticked paths, in the order ticked (raw, before the source prefix). */
  const [selected, setSelected] = useState<string[]>([]);
  /** The folder shown (set once its listing is in), and the folder come back out of. */
  const cwdRef = useRef<string | null>(null);
  /** The folder loads in flight: only the newest one's answer is applied. */
  const loads = useRef(createLatest());
  const [revealed, setRevealed] = useState<string | null>(null);
  const [sort, setSort] = useState<LocalSort>(readSort);
  const sortRef = useRef(sort);
  useEffect(() => {
    if (!revealed) return;
    const timer = setTimeout(() => setRevealed(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [revealed]);

  const loadDir = useCallback(
    async (path: string, more?: string, refresh?: boolean): Promise<boolean | "stale"> => {
      const from = cwdRef.current;
      setLoading(true);
      setError(null);
      setHint(null);
      const place: Place = consoleHost
        ? { kind: "console", host: consoleHost }
        : connectionId
          ? { kind: "server", id: connectionId }
          : { kind: "computer" };
      const r = await settleLatest(loads.current, () => listPlace(place, path, more, sortRef.current, refresh));
      // Answered after a newer load began (Load more, then another folder opened before the
      // page arrived): that load owns the list, the folder shown and the spinner. Applying this
      // one would put one folder's files in another.
      if (r === "stale") return "stale";
      setLoading(false);
      if (!r.ok) {
        const e = r.error;
        setError(humanizeCaught(e));
        setHint(e instanceof RemoteApiError ? (e.hint ?? null) : null);
        setCwd(path);
        setRevealed(null);
        cwdRef.current = path;
        return false;
      }
      const page = r.value;
      setEntries((prev) => (more ? [...prev, ...page.entries] : page.entries));
      setCursor(page.more);
      if (connectionId) writeLastDir(connectionId, path);
      setCwd(path);
      if (!more) setRevealed(childToReveal(from, path));
      cwdRef.current = path;
      return true;
    },
    [connectionId, consoleHost],
  );

  const begin = useCallback(async () => {
    setError(null);
    setHint(null);
    setLoading(true);
    if (consoleHost) {
      setGranted(true);
      setRoots(CONSOLE_ROOTS);
      await loadDir(CONSOLE_ROOTS[0]);
      return;
    }
    if (connectionId) {
      setGranted(true);
      const start = readLastDir(connectionId) || connection?.start_path || "/";
      await loadDir(start.startsWith("/") ? start : `/${start}`);
      return;
    }
    setGranted(null);
    try {
      const ok = await localFs.accessGranted();
      setGranted(ok);
      if (!ok) {
        setLoading(false);
        return;
      }
      const rs = await localFs.storageRoots();
      setRoots(rs);
      // The folder this kind of pick last used (#1040); one that is gone falls back to the root.
      // A load a newer one replaced ("stale") is not a missing folder: no fallback over it.
      const last = pickerStartFolder(purpose);
      if (last && (await loadDir(last)) !== false) return;
      if (rs.length) await loadDir(rs[0]);
      else setLoading(false);
    } catch (e) {
      setError(humanizeCaught(e));
      setGranted(true); // don't trap the user on a probe failure
      setLoading(false);
    }
  }, [connectionId, consoleHost, connection?.start_path, loadDir, purpose]);

  // Each time a new request opens, (re)start the browser.
  useEffect(() => {
    if (pending) {
      // A page still on its way for the request before this one must not land in this one.
      loads.current.invalidate();
      setCwd(null);
      cwdRef.current = null;
      setRevealed(null);
      setEntries([]);
      setCursor(null);
      setSelected([]);
      void begin();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  // The viewer opened from here has closed: the flag has done its job. (Derived visibility,
  // so no effect is needed to "re-show" the picker.)
  const hidden = pickerHiddenForViewer(viewingFromPicker, viewerOpen);
  if (!pending) return null;
  if (hidden) return null;

  const parent = cwd ? (connectionId || consoleHost ? serverParent(cwd) : parentOf(cwd)) : null;
  const resultOf = (path: string) =>
    consoleHost
      ? consolePickResult(consoleHost, path)
      : connectionId
        ? remotePath(connectionId, path)
        : path;
  const finish = (path: string) => settle(resultOf(path));
  const nameOf = (id: string) => connections.find((c) => c.id === id)?.name;
  const cwdLabel = cwd
    ? consoleHost
      ? `PS5 › ${cwd}`
      : connectionId
        ? displayPath(remotePath(connectionId, cwd), nameOf)
        : cwd
    : "…";

  return (
    <PickerView
      title={
        pending.title ??
        (pending.mode === "folder"
          ? tr("picker_choose_folder", undefined, "Choose a folder")
          : tr("picker_choose_file", undefined, "Choose a file"))
      }
      mode={pending.mode}
      entries={entries}
      cwdLabel={cwdLabel}
      sort={consoleHost || connectionId ? undefined : sort}
      onSort={(next) => {
        setSort(next);
        sortRef.current = next;
        writeSort(next);
        if (cwdRef.current) void loadDir(cwdRef.current);
      }}
      canGoUp={!!parent}
      loading={loading}
      error={error}
      hint={hint}
      hasMore={!!cursor}
      filters={pending.filters}
      granted={granted}
      roots={roots}
      currentRoot={roots.includes(cwd ?? "") ? (cwd ?? "") : ""}
      remote={!!connectionId}
      actions={!!pending.actions}
      onOpenDir={(p) => void loadDir(p)}
      onPickFile={finish}
      onUp={() => parent && void loadDir(parent)}
      onUseFolder={() => cwd && finish(cwd)}
      onLoadMore={() => cwd && cursor && void loadDir(cwd, cursor)}
      onRetry={() => (cwd ? void loadDir(cwd) : void begin())}
      onRefresh={connectionId && cwd ? () => void loadDir(cwd, undefined, true) : undefined}
      onEditConnection={() => {
        settle(null);
        if (connectionId) navigate(`/shared-folders?edit=${encodeURIComponent(connectionId)}`);
      }}
      onInstall={(p) => {
        const act = pending.actions;
        settle(null);
        if (act && connectionId) act.onInstall(remotePath(connectionId, p));
      }}
      onView={(p) => {
        if (!connectionId) return;
        // The picker stays open underneath, with its folder: see pickerHiddenForViewer.
        setViewingFromPicker(true);
        usePackageViewer.getState().open(remotePath(connectionId, p));
      }}
      onSend={(p) => {
        const act = pending.actions;
        settle(null);
        if (act && connectionId) act.onSend(remotePath(connectionId, p));
      }}
      onCancel={() => settle(null)}
      onRoot={(r) => void loadDir(r)}
      onRequestAccess={() => void localFs.requestAccess().catch(() => {})}
      multiple={!!pending.multiple}
      selected={selected}
      onToggle={(p) =>
        setSelected((cur) => (cur.includes(p) ? cur.filter((x) => x !== p) : [...cur, p]))
      }
      onAddSelected={() => selected.length && settleMany(selected.map(resultOf))}
      revealed={revealed}
    />
  );
}
