// The Collection screen's state, kept outside the screen: leaving and coming back keeps the
// search, filters, sort, view, and a scan that is running.

import { create } from "zustand";

import {
  collection,
  type GameConsoleState,
  type CollectionGame,
  type CollectionLibrary,
  type CollectionScanStatus,
  type CollectionSettings,
} from "../api/collection";
import { mgmtAddr } from "../lib/addr";
import type {
  ConsoleFilter,
  CollectionFilter,
  CollectionKind,
  CollectionPlatform,
  CollectionSort,
} from "../lib/collectionView";

export type CollectionView = "grid" | "table";

/** One console's state for every game, as last read. */
export interface ConsoleStates {
  states: Record<string, GameConsoleState>;
  loading: boolean;
  error: string | null;
}

interface CollectionState {
  library: CollectionLibrary | null;
  settings: CollectionSettings | null;
  scan: CollectionScanStatus | null;
  loading: boolean;
  error: string | null;
  search: string;
  filter: CollectionFilter;
  platform: CollectionPlatform;
  kind: CollectionKind;
  sort: CollectionSort;
  view: CollectionView;
  /** Per console (bare host). */
  consoleByHost: Record<string, ConsoleStates>;
  consoleFilter: ConsoleFilter;
  /** The Hidden chip: only the titles in state/hiddenGames show. For this session. */
  showHidden: boolean;
  set: (p: Partial<CollectionState>) => void;
}

export const useCollectionStore = create<CollectionState>((set) => ({
  library: null,
  settings: null,
  scan: null,
  loading: false,
  error: null,
  search: "",
  filter: "all",
  platform: "all",
  kind: "all",
  sort: "title-asc",
  view: "grid",
  consoleByHost: {},
  consoleFilter: "any",
  showHidden: false,
  set: (p) => set(p),
}));

const store = () => useCollectionStore.getState();

/** A scan is being followed: from the first wait to the last read, the reads included, so a
 *  second caller while one is under way does not start a second chain of reads. */
let following = false;

/** Follows a running scan, and reloads the library when it ends. */
function pollScan(): void {
  if (following) return;
  following = true;
  let readFailed = false;
  const tick = async () => {
    try {
      const st = await collection.scanStatus();
      store().set(readFailed ? { scan: st, error: null } : { scan: st });
      readFailed = false;
      if (st.running) {
        setTimeout(() => void tick(), 1000);
        return;
      }
      following = false;
      await reloadLibrary();
    } catch (e) {
      store().set({ error: e instanceof Error ? e.message : String(e) });
      // Whether the scan runs on is what this could not read: keep looking, or the screen says
      // "running" until it is reloaded. A scan that is done says so on the next read.
      readFailed = true;
      if (store().scan?.running) setTimeout(() => void tick(), 5000);
      else following = false;
    }
  };
  setTimeout(() => void tick(), 600);
}

async function reloadLibrary(): Promise<void> {
  const library = await collection.library();
  store().set({ library });
}

/** Picks up a scan the engine ran or is running by itself: the index is read again only when one
 *  has ended since the last look. */
export async function followEngineScan(): Promise<void> {
  const before = store().scan;
  const st = await collection.scanStatus().catch(() => null);
  if (!st) return;
  store().set({ scan: st });
  if (st.running) pollScan();
  else if (st.finished_ms !== (before?.finished_ms ?? 0)) await reloadLibrary().catch(() => {});
}

/** Loads settings, the index and any running scan. */
export async function loadCollection(): Promise<void> {
  store().set({ loading: true, error: null });
  try {
    const [settings, library, scan] = await Promise.all([
      collection.settings(),
      collection.library(),
      collection.scanStatus(),
    ]);
    store().set({ settings, library, scan, loading: false });
    if (scan.running) pollScan();
  } catch (e) {
    store().set({
      loading: false,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Starts a scan, or joins the one already running: the Collection is one per computer, so
 *  a scan started by the automatic refresh or another window is this scan too. */
export async function startCollectionScan(deep = false): Promise<void> {
  store().set({ error: null });
  try {
    const st = await collection.scan(deep);
    store().set({ scan: st });
    pollScan();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // An engine from before 7.0.0 refuses a second scan instead of joining it.
    if (/already running/i.test(msg)) {
      try {
        store().set({ scan: await collection.scanStatus() });
      } catch {
        /* the poll catches up */
      }
      pollScan();
      return;
    }
    store().set({ error: msg });
  }
}

export async function cancelCollectionScan(): Promise<void> {
  try {
    store().set({ scan: await collection.cancelScan() });
  } catch {
    /* the poll reports the outcome */
  }
}

async function saveSettings(next: CollectionSettings): Promise<boolean> {
  store().set({ error: null });
  try {
    store().set({ settings: await collection.saveSettings(next) });
    return true;
  } catch (e) {
    store().set({ error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

/** Folders were added or removed in the Folders window: one scan when it closes, not one per
 *  change, so several folders can be set up before the (long) scan starts (#1093). */
let rootsChanged = false;

/** Whether folders changed since the last call; the flag is cleared. */
export function takeRootsChanged(): boolean {
  const was = rootsChanged;
  rootsChanged = false;
  return was;
}

/** Adds a folder and scans it, or (`scan` false) only notes that a scan is due. */
export async function addCollectionRoot(path: string, scan = true): Promise<void> {
  const s = store().settings;
  if (!s || s.roots.includes(path)) return;
  if (await saveSettings({ ...s, roots: [...s.roots, path] })) {
    if (scan) await startCollectionScan(false);
    else rootsChanged = true;
  }
}

export async function removeCollectionRoot(path: string, scan = true): Promise<void> {
  const s = store().settings;
  if (!s) return;
  if (await saveSettings({ ...s, roots: s.roots.filter((r) => r !== path) })) {
    if (scan) await startCollectionScan(false);
    else rootsChanged = true;
  }
}

/** Where the engine has no trash: let Move to Trash delete for good. */
export async function setCollectionPermanentDelete(on: boolean): Promise<void> {
  const s = store().settings;
  if (s) await saveSettings({ ...s, allow_permanent_delete: on });
}

/** "Remove new sidecars after each scan". */
export async function setCollectionSweep(on: boolean): Promise<void> {
  const s = store().settings;
  if (s) await saveSettings({ ...s, sweep_sidecars: on });
}

export async function setCollectionRefresh(secs: number | null): Promise<void> {
  const s = store().settings;
  if (s) await saveSettings({ ...s, refresh_secs: secs });
}

export function collectionGames(
  lib: CollectionLibrary | null,
): CollectionGame[] {
  // A library read before its first scan (or from an older engine) may have no games map.
  return lib?.games ? Object.values(lib.games) : [];
}

/** Reads what `host` has for every game in the collection. */
export async function loadConsoleStates(host: string): Promise<void> {
  if (!host) return;
  const put = (c: Partial<ConsoleStates>) => {
    const prev = store().consoleByHost[host] ?? {
      states: {},
      loading: false,
      error: null,
    };
    store().set({
      consoleByHost: { ...store().consoleByHost, [host]: { ...prev, ...c } },
    });
  };
  put({ loading: true, error: null });
  try {
    const r = await collection.consoleState(mgmtAddr(host));
    put({
      loading: false,
      states: Object.fromEntries(r.games.map((g) => [g.game_id, g])),
    });
  } catch (e) {
    put({ loading: false, error: e instanceof Error ? e.message : String(e) });
  }
}
