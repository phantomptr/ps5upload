import { humanizePs5Error } from "../lib/humanizeError";
import { create } from "zustand";
import { invoke } from "../lib/invokeLogged";
import {
  inspectFolder,
  zipInspectStream,
  sevenzInspectStream,
  tarInspectStream,
  rarInspect,
  type FolderInspectResult,
  type WrappedGameHint,
  type ZipInspect,
} from "../api/ps5";
import { useConnectionStore } from "./connection";
import { hostOf } from "../lib/addr";
import { loadUploadDest, saveUploadDest } from "../lib/uploadDrive";
import { safeGetItem, safeSetItem } from "../lib/safeStorage";
import { isInstallPackagePath } from "../lib/pkgDropDedupe";
import { namedAsLaterPart } from "../lib/pkgParts";
import { isTarArchiveName, tarSuffix } from "../lib/tarNames";
import { remoteApi } from "../api/remote";
import { materializeRemote } from "../lib/materialize";
import { isRemotePath } from "../lib/remotePath";
import { trStatic } from "../lib/trStatic";
import { platformFromTitleId, titleIdFromContentId } from "./pkgLibrary";
import { registerSettingReload } from "../lib/liveSettings";
import {
  loadPkgChoice,
  PKG_CHOICE_KEY,
  savePkgChoice,
  type PkgChoice,
} from "../lib/pkgUploadChoice";

/**
 * Detected source kind. Drives which options the Upload screen shows.
 *
 *   file        — plain file; needs only a destination.
 *   image       — disk image (.exfat or .ffpkg); adds an optional
 *                 post-upload copy so an auto-mounting tool on the
 *                 PS5 picks it up. (.exfat = exFAT filesystem;
 *                 .ffpkg = UFS2 filesystem; mount path is identical
 *                 as far as our upload flow cares.)
 *   folder      — plain folder; adds exclude rules.
 *   game-folder — folder with parseable sce_sys/param.*; adds the
 *                 meta card above excludes.
 *   archive     — a `.zip` game dump; the engine decompresses on the host
 *                 and streams the files in, so they land already extracted
 *                 on the PS5. Adds a "compressed → extracted" card and the
 *                 same exclude rules as a folder.
 */
export type SourceKind =
  | "file"
  | "image"
  | "folder"
  | "game-folder"
  | "archive"
  | "pkg";

/** Parsed header for a picked `.pkg` source — drives the row label and the
 *  on-PS5 staging name. A headerless/odd pkg yields an empty contentId, which
 *  the install still accepts (HW-confirmed). */
export interface PkgSourceInfo {
  contentId: string;
  title: string | null;
  category: string | null;
  /** `APP_VER`, when the header has one. */
  appVer?: string | null;
  totalBytes: number;
  /** "ps4" | "ps5" from the header (or the title id), "" when neither says. */
  platform?: string;
  /** How many files the package is kept as: more than 1 for a split package (`Game_0.pkg`,
   *  `Game_1.pkg`…). Such a package only installs with Stream & install, which serves all its
   *  parts to the PS5 as one package (#1295); copying it to the PS5 first would copy one part. */
  parts?: number;
}

/** A split package: it installs with Stream & install only (PkgSourceInfo.parts). */
export function isSplitPkg(source: Pick<PickedSource, "kind" | "pkgInfo"> | null | undefined): boolean {
  return source?.kind === "pkg" && (source.pkgInfo?.parts ?? 1) > 1;
}

/** Why a later part of a package, picked on its own, is not taken. */
export function laterPartText(): string {
  return trStatic(
    "pkg.reason.later_part",
    "This file is a later part of a package and can't be installed on its own. Put all the parts in one folder and install the first one.",
  );
}

export interface PickedSource {
  kind: SourceKind;
  path: string;
  /** A local copy of a file on a saved server: the server's path, which the queue keeps. */
  remoteOrigin?: string;
  /** Populated for `folder` and `game-folder`. Null otherwise. */
  meta: FolderInspectResult | null;
  /** Present when the root isn't a game but a single child subdir is. */
  wrappedHint: WrappedGameHint | null;
  /** Populated for `archive` — the zip's central-directory preview. */
  zipInfo: ZipInspect | null;
  /** Populated for `pkg` — the parsed package header. Absent/null otherwise. */
  pkgInfo?: PkgSourceInfo | null;
}

