/**
 * The payloads on this PS5: the .elf and .bin files in the folders payloads are usually kept in, so
 * one can be started without walking there in Files. The folders are the ones the app already looks
 * in for stored helpers (lib/helperStoredCopies.ts): Payload Manager's storage, ps5_autoloader on
 * internal storage and on each drive, and etaHEN's payloads; and the top of each drive, where a USB
 * stick's payloads lie. Never a whole drive.
 *
 * Read with the page's own folder listing (/api/fs/list), one folder after another, within bounds.
 * Only names: whether a file is a payload is said by the helper when it is loaded.
 */
import { ApiError, call, isOffline } from "../api";
import { LIST_PAGE, type Entry } from "../files/useDir";
import { natKey } from "../files/listing";
import { isPayload } from "../files/pkg";
import { isDrive, type Volume } from "../home/Home";

/** Folders read at most (each of Payload Manager's payloads has its own). */
export const MAX_FOLDERS = 120;
/** Pages of one folder read at most (256 entries each). */
export const MAX_PAGES = 4;
/** Payloads listed at most. */
export const MAX_FILES = 300;

export interface PayloadFile {
  path: string;
  name: string;
  /** The folder it lies in. */
  folder: string;
  /** The drive it is on, by its path ("/data", "/mnt/usb0"). */
  drive: string;
  size: number;
  mtime: number | null;
}

export interface PayloadScan {
  files: PayloadFile[];
  volumes: Volume[];
  /** Folders that are there but could not be read. */
  unread: string[];
  /** A bound was reached: there may be more. */
  cut: boolean;
}

interface Place {
  path: string;
  drive: string;
  /** Levels of folders below it that are read too. */
  depth: number;
}

/** Where payloads are looked for. Payload Manager's storage, the one with folders in it, is last: many there never keep a drive from being read. */
export function payloadPlaces(volumes: Volume[]): Place[] {
  const drives = volumes.filter((v) => isDrive(v) && v.path !== "/data").map((v) => v.path.replace(/\/+$/, ""));
  return [
    { path: "/data/ps5_autoloader", drive: "/data", depth: 0 },
    { path: "/data/etaHEN/payloads", drive: "/data", depth: 0 },
    ...Array.from(new Set(drives)).reduce<Place[]>(
      (out, d) => out.concat({ path: d, drive: d, depth: 0 }, { path: `${d}/ps5_autoloader`, drive: d, depth: 0 }),
      [],
    ),
    // payloads/<name>/<file>, payloads/local/<name>/<file>, payloads/repo/<name>/<file>
    { path: "/data/pldmgr/payloads", drive: "/data", depth: 2 },
  ];
}

/** The folder is not there (or is a file): nothing to say about it. */
function absent(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 404 || /errno_(2|20)$/.test(e.code));
}

/** Every payload in the usual places. Throws when the helper does not answer. */
export async function findPayloads(): Promise<PayloadScan> {
  const v = await call<{ volumes?: Volume[] }>("/api/volumes");
  const volumes = Array.isArray(v?.volumes) ? v.volumes : [];
  const todo = payloadPlaces(volumes);
  const files: PayloadFile[] = [];
  const unread: string[] = [];
  let cut = false;
  for (let i = 0; i < todo.length; i++) {
    if (i >= MAX_FOLDERS || files.length >= MAX_FILES) {
      cut = true;
      break;
    }
    const { path, drive, depth } = todo[i];
    try {
      let offset = 0;
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) {
          cut = true;
          break;
        }
        const r = await call<{ entries?: Entry[]; more?: boolean; next?: number }>("/api/fs/list", { path, offset, limit: LIST_PAGE });
        for (const e of Array.isArray(r?.entries) ? r.entries : []) {
          // A name with a dot first is no payload ("._x.elf" is what a Mac leaves beside x.elf);
          // links are left alone, so nothing leads out of the folder.
          if (e.name.charAt(0) === ".") continue;
          if (e.kind === "dir" && depth > 0) todo.push({ path: `${path}/${e.name}`, drive, depth: depth - 1 });
          if (e.kind !== "file" || !isPayload(e.name)) continue;
          if (files.length >= MAX_FILES) cut = true;
          else files.push({ path: `${path}/${e.name}`, name: e.name, folder: path, drive, size: e.size, mtime: e.mtime });
        }
        if (!r?.more) break;
        offset = typeof r.next === "number" && r.next > offset ? r.next : offset + LIST_PAGE;
      }
    } catch (e) {
      // No helper, or a new token: the whole read failed, not this folder.
      if (isOffline(e) || (e instanceof ApiError && e.status === 401)) throw e;
      if (!absent(e)) unread.push(path);
    }
  }
  return { files: sortPayloads(files), volumes, unread, cut };
}

/** By name, so the same file in two places is side by side; then by place. */
export function sortPayloads(files: PayloadFile[]): PayloadFile[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return files.slice().sort((a, b) => cmp(natKey(a.name), natKey(b.name)) || cmp(a.path, b.path));
}
