// Upload with several sources: the review list. Each row is inspected in the background (four
// at a time) with the same inspectors a single pick uses; a row's late result after it was
// removed or re-inspected is dropped.

import { create } from "zustand";

import {
  inspectFolder,
  rarInspect,
  sevenzInspectStream,
  tarInspectStream,
  zipInspectStream,
} from "../api/ps5";
import { remoteApi } from "../api/remote";
import { localFs } from "../api/localFs";
import { archiveDefault, type ArchiveChoice } from "../lib/archiveDefault";
import {
  collapseRarVolumes,
  diagnoseArchiveSet,
  isSpannedZip,
  parseArchivePart,
  parseSplitVolume,
  siblingPartPaths,
  type ArchiveSetIssue,
} from "../lib/archiveParts";
import { invoke } from "../lib/invokeLogged";
import { isInstallPackagePath } from "../lib/pkgDropDedupe";
import { containerPartOf, isLonePart, isPartOf } from "../lib/pkgParts";
import { loadPkgChoice, savePkgChoice, type PkgChoice } from "../lib/pkgUploadChoice";
import { isRemotePath } from "../lib/remotePath";
import { archiveFormat, isImagePath, isSplitPkg, laterPartText, useUploadStore, type PickedSource } from "./upload";
import { platformFromTitleId, titleIdFromContentId } from "./pkgLibrary";

export type BatchStatus = "inspecting" | "ready" | "needs-password" | "error";

export interface BatchRow {
  id: string;
  path: string;
  isDir: boolean;
  /** Bytes, when a listing said (a folder scan); null otherwise. */
  size: number | null;
  /** Left unchecked rows stay listed but are not added. */
  include: boolean;
  status: BatchStatus;
  source: PickedSource | null;
  error: string | null;
  /** An encrypted .rar's password; memory only. */
  password: string | null;
  /** An archive: unpack it or send it as it is (#645). Null until the user chooses, when its
   *  listing could not tell; such a row holds the list back. Unused for other kinds. */
  archiveChoice: ArchiveChoice | null;
  /** A .pkg row: install it, or copy it as a plain file. Null for anything else. */
  pkgChoice: PkgChoice | null;
  /** What the files beside it say about the set it belongs to (as a single pick is told). */
  setIssue?: ArchiveSetIssue | null;
}

export interface BatchEntry {
  path: string;
  isDir: boolean;
  size?: number | null;
  include?: boolean;
  /** Chosen already (with another part of its set); its own listing picks one otherwise. */
  archiveChoice?: ArchiveChoice | null;
}

type Inspector = (
  path: string,
  isDir: boolean,
  password: string | null,
  pkgChoice?: PkgChoice | null,
) => Promise<PickedSource>;

/** What a single pick would learn about `path`, as a `PickedSource`. */
export async function inspectSource(
  path: string,
  isDir: boolean,
  password: string | null,
  /** A .pkg copied as a file is a plain "file" source: no header read, and a split package's
   *  part is fine. */
  pkgChoice: PkgChoice | null = "install",
): Promise<PickedSource> {
  const base = { path, meta: null, wrappedHint: null, zipInfo: null };
  if (isDir) {
    const inspection = isRemotePath(path)
      ? await remoteApi.inspectFolder(path)
      : await inspectFolder(path);
    return {
      ...base,
      kind: inspection.result.meta_source !== "none" ? "game-folder" : "folder",
      meta: inspection.result,
      wrappedHint: inspection.wrapped_hint,
    };
  }
  if (isInstallPackagePath(path) && pkgChoice !== "copy") {
    const meta = (await invoke("pkg_metadata_split", { path })) as {
      head?: { content_id?: string; title?: string; category?: string; platform?: string; app_ver?: string; kind?: unknown };
      parts?: unknown[];
      total_size?: number;
    };
    const cid = meta.head?.content_id ?? "";
    if (isLonePart(path, meta.head)) throw new Error(laterPartText());
    return {
      ...base,
      kind: "pkg",
      pkgInfo: {
        contentId: cid,
        title: meta.head?.title ?? null,
        category: meta.head?.category ?? null,
        appVer: meta.head?.app_ver || null,
        totalBytes: meta.total_size ?? 0,
        platform: meta.head?.platform || platformFromTitleId(titleIdFromContentId(cid)),
        parts: meta.parts?.length ?? 1,
      },
    };
  }
  const fmt = archiveFormat(path);
  if (fmt) {
    // A server archive is copied here when its turn comes in the queue; nothing to read now.
    if (isRemotePath(path)) return { ...base, kind: "archive" };
    const zipInfo =
      fmt === "rar"
        ? await rarInspect(path, password)
        : await (fmt === "7z"
            ? sevenzInspectStream
            : fmt === "tar"
              ? tarInspectStream
              : zipInspectStream)(path, () => {});
    return { ...base, kind: "archive", zipInfo };
  }
  return { ...base, kind: isImagePath(path) ? "image" : "file" };
}