/** Exclude model. Default is "all" — upload everything, no filters.
 *  The user can switch to "rules" to enable the curated junk-file
 *  patterns (plus anything they add). Mirrors the two-button radio at
 *  the top of the excludes section. */
export type ExcludeMode = "all" | "rules";

export interface ExcludeRule {
  pattern: string;
  enabled: boolean;
}

export interface UploadState {
  source: PickedSource | null;
  detecting: boolean;
  detectError: string | null;
  /** Running CDFH-record count while `zipInspectStream` is in flight. Null
   *  when no archive scan is happening or the engine hasn't sent its first
   *  progress tick yet. Drives the "Scanning archive… N entries" indicator
   *  on the Upload screen — it's how the user sees the engine is alive
   *  during a slow cold-cache central-directory read. */
  zipInspectEntries: number | null;

  /** Password for an encrypted `.rar` source. Held only in memory for the
   *  current pick — fed to both the rar inspect and the rar transfer, and
   *  never persisted or logged. Null/empty = no password (the common case).
   *  Ignored for non-rar sources. */
  rarPassword: string | null;

  mountAfterUpload: boolean;
  /** Mount the image read-only when mount-after-upload runs. Default
   *  true — the safer choice: the PS5 can't accidentally write
   *  save-data into the image and corrupt it on next mount. Users
   *  who want save-data to persist back into the image (rare; mostly
   *  for editable homebrew scratchpads) flip this off explicitly. */
  mountReadOnly: boolean;
  /** Game-folder-only: register the game with the PS5 OS right after the
   *  upload commits, so it lands on the home screen in one step. Sticky
   *  preference (localStorage), default ON — uploading a game and NOT
   *  wanting to play it is the rare case. */
  registerAfterUpload: boolean;
  /** What a picked .pkg does: "install" (a "pkg" source: staged, then installed) or "copy" (a
   *  plain "file" source sent to the destination folder). Sticky (localStorage), default
   *  install; a batch row's choice updates it too. */
  pkgChoice: PkgChoice;

  destinationVolume: string | null;
  destinationSubpath: string;

  excludeMode: ExcludeMode;
  excludes: ExcludeRule[];

  pickFile(path: string): Promise<void>;
  pickFolder(path: string): Promise<void>;
  reset(): void;
  /** Switching consoles: PRESERVE each console's in-progress draft instead of
   *  discarding it. Stashes the leaving console's draft (picked source + its
   *  inspection, .rar password, mount toggle, PS5-side destination volume) and
   *  restores the target console's stashed draft (or a blank one). So a
   *  round-trip switch brings back exactly what you were setting up — each PS5
   *  has its own upload context. Cross-console PREFERENCES (subpath, excludes,
   *  register-after-upload, mount-read-only) stay shared. Safe because the
   *  active draft is always the active console's, so a pick can't fire at the
   *  wrong PS5. Call BEFORE connection.setHost (the connection store must still
   *  hold the OLD host, which the current draft belongs to). */
  switchToHost(newHost: string): void;

  /** Set the encrypted-`.rar` password and re-inspect the current source so
   *  the file tree / "needs password" state updates. */
  setRarPassword(password: string): Promise<void>;
  setMountAfterUpload(on: boolean): void;
  setMountReadOnly(on: boolean): void;
  setRegisterAfterUpload(on: boolean): void;
  /** Remember the .pkg choice and, when the picked source is a package, pick it again that way. */
  setPkgChoice(choice: PkgChoice): Promise<void>;
  setDestination(volume: string | null, subpath?: string): void;
  /** A destination the person picked: kept for this console (lib/uploadDrive). */
  chooseDestination(volume: string | null, subpath?: string): void;
  setExcludeMode(mode: ExcludeMode): void;
  toggleExclude(pattern: string): void;
  addExclude(pattern: string): void;
  removeExclude(pattern: string): void;
}

