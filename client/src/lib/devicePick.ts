import {
  deleteBrowserPkgUpload,
  stageBrowserFile,
  type BrowserPkgUpload,
  type StageOptions,
} from "../api/pkgUpload";
import { noteAllStaged, runStagingTask } from "./browserStaging";
import { trStatic } from "./trStatic";

/**
 * Files and folders from the device the browser runs on (#730), for the web UI's Files
 * view and Upload screen (#1423).
 *
 * A browser cannot hand the engine a path, so each file is uploaded to the engine's staging
 * area first and the engine-side path goes on into the normal copy to the PS5. A folder keeps
 * its shape: every file is sent with its place in the folder (`relpath`) into ONE upload, whose
 * root is then the folder the copy sends. Files go one at a time and are read by the browser
 * as they are sent, so a large folder is never held in memory. A failed or cancelled pick
 * removes every copy it made: half a folder is never sent on.
 */

export interface FolderFile {
  file: File;
  /** The file's path in the folder, its first name being the folder's (`Game/sce_sys/a`). */
  relPath: string;
}

/** One thing picked or dropped on this device. */
export type DevicePick =
  | { kind: "file"; file: File }
  | {
      kind: "folder";
      name: string;
      files: FolderFile[];
      /** Folders with nothing in them somewhere below: a file per request can't carry them. */
      emptyFolders?: number;
    };

/** Can this browser pick a whole folder? The attribute alone doesn't tell: phones had it for years
 *  while their picker only took files. Chrome on Android does since 132, iPhone and iPad since 18.4. */
export function canPickFolder(
  nav: { userAgent: string; maxTouchPoints?: number } = navigator,
  hasAttribute = typeof document !== "undefined" &&
    "webkitdirectory" in document.createElement("input"),
): boolean {
  if (!hasAttribute) return false;
  const ua = nav.userAgent;
  const atLeast = (m: RegExpMatchArray | null, major: number, minor = 0) =>
    !!m && (Number(m[1]) > major || (Number(m[1]) === major && Number(m[2] ?? 0) >= minor));
  if (/android/i.test(ua))
    return !/; wv\)/.test(ua) && atLeast(ua.match(/Chrome\/(\d+)/), 132);
  if (/iPhone|iPad|iPod/.test(ua)) return atLeast(ua.match(/OS (\d+)_(\d+)/), 18, 4);
  // An iPad asking for desktop pages says it is a Mac.
  if (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1)
    return atLeast(ua.match(/Version\/(\d+)\.(\d+)/), 18, 4);
  return true;
}

/** What `<input type="file">` gave: with `webkitdirectory` each file carries its path inside the
 *  picked folder (`webkitRelativePath`); without it, they are loose files. */
export function picksFromInput(files: readonly File[]): DevicePick[] {
  const out: DevicePick[] = [];
  const folders = new Map<string, FolderFile[]>();
  for (const file of files) {
    const rel = (file.webkitRelativePath ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
    const slash = rel.indexOf("/");
    if (slash <= 0) {
      out.push({ kind: "file", file });
      continue;
    }
    const top = rel.slice(0, slash);
    let list = folders.get(top);
    if (!list) {
      list = [];
      folders.set(top, list);
      out.push({ kind: "folder", name: top, files: list });
    }
    list.push({ file, relPath: rel });
  }
  return out;
}

/** The parts of the File and Directory Entries API a drop uses (`webkitGetAsEntry`). */
export interface DropEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  file?: (ok: (f: File) => void, fail?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (ok: (entries: DropEntry[]) => void, fail?: (e: unknown) => void) => void;
  };
}

/** One dropped item, taken while the drop event lasts (the list is emptied after it). */
export interface DroppedItem {
  entry: DropEntry | null;
  file: File | null;
}

/** Takes the dropped files and folders off a drop's `DataTransfer`, synchronously. */
export function droppedItems(dt: DataTransfer): DroppedItem[] {
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === "file");
  if (items.length === 0) return Array.from(dt.files).map((file) => ({ entry: null, file }));
  return items.map((i) => ({
    entry: (i.webkitGetAsEntry?.() as DropEntry | null | undefined) ?? null,
    file: i.getAsFile(),
  }));
}

function entryFile(e: DropEntry): Promise<File> {
  return new Promise((ok, fail) => e.file?.(ok, fail) ?? fail(new Error("not a file")));
}

/** Every file under a dropped folder, with its path; returns how many folders held nothing.
 *  `readEntries` answers in batches: it is called until it gives nothing more. */
async function walk(
  dir: DropEntry,
  prefix: string,
  out: FolderFile[],
  signal?: AbortSignal,
): Promise<number> {
  const reader = dir.createReader?.();
  if (!reader) return 0;
  let seen = 0;
  let empty = 0;
  for (;;) {
    const batch = await new Promise<DropEntry[]>((ok, fail) => reader.readEntries(ok, fail));
    signal?.throwIfAborted?.();
    if (batch.length === 0) return seen === 0 ? 1 : empty;
    seen += batch.length;
    for (const e of batch) {
      const rel = `${prefix}/${e.name}`;
      if (e.isDirectory) empty += await walk(e, rel, out, signal);
      else if (e.isFile) out.push({ file: await entryFile(e), relPath: rel });
    }
  }
}