/** The rows without the later parts of a package whose first part is on the list too: they are sent
 *  with it, and one of them alone can't be installed. */
function withoutPkgParts(rows: BatchRow[]): BatchRow[] {
  const sets = rows.filter((r) => isSplitPkg(r.source));
  if (!sets.length) return rows;
  // A `Game_sc.pkg` can be a package of its own (#1391): it stays until its header says it is not.
  const asked = (r: BatchRow) =>
    containerPartOf(r.path.split(/[/\\]/).pop() ?? r.path) === null || r.error === laterPartText();
  return rows.filter(
    (r) =>
      r.pkgChoice === "copy" ||
      !asked(r) ||
      !sets.some((s) => isPartOf(r.path, s.path, s.source?.pkgInfo?.parts ?? 1)),
  );
}

let inspector: Inspector = inspectSource;
/** Tests swap the inspector. */
export function setBatchInspector(f: Inspector) {
  inspector = f;
}

/** The file names in the folder holding `path` on this computer. */
type SiblingLister = (dir: string) => Promise<string[]>;
let siblings: SiblingLister = async (dir) =>
  (await localFs.listDir(dir)).filter((e) => !e.is_dir).map((e) => e.name);
/** Tests swap the folder listing. */
export function setBatchSiblingLister(f: SiblingLister) {
  siblings = f;
}

/** A name that can belong to a set: only then is the folder worth listing. A failed listing
 *  says nothing: the row goes as it is, as a single pick does. */
async function archiveSetIssue(path: string): Promise<ArchiveSetIssue | null> {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (at <= 0 || isRemotePath(path)) return null;
  const name = path.slice(at + 1);
  if (!parseArchivePart(name) && !parseSplitVolume(name) && !/\.zip$/i.test(name)) return null;
  try {
    const names = await siblings(path.slice(0, at));
    if (/\.zip$/i.test(name) && !parseArchivePart(name) && !isSpannedZip(name, names)) return null;
    return diagnoseArchiveSet(name, names);
  } catch {
    return null;
  }
}

const LIMIT = 4;
let seq = 0;
/** Bumped per inspection of a row: only the newest result for a row lands. */
const generation = new Map<string, number>();
const waiting: string[] = [];
let active = 0;

interface BatchState {
  rows: BatchRow[];
  add: (entries: BatchEntry[]) => void;
  remove: (id: string) => void;
  setInclude: (id: string, include: boolean) => void;
  setPassword: (id: string, password: string) => void;
  setArchiveChoice: (id: string, choice: ArchiveChoice) => void;
  /** A .pkg row: install or copy. Remembered for the next package, and the row is re-read. */
  setPkgChoice: (id: string, choice: PkgChoice) => void;
  /** Lists the parts beside this one (`Game.part02.zip` …) that are not in the list yet. */
  addOtherParts: (id: string) => Promise<void>;
  clear: () => void;
}

/** `rows` as they were at the press, without those taken off the list or unticked since: asking the
 *  PS5 first can take seconds, and what was removed meanwhile was queued all the same (#1352). */
export function stillWanted<R extends { id: string }>(rows: readonly R[]): R[] {
  const now = new Map(useUploadBatch.getState().rows.map((r) => [r.id, r]));
  return rows.filter((r) => now.get(r.id)?.include);
}