const defaultExcludes: ExcludeRule[] = [
  { pattern: ".DS_Store", enabled: true },
  // macOS AppleDouble sidecars (._eboot.bin, ._sce_sys, …). Created on
  // non-HFS/exFAT volumes; uploading them pollutes the PS5 with junk and
  // can confuse folder-dump registration. Prefix wildcard → any basename
  // starting with "._".
  { pattern: "._*", enabled: true },
  { pattern: "Thumbs.db", enabled: true },
  { pattern: "desktop.ini", enabled: true },
  { pattern: "*.esbak", enabled: true },
  { pattern: ".git/**", enabled: true },
];

/** Lowercase extension test for all PS5 disk-image formats we accept for
 *  upload — `.exfat` (exFAT), `.ffpkg` (UFS2), `.ffpfs` (PFS), and `.ffpfsc`
 *  (compressed/nested PFS container). All four can be dropped in a
 *  ShadowMount+ scan folder and SMP will mount + register them. */
export function isImagePath(path: string): boolean {
  const p = path.toLowerCase();
  return (
    p.endsWith(".exfat") ||
    p.endsWith(".ffpkg") ||
    p.endsWith(".ffpfs") ||
    p.endsWith(".ffpfsc")
  );
}

/** Which images ps5upload's OWN mount path can attach directly (LVD/MD)
 *  without ShadowMount+: exFAT, UFS (.ffpkg), and PFS (.ffpfs). The payload's
 *  fs_mount_detect_fstype handles exactly these (runtime.c). `.ffpfsc`
 *  (compressed/nested PFS container) is NOT directly mountable — only
 *  ShadowMount+ can open those — so the "mount after upload" option is hidden
 *  for it; upload it into a scan folder and let SMP handle it. */
export function payloadCanMountImage(path: string): boolean {
  const p = path.toLowerCase();
  return p.endsWith(".exfat") || p.endsWith(".ffpkg") || p.endsWith(".ffpfs");
}

/** Archive format we can host-decompress + stream: `.zip` (deflate), `.7z`
 *  (LZMA2, commonly a single `.exfat` image), or `.rar` (including split and
 *  password-protected sets). Returns null for anything else.
 *
 *  `.rar` was originally out of scope on the grounds that scene releases are
 *  split + encrypted; UnRAR handles both, so it is supported now — but only
 *  where the UnRAR code is compiled in, which is not Android (see engine
 *  `caps.rar`).
 *
 *  "tar" is the tar family and a lone `.zst` (`TAR_SUFFIXES` in lib/tarNames): one engine route
 *  (`/api/transfer/tar`) reads them all, on every platform. */
export function archiveFormat(path: string): "zip" | "7z" | "rar" | "tar" | null {
  const p = path.toLowerCase();
  if (p.endsWith(".zip")) return "zip";
  if (p.endsWith(".7z")) return "7z";
  // `.rar` covers a single archive and the first volume of a multi-part set
  // (`name.part1.rar`); UnRAR pulls in the sibling volumes automatically.
  // Old-style `.r00`/`.r01` parts accompany a `.rar`, so the `.rar` is what
  // the user picks. RAR is desktop-only (see engine `caps.rar`).
  if (p.endsWith(".rar")) return "rar";
  if (isTarArchiveName(p)) return "tar";
  return null;
}

/** The archive's own ending as people write it (".zip", ".tar.zst", ".tgz", ".zst"), or null
 *  when it is not an archive the upload unpacks. */
export function archiveExtension(path: string): string | null {
  const fmt = archiveFormat(path);
  if (fmt === null) return null;
  return fmt === "tar" ? tarSuffix(path) : `.${fmt}`;
}

/** A `.zip`, `.7z`, `.rar` or tar game dump — the engine decompresses it on the host and
 *  streams the files in. */
function isArchivePath(path: string): boolean {
  return archiveFormat(path) !== null;
}

/** The per-console slice of the upload form — the "what I'm working on" that
 *  switches with the active PS5. Cross-console preferences (subpath, excludes,
 *  register/mount-RO) are deliberately NOT here; they stay shared. */
interface UploadDraft {
  source: PickedSource | null;
  detectError: string | null;
  rarPassword: string | null;
  mountAfterUpload: boolean;
  destinationVolume: string | null;
}

const BLANK_DRAFT: UploadDraft = {
  source: null,
  detectError: null,
  rarPassword: null,
  mountAfterUpload: false,
  destinationVolume: null,
};