/** A drop's items as picks: a folder is read through (recursively), a file is itself. */
export async function picksFromDrop(
  items: readonly DroppedItem[],
  signal?: AbortSignal,
): Promise<DevicePick[]> {
  const out: DevicePick[] = [];
  for (const { entry, file } of items) {
    if (entry?.isDirectory) {
      const files: FolderFile[] = [];
      const emptyFolders = await walk(entry, entry.name, files, signal);
      out.push({ kind: "folder", name: entry.name, files, emptyFolders });
    } else if (file) {
      out.push({ kind: "file", file });
    } else if (entry?.isFile) {
      out.push({ kind: "file", file: await entryFile(entry) });
    }
  }
  return out;
}

/** The picks that have something to send, and whether an empty folder, or one inside a picked
 *  folder, is left out: the caller says so. */
export function sendablePicks(picks: readonly DevicePick[]): {
  sendable: DevicePick[];
  leftOut: boolean;
} {
  const sendable = picks.filter((p) => p.kind === "file" || p.files.length > 0);
  return {
    sendable,
    leftOut:
      sendable.length < picks.length ||
      sendable.some((p) => p.kind === "folder" && !!p.emptyFolders),
  };
}

export const pickBytes = (p: DevicePick): number =>
  p.kind === "file" ? p.file.size : p.files.reduce((n, f) => n + f.file.size, 0);

export interface StagePicksDeps {
  stage: (file: File, opts?: StageOptions) => Promise<BrowserPkgUpload>;
  remove: (uploadId: string) => Promise<void>;
  note: (uploads: readonly BrowserPkgUpload[]) => void;
}

const defaultDeps: StagePicksDeps = {
  stage: stageBrowserFile,
  remove: deleteBrowserPkgUpload,
  note: (uploads) => noteAllStaged(uploads),
};

/**
 * Uploads the picks to the engine, one file at a time, and gives back the engine-side paths
 * to copy on: a file's own path, a folder's root. All or nothing: on a failure or a cancel
 * every upload made so far is removed and the error is thrown on (`isStagingCancelled` tells
 * a cancel). An empty folder has nothing to send and is left out.
 *
 * With `keep`, what arrived whole before the failure stays: `keep` gets those paths, in the order
 * of the picks, and only a folder that is not complete is removed. Hours of copying are not lost
 * with one bad file.
 */
export async function stagePicks(
  picks: readonly DevicePick[],
  signal: AbortSignal,
  progress: (sent: number, total: number) => void,
  deps: StagePicksDeps = defaultDeps,
  keep?: (paths: string[]) => void,
): Promise<string[]> {
  const total = picks.reduce((n, p) => n + pickBytes(p), 0);
  let done = 0;
  let first = true;
  const made: BrowserPkgUpload[] = [];
  const paths: string[] = [];
  const send = async (file: File, extra: Pick<StageOptions, "uploadId" | "relPath">) => {
    const staged = await deps.stage(file, {
      ...extra,
      ...(first ? { totalBytes: total } : {}),
      signal,
      // The request is a little larger than the file it carries.
      onProgress: (sent) => progress(done + Math.min(sent, file.size), total),
    });
    first = false;
    done += file.size;
    progress(done, total);
    return staged;
  };
  try {
    for (const p of picks) {
      signal.throwIfAborted?.();
      if (p.kind === "file") {
        const staged = await send(p.file, {});
        made.push(staged);
        paths.push(staged.path);
        continue;
      }
      let folder: BrowserPkgUpload | null = null;
      for (const f of p.files) {
        signal.throwIfAborted?.();
        const staged = await send(f.file, { uploadId: folder?.uploadId, relPath: f.relPath });
        if (!folder) {
          folder = { ...staged, path: staged.root ?? staged.path };
          made.push(folder);
        }
      }
      if (folder) paths.push(folder.path);
    }
  } catch (e) {
    // Each finished pick has its path; the one after them may be a folder in the making.
    const whole = keep ? made.slice(0, paths.length) : [];
    await Promise.allSettled(made.slice(whole.length).map((u) => deps.remove(u.uploadId)));
    if (whole.length) {
      deps.note(whole);
      keep?.(paths);
    }
    throw e;
  }
  if (made.length) deps.note(made);
  return paths;
}

/** `stagePicks` as one task with a percent and a Cancel. */
export function stagePicksWithTask(
  picks: readonly DevicePick[],
  deps: StagePicksDeps = defaultDeps,
  onProgress?: (sent: number, total: number) => void,
  outerSignal?: AbortSignal,
  keep?: (paths: string[]) => void,
): Promise<string[]> {
  const one = picks.length === 1 ? picks[0] : null;
  const label = one
    ? trStatic("browser_staging_task", "Uploading {name} to the server").replace(
        "{name}",
        one.kind === "file" ? one.file.name : one.name,
      )
    : trStatic("browser_staging_many", "Uploading {count} items to the server").replace(
        "{count}",
        String(picks.length),
      );
  return runStagingTask(
    label,
    picks.reduce((n, p) => n + pickBytes(p), 0),
    (signal, progress) => stagePicks(picks, signal, progress, deps, keep),
    onProgress,
    outerSignal,
  );
}