export const useUploadBatch = create<BatchState>((set, get) => {
  const patch = (id: string, p: Partial<BatchRow>) =>
    set({ rows: get().rows.map((r) => (r.id === id ? { ...r, ...p } : r)) });

  const pump = () => {
    while (active < LIMIT && waiting.length) {
      const id = waiting.shift()!;
      const row = get().rows.find((r) => r.id === id);
      if (!row) continue;
      const gen = (generation.get(id) ?? 0) + 1;
      generation.set(id, gen);
      active++;
      void inspector(row.path, row.isDir, row.password, row.pkgChoice)
        .then((source) => {
          if (generation.get(id) !== gen) return;
          // A choice the user made stays; otherwise the archive's listing picks one.
          const chosen = get().rows.find((r) => r.id === id)?.archiveChoice ?? null;
          patch(id, {
            status: "ready",
            source,
            error: null,
            archiveChoice:
              source.kind === "archive" ? chosen ?? archiveDefault(source.zipInfo) : null,
          });
          if (source.kind === "pkg") set({ rows: withoutPkgParts(get().rows) });
          if (source.kind === "archive" || source.kind === "file") {
            void archiveSetIssue(row.path).then((setIssue) => {
              if (setIssue && generation.get(id) === gen) patch(id, { setIssue });
            });
          }
        })
        .catch((e: unknown) => {
          if (generation.get(id) !== gen) return;
          const msg = e instanceof Error ? e.message : String(e);
          if (/rar_password_(required|wrong)/.test(msg)) {
            patch(id, {
              status: "needs-password",
              error: /wrong/.test(msg) ? "The password is wrong." : null,
            });
          } else {
            patch(id, { status: "error", error: msg, include: false });
            if (msg === laterPartText()) set({ rows: withoutPkgParts(get().rows) });
          }
        })
        .finally(() => {
          active--;
          pump();
        });
    }
  };

  const inspect = (id: string) => {
    waiting.push(id);
    pump();
  };

  return {
    rows: [],
    add: (entries) => {
      const have = new Set(get().rows.map((r) => r.path));
      const fresh: BatchRow[] = [];
      const remembered = loadPkgChoice();
      for (const e of collapseRarVolumes(entries)) {
        if (have.has(e.path)) continue;
        have.add(e.path);
        fresh.push({
          id: `b${++seq}`,
          path: e.path,
          isDir: e.isDir,
          size: e.size ?? null,
          include: e.include ?? true,
          status: "inspecting",
          source: null,
          error: null,
          password: null,
          archiveChoice: e.archiveChoice ?? null,
          pkgChoice: !e.isDir && isInstallPackagePath(e.path) ? remembered : null,
        });
      }
      if (!fresh.length) return;
      set({ rows: withoutPkgParts([...get().rows, ...fresh]) });
      for (const r of fresh) if (get().rows.includes(r)) inspect(r.id);
    },
    remove: (id) => {
      generation.set(id, (generation.get(id) ?? 0) + 1);
      set({ rows: get().rows.filter((r) => r.id !== id) });
    },
    setInclude: (id, include) => patch(id, { include }),
    setArchiveChoice: (id, archiveChoice) => patch(id, { archiveChoice }),
    setPkgChoice: (id, pkgChoice) => {
      savePkgChoice(pkgChoice);
      useUploadStore.setState({ pkgChoice });
      const row = get().rows.find((r) => r.id === id);
      if (!row || row.pkgChoice === pkgChoice) return;
      // A part refused for install was unticked; copying it brings it back.
      patch(id, {
        pkgChoice,
        status: "inspecting",
        error: null,
        include: row.status === "error" ? true : row.include,
      });
      inspect(id);
    },
    addOtherParts: async (id) => {
      const row = get().rows.find((r) => r.id === id);
      if (!row) return;
      const at = Math.max(row.path.lastIndexOf("/"), row.path.lastIndexOf("\\"));
      const names = await siblings(row.path.slice(0, at)).catch(() => []);
      // Emptied while the folder was read: nothing to add to.
      const now = get().rows.find((r) => r.id === id);
      if (!now) return;
      get().add(
        siblingPartPaths(row.path, names).map((path) => ({ path, isDir: false, archiveChoice: now.archiveChoice })),
      );
    },
    setPassword: (id, password) => {
      patch(id, { password, status: "inspecting", error: null });
      inspect(id);
    },
    clear: () => {
      for (const r of get().rows) generation.set(r.id, (generation.get(r.id) ?? 0) + 1);
      waiting.length = 0;
      set({ rows: [] });
    },
  };
});