/** One stashed draft per console (port-stripped host key). Module-level (not
 *  React state) — switching consoles swaps the active draft in/out of here, so
 *  no extra re-renders and the map survives as long as the app is open. */
const draftStash = new Map<string, UploadDraft>();

/** The drive picked for `host` on the Upload screen (each console has its own), or null. */
export function destinationVolumeFor(host: string | null | undefined): string | null {
  const key = draftKey(host);
  if (key === draftKey(useConnectionStore.getState().host)) return useUploadStore.getState().destinationVolume;
  return draftStash.get(key)?.destinationVolume ?? loadUploadDest(host)?.volume ?? null;
}

const draftKey = (host: string | null | undefined): string =>
  hostOf(host ?? "") || "_unset_";

/** What is picked on the Upload screen of `host`, which need not be the console on show now. */
export function uploadSourceFor(host: string | null | undefined): PickedSource | null {
  const key = draftKey(host);
  if (key === draftKey(useConnectionStore.getState().host)) return useUploadStore.getState().source;
  return draftStash.get(key)?.source ?? null;
}

/** Empties the form of `host` once its pick is sent, never the form of another console on show. */
export function clearUploadPick(host: string | null | undefined): void {
  const key = draftKey(host);
  if (key === draftKey(useConnectionStore.getState().host)) {
    useUploadStore.getState().reset();
    return;
  }
  const stashed = draftStash.get(key);
  if (stashed) draftStash.set(key, { ...BLANK_DRAFT, destinationVolume: stashed.destinationVolume });
}

/** Forget a console's stashed upload draft — called when its roster profile is
 *  removed/re-pointed so a future console reusing that IP starts blank. */
export function evictUploadDraft(host: string): void {
  draftStash.delete(draftKey(host));
}

/** The result of inspecting a file picked on console `pickedFor`, arriving after the user moved
 *  to another console: it goes into that console's stashed draft (if it still holds the pick).
 *  True when it was handled here; false when that console is still the one on screen. Without
 *  this an archive or package came back un-inspected: no contents, no size, no title, and a
 *  lost "password required". */
function landInStashedDraft(pickedFor: string, path: string, patch: Partial<UploadDraft>): boolean {
  if (draftKey(useConnectionStore.getState().host) === pickedFor) return false;
  const stashed = draftStash.get(pickedFor);
  if (stashed?.source?.path === path) draftStash.set(pickedFor, { ...stashed, ...patch });
  return true;
}

/** Where the console selected at start-up was last sent to (state/connection starts on this host). */
const startDest = typeof window === "undefined" ? null : loadUploadDest(safeGetItem("ps5upload.host"));

