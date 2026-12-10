import { create } from "zustand";

import { hostOf } from "../lib/addr";

/**
 * Extract and Decompress runs in Files, kept outside the screen so they survive navigation
 * (as `fsBulkOp` does for paste and delete). The screen's async runner keeps going after the
 * user leaves Files; with the progress here, coming back shows the banner and Stop again,
 * Extract stays blocked while one runs, and the listing is read again when one ended
 * meanwhile (`changed`).
 *
 * Per host: each console has its own slot, one extract and one decompress at a time.
 */

export type ArchiveOpKind = "unpack" | "extract";

export interface ArchiveOp {
  name: string;
  /** The console's id for the run: what Stop cancels. */
  opId: number;
  done: number;
  total: number;
  stopping: boolean;
}

export interface ArchiveOpsState {
  unpack: ArchiveOp | null;
  extract: ArchiveOp | null;
  /** Goes up each time a run changed what is on the console, so a Files screen that was not
   *  there when it ended lists its folder again. */
  changed: number;
}

/** A console with nothing running. One object, so selectors stay stable. */
export const IDLE_ARCHIVE_OPS: ArchiveOpsState = { unpack: null, extract: null, changed: 0 };

const keyOf = (host: string | null | undefined): string => (host?.trim() ? hostOf(host) : "");

export function archiveOpsForHost(
  s: { byHost: Record<string, ArchiveOpsState> },
  host: string | null | undefined,
): ArchiveOpsState {
  return s.byHost[keyOf(host)] ?? IDLE_ARCHIVE_OPS;
}

interface ArchiveOpStore {
  byHost: Record<string, ArchiveOpsState>;
  /** Starts a run and gives its new op id, or null (and nothing changes) when one of that kind
   *  is already running there. */
  begin: (host: string, kind: ArchiveOpKind, name: string) => number | null;
  /** Progress of the run `opId`; ignored for any other run. */
  setProgress: (host: string, kind: ArchiveOpKind, opId: number, done: number, total: number) => void;
  setStopping: (host: string, kind: ArchiveOpKind) => void;
  /** Ends the run `opId`; ignored for any other run. */
  end: (host: string, kind: ArchiveOpKind, opId: number) => void;
  /** The console's files changed: screens list again. */
  touch: (host: string) => void;
}

export const useFsArchiveOpStore = create<ArchiveOpStore>((set, get) => {
  const slot = (host: string) => get().byHost[keyOf(host)] ?? IDLE_ARCHIVE_OPS;
  const put = (host: string, next: ArchiveOpsState) =>
    set((s) => ({ byHost: { ...s.byHost, [keyOf(host)]: next } }));
  return {
    byHost: {},
    begin(host, kind, name) {
      const cur = slot(host);
      if (cur[kind]) return null;
      const opId = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
      put(host, { ...cur, [kind]: { name, opId, done: 0, total: 0, stopping: false } });
      return opId;
    },
    setProgress(host, kind, opId, done, total) {
      const cur = slot(host);
      const op = cur[kind];
      if (!op || op.opId !== opId) return;
      put(host, { ...cur, [kind]: { ...op, done, total } });
    },
    setStopping(host, kind) {
      const cur = slot(host);
      const op = cur[kind];
      if (!op || op.stopping) return;
      put(host, { ...cur, [kind]: { ...op, stopping: true } });
    },
    end(host, kind, opId) {
      const cur = slot(host);
      if (cur[kind]?.opId !== opId) return;
      put(host, { ...cur, [kind]: null });
    },
    touch(host) {
      const cur = slot(host);
      put(host, { ...cur, changed: cur.changed + 1 });
    },
  };
});

/** The store for one console, for the screen's runners: they stay on the console they started
 *  on, whichever one is selected when they end. */
export function fsArchiveOpHandle(host: string) {
  const st = () => useFsArchiveOpStore.getState();
  return {
    begin: (kind: ArchiveOpKind, name: string) => st().begin(host, kind, name),
    setProgress: (kind: ArchiveOpKind, opId: number, done: number, total: number) =>
      st().setProgress(host, kind, opId, done, total),
    setStopping: (kind: ArchiveOpKind) => st().setStopping(host, kind),
    end: (kind: ArchiveOpKind, opId: number) => st().end(host, kind, opId),
    touch: () => st().touch(host),
    /** The run of that kind there now, read live. */
    current: (kind: ArchiveOpKind) => archiveOpsForHost(st(), host)[kind],
  };
}