export const useUploadStore = create<UploadState>((set, get) => ({
  source: null,
  detecting: false,
  detectError: null,
  zipInspectEntries: null,
  rarPassword: null,
  mountAfterUpload: false,
  mountReadOnly: true,
  registerAfterUpload:
    typeof window === "undefined"
      ? true
      : safeGetItem("ps5upload.register_after_upload") !== "false",
  pkgChoice: typeof window === "undefined" ? "install" : loadPkgChoice(),
  destinationVolume: startDest?.volume ?? null,
  // Default to /data/homebrew/ — the community-standard scan path
  // that third-party PS5 game scanners typically walk. Files landed
  // here are auto-discoverable by other PS5 tools the user might also
  // be running. Pre-2.2.32 we defaulted to "ps5upload", which forced
  // users into a tool-specific subfolder and broke interop. Users with
  // a different preference can still edit the field; the change only
  // affects the first-launch default.
  destinationSubpath: startDest?.subpath ?? "homebrew",
  excludeMode: "all",
  excludes: defaultExcludes,

  async pickFile(path) {
    // The console this pick belongs to: an inspection can finish after a console switch.
    const pickedFor = draftKey(useConnectionStore.getState().host);
    // An archive is inspected (and later extracted) from local disk, so one on a saved server
    // is copied here first and then handled like any other archive.
    if (isRemotePath(path) && isArchivePath(path)) {
      set({
        source: { kind: "archive", path, meta: null, wrappedHint: null, zipInfo: null },
        detecting: true,
        detectError: null,
      });
      try {
        const local = await materializeRemote(path);
        if (get().source?.path !== path) return;
        await get().pickFile(local);
        // The queue keeps the server's path, not this copy's: the engine sweeps its copies at
        // start, so a queued item would fail after an app restart. It makes a new copy then.
        const picked = get().source;
        if (picked?.path === local) set({ source: { ...picked, remoteOrigin: path } });
        return;
      } catch (e) {
        if (get().source?.path !== path) return;
        set({ detecting: false, detectError: e instanceof Error ? e.message : String(e) });
        return;
      }
    }
    // A new pick clears any stale .rar password. `setRarPassword` re-inspects
    // the SAME path, so it deliberately doesn't trip this reset.
    if (get().source?.path !== path) set({ rarPassword: null });
    // A .pkg is a PACKAGE to install, not bytes to drop on a volume. It becomes
    // a "pkg" queue source: uploaded to the staging dir, then installed (and
    // optionally deleted) by the queue's pkg finisher — one queued unit. Parse
    // the header for ContentID/title so the row shows the title and the staged
    // file is named the way Sony's installer expects. With "Copy as a file" chosen it is an
    // ordinary file instead (below): sent to the destination folder, nothing installed, so a
    // split package's part can go too.
    if (isInstallPackagePath(path) && get().pkgChoice !== "copy") {
      set({
        source: {
          kind: "pkg",
          path,
          meta: null,
          wrappedHint: null,
          zipInfo: null,
          pkgInfo: null,
        },
        detecting: true,
        detectError: null,
        mountAfterUpload: false,
        zipInspectEntries: null,
      });
      try {
        const meta = (await invoke("pkg_metadata_split", { path })) as {
          head?: {
            content_id?: string;
            title?: string;
            category?: string;
            platform?: string;
            app_ver?: string;
          };
          parts?: unknown[];
          total_size?: number;
        };
        if (!meta.head?.content_id && namedAsLaterPart(path.split(/[/\\]/).pop() ?? path)) {
          throw new Error(laterPartText());
        }
        const source: PickedSource = {
          kind: "pkg",
          path,
          meta: null,
          wrappedHint: null,
          zipInfo: null,
          pkgInfo: {
            contentId: meta.head?.content_id ?? "",
            title: meta.head?.title ?? null,
            category: meta.head?.category ?? null,
            appVer: meta.head?.app_ver || null,
            totalBytes: meta.total_size ?? 0,
            platform:
              meta.head?.platform ||
              platformFromTitleId(
                titleIdFromContentId(meta.head?.content_id ?? ""),
              ),
            parts: meta.parts?.length ?? 1,
          },
        };
        if (landInStashedDraft(pickedFor, path, { source, detectError: null })) return;
        if (get().source?.path !== path) return;
        set({ source, detecting: false, detectError: null });
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        const detectError =
          why === laterPartText()
            ? why
            : trStatic(
                "upload_pkg_header_unreadable",
                "Couldn't read the .pkg header: {error}",
              ).replace("{error}", () => humanizePs5Error(why));
        if (landInStashedDraft(pickedFor, path, { detectError })) return;
        if (get().source?.path !== path) return;
        set({ detecting: false, detectError });
      }
      return;
    }
    // A .zip is an archive source: optimistically mark it, then inspect the
    // central directory (fast — no inflation) to show what it expands to and
    // detect an embedded game. Mirrors pickFolder's stale-result guard.
    if (isArchivePath(path)) {
      set({
        source: {
          kind: "archive",
          path,
          meta: null,
          wrappedHint: null,
          zipInfo: null,
        },
        detecting: true,
        detectError: null,
        mountAfterUpload: false,
        zipInspectEntries: null,
      });
      try {
        const fmt = archiveFormat(path);
        let zipInfo: ZipInspect;
        if (fmt === "rar") {
          // RAR inspect is a one-shot metadata read (no streaming progress).
          // Pass the current password (may be null); it throws a message
          // containing `rar_password_required` / `rar_password_wrong` which
          // the catch surfaces so the Upload screen shows the password field.
          zipInfo = await rarInspect(path, get().rarPassword);
        } else {
          // Same inspect-stream shape for zip, 7z and tar — pick by extension. A compressed
          // tar is decoded to list it, so its scan takes as long as reading the archive.
          const inspect =
            fmt === "7z" ? sevenzInspectStream : fmt === "tar" ? tarInspectStream : zipInspectStream;
          zipInfo = await inspect(path, (p) => {
            // Stale-result guard: if the user dropped another file mid-scan,
            // ignore late ticks from the previous one. Without this the
            // entry count would briefly flicker between two unrelated archives.
            if (get().source?.path !== path) return;
            set({ zipInspectEntries: p.entries_seen });
          });
        }
        const source: PickedSource = { kind: "archive", path, meta: null, wrappedHint: null, zipInfo };
        if (landInStashedDraft(pickedFor, path, { source, detectError: null })) return;
        if (get().source?.path !== path) return;
        set({
          source,
          detecting: false,
          detectError: null,
          zipInspectEntries: null,
        });
      } catch (e) {
        const detectError = e instanceof Error ? e.message : String(e);
        if (landInStashedDraft(pickedFor, path, { detectError })) return;
        if (get().source?.path !== path) return;
        set({
          detecting: false,
          detectError,
          zipInspectEntries: null,
        });
      }
      return;
    }
    const kind: SourceKind = isImagePath(path) ? "image" : "file";
    set({
      source: { kind, path, meta: null, wrappedHint: null, zipInfo: null },
      detecting: false,
      detectError: null,
      // mount-after-upload defaults OFF — even for disk images. The
      // mount call attaches the image to /dev/lvdN (or /dev/mdN) +
      // nmount(2)s it onto /mnt/ps5upload/<name>, which alters
      // kernel-visible state and is harder to undo than a plain
      // upload. Users opt in by ticking the checkbox; the alternative
      // pre-2.2.31 behavior auto-flipped it on for .exfat/.ffpkg and
      // surprised users who only wanted to land the file on disk.
      mountAfterUpload: get().mountAfterUpload,
    });
  },

  async pickFolder(path) {
    // The console this pick belongs to: the inspection can finish after a console switch.
    const pickedFor = draftKey(useConnectionStore.getState().host);
    // Optimistic set so the UI can render "Inspecting <path>…" immediately.
    set({
      source: {
        kind: "folder",
        path,
        meta: null,
        wrappedHint: null,
        zipInfo: null,
      },
      detecting: true,
      detectError: null,
    });
    try {
      // A folder on a saved server is read by the engine (its metadata files only).
      const inspection = isRemotePath(path)
        ? await remoteApi.inspectFolder(path)
        : await inspectFolder(path);
      // Stale-result guard. inspectFolder is async (walks the dir,
      // parses param.sfo, etc. — can take seconds on slow disks). If
      // the user picked a different source while this inspect was
      // in flight (another folder via pickFolder, or a file via
      // pickFile), the latest pick wins. Without this guard, an
      // earlier inspect that resolves second would set source.path
      // back to its closure-captured `path` arg, silently clobbering
      // the newer source — the destination preview then renders
      // the OLD file/folder name even though the user already moved
      // on, and the upload at that preview path would land the
      // wrong source entirely if they hit Upload before noticing.
      const isGame = inspection.result.meta_source !== "none";
      const inspected: PickedSource = {
        kind: isGame ? "game-folder" : "folder",
        path,
        meta: inspection.result,
        wrappedHint: inspection.wrapped_hint,
        zipInfo: null,
      };
      // Switched consoles meanwhile: the result belongs to the console it was picked on, whose
      // draft is stashed, not to the one now on screen.
      if (draftKey(useConnectionStore.getState().host) !== pickedFor) {
        const stashed = draftStash.get(pickedFor);
        if (stashed?.source?.path === path) draftStash.set(pickedFor, { ...stashed, source: inspected, detectError: null });
        return;
      }
      if (get().source?.path !== path) return;
      set({ source: inspected, detecting: false, detectError: null });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // Switched consoles meanwhile: the error belongs to the console it was picked on.
      if (draftKey(useConnectionStore.getState().host) !== pickedFor) {
        const stashed = draftStash.get(pickedFor);
        if (stashed?.source?.path === path) draftStash.set(pickedFor, { ...stashed, detectError: message });
        return;
      }
      // Same race window for the failure branch — don't surface an
      // error for an inspect the user already abandoned.
      if (get().source?.path !== path) return;
      set({ detecting: false, detectError: message });
    }
  },

  reset: () =>
    set({
      source: null,
      detecting: false,
      detectError: null,
      rarPassword: null,
      mountAfterUpload: false,
    }),

  switchToHost: (newHost) => {
    // The connection store still holds the OLD host (this runs before
    // connection.setHost), so the current draft belongs to it — stash it there.
    const oldKey = draftKey(useConnectionStore.getState().host);
    const newKey = draftKey(newHost);
    if (oldKey === newKey) return; // same console — nothing to swap
    const s = get();
    draftStash.set(oldKey, {
      source: s.source,
      detectError: s.detectError,
      rarPassword: s.rarPassword,
      mountAfterUpload: s.mountAfterUpload,
      destinationVolume: s.destinationVolume,
    });
    // Restore the target console's draft (or a blank one). `detecting` /
    // `zipInspectEntries` are transient inspect state — never restored as
    // "in progress" (the completed result lives on source.zipInfo, which IS
    // preserved), so a backgrounded console never comes back with a stuck
    // spinner.
    // The folder is shared until a console has one of its own.
    const last = loadUploadDest(newHost);
    const d = draftStash.get(newKey) ?? { ...BLANK_DRAFT, destinationVolume: last?.volume ?? null };
    set({
      source: d.source,
      detectError: d.detectError,
      rarPassword: d.rarPassword,
      mountAfterUpload: d.mountAfterUpload,
      destinationVolume: d.destinationVolume,
      destinationSubpath: last?.subpath ?? s.destinationSubpath,
      detecting: false,
      zipInspectEntries: null,
    });
  },

  async setRarPassword(password) {
    set({ rarPassword: password });
    // Re-inspect the current source with the new password so the file tree
    // (or the "needs password" error) updates. pickFile keeps rarPassword
    // because the path is unchanged.
    const src = get().source;
    if (src && archiveFormat(src.path) === "rar") {
      await get().pickFile(src.path);
    }
  },

  setMountAfterUpload: (mountAfterUpload) => set({ mountAfterUpload }),
  setMountReadOnly: (mountReadOnly) => set({ mountReadOnly }),
  setRegisterAfterUpload: (registerAfterUpload) => {
    // Sticky across sessions — this is a workflow preference, not a
    // per-upload decision (unlike mountAfterUpload, which resets with
    // the picked source).
    safeSetItem(
      "ps5upload.register_after_upload",
      registerAfterUpload ? "true" : "false",
    );
    set({ registerAfterUpload });
  },

  async setPkgChoice(pkgChoice) {
    savePkgChoice(pkgChoice);
    set({ pkgChoice });
    const src = get().source;
    if (src && isInstallPackagePath(src.path)) await get().pickFile(src.remoteOrigin ?? src.path);
  },

  setDestination: (destinationVolume, destinationSubpath) =>
    set((s) => ({
      destinationVolume,
      destinationSubpath: destinationSubpath ?? s.destinationSubpath,
    })),

  chooseDestination: (volume, subpath) => {
    get().setDestination(volume, subpath);
    saveUploadDest(useConnectionStore.getState().host, { volume, subpath: get().destinationSubpath });
  },

  setExcludeMode: (excludeMode) => set({ excludeMode }),

  toggleExclude: (pattern) =>
    set((s) => ({
      excludes: s.excludes.map((e) =>
        e.pattern === pattern ? { ...e, enabled: !e.enabled } : e
      ),
    })),

  addExclude: (pattern) =>
    set((s) => {
      const trimmed = pattern.trim();
      if (!trimmed || s.excludes.some((e) => e.pattern === trimmed)) return s;
      return { excludes: [...s.excludes, { pattern: trimmed, enabled: true }] };
    }),

  removeExclude: (pattern) =>
    set((s) => ({
      excludes: s.excludes.filter((e) => e.pattern !== pattern),
    })),
}));

// A change synced from another device shows at once (lib/liveSettings).
registerSettingReload(["ps5upload.register_after_upload"], () =>
  useUploadStore.setState({ registerAfterUpload: safeGetItem("ps5upload.register_after_upload") !== "false" }),
);
registerSettingReload([PKG_CHOICE_KEY], () => useUploadStore.setState({ pkgChoice: loadPkgChoice() }));
