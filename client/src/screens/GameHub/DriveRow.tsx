import { Link, useNavigate } from "react-router";
import { RateFigures } from "../../components/RateFigures";
import {
  copyToCollection,
  openConsoleCopyInConvert,
} from "../../lib/collectionActions";
import { gamePath } from "../../lib/gamePage";
import { useMakeWay } from "../../lib/useMakeWay";
import { useTrackedPlay, type TrackedPlay } from "../../lib/trackedPlay";
import { shownSeconds, useKeptPlay, useKeptPlayStore } from "../../state/keptPlay";
import { smpHandoffNote } from "../../lib/smpHandoffNote";
import {
  dismissLibraryMove,
  libraryMove,
  libraryMoveKey,
  moveRetryDest,
  runLibraryMove,
  stopLibraryMove,
  useLibraryMoveStore,
} from "../../state/libraryMove";
import { libraryMoveDeps } from "../../lib/libraryMoveDeps";
import {
  dismissWatchedJob,
  stopWatchedJob,
  useWatchedJobStore,
  watchJob,
  watchedJob,
  type WatchedJobDeps,
} from "../../state/watchedJobs";
import { consoleAddr, hostOf } from "../../lib/addr";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  FileArchive,
  Gamepad2,
  Trash2,
  Shield,
  Play,
  Unplug,
  Download,
  HardDriveDownload,
  Shrink,
  FolderInput,
  Info,
  ExternalLink,
  Boxes,
  Copy,
  FolderOpen,
  PackageOpen,
  Sparkles,
  type LucideIcon,
  FilePenLine,
} from "lucide-react";
import { pickPath } from "../../lib/pickPath";
import { savingHereText, savingPhase } from "../../lib/savingHere";
import { openExternalUrl as openExternal } from "../../lib/openExternalUrl";
import { safeGetItem, safeSetItem } from "../../lib/safeStorage";

import { useConnectionStore } from "../../state/connection";
import { useRunningTitleIds } from "../../state/runningApps";
import {
  usePlayTimeStore,
  formatPlayTime,
  playSecondsFor,
} from "../../state/playTime";
import {
  engineImageCors,
  fsDelete,
  fsChmod,
  fsPathPresent,
  fsMount,
  imagePacked,
  fsUnmount,
  appLaunch,
  appRegister,
  appUnregister,
  consoleInstallOfSource,
  consoleInstallOfTitle,
  smpManualInstall,
  smpCheckoutBegin,
  fetchGameMeta,
  gameIconUrl,
  appIconUrl,
  appIconDataUrl,
  cachedAppIcon,
  iconSizeFor,
  cachedGameIcon,
  gameIconDataUrl,
  jobCancel,
  jobStatus,
  startTransferDownload,
  healAppmeta,
  type LibraryEntry,
  type GameMeta,
  type Volume,
} from "../../api/ps5";
import {
  defaultMoveSubpath,
  detectSourceVolume,
  isInvalidName,
  isMoveNoop,
  resolveMoveDestination,
  sourceBasename,
} from "../../lib/moveTarget";
import { useConfirm } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { useEditSessionStore } from "../../state/editSession";
import {
  useLibraryStore,
  findOwningImage,
  libraryForHost,
  refreshLibraryAfterChange,
  registeredForImage,
  type RegisteredTitle,
} from "../../state/library";
import { useElapsed } from "../../lib/useElapsed";
import { cachedGameMeta, forgetGameMeta, peekGameMeta } from "../../lib/gameMetaCache";
import { formatBytes } from "../../lib/format";
import { mgmtAddr } from "../../lib/addr";
import { useImageRetry } from "../../lib/useImageRetry";
import { createLimiter } from "../../lib/limitConcurrency";
import { humanizePs5Error, humanizeCaught, humanizeUninstallError } from "../../lib/humanizeError";
import { ConsoleInstallRefusal, installRefusal, registerRefusedText } from "../../lib/consoleInstall";
import {
  fetchTitleInfo,
  patchesSiteName,
  patchesSiteUrl,
  type TitleInfo,
} from "../../lib/titleDetails";
import {
  MOUNT_DEFAULT_SUBPATH,
  MOUNT_PRESETS,
  loadMountDest,
  payloadSupportsMountPoint,
  resolveMountPath,
  saveMountDest,
} from "../../lib/mountDest";
import { useActivityHistoryStore } from "../../state/activityHistory";
import { audit } from "../../state/auditLog";
import { pushNotification } from "../../state/notifications";
import { withConsolePrefix } from "../../state/roster";
import {
  ErrorCard,
  Button,
  Input,
  OverflowMenu,
  Spinner,
  type OverflowMenuItem,
  Toggle,
} from "../../components";
import { useTr } from "../../state/lang";
import { useSmpState } from "./SmpNeeded";
import { useCopyPath } from "./GameLocations";
import { driveWords, folderOf } from "./whereStored";
import { openInFileSystem } from "../../state/fsNavigation";
import { krakenRuns, useMounterFor } from "../../lib/mounter";
import { formatDuration } from "../../lib/formatDate";
import { isSmpMountSource } from "../../lib/mountPaths";
import { driveLabel, namedDriveOf } from "../../lib/driveNames";

// Module-level limiter shared across every LibraryRow mounted at once.
// 4 concurrent FS_READs keeps the metadata fetch snappy (browser
// overlap masks the per-request RTT) while leaving bandwidth on the
// payload's single-threaded mgmt port for other UI-driven calls
// (Volumes refresh, File System navigation) to interleave cleanly.
const metaLimit = createLimiter(4);

// formatBytes moved to lib/format.ts — kept consistent across screens.

/** The longest the Mount button waits to learn whether an image is packed before it mounts. */
const PACKED_CHECK_MS = 20_000;

/** What the packed check said, or null when it failed or took longer than `ms`: the mount then
 *  goes ahead as it did before the check existed. */
export function packedWithin<T>(check: Promise<T | null>, ms: number): Promise<T | null> {
  return Promise.race([
    check.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/** Whether ShadowMount+ is running on `host` right now. Gates a row's "Edit files" (checking
 *  an image out only means anything when SMP is the one holding it) and how Mount behaves.
 *  Asked once per screen rather than by every row; false while unknown or unreachable. */
export function useSmpRunning(host: string): boolean {
  const { status } = useSmpState(host);
  return status !== null && status !== "checking" && !!status.running;
}

/**
 * Game folders and disk images on one console's drives, one row each, with every action a
 * row offers (play, mount, edit, register, move, download, convert, delete…). Used by a game
 * page for that game's files, and by the Games screen's list of files no game links to.
 * Everything the rows need besides the entries comes from that console's scan
 * (state/library); a change re-scans it.
 */
export function DriveRows({
  entries,
  host,
  onChanged,
}: {
  entries: LibraryEntry[];
  host: string;
  onChanged?: () => void;
}) {
  const mountMap = useLibraryStore((s) => libraryForHost(s, host).mountMap);
  const pendingMounts = useLibraryStore(
    (s) => libraryForHost(s, host).pendingMounts,
  );
  const volumes = useLibraryStore((s) => libraryForHost(s, host).volumes);
  const registeredBySource = useLibraryStore(
    (s) => libraryForHost(s, host).registeredBySource,
  );
  // One read for every row: the same play time Game Activity shows.
  const trackedPlay = useTrackedPlay(host);
  useKeptPlay(host);
  const smpRunning = useSmpRunning(host);
  const [expanded, setExpanded] = useState(false);
  const changed = useCallback(() => {
    if (onChanged) onChanged();
    else void refreshLibraryAfterChange(host);
  }, [onChanged, host]);
  return (
    <CappedRows
      entries={entries}
      expanded={expanded}
      onExpand={() => setExpanded(true)}
      host={host}
      mountMap={mountMap}
      pendingMounts={pendingMounts}
      volumes={volumes}
      registeredBySource={registeredBySource}
      trackedPlay={trackedPlay}
      smpRunning={smpRunning}
      onChanged={changed}
    />
  );
}

/** How many rows a section renders before collapsing behind "Show all".
 *  Generous enough that most libraries never see the expander, small
 *  enough that a 200k-file hoarder library doesn't mount hundreds of
 *  metadata-fetching rows at once (same idea as Upload's
 *  FILE_LIST_RENDER_CAP). */
const LIBRARY_SECTION_RENDER_CAP = 100;

/** Where an edit checkout mounts by default: a folder ShadowMount+ does not
 *  scan. Its default scan roots are `<volume>/homebrew`, which is also the
 *  recommended preset for ordinary mounts — so the edit flow needs its own
 *  default or every first attempt is rejected by the scan-root guard. */
const EDIT_MOUNT_SUBPATH = "ps5upload/mnt";

function CappedRows({
  entries,
  expanded,
  onExpand,
  host,
  mountMap,
  pendingMounts,
  volumes,
  registeredBySource,
  trackedPlay,
  smpRunning,
  onChanged,
}: {
  entries: LibraryEntry[];
  expanded: boolean;
  onExpand: () => void;
  host: string;
  mountMap: Map<string, string>;
  pendingMounts: Map<string, string>;
  volumes: Volume[];
  registeredBySource: Map<string, RegisteredTitle>;
  trackedPlay: Map<string, TrackedPlay> | null;
  smpRunning: boolean;
  onChanged: () => void;
}) {
  const tr = useTr();
  const capped =
    !expanded && entries.length > LIBRARY_SECTION_RENDER_CAP
      ? entries.slice(0, LIBRARY_SECTION_RENDER_CAP)
      : entries;
  const hiddenCount = entries.length - capped.length;
  return (
    <div className="grid gap-2">
      {capped.map((e) => (
        <LibraryRow
          // Stable key (path only, not index-suffixed): on a sort/filter/refresh
          // a row that merely moved is RECONCILED in place instead of unmounted
          // + remounted — which preserves its cached metadata state and stops
          // the per-row fetchGameMeta from re-firing every refresh.
          key={e.path}
          entry={e}
          host={host}
          mountMap={mountMap}
          pendingMounts={pendingMounts}
          volumes={volumes}
          registeredBySource={registeredBySource}
          trackedPlay={trackedPlay}
          smpRunning={smpRunning}
          onChanged={onChanged}
        />
      ))}
      {hiddenCount > 0 && (
        <Button variant="secondary" size="sm" onClick={onExpand}>
          {tr(
            "library_show_all",
            { count: entries.length },
            `Show all ${entries.length}`,
          )}
        </Button>
      )}
    </div>
  );
}

interface PendingConfirm {
  kind: "delete" | "chmod";
  entry: LibraryEntry;
  /** A game inside this mounted disk image: deleting it deletes the image. */
  image?: string | null;
}

/** Two-phase Move busy state. We split the spinner messages so the
 *  user knows whether the destructive `fsDelete` of the source has
 *  started — once "Cleaning up source…" shows, the new copy is
 *  already on disk and the source is being torn down. */
type BusyState =
  | null
  | "delete"
  | "chmod"
  | "mount"
  | "unmount"
  | "move-copying"
  | "move-deleting"
  | "download"
  | "launch"
  | "register"
  | "unregister"
  | "edit-checkout"
  | "heal";

/** What the row's progress strip says it is doing: the key, no variables, and the English.
 *  Every state has its own words: Play, Register, Unregister, Heal and Edit files all used to
 *  read "Downloading from PS5", the last case of a chain that named only some of them. */
export function rowBusyText(busy: Exclude<BusyState, null>): [string, undefined, string] {
  switch (busy) {
    case "delete":
      return ["library_busy_delete", undefined, "Deleting"];
    case "chmod":
      return ["library_busy_chmod", undefined, "Applying Permission 777"];
    case "unmount":
      return ["library_busy_unmount", undefined, "Unmounting"];
    case "mount":
      return ["library_busy_mount", undefined, "Mounting"];
    case "move-copying":
      return ["library_busy_move_copying", undefined, "Copying to new location"];
    case "move-deleting":
      return ["library_busy_move_deleting", undefined, "Cleaning up source"];
    case "download":
      return ["library_busy_download", undefined, "Downloading from PS5"];
    case "launch":
      return ["game_hub_launching", undefined, "Starting…"];
    case "register":
      return ["library_busy_register", undefined, "Registering…"];
    case "unregister":
      return ["library_busy_unregister", undefined, "Unregistering"];
    case "edit-checkout":
      return ["library_busy_edit_checkout", undefined, "Getting the files ready to edit"];
    case "heal":
      return ["library_busy_heal", undefined, "Restoring home-screen files"];
  }
}


/** "Copied, but the source is still there": shown in the row and in the notification. */
function moveDeleteFailedText(
  tr: ReturnType<typeof useTr>,
  dest: string,
  src: string,
  error: string,
): string {
  return tr(
    "library_move_delete_failed",
    { dest, src, error },
    "Copied to {dest}, but couldn't remove the source {src} after 3 attempts: {error}. Both copies now exist — delete the original yourself when ready.",
  );
}

/** What a watched download needs from the app (see state/watchedJobs). */
const libraryWatchDeps: WatchedJobDeps = {
  jobStatus: (id) => jobStatus(id),
  jobCancel,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

interface DownloadProgress {
  bytesReceived: number;
  totalBytes: number;
}

function LibraryRowImpl({
  entry,
  host,
  mountMap,
  pendingMounts,
  volumes,
  registeredBySource,
  trackedPlay,
  smpRunning,
  onChanged,
}: {
  entry: LibraryEntry;
  host: string;
  /** image_path → mount_point from the volumes probe (authoritative).
   *  Lets image rows render MOUNTED state + offer the right action
   *  (Mount vs Unmount). */
  mountMap: Map<string, string>;
  /** image_path → mount_point for fs_mount calls the client just
   *  made but the probe hasn't surfaced yet. The row reads the union
   *  so a freshly-mounted image flips to MOUNTED in the same render
   *  the user clicks (no waiting on the next probe). */
  pendingMounts: Map<string, string>;
  /** Writable PS5 volumes — surfaced to the Move modal as the
   *  destination dropdown. */
  volumes: Volume[];
  /** source_path → registered title. Supplies the name + cover for
   *  disk-image rows, which have no readable `sce_sys/` of their own. */
  registeredBySource: Map<string, RegisteredTitle>;
  /** The helper's tracked play time (Game Activity's numbers); null = use the app's own. */
  trackedPlay: Map<string, TrackedPlay> | null;
  /** ShadowMount+ is running, so it owns any image in a scan folder. Gates
   *  the "Edit files…" action, which works by taking the image away from it. */
  smpRunning: boolean;
  onChanged: () => void;
}) {
  const tr = useTr();
  const navigate = useNavigate();
  // A game folder of a game the console also has installed from a package: a second copy.
  const kraken = krakenRuns(useMounterFor(host));
  const alsoInstalled = useLibraryStore(
    (s) =>
      entry.kind === "game" &&
      !!entry.titleId &&
      libraryForHost(s, host).pkgInstalled.has(entry.titleId.toUpperCase()),
  );
  const Icon = entry.kind === "game" ? Gamepad2 : FileArchive;
  const runningTitleIds = useRunningTitleIds(host);
  const isTitleRunning =
    entry.kind === "game" &&
    !!entry.titleId &&
    runningTitleIds.has(entry.titleId);
  const localPlaySeconds = usePlayTimeStore((s) =>
    entry.kind === "game" ? playSecondsFor(s, host, entry.titleId) : undefined,
  );
  const kept = useKeptPlayStore((s) =>
    entry.kind === "game" && entry.titleId ? s.byHost[hostOf(host)]?.titles.get(entry.titleId) : undefined,
  );
  const playSeconds = shownSeconds(
    kept,
    trackedPlay && entry.kind === "game"
      ? (entry.titleId ? trackedPlay.get(entry.titleId)?.seconds : undefined)
      : localPlaySeconds,
  );
  const kindLabel =
    entry.kind === "game"
      ? tr("library_row_kind_game", undefined, "Game")
      : entry.imageFormat === "ffpfsc"
        ? ".ffpfsc"
        : entry.imageFormat === "ffpkg"
        ? tr("library_row_kind_ffpkg", undefined, ".ffpkg image")
        : entry.imageFormat === "ffpfs"
          ? tr("library_row_kind_ffpfs", undefined, ".ffpfs image")
          : tr("library_row_kind_exfat", undefined, ".exfat image");

  /** If this entry lives inside a currently-mounted disk image,
   *  return the backing image's path. Lets the row render a
   *  visually-distinct "from disk image" badge so the user can
   *  tell uploaded-folder games apart from games-inside-a-mount-
   *  that-disappears-when-unmounted. Uses the same `findOwningImage`
   *  helper that lives in state/library.ts so this badge stays in
   *  sync with the row's MOUNTED-state semantics — both ultimately
   *  read from the same union of probe + pending mounts. Memoized
   *  so the per-row reverse-walk doesn't run on every sort/query
   *  change. */
  const fromImagePath = useMemo(
    () =>
      entry.kind === "game"
        ? findOwningImage({ mountMap, pendingMounts }, entry.path)
        : null,
    [entry.kind, entry.path, mountMap, pendingMounts],
  );
  const fromImageBasename = fromImagePath
    ? (fromImagePath.split("/").pop() ?? fromImagePath)
    : null;
  const drive = driveWords(fromImagePath ?? entry.path, volumes, tr);
  const copyPath = useCopyPath();
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [localBusy, setBusy] = useState<BusyState>(null);
  // A download of this entry belongs to the console and the entry, not to this row (see
  // state/watchedJobs): it keeps running and stays visible here across navigation.
  const dlKey = `libdl:${hostOf(host)}:${entry.path}`;
  const dl = useWatchedJobStore((s) => watchedJob(s, dlKey));
  const downloading = dl?.phase === "running";
  // Latched when the helper turned out too old to report a move's byte progress (which fix
  // it lacks), so the hint stays after the move has ended.
  const [moveUnsupportedSeen, setMoveUnsupportedSeen] = useState<
    "2.2.7" | "2.2.16" | null
  >(null);
  // A move of this entry, likewise (see state/libraryMove).
  const mvKey = libraryMoveKey(host, entry.path);
  const mv = useLibraryMoveStore((s) => libraryMove(s, mvKey));
  const moving =
    mv?.phase === "copying"
      ? "move-copying"
      : mv?.phase === "deleting"
        ? "move-deleting"
        : null;
  const busy: BusyState =
    localBusy ?? moving ?? (downloading ? "download" : null);
  const moveProgress =
    mv?.phase === "copying"
      ? { bytesCopied: mv.bytesCopied, totalBytes: mv.totalBytes }
      : null;
  const moveProgressUnsupportedThreshold =
    mv?.progressUnsupported ?? moveUnsupportedSeen;
  const downloadProgress: DownloadProgress | null =
    downloading && dl ? { bytesReceived: dl.sent, totalBytes: dl.total } : null;
  // When this row appeared: a download that was already running then is older than the
  // row's own timer.
  /** A confirmed delete / chmod is running: set before the first await, so a second press
   *  in the same frame (before `busy` has rendered) is dropped too. */
  const confirmRunning = useRef(false);
  // Another operation began (a Move, a download, a mount) with the "Yes, delete" row still
  // open: it goes, so it cannot be pressed mid-operation or once that one has ended.
  useEffect(() => {
    if (confirmClosesFor(busy)) setConfirm(null);
  }, [busy]);
  const [rowShownAtMs] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  // After a failed download: the folder it was going to, so Resume can carry on there.
  const [resumeDest, setResumeDest] = useState<string | null>(null);
  // Where a stopped or failed Move was going, so it can be tried again in one click.
  const [retryMoveDest, setRetryMoveDest] = useState<string | null>(null);
  const [mountNote, setMountNote] = useState<string | null>(null);
  // Seeded from the short-lived cache so a row that remounts (the screen
  // shown again) paints its title on the first frame without a re-read.
  const [meta, setMeta] = useState<GameMeta | null>(() =>
    entry.kind === "image" || !host?.trim() ? null : peekGameMeta(host, entry.path),
  );
  const [moveOpen, setMoveOpen] = useState(false);
  const [mountOpen, setMountOpen] = useState(false);
  // What the mount modal is being used FOR. "mount" is the ordinary
  // mount/hand-off; "edit" runs a ShadowMount+ checkout instead, using the
  // same destination picker so the user still chooses where it lands.
  const [mountIntent, setMountIntent] = useState<"mount" | "edit">("mount");
  // Checking an image out hides the game from the PS5 home screen and edits
  // are not undoable, so it goes through the shared confirm dialog rather
  // than the row's inline ConfirmRow (which is for the simple delete/chmod
  // pair and has no room for the explanation this needs).
  const { confirm: confirmDialog, dialog: confirmDialogNode } = useConfirm();
  const { makeWay, dialog: makeWayDialog } = useMakeWay();
  const [detailsOpen, setDetailsOpen] = useState(false);
  // Cancellation flag for the download poll loop. The loop runs for
  // the entire duration of the engine job (potentially minutes for a
  // multi-GiB game folder). Without this, navigating away from the
  // Library mid-download leaves an orphan loop calling setError /
  // setBusy on an unmounted component — React 18 warns and the next
  // mount of the same row inherits no state context.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Read the running-payload version from the Connection store so the
  // poller can decide whether a poll error reflects a real old-payload
  // (latch the banner) or just a transient hiccup on a current build
  // (retry / give up silently). Set by the Connection screen's STATUS
  // probe; null until the probe completes or on a payload too old to
  // report a version.
  const payloadVersion = useConnectionStore((s) => s.payloadVersion);
  const rowElapsedMs = useElapsed(busy !== null);
  const elapsedMs =
    rowElapsedMs +
    (moving && mv
      ? Math.max(0, rowShownAtMs - mv.startedAtMs)
      : downloading && dl
        ? Math.max(0, rowShownAtMs - dl.startedAtMs)
        : 0);
  // The move ended (here, or while another screen was open): say how, once.
  useEffect(() => {
    if (!mv || mv.phase === "copying" || mv.phase === "deleting") return;
    if (mv.progressUnsupported) setMoveUnsupportedSeen(mv.progressUnsupported);
    setRetryMoveDest(moveRetryDest(mv));
    if (mv.phase === "done") {
      setMountNote(
        tr("library_move_succeeded", { dest: mv.to }, "Moved to {dest}."),
      );
    } else if (mv.phase === "cancelled") {
      setError(
        tr(
          "library_move_cancelled",
          undefined,
          "Move cancelled. The source is unchanged.",
        ),
      );
    } else if (mv.phase === "copy-failed") {
      setError(
        tr(
          "library_move_copy_failed",
          { error: mv.error ?? "" },
          "Couldn't copy to the new location: {error}. Source is unchanged.",
        ),
      );
    } else {
      setError(moveDeleteFailedText(tr, mv.to, mv.from, mv.error ?? ""));
    }
    dismissLibraryMove(mvKey);
    // The list is stale either way once the copy landed.
    if (mv.phase === "done" || mv.phase === "delete-failed") onChanged();
  }, [mv, mvKey, tr, onChanged]);
  // The download ended (here, or while another screen was open): say how, once.
  useEffect(() => {
    if (!dl || dl.phase === "running") return;
    if (dl.phase === "done") {
      setMountNote(
        tr(
          "library_download_succeeded",
          { dest: dl.dest ?? "", bytes: dl.sent },
          "Downloaded to {dest} ({bytes} bytes).",
        ),
      );
    } else if (dl.phase === "failed") {
      setResumeDest(dl.dest);
      setError(
        tr(
          "library_download_failed",
          { error: dl.error ?? "" },
          "Download failed: {error}",
        ),
      );
    } else {
      setMountNote(
        tr("library_download_stopped", undefined, "Download stopped."),
      );
    }
    dismissWatchedJob(dlKey);
  }, [dl, dlKey, tr]);

  /** Current mount point for this entry (null = not mounted). Only
   *  meaningful for image rows — games don't go through fs_mount.
   *  Probe-derived `mountMap` is authoritative when present;
   *  `pendingMounts` covers the post-fs_mount window where the
   *  probe hasn't caught up yet so the row immediately reflects a
   *  successful Mount click. */
  const currentMount =
    entry.kind === "image"
      ? (mountMap.get(entry.path) ?? pendingMounts.get(entry.path) ?? null)
      : null;
  const isMounted = currentMount !== null;
  // A `.exfat`/`.ffpkg` row carries no readable metadata of its own — the
  // `sce_sys/` folder lives *inside* the image. But if the console has the
  // title registered from this exact source path, /user/appmeta already holds
  // its name and cover, so use those. Without this an image row could only
  // ever show its filename and a generic glyph, which is what made a library
  // of disk images look like it had no cover art at all.
  const registeredTitle =
    entry.kind === "image" ? registeredForImage(registeredBySource, entry.path) : null;

  // Metadata fetch: skipped for disk images (single file, no sce_sys
  // inside) and for generic "folder" kind under non-game scopes.
  // Cancellation guard prevents a late response from overwriting state
  // after the row unmounts or the host changes. Errors are
  // expected-degraded (fetchGameMeta returns a blank GameMeta when
  // the parse fails) — but a thrown promise (Tauri invoke threw,
  // network drop) needs an explicit catch or it'd surface as an
  // unhandled rejection in the dev console.
  useEffect(() => {
    if (entry.kind === "image") return;
    if (!host?.trim()) return;
    let cancelled = false;
    cachedGameMeta(host, entry.path, () =>
      metaLimit(() => fetchGameMeta(consoleAddr(host), entry.path)),
    )
      .then((m) => {
        if (!cancelled) setMeta(m);
      })
      .catch((e) => {
        // Don't surface to the row UI — the meta block degrades
        // gracefully to "show entry.name" without it. Just log so
        // the rejection doesn't hit the unhandled-promise channel.
        if (!cancelled) {
          console.warn(`[library] meta fetch failed for ${entry.path}:`, e);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [entry.kind, entry.path, host]);

  // A game on this row runs now: the row's own title, or (an image) the ones registered from it.
  const titlesInImage = (image: string): string[] => {
    const libState = libraryForHost(useLibraryStore.getState(), host);
    return (libState.entries ?? [])
      .filter((e) => e.kind === "game" && !!e.titleId && findOwningImage(libState, e.path) === image)
      .map((e) => e.titleId as string);
  };
  const titlesOfRow = (): string[] => {
    if (entry.kind === "game") return entry.titleId ? [entry.titleId] : [];
    const inside = titlesInImage(entry.path);
    return registeredTitle ? [...new Set([registeredTitle.titleId, ...inside])] : inside;
  };
  const rowIsRunning = titlesOfRow().some((id) => runningTitleIds.has(id));
  // A game inside a mounted image goes with its image: its "folder" is only the image's inside,
  // read-only or gone at the next unmount, and the space is the image file's.
  const deletePath = fromImagePath ?? entry.path;
  const deleteIsRunning =
    rowIsRunning || (!!fromImagePath && titlesInImage(fromImagePath).some((id) => runningTitleIds.has(id)));
  // The console's list points at this path: a home-screen tile, or a mount.
  const registeredHere =
    entry.kind === "game" ? registeredBySource.has(entry.path) : !!registeredTitle;
  const tiedToConsole = registeredHere || !!currentMount || !!fromImagePath;
  /** Unmount `image` before its file goes. ShadowMount+ lets its own mounts go by itself once the
   *  file is gone. A mount of ours that is in use keeps the file. */
  const unmountForDelete = async (image: string, mount: string) => {
    if (isSmpMountSource(mount)) return;
    await fsUnmount(consoleAddr(host), mount).catch((e: unknown) => {
      if (/busy/i.test(e instanceof Error ? e.message : String(e))) throw e;
      console.warn(`unmount before removal failed:`, e);
    });
    useLibraryStore.getState().removeMount(host, image);
  };
  /** Take the row off the console's lists before its files go, as Unmount does: left behind they
   *  are a tile that does not launch ("ghost tiles", 0x80980103). Best effort: the row may
   *  already be unregistered, and the delete or move decides the outcome. */
  const releaseFromConsole = async () => {
    const addr = consoleAddr(host);
    if (registeredHere) {
      for (const id of titlesOfRow()) {
        await appUnregister(addr, id, { registrationOnly: true }).catch((e: unknown) => console.warn(`appUnregister(${id}) failed:`, e));
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (currentMount) await unmountForDelete(entry.path, currentMount);
  };
  /** [`releaseFromConsole`] for the image this game is inside: every game in it, then its mount. */
  const releaseImage = async (image: string) => {
    const ids = [...new Set([...titlesOfRow(), ...titlesInImage(image)])];
    for (const id of ids) {
      await appUnregister(consoleAddr(host), id, { registrationOnly: true }).catch((e: unknown) => console.warn(`appUnregister(${id}) failed:`, e));
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    const mount = mountMap.get(image) ?? pendingMounts.get(image);
    if (mount) await unmountForDelete(image, mount);
  };

  const runDelete = async () => {
    // "Yes, delete" pressed twice, or while a Move of this row runs: one operation at a time.
    if (!confirmRunAllowed(busy, confirmRunning.current)) return;
    confirmRunning.current = true;
    setBusy("delete");
    setError(null);
    // Library row Delete shows up in the global ActivityBar so the
    // user can see "Deleting Dead Space" while navigating away mid-
    // delete. fs-delete is the same kind FileSystem bulk + single
    // delete use; the label disambiguates by name.
    const activityId = useActivityHistoryStore
      .getState()
      .start("library-delete", tr("library_activity_deleting", { name: entry.name }, "Deleting {name}"), {
        addr: consoleAddr(host),
        fromPath: deletePath,
        files: 1,
      });
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      if (fromImagePath) await releaseImage(fromImagePath);
      else await releaseFromConsole();
      await fsDelete(consoleAddr(host), deletePath);
      forgetGameMeta(host, entry.path);
      audit("fs_delete", withConsolePrefix(host, deletePath));
      onChanged();
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      const human = humanizePs5Error(errMsg);
      setError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_delete_failed", undefined, "Delete failed"),
        ),
        { body: human },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      confirmRunning.current = false;
      setBusy(null);
      setConfirm(null);
    }
  };
  const runChmod = async () => {
    if (!confirmRunAllowed(busy, confirmRunning.current)) return;
    confirmRunning.current = true;
    setBusy("chmod");
    setError(null);
    // Recursive chmod on a 100k-file game folder takes seconds-to-
    // minutes on PS5 UFS — long enough that the user needs to know
    // the op is still running if they tab away.
    const activityId = useActivityHistoryStore
      .getState()
      .start("library-chmod", tr("library_activity_chmod", { name: entry.name }, "Setting permissions on {name}"), {
        addr: consoleAddr(host),
        fromPath: entry.path,
      });
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      await fsChmod(
        consoleAddr(host),
        entry.path,
        "0777",
        entry.kind !== "image", // recursive on dirs, single-file on disk images
      );
      onChanged();
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      const human = humanizePs5Error(errMsg);
      setError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr(
            "notif_library_chmod_failed",
            undefined,
            "Permissions change failed",
          ),
        ),
        { body: human },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      confirmRunning.current = false;
      setBusy(null);
      setConfirm(null);
    }
  };

  // Mount: the payload does this itself — attaches /dev/md<N> over the
  // image file, nmount's with exfatfs (.exfat) or ufs (.ffpkg), puts the
  // result under the chosen mount path (or /mnt/ps5upload/<name>/ if
  // the user accepts the default / runs an old payload). External
  // third-party scene tools are NOT involved — the payload's own
  // MD/LVD attach + nmount pipeline does the whole thing.
  // We surface the returned mount_point so the user knows where to
  // find it.
  //
  // Resolution rules (mirror fsMount's contract):
  //   - opts.mountPoint set → mount at that exact path (2.2.25+).
  //   - opts.mountName set → mount under /mnt/ps5upload/<name>/.
  //   - both null → payload derives a name from the image basename
  //     and mounts at /mnt/ps5upload/<derived>/.
  //
  // `opts.persistDest` (when set) is what the modal hands us so we
  // can save the user's preset choice without re-deriving it from
  // the resolved path. The reverse-derive path was fragile against
  // a stale/incomplete `volumes` list (a probe that hadn't completed
  // yet meant the longest-prefix match returned undefined and the
  // save was silently skipped). Modal state is the source of truth.
  const runMount = async (
    opts: {
      mountName?: string;
      mountPoint?: string;
      readOnly?: boolean;
      persistDest?: { volume: string; subpath: string };
    } = {},
  ) => {
    if (entry.kind !== "image") return;
    setMountOpen(false);
    setBusy("mount");
    setError(null);
    setMountNote(null);
    const addr = consoleAddr(host);
    // Our own mount is about to run (ShadowMount+ isn't there to take the image). A game packed
    // with LZ4 or zstd mounts fine and then doesn't start, with nothing to say why: ask first.
    // Best effort: an engine that can't tell (an older one, a read that fails or takes too long)
    // mounts as before.
    if (!smpRunning) {
      const packed = await packedWithin(imagePacked(addr, entry.path), PACKED_CHECK_MS);
      if (packed) {
        const go = await confirmDialog({
          title: tr("library_mount_packed_title", { name: entry.name }, 'Mount "{name}" without ShadowMount+?'),
          message: kraken
            ? tr(
                "library_mount_packed_body_kraken",
                undefined,
                "This image holds a packed game. A packed game in an image only plays when ShadowMount+ mounts it, and Kraken Mount, which runs on this PS5, does not mount images (ShadowMount+ must not run beside it). PS5Upload can still mount the image so you can reach its files, but the game won't start from it. To play it with Kraken Mount, convert it to a package or a folder.",
              )
            : tr(
                "library_mount_packed_body",
                undefined,
                "This image holds a packed game. A packed game only plays when ShadowMount+ mounts it, and ShadowMount+ isn't running on this PS5. PS5Upload can still mount the image so you can reach its files, but the game won't start from it. Start ShadowMount+ (Payloads) and press Mount again to play it.",
              ),
          confirmLabel: tr("library_mount_packed_confirm", undefined, "Mount anyway"),
        });
        if (!go) {
          setBusy(null);
          return;
        }
      }
    }
    // Mount is usually fast (~1-2s for the lvd attach + nmount) but
    // a misbehaving image can hang for the FS_MOUNT timeout (30 s).
    // Tracking it gives the user a global "still running" signal
    // for the slow case.
    const activityId = useActivityHistoryStore
      .getState()
      .start("library-mount", tr("library_activity_mounting", { name: entry.name }, "Mounting {name}"), {
        addr: consoleAddr(host),
        fromPath: entry.path,
        toPath: opts.mountPoint,
      });
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      // ShadowMount+ hand-off: when SMP is running it owns mount + register
      // for images too (it auto-discovers scan folders AND its manual.lst).
      // Hand the image off via manual.lst and skip our own LVD/MD mount so we
      // don't race it. Early-return — the finally below still runs (clears
      // busy + finishes the activity). Best-effort: any error falls through to
      // our native mount.
      // Use the screen-level probe, not a fresh one. smpStatus reads
      // config.ini + autotune.ini + a 256 KiB log tail + the process list; a
      // slow or failed call here used to fall through to a NATIVE mount,
      // which silently put the image somewhere ShadowMount+ doesn't manage.
      // That was survivable while a modal made the destination explicit, but
      // the hand-off has no dialog — so a hiccup would mount the image with
      // nothing on screen to say what happened. The screen-level flag is the
      // same one that decides whether "Edit files" is offered, so this also
      // keeps the row self-consistent.
      if (smpRunning) {
        // No catch-and-fall-through here. If ShadowMount+ owns this image and
        // the hand-off fails, mounting it OURSELVES instead is not a graceful
        // degradation — it silently puts the image somewhere ShadowMount+
        // doesn't manage, which is the opposite of what the button says. Say
        // what went wrong and change nothing. (It is genuinely reachable: the
        // hand-off writes manual.lst via fs_write_bytes_run, which has no
        // browser-mode route, so the engine's web UI hits it every time.)
        const mgmt = mgmtAddr(host);
        try {
          const r = await smpManualInstall(mgmt, entry.path);
          // Be explicit that ShadowMount+ — not us — chose the mount point,
          // and that a path the user picked in the modal was NOT used. The
          // old note said only "handed off", so someone who had just typed
          // /data/ps5upload/ went looking for their image there and found
          // nothing. We can't honour their path here: SMP re-attaches an
          // image within ~15s of noticing its mount is gone, so a second,
          // writable mount of the same file would race it.
          const chosePath = !!(opts.mountPoint || opts.mountName);
          setMountNote(
            smpHandoffNote(entry.name, { added: r.added, chosePath }),
          );
          onChanged();
          return;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // Nothing was mounted: Activity must not record this mount as done.
          okOutcome = false;
          errMsg = msg;
          setError(
            humanizePs5Error(
              tr(
                "library_smp_handoff_failed",
                { name: entry.name, error: msg },
                'Couldn\'t hand "{name}" to ShadowMount+, so nothing was mounted: {error}',
              ),
            ),
          );
          return;
        }
      }
      // First-mount-of-a-session for an image path occasionally hits
      // a transient lvd/md driver init or device-node race that
      // cleanly succeeds on the very next call (~50–500 ms later).
      // Users have reported this as "click Mount, see error, click
      // again, works." Retry once with a brief backoff to absorb
      // those without a UI round-trip; the second failure is
      // surfaced normally.
      //
      // Also retry once on `fs_mount_source_unstable` — the payload
      // gate that refuses to mount a file whose mtime is < N
      // seconds old. We disabled that gate in the 2.2.39 payload
      // (the COMMIT_TX_ACK is the real stability signal), but
      // older payloads still reject; honoring the suggested wait
      // and retrying transparently keeps the UX clean for users
      // who haven't pushed the new payload yet.
      let res;
      try {
        res = await fsMount(addr, entry.path, opts);
      } catch (firstErr) {
        const msg =
          firstErr instanceof Error ? firstErr.message : String(firstErr);
        const sourceUnstable = /fs_mount_source_unstable/i.test(msg);
        // Only retry on errors that are plausibly transient. A retry
        // for `path_not_allowed`, `disk_full`, `mount_point_busy`,
        // `bad_image_magic`, etc. just doubles user-visible latency
        // before the same error surfaces. Allowlist of what we know
        // benefits from a wait-and-retry.
        const transient =
          sourceUnstable ||
          /\b(driver_init|device_busy|temporarily|EAGAIN|EBUSY)\b/i.test(msg);
        if (!transient) {
          throw firstErr;
        }
        // 3500 ms covers the legacy 3-second payload gate plus a
        // small safety margin; 350 ms is enough for transient
        // driver-init races. Picked branch matches the user-
        // visible cause so the retry's wait isn't a black box.
        const waitMs = sourceUnstable ? 3500 : 350;
        if (sourceUnstable) {
          setMountNote(
            tr(
              "library_mount_waiting_settle",
              { seconds: (waitMs / 1000).toFixed(1) },
              "The image changed seconds ago. Waiting {seconds} s for the upload to settle, then trying the mount again…",
            ),
          );
        }
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        // Don't wrap-and-rethrow — let the outer catch handle the
        // retry's failure naturally. The retry's error (disk full,
        // bad mount point, etc.) is what the user actually needs
        // to see; the prior shape that caught and rethrew firstErr
        // hid the real second-attempt cause and sent users down
        // the wrong debug path.
        res = await fsMount(addr, entry.path, opts);
      }
      // Optimistic mountMap update — flips the row to MOUNTED +
      // Unmount-button immediately, before the background rescan
      // refreshes volumes. The volumes-driven authoritative state
      // overwrites this on the next setData(), but the user gets
      // an instantly-correct UI in the meantime.
      useLibraryStore.getState().addMount(host, entry.path, res.mount_point);
      // The activity entry started with toPath = opts.mountPoint
      // which is undefined on the legacy fall-through (no
      // user-chosen path — the payload picks
      // /mnt/ps5upload/<derived>). Patch toPath to the actually-
      // resolved mount point so the Activity tab shows "From: …\n
      // To: …" instead of dangling "From:" alone.
      useActivityHistoryStore
        .getState()
        .update(activityId, { toPath: res.mount_point });
      // Persist the (volume, subpath) the modal handed us so the
      // next Mount on this host opens with the same selection.
      // Source of truth is the modal's own state — `volumes` may
      // still be loading at this point and reverse-deriving from
      // the resolved path would silently skip the save when the
      // longest-prefix match found nothing.
      if (opts.persistDest) {
        saveMountDest(host, opts.persistDest);
      }
      // The payload echoes `reused: true` when it short-circuited a
      // re-mount of the same image_path. Surface that distinctly so
      // the user understands "Mount" was a no-op (the image was
      // already mounted), not a new mount they should expect to see
      // appear in Volumes for the first time.
      const roSuffix = res.read_only
        ? ` (${tr("volumes_read_only", undefined, "read-only")})`
        : "";
      // Image-layout pre-flight (added 2.2.32 payload). When the
      // payload reports `layout_valid: false`, the image was built
      // with an extra top-level folder so Register + Launch will
      // fail. Surface the warning prominently so the user fixes the
      // image instead of registering + retrying. Older payloads omit
      // the field; engine defaults it to `true` so a missing value
      // doesn't false-warn on pre-2.2.32 mounts.
      const layoutWarning =
        res.layout_valid === false
          ? ` ⚠ ${tr("library_mount_warn_layout", undefined, "The image has no sce_sys/param.json at its root, so Register and Launch will fail. Rebuild the image with the files at the root, with no extra folder.")}`
          : "";
      // Mount-point mismatch warning. Triggered when the user
      // picked a mountPoint via the modal but the payload landed
      // the mount somewhere different — the most common cause is
      // running an older payload that ignored the `mount_point`
      // field and silently fell back to /mnt/ps5upload/<name>.
      // Surfacing the mismatch (rather than just showing the
      // landed path) makes the cause obvious so the user knows
      // why their /mnt/usb0 pick didn't take effect, and what to
      // do (update the payload).
      const mismatch =
        opts.mountPoint && res.mount_point !== opts.mountPoint
          ? ` ⚠ ${tr("library_mount_warn_mismatch", { landed: res.mount_point, picked: opts.mountPoint }, "The helper mounted it at {landed} instead of the path you picked ({picked}). The running helper is probably too old to choose a mount point. Update it from the Connection screen.")}`
          : "";
      // Kernel-RO surprise. The user picked RW but the mount came
      // back read-only — Sony's UFS_DOWNLOAD_DATA image_type does
      // this on some firmwares regardless of the LVD-RW flag we
      // pass. Surfacing the kernel state lets the user understand
      // why writes (e.g. registering as a game folder) won't land.
      // Suppressed when the user explicitly asked for RO. Field is
      // optional so older payloads without the diagnostic don't
      // false-warn.
      const kernelRoNote =
        res.kernel_ro && !res.read_only
          ? ` ⚠ ${tr("library_mount_warn_kernel_ro", undefined, "The PS5 mounted this read-only even though you picked read-write. This is common for UFS .ffpkg images on some firmwares. Reading works, and so does the Library scan. Writing through the mount will fail.")}`
          : "";
      // Geometry diagnostics. Show the f_bsize / f_iosize so a user
      // reporting "mount succeeded but games are invisible" can
      // share concrete numbers without ssh — sector-size mismatches
      // between the .ffpkg image and the LVD device are the leading
      // suspect for empty-mount symptoms. Only shown when the
      // payload provides them (2.2.52+); pre-2.2.52 mounts simply
      // omit the diagnostic line.
      const geomNote =
        res.f_bsize && res.f_bsize > 0
          ? ` (f_bsize=${res.f_bsize}${res.f_iosize && res.f_iosize !== res.f_bsize ? `, f_iosize=${res.f_iosize}` : ""})`
          : "";
      setMountNote(
        res.reused
          ? `${tr("library_mount_note_reused", { path: `${res.mount_point}${roSuffix}${geomNote}` }, "Already mounted at {path}. Reused the existing mount.")}${layoutWarning}${mismatch}${kernelRoNote}`
          : `${tr("library_mount_note_done", { path: `${res.mount_point}${roSuffix}${geomNote}` }, "Mounted at {path}. Games inside the image will appear in the Library shortly.")}${layoutWarning}${mismatch}${kernelRoNote}`,
      );
      // Delay the rescan + retry once. The freshly-mounted volume
      // can take 1-2 seconds to surface in getmntinfo on some
      // firmwares, and the games inside aren't readable until the
      // ufs/exfatfs cache warms. The first refresh at ~1s gives
      // most cases a chance; the second at ~3s is a safety net so
      // the user sees the game appear without manually clicking
      // Refresh. Pre-2.2.48 a single 400 ms delay sometimes ran
      // before the volume was even visible, producing the
      // user-reported "I can see no game folder at the mount,
      // refresh doesn't help" symptom.
      //
      // Both timers gate on `mountedRef.current` so a user who
      // navigates away mid-mount doesn't leave orphan refreshes
      // hammering the network on a dead component.
      setTimeout(() => {
        if (mountedRef.current) onChanged();
      }, 1000);
      setTimeout(() => {
        if (mountedRef.current) onChanged();
      }, 3000);
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      const human = humanizePs5Error(errMsg);
      setError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_mount_failed", undefined, "Mount failed"),
        ),
        { body: human },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      setBusy(null);
    }
  };

  /** Move: copy → verify-by-success → delete-with-retry. The payload's
   *  fs_copy is a sync command — it doesn't return until the recursive
   *  copy is complete and refuses to overwrite an existing destination,
   *  so a successful return means the destination has the bytes and we
   *  can safely tear down the source. fs_delete gets up to 3 attempts
   *  with linear backoff because a transient busy state (something on
   *  the PS5 side holding the source dir open) shouldn't strand a copy
   *  that already succeeded; persistent failure surfaces both paths so
   *  the user can clean up manually instead of guessing what happened. */
  const runMove = async (destPath: string) => {
    setMoveOpen(false);
    setError(null);
    setMountNote(null);
    setMoveUnsupportedSeen(null);
    setRetryMoveDest(null);
    const addr = consoleAddr(host);
    // Registered at the old path: put back at the new one once the move is done.
    const wasRegistered = registeredHere;
    const wasMounted = !!currentMount;
    const isFolderGame = entry.kind === "game";
    if (wasRegistered || wasMounted) await releaseFromConsole();
    // The activity log shows the move from any screen; its Stop button cancels the
    // console's copy by op id, with no reference back to this row.
    const history = () => useActivityHistoryStore.getState();
    let activityId = "";
    const failed = (body: string, error: string) => {
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_move_failed", undefined, "Move failed"),
        ),
        { body },
      );
      history().finish(activityId, "failed", { error });
    };
    /** What the row was on the console comes back with the files at `path`: a folder game is
     *  registered there, an image has to be mounted by the user. */
    const putBackAt = (path: string) => {
      if (wasRegistered && isFolderGame) {
        void appRegister(addr, path).catch((e: unknown) =>
          pushNotification(
            "error",
            withConsolePrefix(host, tr("library_move_register_failed_title", undefined, "Moved, but not registered")),
            {
              body: tr(
                "library_move_register_failed",
                { dest: path, error: humanizePs5Error(e instanceof Error ? e.message : String(e)) },
                "Moved to {dest}, but its home-screen tile could not be put back: {error}. Register it from its row.",
              ),
            },
          ),
        );
      } else if (wasRegistered || wasMounted) {
        pushNotification(
          "info",
          withConsolePrefix(host, tr("library_move_mount_again_title", undefined, "Mount it again")),
          {
            body:
              path === entry.path
                ? tr(
                    "library_move_mount_again_here",
                    { path },
                    "The move did not finish, and {path} is where it was. Mount it again from its row to play it.",
                  )
                : tr(
                    "library_move_mount_again",
                    { dest: path },
                    "Moved to {dest}. Mount it again from its row to play it.",
                  ),
          },
        );
      }
    };
    await runLibraryMove(
      { host, addr, from: entry.path, to: destPath, payloadVersion },
      libraryMoveDeps,
      {
        onStart: (opId) => {
          activityId = history().start("library-move", tr("library_activity_moving", { name: entry.name }, "Moving {name}"), {
            fromPath: entry.path,
            toPath: destPath,
            opId,
            addr,
          });
        },
        onProgress: (bytes, totalBytes) =>
          history().update(activityId, { bytes, totalBytes }),
        // The entry's error field doubles as a note while it runs.
        onProgressUnsupported: (threshold) =>
          history().update(activityId, {
            error:
              threshold === "2.2.16"
                ? tr("library_move_progress_unsupported_2_2_16")
                : tr("library_move_progress_unsupported_2_2_7"),
          }),
        onEnd: (m) => {
          const raw = m.error ?? "";
          if (m.phase === "done") {
            // Clears a progress note left in the error field while it ran.
            history().finish(activityId, "done", { error: undefined });
            putBackAt(m.to);
          } else if (m.phase === "cancelled") {
            history().finish(activityId, "stopped", {
              error: "cancelled by user",
            });
            putBackAt(entry.path);
          } else if (m.phase === "copy-failed") {
            putBackAt(entry.path);
            failed(
              tr(
                "library_move_copy_failed",
                { error: raw },
                "Couldn't copy to the new location: {error}. Source is unchanged.",
              ),
              raw,
            );
          } else {
            // Copied but the source remains: a failure, so the duplicate is visible. The copy
            // is the one the move was for.
            putBackAt(m.to);
            failed(
              moveDeleteFailedText(tr, m.to, m.from, raw),
              tr(
                "library_move_note_source_kept",
                { error: raw },
                "Copied, but the source could not be deleted: {error}",
              ),
            );
          }
        },
      },
    );
  };

  /** Save a copy of this library entry to the host. Games are
   *  folders (recursive download); disk images are single files.
   *  The dest folder picker uses Tauri's plugin-dialog; the engine
   *  appends the remote basename underneath whatever the user
   *  picks (so picking ~/Downloads with entry "MyGame" lands
   *  ~/Downloads/MyGame). Polls jobStatus on a 500 ms cadence to
   *  drive the in-row progress bar; bails on the first failure
   *  and surfaces the engine's error verbatim. */
  const runDownload = async () => {
    const picked = await pickPath({
      purpose: "game-drive",
      mode: "folder",
      title: tr(
        "library_download_dialog_title",
        { name: entry.name },
        'Pick a destination folder for "{name}"',
      ),
    });
    if (typeof picked !== "string") return;
    startDownload(picked);
  };

  /** Starts (or, after a failure, carries on) the download into `picked`. The engine keeps
   *  what a failed download saved, so starting it again into the same folder continues. */
  const startDownload = (picked: string) => {
    setError(null);
    setMountNote(null);
    setResumeDest(null);
    const addr = consoleAddr(host);
    const kind: "file" | "folder" = entry.kind === "image" ? "file" : "folder";
    // The activity log shows the download while the user is on another screen; the task
    // bridge mirrors it into Tasks, so the watched job registers no task of its own.
    const history = () => useActivityHistoryStore.getState();
    const activityId = history().start(
      "library-download",
      tr("library_activity_downloading", { name: entry.name }, "Downloading {name}"),
      { addr, fromPath: entry.path, toPath: picked },
    );
    void watchJob(
      {
        key: dlKey,
        kind: "download",
        origin: "library",
        label: entry.name,
        host,
        track: false,
        fallbackDest: picked,
        goesOn: true,
      },
      () => startTransferDownload(entry.path, picked, addr, kind),
      libraryWatchDeps,
      {
        onProgress: (sent, total, saving) =>
          history().update(activityId, { bytes: sent, totalBytes: total, ...savingPhase(saving) }),
        onEnd: (job) => {
          if (job.phase === "done") {
            history().finish(activityId, "done", {
              bytes: job.sent,
              totalBytes: job.total,
            });
          } else if (job.phase === "stopped") {
            history().finish(activityId, "stopped", {
              error: "stopped by user",
            });
          } else {
            const errMsg = job.error ?? "download failed";
            history().finish(activityId, "failed", { error: errMsg });
            pushNotification(
              "error",
              withConsolePrefix(
                host,
                tr(
                  "notif_library_download_failed",
                  undefined,
                  "Download failed",
                ),
              ),
              {
                body: tr(
                  "library_download_failed",
                  { error: errMsg },
                  "Download failed: {error}",
                ),
              },
            );
          }
        },
      },
    );
  };

  /** Unmount: flipped from Mount when the archive is currently
   *  mounted. Runs the same fsUnmount the Volumes screen uses.
   *  onChanged refreshes the volumes list which feeds the mountMap. */
  /**
   * Check this image out of ShadowMount+ and mount it read-write so its
   * contents can be edited.
   *
   * ShadowMount+ mounts everything read-only and re-attaches any image whose
   * mount vanishes within one scan sweep, so "edit in place" means moving the
   * image out of its scan folders for the duration. The engine owns that
   * sequence (and journals it on the console so an interrupted session can be
   * finished); this only collects the destination and reports the outcome.
   *
   * Deliberately gated behind a destructive confirm: while the session is open
   * the game disappears from the PS5 home screen, and a bad edit to a game
   * image is not undoable.
   */
  const runEditCheckout = async (opts: {
    mountName?: string;
    mountPoint?: string;
    persistDest?: { volume: string; subpath: string };
  }) => {
    if (entry.kind !== "image") return;
    setMountOpen(false);
    if (!opts.mountPoint) {
      setError(
        tr(
          "library_edit_needs_mount_point",
          undefined,
          "Editing needs an explicit mount point. Update the PS5 helper to a version that supports choosing one.",
        ),
      );
      return;
    }
    const ok = await confirmDialog({
      title: tr(
        "library_edit_confirm_title",
        undefined,
        "Edit this game image?",
      ),
      message: tr(
        "library_edit_confirm_body",
        { name: entry.name, mountPoint: opts.mountPoint },
        `${entry.name} will be moved out of ShadowMount+'s folder and mounted read-write at ${opts.mountPoint}.\n\nWhile you're editing, the game disappears from the PS5 home screen. It comes back when you finish the edit session.\n\nChanging the wrong file inside a game image can stop it launching, and there is no undo. Back it up first if you're not sure.`,
      ),
      confirmLabel: tr(
        "library_edit_confirm_ok",
        undefined,
        "Check out for editing",
      ),
      destructive: true,
    });
    if (!ok) return;

    setBusy("edit-checkout");
    setError(null);
    setMountNote(null);
    const activityId = useActivityHistoryStore
      .getState()
      .start(
        "library-edit-checkout",
        tr("library_activity_checkout", { name: entry.name }, "Checking out {name} for editing"),
        {
          addr: consoleAddr(host),
          fromPath: entry.path,
          toPath: opts.mountPoint,
        },
      );
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      const res = await smpCheckoutBegin(
        consoleAddr(host),
        entry.path,
        opts.mountPoint,
        registeredTitle?.titleId ?? "",
      );
      if (opts.persistDest) saveMountDest(host, opts.persistDest);
      // Refresh the shared session store so the banner appears immediately
      // rather than on the next screen mount.
      await useEditSessionStore.getState().refresh(host);
      setMountNote(
        tr(
          "library_checked_out_note",
          { path: res.mount.mount_point },
          'Checked out for editing and mounted read-write at {path}. Use "Open files" in the banner above to change its contents, then Finish editing to put it back.',
        ),
      );
      onChanged();
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      const human = humanizePs5Error(errMsg);
      setError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr(
            "notif_library_edit_failed",
            undefined,
            "Checkout for editing failed",
          ),
        ),
        { body: human },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      setBusy(null);
    }
  };

  const runUnmount = async () => {
    // 2.2.55: works for both image rows AND game rows whose backing
    // image is mounted. For image rows: mount_point comes from
    // currentMount (mountMap.get(entry.path)). For game rows:
    // mount_point comes from the backing image's mountMap entry,
    // looked up via fromImagePath. Either way, fsUnmount needs the
    // mount_point (not the image path or game path).
    let mountPointToUnmount: string | null = currentMount;
    let imageKey: string | null = entry.path;
    if (entry.kind === "game" && fromImagePath) {
      mountPointToUnmount =
        mountMap.get(fromImagePath) ?? pendingMounts.get(fromImagePath) ?? null;
      imageKey = fromImagePath;
    }
    if (!mountPointToUnmount) return;
    if (isSmpMountSource(mountPointToUnmount)) {
      // The helper can't unmount it, and taking the game off the home screen first would only last
      // until ShadowMount+'s next scan: say what works instead.
      setError(null);
      setMountNote(
        tr(
          "library_unmount_smp",
          undefined,
          "ShadowMount+ mounted this image, so only ShadowMount+ can unmount it. To take the game off this PS5, delete the image here, or use Move to put it outside ShadowMount+'s folders: ShadowMount+ then lets it go by itself.",
        ),
      );
      return;
    }
    setBusy("unmount");
    setError(null);
    setMountNote(null);
    const activityId = useActivityHistoryStore
      .getState()
      .start("library-unmount", tr("library_activity_unmounting", { name: entry.name }, "Unmounting {name}"), {
        addr: consoleAddr(host),
        fromPath: mountPointToUnmount,
      });
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      const addr = consoleAddr(host);
      // 2.2.60: unregister any titles inside this image BEFORE
      // unmount. Pre-fix the kernel unmount worked but Sony's
      // app.db was left with stale rows pointing at the now-gone
      // path, surfacing later as ghost tiles in the dashboard or
      // "0x80980103 invalid title id" on the next launch attempt
      // for the same image. Sony's appinst Uninstall removes the
      // app.db row + frees the slot.
      //
      // Scope:
      //   - Game row: unregister this specific title.
      //   - Image row: unregister every game in the library whose
      //     fromImagePath matches this image. The library scan
      //     populated `entries` with the right relations earlier,
      //     so we can resolve them locally without an extra round-
      //     trip to the PS5.
      //
      // Best-effort: a failed unregister doesn't block the unmount
      // (might already be unregistered, or the API is unavailable
      // on this firmware). Errors are logged + the unmount proceeds.
      const titleIdsToUnregister: string[] = [];
      if (entry.kind === "game" && entry.titleId) {
        titleIdsToUnregister.push(entry.titleId);
      } else if (entry.kind !== "game" && imageKey) {
        const k = imageKey;
        const libState = libraryForHost(useLibraryStore.getState(), host);
        const allEntries = libState.entries ?? [];
        for (const e of allEntries) {
          if (
            e.kind === "game" &&
            e.titleId &&
            findOwningImage(libState, e.path) === k
          ) {
            titleIdsToUnregister.push(e.titleId);
          }
        }
      }
      if (titleIdsToUnregister.length > 0) {
        setMountNote(
          titleIdsToUnregister.length === 1
            ? tr("library_unregistering_one", { id: titleIdsToUnregister[0] }, "Unregistering {id}…")
            : tr("library_unregistering_many", { count: titleIdsToUnregister.length }, "Unregistering titles: {count}…"),
        );
        for (const tid of titleIdsToUnregister) {
          try {
            await appUnregister(addr, tid, { registrationOnly: true });
          } catch (uErr) {
            console.warn(`appUnregister(${tid}) failed (best-effort):`, uErr);
          }
        }
        // Settle window so app.db's commit hits disk before the
        // unmount yanks the source path. Same 400 ms used by the
        // post-unmount onChanged below — kernel-side propagation
        // delays are similar in magnitude.
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      await fsUnmount(addr, mountPointToUnmount);
      // Optimistic mountMap remove so the row flips to NOT-mounted
      // immediately; the background rescan will confirm.
      useLibraryStore.getState().removeMount(host, imageKey);
      setMountNote(tr("library_unmounted_note", { path: mountPointToUnmount }, "Unmounted {path}."));
      // Delay the rescan slightly so the unmount fully propagates
      // through the kernel mount table before scanLibrary reads it
      // — without the delay, the just-unmounted volume sometimes
      // still appears, briefly producing a "library shows mounted-
      // again" flicker before the next manual refresh.
      setTimeout(() => onChanged(), 400);
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      const human = humanizePs5Error(errMsg);
      setError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_unmount_failed", undefined, "Unmount failed"),
        ),
        { body: human },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      setBusy(null);
    }
  };

  // Launch is a re-exposure of the existing payload + engine
  // app_launch wiring. Re-enabled in 2.2.26 — the payload's
  // launch_title runs the triple-strategy chain (LncUtil zeroed-param
  // → LncUtil NULL → SystemServiceLaunchApp) and surfaces a
  // composite error string on failure. Only valid when entry is a
  // game with a known title_id (image rows don't have one until
  // they're mounted and re-scanned). The button is gated on
  // entry.titleId so a row with no title_id can't trigger an
  // unhelpful "Invalid title ID format" error from the payload.
  const runLaunch = async () => {
    if (entry.kind !== "game" || !entry.titleId) return;
    setBusy("register");
    setError(null);
    setMountNote(null);
    const activityId = useActivityHistoryStore
      .getState()
      .start("library-launch", tr("library_activity_launching", { name: entry.name }, "Launching {name}"), {
        addr: consoleAddr(host),
        fromPath: entry.path,
      });
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      const addr = consoleAddr(host);

      // 2.2.55: ALWAYS register first, then launch. Pre-fix the
      // flow tried launch first and registered as a fallback only
      // when launch reported "not registered" — but on first-Play
      // for a freshly-mounted image the launch attempt would emit
      // a misleading error before the registration kicked in. User
      // feedback: always register first (idempotent if already
      // registered), and try patch-DRM register if normal fails.
      // Then launch.
      setMountNote(tr("library_registering_note", { name: entry.name }, "Registering {name}…"));
      try {
        await appRegister(addr, entry.path);
      } catch (regErr) {
        // Try patch-DRM fallback. Some PKG-extracted dirs have a
        // DRM type Sony's installer rejects without the patch
        // (param.sfo's CONTENT_TYPE != GD); the patch fixes that
        // up before the register call is dispatched. Surface the
        // FIRST error if patch-DRM also fails so the user has the
        // root cause, not the secondary symptom.
        const regMsg =
          regErr instanceof Error ? regErr.message : String(regErr);
        const installed = installRefusal(regMsg);
        if (installed) {
          // #884: the PS5 has this game installed itself (M.2, console or extended storage).
          // Nothing was written; a DRM-patch retry would only write to the copy. Offer the
          // installed game instead of this copy.
          setMountNote(null);
          const startInstalled = await confirmDialog({
            title: tr("console_install_title", undefined, "Already installed on this PS5"),
            message: registerRefusedText(installed.where, entry.name),
            confirmLabel: tr("console_install_start_installed", undefined, "Start the installed game"),
          });
          if (!startInstalled) {
            okOutcome = false;
            errMsg = registerRefusedText(installed.where, entry.name);
            return;
          }
        } else if (/0x80990002|already\s*registered/i.test(regMsg)) {
          // proceed to launch
        } else if (/register_system_title|register_title_id_unsafe/.test(regMsg)) {
          // The helper will not register this title ID whatever its DRM type: say why.
          throw regErr;
        } else {
          setMountNote(
            tr(
              "library_register_retry_drm",
              { name: entry.name },
              "Couldn't register {name}. Trying again with the DRM-type patch…",
            ),
          );
          try {
            await appRegister(addr, entry.path, { patchDrmType: true });
          } catch (patchErr) {
            const patchMsg =
              patchErr instanceof Error ? patchErr.message : String(patchErr);
            if (!/0x80990002|already\s*registered/i.test(patchMsg)) {
              throw regErr;
            }
          }
        }
      }
      // Settle delay so the registration commit hits app.db
      // before the launch query reads it.
      await new Promise((resolve) => setTimeout(resolve, 600));
      // One game at a time: a running one is closed first, with the user's say-so.
      if (!(await makeWay(host, entry.titleId, entry.name))) {
        setBusy(null);
        setMountNote(null);
        return;
      }
      setBusy("launch");
      setMountNote(tr("library_launching_note", { id: entry.titleId }, "Launching {id}…"));
      await appLaunch(addr, entry.titleId);
      setMountNote(
        tr(
          "library_launching_check",
          { id: entry.titleId },
          "Launching {id}. Check the PS5: the title should come to the foreground in a few seconds.",
        ),
      );
      // Refresh so the just-registered title surfaces correctly in
      // any "registered" UI surfaces and stays consistent with
      // app.db state.
      onChanged();
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      const human = humanizePs5Error(errMsg);
      setError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_launch_failed", undefined, "Launch failed"),
        ),
        { body: human },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      setBusy(null);
    }
  };

  // Register stages sce_sys into /user/app/<title_id>/ + nullfs-binds
  // the source over /system_ex/app/<title_id>/ + calls Sony's
  // installer. Re-exposed in 2.2.26 alongside Launch — the payload
  // and engine were already wired (we use it from the lab CLI and
  // tests); the Library row was the only missing piece.
  //
  // Idempotent: re-registering the same path is a no-op (Sony's
  // installer returns 0x80990002 which the payload normalises to
  // success). Show the resulting tile name + title id in the
  // mountNote so the user sees what landed in app.db.
  const runRegister = async (opts: { patchDrmType?: boolean } = {}) => {
    if (entry.kind !== "game") return;
    setBusy("register");
    setError(null);
    setMountNote(null);
    const activityId = useActivityHistoryStore
      .getState()
      .start("library-register", tr("library_activity_registering", { name: entry.name }, "Registering {name}"), {
        addr: consoleAddr(host),
        fromPath: entry.path,
      });
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      // ShadowMount+ hand-off: when SMP is running it OWNS register (stages
      // sce_sys, copies trophy data, nullfs-binds, calls AppInstUtil). Append
      // this source to its watched manual.lst instead of registering it
      // ourselves — doing both races SMP for /user/app + app.db.
      //
      // Gated on the screen-level probe rather than a fresh smpStatus: that
      // call is expensive (256 KiB log tail + process list), and a slow one
      // here meant falling through to our OWN register — precisely the race
      // the hand-off exists to avoid.
      const mgmt = mgmtAddr(host);
      let handedToSmp = false;
      if (smpRunning) {
        // smpManualInstall only appends to SMP's manual.lst through the
        // helper; it never asks SMP anything. A throw is that write failing
        // (or timing out after it landed), not "SMP is gone": registering
        // here as well would race SMP for /user/app + app.db, so say what
        // happened and stop. The user can try again.
        // #884: ShadowMount+ registers it the same way, so the same rule: never over a game the
        // PS5 installed itself.
        const installedByPs5 = entry.titleId
          ? await consoleInstallOfTitle(consoleAddr(host), entry.titleId)
          : await consoleInstallOfSource(consoleAddr(host), entry.path);
        if (installedByPs5) throw new ConsoleInstallRefusal("register", installedByPs5);
        let r: { added: boolean };
        try {
          r = await smpManualInstall(mgmt, entry.path);
        } catch (e) {
          const wrapped = new Error(
            `Couldn't hand this game to ShadowMount+, which is running and adds games itself, so ps5upload did not register it too. Try again. (${
              e instanceof Error ? e.message : String(e)
            })`,
          );
          (wrapped as Error & { cause?: unknown }).cause = e;
          throw wrapped;
        }
        handedToSmp = true;
        setMountNote(
          smpHandoffNote(entry.name, { added: r.added, chosePath: false }),
        );
        onChanged();
      }
      if (!handedToSmp) {
        const res = await appRegister(consoleAddr(host), entry.path, {
          patchDrmType: opts.patchDrmType,
        });
        const drmSuffix = opts.patchDrmType
          ? ` (${tr("library_registered_drm_patched", undefined, "DRM type patched to standard")})`
          : "";
        setMountNote(
          tr(
            "library_registered_note",
            { name: `${res.title_name || res.title_id} (${res.title_id})${drmSuffix}` },
            "Registered {name}. Launch should now work, and its tile appears on the PS5 home screen.",
          ),
        );
        onChanged();
      }
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      const human = humanizePs5Error(errMsg);
      setError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_register_failed", undefined, "Register failed"),
        ),
        { body: human },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      setBusy(null);
    }
  };

  const runBackupGame = async () => {
    if (entry.kind !== "game") return;
    try {
      const dest = await pickPath({
        purpose: "game-drive",
        mode: "folder",
        title: tr(
          "library_backup_picker",
          undefined,
          "Pick a folder to back up the game into",
        ),
      });
      if (!dest || typeof dest !== "string") return;
      const addr = consoleAddr(host);
      await startTransferDownload(entry.path, dest, addr, "folder");
      pushNotification(
        "info",
        withConsolePrefix(
          host,
          tr("notif_library_backup_started", { name: entry.name }, "Backup started: {name}"),
        ),
        {
          body: tr(
            "notif_library_backup_started_body",
            { from: entry.path, to: dest },
            "Downloading {from} → {to}. Track progress in the Activity tab.",
          ),
        },
      );
    } catch (e) {
      const msg = humanizePs5Error(e instanceof Error ? e.message : String(e));
      setError(msg);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_backup_failed", undefined, "Backup failed"),
        ),
        { body: msg },
      );
    }
  };

  const runHealAppmeta = async () => {
    if (entry.kind !== "game" || !entry.titleId) return;
    setBusy("heal");
    setError(null);
    setMountNote(null);
    try {
      const addr = mgmtAddr(host);
      const res = await healAppmeta(addr, entry.titleId, entry.path);
      const summary =
        res.copied > 0
          ? tr(
              "library_heal_done",
              { count: res.copied, dir: res.appmeta_dir },
              "Files restored to {dir}: {count}",
            )
          : tr(
              "library_heal_nothing",
              { count: res.already_present, dir: res.appmeta_dir },
              "Nothing to heal. Files already in {dir}: {count}",
            );
      setMountNote(summary);
      if (res.errors > 0) {
        const firstErr = res.outcomes.find((o) => o.status === "error");
        setError(
          tr(
            "library_heal_some_failed",
            {
              error: firstErr?.error
                ? humanizePs5Error(firstErr.error)
                : tr("error_unknown", undefined, "unknown error"),
            },
            "Some files failed: {error}. See Logs for details.",
          ),
        );
        pushNotification(
          "warning",
          withConsolePrefix(
            host,
            tr("notif_library_heal_partial", { id: entry.titleId }, "Some files not restored: {id}"),
          ),
          {
            body: tr(
              "notif_library_heal_partial_body",
              { name: entry.name, copied: res.copied, failed: res.errors },
              "{name}. Copied: {copied}. Failed: {failed}.",
            ),
            link: "/games",
          },
        );
      } else if (res.copied > 0) {
        pushNotification(
          "success",
          withConsolePrefix(
            host,
            tr("notif_library_healed", { name: entry.name }, "Healed {name}"),
          ),
          {
            body: tr(
              "notif_library_healed_body",
              { id: entry.titleId, count: res.copied },
              "Files restored for {id}: {count}. The home-screen tile should refresh.",
            ),
            link: "/games",
          },
        );
      }
    } catch (e) {
      const msg = humanizePs5Error(e instanceof Error ? e.message : String(e));
      setError(msg);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_heal_failed", undefined, "Heal failed"),
        ),
        { body: msg },
      );
    } finally {
      setBusy(null);
    }
  };

  const runUnregister = async () => {
    if (entry.kind !== "game" || !entry.titleId) return;
    const ok = await confirmDialog({
      title: tr(
        "library_unregister_confirm_title",
        { name: entry.name },
        "Remove {name} from the home screen?",
      ),
      message: tr(
        "library_unregister_confirm_body",
        undefined,
        "The PS5 forgets this title and its tile goes away. Its files stay on disk, so you can register it again later.",
      ),
      confirmLabel: tr("library_unregister", undefined, "Remove from home screen"),
    });
    if (!ok) return;
    setBusy("unregister");
    setError(null);
    setMountNote(null);
    const activityId = useActivityHistoryStore
      .getState()
      .start("library-unregister", tr("library_activity_unregistering", { name: entry.name }, "Unregistering {name}"), {
        addr: consoleAddr(host),
        fromPath: entry.path,
      });
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      const { stillPresent, unverified, shadowMount, image } = await appUnregister(
        consoleAddr(host),
        entry.titleId,
        { registrationOnly: true },
      );
      audit("library_unregister", withConsolePrefix(host, entry.name), { context: entry.titleId });
      // #476: say so when the PS5 still lists the title, rather than claim the tile is gone.
      // #879: nor when it could not be checked, or ShadowMount+ will add it back.
      setMountNote(
        unverified
          ? tr(
              "library_unregistered_unverified",
              { id: entry.titleId },
              "Unregistered {id}, but the app could not read the console's title list to confirm its home-screen tile is gone. Refresh in a moment. The source files on disk were not touched.",
            )
          : shadowMount && !stillPresent
          ? tr(
              "library_unregistered_smp_returns",
              { id: entry.titleId, image: image ?? entry.path },
              "Removed {id} from the home screen, but ShadowMount+ adds it back on its next scan while {image} is in one of its scan folders. Delete or move that image to keep it off.",
            )
          : stillPresent
          ? tr(
              "library_unregistered_still_listed",
              { id: entry.titleId },
              "Unregistered {id}, but the PS5 still lists it. Refresh in a moment. If it stays, delete it from the PS5's Settings → Storage. The source files on disk were not touched.",
            )
          : tr(
              "library_unregistered_note",
              { id: entry.titleId },
              "Unregistered {id}. Its home-screen tile is gone. The source files on disk were not touched.",
            ),
      );
      onChanged();
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      const human = humanizeUninstallError(errMsg);
      setError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_library_unregister_failed", undefined, "Unregister failed"),
        ),
        { body: human },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      setBusy(null);
    }
  };

  return (
    <article className="flex flex-col gap-2 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] p-3 shadow-[var(--edge-highlight),var(--shadow-1)] sm:px-4">
      {/* flex-wrap so the action cluster drops to its own line instead of
          overflowing off the (clipped) right edge on narrow phone widths —
          previously the Play/Details/⋯ buttons were pushed off-screen and
          untappable on Android. On desktop everything still fits on one line. */}
      <div className="flex flex-wrap items-center gap-3">
        <LibraryThumb
          entry={entry}
          meta={meta}
          host={host}
          registeredTitleId={registeredTitle?.titleId ?? null}
          fallbackIcon={Icon}
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">
            {entry.titleId ? (
              // The game's page: every console and every copy of it.
              <Link to={gamePath(entry.titleId)} className="hover:underline">
                {meta?.title ?? registeredTitle?.titleName ?? entry.name}
              </Link>
            ) : (
              (meta?.title ?? registeredTitle?.titleName ?? entry.name)
            )}
          </div>
          <div className="mt-0.5 truncate font-mono text-xs text-[var(--color-muted)]">
            {(meta?.title_id ?? registeredTitle?.titleId) ? (
              <>
                <span className="text-[var(--color-accent)]">
                  {meta?.title_id ?? registeredTitle?.titleId}
                </span>
                {meta?.content_version ? ` · v${meta.content_version}` : ""}
                {" · "}
              </>
            ) : null}
            {entry.path}
          </div>
          {drive && <div className="mt-0.5 truncate text-xs text-[var(--color-muted)]">{drive}</div>}
        </div>
        <div className="shrink-0 text-end text-xs text-[var(--color-muted)]">
          <div>{kindLabel}</div>
          {entry.size > 0 && (
            <div className="tabular-nums">{formatBytes(entry.size)}</div>
          )}
          {isMounted && (
            <div
              className="mt-1 inline-block rounded-full border border-[var(--color-accent)] bg-[var(--color-accent-soft)] px-1.5 py-0.5 text-xs font-medium uppercase tracking-wide text-[var(--color-accent)]"
              title={tr("library_mounted_at_tooltip", { path: currentMount ?? "" }, "Mounted at {path}")}
            >
              {tr("library_badge_mounted", undefined, "mounted")}
            </div>
          )}
          {entry.kind === "game" && entry.titleId && isTitleRunning && (
            <div
              className="mt-1 inline-block rounded-full border border-[var(--color-good)] bg-[var(--color-good-soft)] px-1.5 py-0.5 text-xs font-medium uppercase tracking-wide text-[var(--color-good)]"
              title={tr(
                "library_badge_running_tooltip2",
                undefined,
                "This title is running on the PS5. Its game page has Close game, Suspend and Resume.",
              )}
            >
              {tr("library_badge_running", undefined, "running")}
            </div>
          )}
          {playSeconds !== undefined && playSeconds > 60 && (
            <div
              className="mt-1 text-xs tabular-nums text-[var(--color-muted)]"
              title={tr("play_card_title", undefined, "Play time")}
            >
              {formatPlayTime(playSeconds)}
            </div>
          )}
          {fromImagePath && fromImageBasename && (
            <div
              className="mt-1 inline-flex max-w-[11rem] items-center gap-1 rounded-full border border-[var(--color-border-strong)] bg-[var(--color-surface-2)] px-1.5 py-0.5 text-xs font-medium uppercase tracking-wide text-[var(--color-muted)]"
              title={tr(
                "library_badge_from_image_tooltip",
                { image: fromImagePath },
                `Lives inside ${fromImagePath}. Unmounting that image will hide this title until you remount it.`,
              )}
            >
              <FileArchive size={9} className="shrink-0" />
              {/* Cut short: a long image name made this column wider than a phone's row (the
                  column never shrinks), and the row ran off the edge. The tooltip has it whole. */}
              <span className="min-w-0 truncate">
                {tr(
                  "library_badge_from_image",
                  { image: fromImageBasename },
                  `from ${fromImageBasename}`,
                )}
              </span>
            </div>
          )}
          {alsoInstalled && (
            <div
              className="mt-1 ms-1 inline-flex items-center gap-1 rounded-full border border-[var(--color-warn)] px-1.5 py-0.5 text-xs font-medium text-[var(--color-warn)]"
              title={tr(
                "library_badge_also_installed_hint",
                undefined,
                "This PS5 also has this game installed from a package, so this folder is a second copy. Delete it, or copy it to your Collection first, to free the space.",
              )}
            >
              {tr("library_badge_also_installed", undefined, "Also installed")}
            </div>
          )}
        </div>
        <div className="ms-auto flex shrink-0 flex-wrap items-center gap-1">
          {entry.kind === "image" ? (
            isMounted ? (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<Unplug size={12} />}
                onClick={runUnmount}
                disabled={busy !== null}
                loading={busy === "unmount"}
                title={tr("library_unmount_path_tooltip", { path: currentMount ?? "" }, "Unmount {path}")}
              >
                {tr("library_unmount", undefined, "Unmount")}
              </Button>
            ) : (
              <>
                {/* Edit sits NEXT TO Mount rather than inside the ⋯ menu: the two
                  are different actions (Mount hands the image to ShadowMount+
                  so you can play it, read-only; Edit checks it out so you can
                  change what's inside), and users only discovered editing by
                  opening a menu they had no reason to open. Showing both is
                  what makes the distinction visible at all. */}
                {smpRunning && !isMounted && entry.imageFormat !== "ffpfsc" && (
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<FilePenLine size={12} />}
                    onClick={() => {
                      setMountIntent("edit");
                      setMountOpen(true);
                    }}
                    disabled={busy !== null || !entry.imageFormat}
                    loading={busy === "edit-checkout"}
                    title={tr(
                      "library_edit_files_tooltip",
                      undefined,
                      "Take this image out of ShadowMount+ and mount it read-write so you can add or replace files inside it",
                    )}
                  >
                    {tr("library_edit_files_short", undefined, "Edit files")}
                  </Button>
                )}
                {entry.imageFormat === "ffpfsc" && (
                  <Link
                    className="text-xs underline"
                    to={`/files?path=${encodeURIComponent(entry.path.slice(0, entry.path.lastIndexOf("/")) || "/")}`}
                    title={tr("fs_unpack_action", undefined, "Decompress to .exfat…")}
                  >
                    {tr("saves_open_in_files", undefined, "Open in Files")}
                  </Link>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  leftIcon={<Play size={12} />}
                  onClick={() => {
                    // When ShadowMount+ is running it OWNS the mount: it picks
                    // the mount point and registers the title. Opening the
                    // destination picker here offered a choice we then threw
                    // away — which is also why Mount and Edit appeared to open
                    // "the same window". No decision to make, so no dialog.
                    if (smpRunning) {
                      void runMount({});
                      return;
                    }
                    setMountIntent("mount");
                    setMountOpen(true);
                  }}
                  /* Pre-disable on entries with no recognized image
                   * format (imageFormat null/undefined) — the payload
                   * would respond with `fs_mount_unsupported_format`
                   * after the user clicks, which produces a back-end
                   * error string the user has to read in the row
                   * banner. Disabling the button up front avoids the
                   * detour. Real cause is usually a renamed file
                   * with a non-.exfat / non-.ffpkg / non-.ffpfs
                   * extension that still got into the library scan via
                   * the size / existence checks. */
                  disabled={busy !== null || !entry.imageFormat || (entry.imageFormat === "ffpfsc" && !smpRunning)}
                  loading={busy === "mount"}
                  title={
                    entry.imageFormat === "ffpfsc" && !smpRunning
                      ? tr("library_compressed_hint", undefined, "Compressed images need ShadowMount+ to play. To edit, open Files and decompress first.")
                      : !entry.imageFormat
                      ? tr(
                          "library_mount_unsupported_tooltip",
                          undefined,
                          "Unsupported image format — only .exfat, .ffpkg and .ffpfs can be mounted",
                        )
                      : smpRunning
                        ? tr(
                            "library_mount_tooltip_smp",
                            undefined,
                            "Hand this image to ShadowMount+, which mounts and registers it so you can play it (read-only)",
                          )
                        : tr(
                            "library_mount_tooltip",
                            undefined,
                            "Mount this image on your PS5",
                          )
                  }
                >
                  {tr("library_mount", undefined, "Mount")}
                </Button>
              </>
            )
          ) : (
            /* Game rows: one primary action (Play — runs the auto-
             * register-then-launch flow), one Details ghost button
             * for cover art, and an overflow (...) menu for the
             * less-common actions. Pre-2.2.37 the row had 7+
             * always-visible buttons that crowded smaller screens
             * and made the row hard to scan; collapsing them into
             * one verb + ... reads as one decision per row at a
             * glance. */
            <>
              <Button
                variant="primary"
                size="sm"
                leftIcon={<Play size={12} />}
                onClick={runLaunch}
                disabled={busy !== null || !entry.titleId}
                loading={busy === "launch" || busy === "register"}
                title={
                  entry.titleId
                    ? tr(
                        "library_launch_tooltip",
                        undefined,
                        "Launch this game (auto-registers if it isn't in app.db yet)",
                      )
                    : tr(
                        "library_launch_no_titleid_tooltip",
                        undefined,
                        "No title id detected — Launch needs sce_sys/param.json to read",
                      )
                }
              >
                {busy === "register"
                  ? tr("library_busy_register", undefined, "Registering…")
                  : tr("library_play", undefined, "Play")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                leftIcon={<Info size={12} />}
                onClick={() => setDetailsOpen(true)}
                disabled={busy !== null || !entry.titleId}
                title={
                  entry.titleId
                    ? tr(
                        "library_details_tooltip",
                        undefined,
                        "Game details — fetches cover art from PROSPEROPatches (PS5) or ORBISPatches (PS4)",
                      )
                    : tr(
                        "library_details_no_titleid_tooltip",
                        undefined,
                        "Need a title id from sce_sys/param.json to look up details",
                      )
                }
              >
                {tr("library_details", undefined, "Details")}
              </Button>
              {/* 2.2.55: Surface unmount on game rows whose backing
               * image is currently mounted. Pre-fix the unmount
               * affordance was only on the image row — once a game
               * is registered, the user opens that game row and
               * had no way back to unmount without switching to the
               * Volumes screen. fromImagePath is non-null exactly
               * when this game lives inside a mounted image; clicking
               * Unmount calls fs_unmount on the image's mount point. */}
              {fromImagePath && (
                <Button
                  variant="ghost"
                  size="sm"
                  leftIcon={<Unplug size={12} />}
                  onClick={runUnmount}
                  disabled={busy !== null}
                  loading={busy === "unmount"}
                  title={tr(
                    "library_unmount_game_tooltip",
                    undefined,
                    "Unmount the disk image this game lives in. Sony will refuse if the title is currently running on the PS5.",
                  )}
                >
                  {tr("library_unmount", undefined, "Unmount")}
                </Button>
              )}
            </>
          )}
          {(() => {
            // Overflow menu items, kind-specific. Order is the
            // expected frequency-of-use: register actions first
            // for game rows (most common when Launch reports a
            // DRM mismatch), then file ops (Download, Move),
            // then destructive actions (Delete) at the bottom
            // and styled red so they don't blend.
            const items: OverflowMenuItem[] = [];
            if (entry.kind === "game") {
              items.push({
                label: tr("library_register", undefined, "Register"),
                icon: <Boxes size={12} />,
                onSelect: () => runRegister(),
                disabled: busy !== null,
                loading: busy === "register",
                title: tr(
                  "library_register_tooltip",
                  undefined,
                  "Stage sce_sys + register with Sony's installer so the title appears in the PS5 XMB",
                ),
              });
              items.push({
                label: tr(
                  "library_register_drm",
                  undefined,
                  "Register (patch DRM)",
                ),
                icon: <Boxes size={12} />,
                onSelect: () => runRegister({ patchDrmType: true }),
                disabled: busy !== null,
                loading: busy === "register",
                title: tr(
                  "library_register_drm_tooltip",
                  undefined,
                  'Same as Register, but first patch the source\'s applicationDrmType to "standard" — modifies the source file. Use only when a normal Register fails with a DRM error.',
                ),
              });
              if (entry.titleId) {
                items.push({
                  label: tr("library_unregister", undefined, "Unregister"),
                  icon: <PackageOpen size={12} />,
                  onSelect: runUnregister,
                  disabled: busy !== null,
                  loading: busy === "unregister",
                  title: tr(
                    "library_unregister_tooltip",
                    undefined,
                    "Remove the XMB tile. Source files on disk are not touched.",
                  ),
                });
                items.push({
                    label: tr(
                      "library_heal_metadata",
                      undefined,
                      "Heal home-screen metadata",
                    ),
                    icon: <Sparkles size={12} />,
                    onSelect: runHealAppmeta,
                    disabled: busy !== null,
                    loading: busy === "heal",
                    title: tr(
                      "library_heal_metadata_tooltip",
                      undefined,
                      "Copies missing icon0.png / param.json / snd0.at9 from this game's sce_sys/ to /user/appmeta/<title_id>/. Idempotent — files already present are left alone. Use when the home-screen tile is blank or the menu music is missing.",
                    ),
                  });
                items.push({
                  label: tr(
                    "library_backup_to_folder",
                    undefined,
                    "Backup to folder…",
                  ),
                  icon: <Download size={12} />,
                  onSelect: runBackupGame,
                  disabled: busy !== null,
                  // Backup enqueues a download job (tracked in Activity) and
                  // doesn't hold `busy` — it never spun on "register".
                  loading: false,
                  title: tr(
                    "library_backup_to_folder_tooltip",
                    undefined,
                    "Download this game's source folder to a local directory. Useful for archiving registered games before unregistering, or for bulk-rebuilding library on another PS5.",
                  ),
                });
              }
              items.push({
                label: tr(
                  "library_permission_777",
                  undefined,
                  "Permission 777",
                ),
                icon: <Shield size={12} />,
                onSelect: () => setConfirm({ kind: "chmod", entry }),
                disabled: busy !== null,
                loading: busy === "chmod",
                title: tr(
                  "library_chmod_tooltip",
                  undefined,
                  "Open read/write/execute to every user on this PS5",
                ),
              });
            }
            // Convert reads a console copy in place and puts what it makes in its place.
            if (entry.imageFormat !== "ffpfs") {
              items.push({
                label: tr("collection.convert", undefined, "Convert…"),
                icon: <PackageOpen size={12} />,
                onSelect: () => openConsoleCopyInConvert(navigate, host, entry.path),
                title: tr(
                  "library_convert_hint_v3",
                  undefined,
                  "Open it in Workshop: an installable package or another game image, made from it on this computer.",
                ),
              });
            }
            if (
              entry.kind === "game" ||
              entry.imageFormat === "exfat" ||
              entry.imageFormat === "ffpkg"
            ) {
              items.push({
                label: tr("collection.shrink", undefined, "Make it smaller…"),
                icon: <Shrink size={12} />,
                onSelect: () =>
                  openConsoleCopyInConvert(navigate, host, entry.path, { compress: true }),
                title: tr(
                  "library_shrink_hint_v3",
                  undefined,
                  "Open it in Workshop set to a compressed game image (.ffpfsc), made on this computer. This copy stays on the PS5: to free room, upload the image and then delete this copy.",
                ),
              });
            }
            items.push({
              label: tr("installed_copy_to_collection", undefined, "Copy to Collection"),
              icon: <HardDriveDownload size={12} />,
              title: tr(
                "library_copy_to_collection_hint",
                undefined,
                "Download it into your Collection on this computer; it shows there once it is done.",
              ),
              onSelect: () =>
                void copyToCollection({
                  host,
                  path: entry.path,
                  kind: entry.kind === "image" ? "file" : "folder",
                  label: entry.name,
                  doneTitle: tr(
                    "collection.copied_title",
                    { title: entry.name },
                    "{title} is in your Collection",
                  ),
                  failedTitle: tr("collection.copy_failed", undefined, "Copy to Collection failed"),
                }).then((ok) => {
                  if (!ok)
                    pushNotification(
                      "warning",
                      tr(
                        "collection.no_local_root",
                        undefined,
                        "Add a folder on this computer to the Collection first.",
                      ),
                      { link: "/games?tab=all" },
                    );
                }),
            });
            items.push({
              label: tr("library_download", undefined, "Download"),
              icon: <Download size={12} />,
              onSelect: runDownload,
              disabled: busy !== null,
              loading: busy === "download",
              title: tr(
                "library_download_tooltip",
                undefined,
                "Save a copy of this entry to a folder on this computer",
              ),
            });
            items.push({
              label: tr("collection.copy_path", undefined, "Copy path"),
              icon: <Copy size={12} />,
              onSelect: () => void copyPath(entry.path),
            });
            items.push({
              label: tr("game_show_in_files", undefined, "Show in Files"),
              icon: <FolderOpen size={12} />,
              onSelect: () =>
                openInFileSystem(navigate, folderOf({ kind: entry.kind === "image" ? "image" : "folder", path: entry.path })),
            });
            items.push({
              label: tr("library_move", undefined, "Move"),
              icon: <FolderInput size={12} />,
              onSelect: () => setMoveOpen(true),
              disabled: busy !== null || volumes.length === 0 || rowIsRunning,
              title:
                rowIsRunning
                  ? tr("library_close_game_first", undefined, "This game is running. Close it first.")
                  : volumes.length === 0
                  ? tr(
                      "library_move_no_volumes_tooltip",
                      undefined,
                      "Move needs at least one writable PS5 drive — none are attached right now.",
                    )
                  : tr(
                      "library_move_tooltip",
                      undefined,
                      "Copy this to another PS5 location, then delete the original",
                    ),
            });
            items.push({
              label: tr("collection.delete_action", undefined, "Delete…"),
              icon: <Trash2 size={12} />,
              onSelect: () => setConfirm({ kind: "delete", entry, image: fromImagePath }),
              disabled: busy !== null || deleteIsRunning,
              loading: busy === "delete",
              destructive: true,
              separator: true,
              title: deleteIsRunning
                ? tr("library_close_game_first", undefined, "This game is running. Close it first.")
                : tr(
                    "library_delete_tooltip",
                    undefined,
                    "Delete this path from the PS5",
                  ),
            });
            return (
              <OverflowMenu
                items={items}
                ariaLabel={tr(
                  "library_more_actions",
                  undefined,
                  "More actions",
                )}
                buttonTitle={tr(
                  "library_more_actions",
                  undefined,
                  "More actions",
                )}
              />
            );
          })()}
        </div>
      </div>

      {busy && (
        <div className="flex flex-col gap-2 rounded-2xl border border-[var(--glass-edge)] bg-[var(--color-surface)] px-3 py-2 text-xs">
          <div className="flex items-center gap-2">
            <Spinner size={12} tone="accent" />
            <span className="font-medium">
              {tr(...rowBusyText(busy))}
            </span>
            <span className="text-[var(--color-muted)]">
              {entry.name} · {formatDuration(elapsedMs / 1000)}
              {downloadProgress &&
                downloadProgress.totalBytes > 0 &&
                ` · ${formatBytes(downloadProgress.bytesReceived)} / ${formatBytes(downloadProgress.totalBytes)} (${(
                  (downloadProgress.bytesReceived /
                    downloadProgress.totalBytes) *
                  100
                ).toFixed(0)}%)`}
              {downloadProgress &&
                downloadProgress.totalBytes === 0 &&
                ` · ${formatBytes(downloadProgress.bytesReceived)}`}
              {/* Speed over the last seconds and the time left (#981): the
                same figures as the Activity panel, not an average since the start. */}
              {busy === "download" && dl?.saving && ` · ${savingHereText(dl.saving)}`}
              {busy === "download" && downloadProgress && !dl?.saving && (
                <RateFigures
                  id={`lib-download:${entry.name}`}
                  done={downloadProgress.bytesReceived}
                  total={downloadProgress.totalBytes}
                  prefix=" · "
                />
              )}
              {/* Same shape for the move's in-flight fs_copy: the
                FS_OP_STATUS poller writes bytesCopied/totalBytes
                into moveProgress on a 500 ms cadence. */}
              {busy === "move-copying" &&
                moveProgress &&
                moveProgress.totalBytes > 0 &&
                ` · ${formatBytes(moveProgress.bytesCopied)} / ${formatBytes(moveProgress.totalBytes)} (${(
                  (moveProgress.bytesCopied / moveProgress.totalBytes) *
                  100
                ).toFixed(0)}%)`}
              {busy === "move-copying" && moveProgress && (
                <RateFigures
                  id={`lib-move:${entry.name}`}
                  done={moveProgress.bytesCopied}
                  total={moveProgress.totalBytes}
                  prefix=" · "
                />
              )}
            </span>
            {busy === "download" && (
              <button
                type="button"
                onClick={() => stopWatchedJob(dlKey, libraryWatchDeps)}
                className="ms-auto rounded-full border border-[var(--color-border-strong)] px-3 py-1 text-xs hover:bg-[var(--color-surface-3)]"
                title={tr(
                  "library_download_stop_tooltip",
                  undefined,
                  "Stop this download",
                )}
              >
                {tr("fs_download_stop", undefined, "Stop")}
              </button>
            )}
            {busy === "move-copying" && (
              <button
                type="button"
                onClick={() => {
                  stopLibraryMove(mvKey);
                }}
                className="ms-auto rounded-full border border-[var(--color-border-strong)] px-3 py-1 text-xs hover:bg-[var(--color-surface-3)]"
                title={tr(
                  "library_move_stop_tooltip",
                  undefined,
                  "Cancel the in-flight copy. Source is unchanged; partial destination is removed.",
                )}
              >
                {tr("fs_download_stop", undefined, "Stop")}
              </button>
            )}
          </div>
          {/* Thin determinate bar under the text — same pattern as the
              Upload / Install Package screens. Only renders once the
              total is known (totalBytes > 0); indeterminate phases keep
              the spinner-only treatment. */}
          {(() => {
            const pct =
              busy === "download" &&
              downloadProgress &&
              downloadProgress.totalBytes > 0
                ? (downloadProgress.bytesReceived /
                    downloadProgress.totalBytes) *
                  100
                : busy === "move-copying" &&
                    moveProgress &&
                    moveProgress.totalBytes > 0
                  ? (moveProgress.bytesCopied / moveProgress.totalBytes) * 100
                  : null;
            if (pct === null) return null;
            return (
              <div className="h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-3)]">
                <div
                  className="h-full bg-[var(--color-accent)] transition-[width] duration-300 ease-out"
                  style={{ width: `${Math.min(100, pct)}%` }}
                />
              </div>
            );
          })()}
        </div>
      )}

      {/* Hint for the case where the user's PS5 is running an older
          payload that doesn't speak FS_OP_STATUS. Names the specific
          threshold (2.2.7 introduced the frame, 2.2.16 fixed the ACK
          body buffer) so the user knows which fix they're missing.
          Only renders when classifyMovePollError has actually
          identified an old payload — a healthy 2.2.16+ payload that
          hits transient errors will see no banner. */}
      {busy === "move-copying" &&
        moveProgressUnsupportedThreshold === "2.2.16" && (
          <div className="rounded-2xl bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
            {tr(
              "library_move_progress_unsupported_2_2_16",
              undefined,
              'Live progress unavailable — running payload predates the 2.2.16 FS_OP_STATUS_ACK body fix. Click "Replace payload" on the Connection screen to enable per-byte progress + cancel.',
            )}
          </div>
        )}
      {busy === "move-copying" &&
        moveProgressUnsupportedThreshold === "2.2.7" && (
          <div className="rounded-2xl bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
            {tr(
              "library_move_progress_unsupported_2_2_7",
              undefined,
              'Live progress unavailable — running payload predates 2.2.7 FS_OP_STATUS. Click "Replace payload" on the Connection screen to enable per-byte progress + cancel.',
            )}
          </div>
        )}

      {mountNote && (
        <div className="flex items-start gap-2 rounded-2xl border border-[var(--glass-edge)] bg-[var(--color-accent-soft)] px-3 py-2 text-xs">
          <Play size={12} className="mt-0.5 text-[var(--color-accent)]" />
          <span className="flex-1">{mountNote}</span>
          <button
            type="button"
            onClick={() => setMountNote(null)}
            className="rounded px-1 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)]"
            aria-label={tr("dismiss", undefined, "Dismiss")}
          >
            ×
          </button>
        </div>
      )}

      {error && <ErrorCard title={error} />}
      {resumeDest && !busy && (
        <div className="mt-1">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => startDownload(resumeDest)}
            data-testid="library-download-resume"
          >
            {tr("library_download_resume", undefined, "Resume download")}
          </Button>
        </div>
      )}
      {retryMoveDest && !busy && (
        <div className="mt-1">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void runMove(retryMoveDest)}
            data-testid="library-move-retry"
          >
            {tr("library_move_retry", undefined, "Try the move again")}
          </Button>
        </div>
      )}

      {confirm && (
        <ConfirmRow
          confirm={confirm}
          tied={tiedToConsole}
          drive={namedDriveOf(confirm.image ?? confirm.entry.path, volumes)}
          busy={busy !== null}
          onCancel={() => setConfirm(null)}
          onRun={confirm.kind === "delete" ? runDelete : runChmod}
        />
      )}

      {moveOpen && (
        <MoveModal
          entry={entry}
          volumes={volumes}
          addr={consoleAddr(host)}
          onCancel={() => setMoveOpen(false)}
          onConfirm={runMove}
        />
      )}

      {confirmDialogNode}
      {makeWayDialog}
      {mountOpen && entry.kind === "image" && (
        <MountModal
          entry={entry}
          host={host}
          volumes={volumes}
          payloadVersion={payloadVersion}
          onCancel={() => setMountOpen(false)}
          intent={mountIntent}
          onConfirm={(opts) => {
            if (mountIntent === "edit") void runEditCheckout(opts);
            else void runMount(opts);
          }}
        />
      )}

      {detailsOpen && entry.kind === "game" && entry.titleId && (
        <GameDetailsModal
          entry={entry}
          meta={meta}
          onCancel={() => setDetailsOpen(false)}
        />
      )}
    </article>
  );
}

/**
 * Memoized row. The parent re-renders on every search keystroke and sort
 * change; without this, all ~100-200 rows (each an <img> thumb + overflow
 * menu + a dozen SVGs + several store subscriptions) re-rendered every time.
 * Props are stable across those events — `entry` objects survive filtering by
 * reference, `mountMap`/`volumes`/`onChanged` only change on a real refresh —
 * so the default shallow compare lets unchanged rows skip the re-render.
 */
const LibraryRow = memo(LibraryRowImpl);

/** Game details modal — local sce_sys/param.json fields plus best-
 *  effort PSN store metadata (cover art, description, genre,
 *  publisher, age rating). Pure client-side: PSN fetch via plain
 *  `fetch()` against the public valkyrie + chihiro endpoints, cached
 *  for 7 days in localStorage. Falls back to a "Search PSN store"
 *  link in the user's browser when the API gives nothing back. */
function GameDetailsModal({
  entry,
  meta,
  onCancel,
}: {
  entry: LibraryEntry;
  meta: GameMeta | null;
  onCancel: () => void;
}) {
  const tr = useTr();
  const [info, setInfo] = useState<TitleInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Kick off the PSN fetch on mount. AbortController so closing the
  // modal mid-fetch doesn't write into a torn-down component (React
  // would warn about state-update-after-unmount; the abort makes the
  // promise resolve in a no-op path before setInfo).
  useEffect(() => {
    if (!entry.titleId) return;
    const controller = new AbortController();
    setLoading(true);
    setFetchError(null);
    // Opened by hand: worth asking for again even if the internet was gone a moment ago.
    fetchTitleInfo(entry.titleId, controller.signal, { rank: () => 0, retry: true })
      .then((result) => {
        if (controller.signal.aborted) return;
        setInfo(result);
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setFetchError(humanizeCaught(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [entry.titleId]);

  const displayTitle = info?.title ?? meta?.title ?? entry.name;

  // Render into document.body so the full-screen overlay is positioned to the
  // VIEWPORT, not whichever transformed/overflow-clipped ancestor it happens to
  // sit inside (the route's .anim-screen container, scroll regions, etc.). On
  // small Android viewports the in-tree modal landed off-screen, so opening it
  // looked like nothing happened. Belt-and-suspenders with the .anim-screen
  // fill-mode fix in index.css.
  return createPortal(
    <Modal
      open
      onClose={onCancel}
      title={tr("library_details_modal_title", undefined, "Game details")}
      titleIcon={<Info size={14} />}
      size="xl"
      bodyClassName="p-6"
    >
        <div className="grid gap-4 md:grid-cols-[200px_1fr]">
          <div className="flex flex-col gap-2">
            {info?.coverImageUrl ? (
              <img
                src={info.coverImageUrl}
                alt={displayTitle}
                className="w-full rounded-[var(--radius-card)] border-[6px] border-[var(--color-pill)] shadow-[var(--shadow-1)]"
                /* PSN cover-art URLs sometimes 404 for region-mismatched
                 * titles. Hide the broken-image placeholder rather than
                 * leaving a raw cracked-icon. */
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
              />
            ) : (
              <div className="flex aspect-[3/4] w-full items-center justify-center rounded-md border border-dashed border-[var(--color-border)] text-xs text-[var(--color-muted)]">
                {loading
                  ? tr(
                      "library_details_modal_loading_cover",
                      undefined,
                      "Loading cover art…",
                    )
                  : tr(
                      "library_details_modal_no_cover",
                      undefined,
                      "No cover art available",
                    )}
              </div>
            )}
            {entry.titleId &&
              (() => {
                const url = patchesSiteUrl(entry.titleId);
                const siteName = patchesSiteName(entry.titleId);
                if (!url || !siteName) return null;
                return (
                  <button
                    type="button"
                    onClick={() => {
                      void openExternal(url);
                    }}
                    className="inline-flex items-center justify-center gap-1 rounded-full border border-[var(--color-border-strong)] px-3 py-1 text-xs hover:bg-[var(--color-surface-3)]"
                  >
                    <ExternalLink size={11} />
                    {tr(
                      "library_details_modal_open_patches_site",
                      { site: siteName },
                      `View on ${siteName}`,
                    )}
                  </button>
                );
              })()}
          </div>

          <div className="flex min-w-0 flex-col gap-3 text-sm">
            <div>
              <div className="break-words text-base font-semibold">
                {displayTitle}
              </div>
              <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-[var(--color-muted)]">
                {entry.titleId && (
                  <span className="font-mono">{entry.titleId}</span>
                )}
              </div>
            </div>

            {!loading && !info && !fetchError && (
              <p className="text-xs text-[var(--color-muted)]">
                {tr(
                  "library_details_modal_no_remote_meta",
                  undefined,
                  "No remote metadata for this title id. The local sce_sys/param.json info below is what we have on disk.",
                )}
              </p>
            )}
            {fetchError && (
              <p className="text-xs text-[var(--color-warn)]">
                {tr(
                  "library_details_modal_fetch_error",
                  { error: fetchError },
                  `Title metadata fetch failed: ${fetchError}`,
                )}
              </p>
            )}

            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-[var(--color-muted)]">
                {tr("library_details_modal_path", undefined, "Path")}
              </dt>
              <dd className="break-all font-mono">{entry.path}</dd>
              {meta?.title && (
                <>
                  <dt className="text-[var(--color-muted)]">
                    {tr(
                      "library_details_modal_local_title",
                      undefined,
                      "Local title",
                    )}
                  </dt>
                  <dd>{meta.title}</dd>
                </>
              )}
            </dl>
          </div>
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {tr("close", undefined, "Close")}
          </Button>
        </div>
    </Modal>,
    document.body,
  );
}

/** Move-target picker. Source path is read-only; user picks the
 *  destination volume + subpath, sees the resolved final path before
 *  committing. Pre-fills with the entry's current volume + parent dir
 *  so a "move within the same drive" stays one click away. */
function MoveModal({
  entry,
  volumes,
  addr,
  onCancel,
  onConfirm,
}: {
  entry: LibraryEntry;
  volumes: Volume[];
  addr: string;
  onCancel: () => void;
  onConfirm: (destination: string) => void;
}) {
  const tr = useTr();
  const volumePaths = useMemo(() => volumes.map((v) => v.path), [volumes]);
  const initialVolume = useMemo(
    () => detectSourceVolume(entry.path, volumePaths) ?? volumePaths[0] ?? "",
    [entry.path, volumePaths],
  );
  const [volume, setVolume] = useState<string>(initialVolume);
  const [subpath, setSubpath] = useState<string>(() =>
    defaultMoveSubpath(entry.path, initialVolume),
  );
  const [customName, setCustomName] = useState<string>(() =>
    sourceBasename(entry.path),
  );
  const resolved = resolveMoveDestination(
    volume,
    subpath,
    entry.path,
    customName,
  );
  const noop = isMoveNoop(entry.path, resolved);
  const nameInvalid = isInvalidName(customName);

  // Pre-flight: probe whether the resolved destination already exists
  // and warn the user inline. Catches both name clashes against an
  // unrelated folder and stale partials left behind by a previously
  // cancelled / failed move whose rm_rf cleanup didn't fully drain
  // (exfat USB quirks). Debounced 300ms so each keystroke in the
  // rename field doesn't spam FS_LIST_DIR; cancellation flag prevents
  // a stale resolution from clobbering a fresher one.
  const [destExists, setDestExists] = useState<"unknown" | "yes" | "no">(
    "unknown",
  );
  useEffect(() => {
    if (noop || nameInvalid || !resolved) {
      setDestExists("unknown");
      return;
    }
    let cancelled = false;
    setDestExists("unknown");
    const timer = setTimeout(() => {
      fsPathPresent(addr, resolved)
        .then((exists) => {
          if (!cancelled) setDestExists(exists ? "yes" : "no");
        })
        .catch(() => {
          if (!cancelled) setDestExists("unknown");
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [addr, resolved, noop, nameInvalid]);
  return createPortal(
    <Modal
      open
      onClose={onCancel}
      title={tr(
        "library_move_modal_title",
        { name: entry.name },
        'Move "{name}"',
      )}
      titleIcon={<FolderInput size={14} />}
      size="lg"
      bodyClassName="p-6"
    >
        <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-[var(--color-muted)]">
            {tr("library_move_modal_source", undefined, "From")}
          </dt>
          <dd className="font-mono text-[var(--color-text)]">{entry.path}</dd>
        </dl>

        <label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
          {tr("library_move_modal_destination", undefined, "To")}
        </label>
        <div className="mb-3 flex items-center gap-2 text-sm">
          <select
            value={volume}
            onChange={(e) => setVolume(e.target.value)}
            className="rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-4 py-2 text-sm"
          >
            {volumes.map((v) => (
              <option key={v.path} value={v.path}>
                {driveLabel(v)}
              </option>
            ))}
          </select>
          <span className="text-[var(--color-muted)]">/</span>
          <input
            value={subpath}
            onChange={(e) => setSubpath(e.target.value)}
            placeholder={tr(
              "library_move_modal_subpath_placeholder",
              undefined,
              "subpath (e.g. games)",
            )}
            className="flex-1 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-4 py-2 text-sm"
          />
        </div>

        {/* Optional rename — defaults to the source basename so a
            plain "move to a different folder" is still one click.
            Editing this is a destination-side rename: useful for
            de-duplicating titles already present in the destination,
            or for normalising long auto-generated dump folder names
            into something readable. Embedded slashes are rejected
            below to keep this a single-segment rename — if a user
            really wants to inject a deeper subpath, they can put it
            in the subpath field above. */}
        <Input
          label={tr(
            "library_move_modal_name",
            undefined,
            "Name (optional rename)",
          )}
          block={false}
          value={customName}
          onChange={(e) => setCustomName(e.target.value)}
          placeholder={sourceBasename(entry.path)}
          className={
            nameInvalid
              ? "border-[var(--color-bad)]"
              : "border-[var(--color-border)]"
          }
          hint={tr(
            "library_move_modal_name_hint",
            { default: sourceBasename(entry.path) },
            'Leave blank or matching "{default}" to keep the original name. No slashes.',
          )}
        />

        <div className="mb-4 rounded-2xl border border-[var(--glass-edge)] bg-[var(--color-surface)] px-3 py-2 text-xs">
          <div className="text-xs uppercase tracking-wide text-[var(--color-muted)]">
            {tr("library_move_modal_resolved", undefined, "Will move to")}
          </div>
          <div className="mt-0.5 break-all font-mono">{resolved}</div>
        </div>

        {nameInvalid && (
          <div className="mb-3">
            <ErrorCard
              title={tr(
                "library_move_modal_name_invalid",
                undefined,
                'Name can\'t contain / or \\ and can\'t be "." or "..". Use the subpath field above to nest into a folder.',
              )}
            />
          </div>
        )}

        {noop && !nameInvalid && (
          <div className="mb-3 rounded-2xl bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
            {tr(
              "library_move_modal_noop",
              undefined,
              "Source and destination are the same — pick a different folder or change the name.",
            )}
          </div>
        )}

        {destExists === "yes" && !noop && !nameInvalid && (
          <div className="mb-3">
            <ErrorCard
              title={tr(
                "library_move_modal_dest_exists",
                { path: resolved },
                "Destination already exists: {path}. Rename above or pick a different folder. The PS5 won't overwrite an existing folder — if it's a leftover from a cancelled move, delete it from the File System screen first.",
              )}
            />
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => onConfirm(resolved)}
            disabled={
              noop || nameInvalid || volume === "" || destExists === "yes"
            }
          >
            {tr("library_move_modal_run", undefined, "Move")}
          </Button>
        </div>

        <p className="mt-3 text-xs text-[var(--color-muted)]">
          {tr(
            "library_move_modal_explainer",
            undefined,
            "Copies to the new location first, then removes the original once the copy succeeds. If anything goes wrong mid-copy, the original stays put.",
          )}
        </p>
    </Modal>,
    document.body,
  );
}

/** Mount-target picker for `.ffpkg` / `.exfat` images. Volume defaults
 *  to the image's host volume (kernel-friendly — cross-volume nmount
 *  hits EPERM on some firmwares; see 2.2.42 humanizer note) but can be
 *  overridden — users legitimately want to mount a USB-stored image
 *  under `/data/homebrew/` for launcher discovery, or vice versa.
 *  Cross-volume picks surface a soft warning so the EPERM trade-off
 *  is visible without blocking the workflow.
 *
 *  Pre-2.2.25 payloads ignore `mount_point` and only honor
 *  `mount_name`. Detected via `payloadSupportsMountPoint`; when
 *  false the volume + subpath rows are hidden and the modal collapses
 *  to a name-only form (the legacy 2.2.24 behavior). */
function MountModal({
  entry,
  host,
  volumes,
  payloadVersion,
  intent = "mount",
  onCancel,
  onConfirm,
}: {
  entry: LibraryEntry;
  host: string;
  /** "mount" is the ordinary mount. "edit" reuses this destination picker to
   *  choose where a ShadowMount+ checkout gets mounted read-write, so the
   *  labels have to say what the confirm button will actually do. */
  intent?: "mount" | "edit";
  /** Live writable-volumes list from `fetchVolumes`. Drives the volume
   *  dropdown options — we trust the live probe over a hardcoded
   *  fallback so a ghost USB slot doesn't appear in the picker. */
  volumes: Volume[];
  /** Reported by STATUS_ACK. Drives the
   *  `payloadSupportsMountPoint` check that gates the volume + subpath
   *  picker. */
  payloadVersion: string | null;
  onCancel: () => void;
  /** Caller decides which payload knob to set. We pass `mountPoint`
   *  when the user is using the picker (2.2.25+) and `mountName`
   *  alone when falling back. `persistDest` carries the modal's own
   *  (volume, subpath) state to runMount so it can remember the
   *  preset directly without reverse-deriving from the resolved
   *  path. */
  onConfirm: (opts: {
    mountName?: string;
    mountPoint?: string;
    readOnly?: boolean;
    persistDest?: { volume: string; subpath: string };
  }) => void;
}) {
  const tr = useTr();

  const supportsMountPoint = payloadSupportsMountPoint(payloadVersion);

  // Volume picker options. Two sources merged:
  //   1. Live writable, non-placeholder mounts from the FS_LIST_VOLUMES
  //      probe. Hot-plug aware: a USB or M.2 slot only appears when
  //      the kernel has the drive attached.
  //   2. A small set of always-allowed bases the payload's
  //      `is_path_allowed` accepts even when the live probe hasn't
  //      returned yet:
  //        - `/data` — internal SSD; the live probe normally surfaces
  //          this, but during cold-start the modal would otherwise
  //          show an empty dropdown and block the user.
  //        - `/mnt/ps5upload` — payload's tool-private mount namespace.
  //          The kernel doesn't expose this as a "volume" until at
  //          least one mount exists there, so without the static
  //          inclusion the legacy mount path becomes inaccessible
  //          via the picker.
  //   `/user` (a nullfs view of `/data`) is intentionally omitted —
  //   mounting on /user/foo and /data/foo land on the same bytes,
  //   and exposing both in the picker confuses more than it helps.
  //   Per-volume listings sorted alphabetically; ghost USB slots
  //   ("/mnt/usb1" with no hardware) stay out because they only
  //   appear when the live probe reports them.
  const dropdownPaths = useMemo(() => {
    const live = volumes
      .filter((v) => v.writable && !v.is_placeholder)
      .map((v) => v.path);
    const merged = new Set([...live, "/data", "/mnt/ps5upload"]);
    return [...merged].sort();
  }, [volumes]);
  const freeBytesByPath = useMemo(() => {
    const m = new Map<string, number>();
    for (const v of volumes) m.set(v.path, v.free_bytes);
    return m;
  }, [volumes]);

  // Image's host volume — the kernel-friendly default. Cross-volume
  // picks surface a soft warning but aren't blocked.
  const imageVolume =
    entry.kind === "image" && entry.volume ? entry.volume : null;

  // Auto-derive a leaf name from the image basename. Strip the
  // extension so a `dead-space.exfat` image lands at
  // `…/dead-space/`, not `…/dead-space.exfat/`. The user can override.
  const derivedName = useMemo(() => {
    const base = entry.name.replace(/\\/g, "/").split("/").pop() ?? entry.name;
    return base.replace(/\.(exfat|ffpkg|ffpfs)$/i, "");
  }, [entry.name]);

  // Initial volume + subpath. Saved dest (per-host) wins ONLY when its
  // volume matches the image's host volume — otherwise the saved value
  // could surprise the user with a cross-volume default that hits EPERM
  // (see 2.2.46 fix). For mismatches: default to image's volume +
  // saved subpath (preserves the user's chosen folder convention).
  const initialDest = useMemo(() => {
    const saved = loadMountDest(host);
    // An edit checkout mounted under `homebrew/` would sit inside a
    // ShadowMount+ scan root, which the engine refuses outright — SMP would
    // try to adopt the edit session as a second copy of the game. The saved
    // dest is almost always `homebrew` (it's the recommended preset for
    // ordinary mounts), so for the edit intent we ignore it and default
    // somewhere SMP does not look.
    if (intent === "edit") {
      // Deliberately NOT the image's own volume. `/mnt/usb*` and `/mnt/ext*`
      // are the kernel's hotplug namespace and mounting into them is refused
      // on most firmware — so defaulting a USB-hosted image's mount point
      // onto its own drive would fail every time. ShadowMount+ has the same
      // constraint and resolves it the same way: it mounts images from USB
      // and external drives at /mnt/shadowmnt, on internal storage. Only the
      // STAGING folder has to share the image's volume (that move is a
      // rename); the mount point is free to live anywhere.
      return { volume: "/data", subpath: EDIT_MOUNT_SUBPATH };
    }
    if (saved && (!imageVolume || saved.volume === imageVolume)) {
      return saved;
    }
    return {
      volume: imageVolume ?? dropdownPaths[0] ?? "/data",
      subpath: saved?.subpath ?? MOUNT_DEFAULT_SUBPATH,
    };
    // dropdownPaths is computed once on first render and we don't
    // need to recompute when it changes — the user's saved dest +
    // image-volume is the source of truth.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, imageVolume, intent]);
  const [volume, setVolume] = useState<string>(initialDest.volume);
  const [subpath, setSubpath] = useState<string>(initialDest.subpath);
  const [name, setName] = useState<string>(derivedName);
  // Read-only mount toggle. Default false (RW) — matches the behavior
  // of every prior payload version. PFS images are typically save
  // data and benefit from RO; .ffpkg / .exfat depend on the user's
  // intent. Other PS5 mount tools support per-image overrides; we keep
  // it as a single checkbox per mount click for now. Pre-2.2.26 payloads silently
  // ignore the field and always mount RW; we don't surface a banner
  // for that since the user always sees the result in the resolved
  // mount and can re-mount with the right toggle.
  const [readOnly, setReadOnly] = useState<boolean>(false);
  const supportsReadOnly = useMemo(() => {
    // Reuse semver compare via the existing payloadSupportsMountPoint
    // pattern — if the payload supports 2.2.25's mount_point it
    // probably hasn't been upgraded to 2.2.26 yet either, but we
    // surface the toggle anyway and let the payload silently ignore
    // it on older builds. Effect: a checkbox the user can tick that
    // becomes effective the moment they upgrade. No false-promise.
    return payloadVersion ? true : false;
  }, [payloadVersion]);

  // Resolved final mount path. The picker is hidden on pre-2.2.25
  // payloads, so falling back to a "/mnt/ps5upload/<name>" preview
  // matches what the payload would actually do.
  const resolvedPath = supportsMountPoint
    ? resolveMountPath(volume, subpath, name)
    : `/mnt/ps5upload/${name}`;

  // Validation. Reject names with slashes / "." / ".." since the
  // payload would refuse them, and surface that inline rather than
  // letting the user click Mount and read a back-end error.
  const nameInvalid =
    name.trim() === "" ||
    name.includes("/") ||
    name.includes("\\") ||
    name === "." ||
    name === "..";

  // Soft warning: mounting outside /mnt/ps5upload/ is allowed but
  // some third-party PS5 game scanners only look at /mnt/ps5upload/.
  // Show the note when the user picks a non-default location so they
  // know what they're trading off.
  const isLegacyRoot =
    !supportsMountPoint || resolvedPath.startsWith("/mnt/ps5upload/");

  // Cross-volume warning: image lives on volume A, user picked volume B.
  // Some firmwares EPERM the nmount; we don't block (other firmwares
  // accept it fine, and there are legitimate workflows like "image on
  // USB, mount under /data/homebrew/ for launcher discovery"). Just
  // surface the trade-off so an EPERM failure later makes sense.
  //
  // Exemption: `/mnt/ps5upload/*` is the payload's tool-private mount
  // namespace, not a separate physical drive — it's the historical
  // default mount root and works regardless of which volume the image
  // lives on. Warning there would be noise.
  const crossVolume =
    supportsMountPoint &&
    imageVolume !== null &&
    volume !== imageVolume &&
    volume !== "/mnt/ps5upload";

  // The same units as every other size in the app.
  const formatFree = (bytes: number) => tr("library_mount_free_space", { size: formatBytes(bytes) }, "{size} free");

  return createPortal(
    <Modal
      open
      onClose={onCancel}
      title={
        intent === "edit"
          ? tr(
              "library_edit_modal_title",
              { name: entry.name },
              `Edit "${entry.name}"`,
            )
          : tr(
              "library_mount_modal_title",
              { name: entry.name },
              `Mount "${entry.name}"`,
            )
      }
      titleIcon={intent === "edit" ? <FilePenLine size={14} /> : <Play size={14} />}
      size="lg"
      bodyClassName="p-6"
    >
        {intent === "edit" && (
          <p className="mb-3 text-xs text-[var(--color-muted)]">
            {tr(
              "library_edit_modal_intro",
              undefined,
              "Choose where to mount it while you work. It's taken out of ShadowMount+ for the duration and put back when you finish — so the game is hidden from the PS5 home screen until then.",
            )}
          </p>
        )}

        <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-[var(--color-muted)]">
            {tr("library_mount_modal_source", undefined, "From")}
          </dt>
          <dd className="font-mono break-all text-[var(--color-text)]">
            {entry.path}
          </dd>
        </dl>

        {!supportsMountPoint && (
          <div className="mb-3 rounded-2xl bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
            {tr(
              "library_mount_modal_old_payload",
              undefined,
              'Volume picker requires payload 2.2.25+. The running payload only supports naming the mount under /mnt/ps5upload/. Click "Replace payload" on the Connection screen to enable picking a different volume.',
            )}
          </div>
        )}

        {supportsMountPoint && (
          <>
            <label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
              {tr("library_mount_modal_destination", undefined, "Mount under")}
            </label>
            <div className="mb-3 flex items-center gap-2 text-sm">
              <select
                value={volume}
                onChange={(e) => setVolume(e.target.value)}
                className="rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-4 py-2 text-sm"
              >
                {(dropdownPaths.includes(volume)
                  ? dropdownPaths
                  : [volume, ...dropdownPaths]
                ).map((p) => {
                  const free = freeBytesByPath.get(p);
                  return (
                    <option key={p} value={p}>
                      {free !== undefined ? `${p} (${formatFree(free)})` : p}
                    </option>
                  );
                })}
              </select>
              <span className="text-[var(--color-muted)]">/</span>
              <input
                value={subpath}
                onChange={(e) => setSubpath(e.target.value)}
                placeholder={tr(
                  "library_mount_modal_subpath_placeholder",
                  undefined,
                  "subpath (e.g. homebrew)",
                )}
                className="flex-1 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-4 py-2 text-sm"
              />
            </div>

            <div className="mb-3 flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[var(--color-muted)]">
                {tr("library_mount_modal_presets", undefined, "Presets:")}
              </span>
              {MOUNT_PRESETS.map((p) => {
                const active = subpath === p.subpath;
                return (
                  <button
                    key={p.subpath}
                    type="button"
                    onClick={() => setSubpath(p.subpath)}
                    title={p.hint}
                    className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                      active
                        ? "border-[var(--color-accent)] bg-[var(--color-accent-solid)] text-[var(--color-accent-contrast)]"
                        : "border-[var(--color-border)] hover:bg-[var(--color-surface-3)]"
                    }`}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
          </>
        )}

        <Input
          label={tr("library_mount_modal_name", undefined, "Name")}
          block={false}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={derivedName}
          className={
            nameInvalid
              ? "border-[var(--color-bad)]"
              : "border-[var(--color-border)]"
          }
          hint={tr(
            "library_mount_modal_name_hint",
            { default: derivedName },
            `Folder name under the chosen path. Defaults to "${derivedName}". No slashes.`,
          )}
        />

        <div className="mb-4 rounded-2xl border border-[var(--glass-edge)] bg-[var(--color-surface)] px-3 py-2 text-xs">
          <div className="text-xs uppercase tracking-wide text-[var(--color-muted)]">
            {tr("library_mount_modal_resolved", undefined, "Will mount at")}
          </div>
          <div className="mt-0.5 break-all font-mono">{resolvedPath}</div>
        </div>

        {/* Pre-flight warning for the Sony-reserved /mnt/usb* and
         * /mnt/ext* namespaces. The PS5 kernel binds these to its USB
         * hotplug daemon's authid, and nmount from a debugger-authid
         * payload typically returns EPERM ("Operation not permitted")
         * — well-documented behaviour on retail FW. Surface the
         * trade-off BEFORE the user clicks Mount, so a likely-to-fail
         * pick gets a chance to switch path without a round-trip to
         * the engine. Doesn't disable the button; some firmware /
         * setup combinations DO accept it. */}
        {supportsMountPoint && /^\/mnt\/(usb|ext)\d/.test(volume) && (
          <div className="mb-4 rounded-2xl bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
            <div className="mb-1 font-semibold">
              {tr(
                "library_mount_modal_usb_warn_title",
                undefined,
                "Sony-reserved volume — mount may be refused (EPERM)",
              )}
            </div>
            <div className="opacity-90">
              {tr(
                "library_mount_modal_usb_warn_body",
                undefined,
                "/mnt/usb* and /mnt/ext* belong to the PS5 kernel's USB hotplug namespace; mounting an image there is blocked by kernel policy on most firmware. If this fails with \"Operation not permitted\", switch to /mnt/ps5upload (the payload's private mount root) or /data — both work without kernel patches.",
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setVolume("/mnt/ps5upload");
                setSubpath("");
              }}
              className="mt-1.5 rounded-full border border-[var(--color-warn)] bg-[var(--color-surface)] px-2.5 py-0.5 text-xs hover:bg-[var(--color-surface-3)]"
            >
              {tr(
                "library_mount_modal_usb_warn_switch",
                undefined,
                "Switch to /mnt/ps5upload/",
              )}
            </button>
          </div>
        )}

        {/* Hidden for an edit checkout: that path is read-write by
            definition, so offering "Mount read-only" here would contradict
            the button the user just pressed. */}
        {supportsReadOnly && intent !== "edit" && (
          <Toggle
            className="mb-3 items-start"
            checked={readOnly}
            onChange={setReadOnly}
            label={
              <span className="font-medium">
                {tr(
                  "library_mount_modal_read_only",
                  undefined,
                  "Mount read-only",
                )}
              </span>
            }
            hint={tr(
              "library_mount_modal_read_only_hint",
              undefined,
              "Prevents writes through the mount. Useful for shared dumps and save-data PFS images. Requires payload 2.2.26+.",
            )}
          />
        )}

        {/* Read-write is the whole point for anyone patching a game, but it
            edits the image file in place with no undo. State both halves at
            the moment of the choice rather than after something breaks. */}
        {supportsReadOnly && !readOnly && intent !== "edit" && (
          <div className="mb-3 rounded-2xl bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
            <div className="mb-1 font-semibold">
              {tr(
                "library_mount_modal_rw_title",
                undefined,
                "Read-write — you can edit this image",
              )}
            </div>
            <div className="opacity-90">
              {tr(
                "library_mount_modal_rw_body",
                undefined,
                "Mounted this way you can replace files, add DLC, or apply a backport patch — use the File Browser to edit the mount. Changes are written straight into the image file: a bad edit can leave the game unbootable and there is no undo, so copy the image first if it matters. The PS5 may also write save data into a mounted image on its own.",
              )}
            </div>
          </div>
        )}

        {nameInvalid && (
          <div className="mb-3">
            <ErrorCard
              title={tr(
                "library_mount_modal_name_invalid",
                undefined,
                'Name can\'t be empty, contain / or \\, or be "." / "..".',
              )}
            />
          </div>
        )}

        {!isLegacyRoot && !nameInvalid && (
          <div className="mb-3 rounded-2xl bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
            {tr(
              "library_mount_modal_outside_default",
              undefined,
              "Heads-up: third-party PS5 game scanners typically scan /mnt/ps5upload/ for installed games. Mounting outside that root works for the payload, but those scanners may not see this title.",
            )}
          </div>
        )}

        {crossVolume && !nameInvalid && imageVolume && (
          <div className="mb-3 rounded-2xl bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-warn)]">
            {tr(
              "library_mount_modal_cross_volume",
              { imageVolume, volume },
              `Heads-up: image lives on ${imageVolume} but you picked ${volume}. Some PS5 firmwares refuse cross-volume nmount with EPERM (the kernel won't mount a file from one drive into a path on another). If the mount fails, retry with ${imageVolume} as the volume.`,
            )}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={nameInvalid}
            onClick={() => {
              if (supportsMountPoint) {
                onConfirm({
                  mountPoint: resolvedPath,
                  readOnly: readOnly || undefined,
                  persistDest: { volume, subpath },
                });
              } else {
                // Pre-2.2.25 payload — only mount_name is supported,
                // and the payload anchors it under /mnt/ps5upload/.
                // No `persistDest`: we don't have a real volume
                // choice to remember in this branch.
                onConfirm({ mountName: name, readOnly: readOnly || undefined });
              }
            }}
          >
            {intent === "edit"
              ? tr("library_edit_modal_run", undefined, "Check out for editing")
              : tr("library_mount_modal_run", undefined, "Mount")}
          </Button>
        </div>
    </Modal>,
    document.body,
  );
}

/** Library rows draw covers at 56 px (h-14). */
const ROW_ICON_SIZE = iconSizeFor(56);

function LibraryThumb({
  entry,
  meta,
  host,
  registeredTitleId,
  fallbackIcon: FallbackIcon,
}: {
  entry: LibraryEntry;
  meta: GameMeta | null;
  host: string;
  /** Title id the console has registered from this row's source path, when
   *  there is one. Disk-image rows have no `sce_sys/` to read, so this is
   *  their only route to cover art — /user/appmeta/<id>/icon0.png. */
  registeredTitleId: string | null;
  fallbackIcon: LucideIcon;
}) {
  // Folder rows read their own sce_sys/icon0.png; image rows go through
  // appmeta. `meta.has_icon` gates the folder source because we probed it —
  // there is no equivalent probe for appmeta, so we just try the fetch and let
  // the retry/fallback chain sort it out.
  const wanted = !host?.trim()
    ? null
    : meta?.has_icon
      ? gameIconUrl(consoleAddr(host), entry.path, ROW_ICON_SIZE)
      : registeredTitleId
        ? appIconUrl(consoleAddr(host), registeredTitleId, ROW_ICON_SIZE)
        : null;
  // A 404 here is not always permanent — the console serves one client at a
  // time and the engine reports every read miss as 404. Retry a couple of
  // times before falling back to the glyph.
  const { src, onError } = useImageRetry(wanted, {
    // Already-held bytes short-circuit the whole chain.
    cached: meta?.has_icon
      ? cachedGameIcon(consoleAddr(host), entry.path, ROW_ICON_SIZE)
      : registeredTitleId
        ? cachedAppIcon(consoleAddr(host), registeredTitleId, ROW_ICON_SIZE)
        : undefined,
    // Same bytes over the IPC when the webview refuses the direct URL.
    fallbackLoader: () =>
      meta?.has_icon
        ? gameIconDataUrl(consoleAddr(host), entry.path, ROW_ICON_SIZE)
        : registeredTitleId
          ? appIconDataUrl(consoleAddr(host), registeredTitleId, ROW_ICON_SIZE)
          : Promise.resolve(null),
  });
  return (
    // The cover frame in miniature: a pill-coloured rim around the art.
    <div className="relative flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-2xl border border-[var(--glass-edge)] bg-[var(--color-pill)] p-1 shadow-[var(--shadow-1)]">
      <div className="flex h-full w-full items-center justify-center overflow-hidden rounded-xl bg-[var(--color-surface-3)]">
      {src ? (
        <img
          src={src}
          crossOrigin={engineImageCors(src)}
          alt=""
          // lazy: a big library's thumbnails are icon0.png fetched over
          // HTTP from the single-client PS5 — loading them only as rows
          // scroll into view avoids a request storm against that one port
          // on screen entry. This is why these rows deliberately do NOT
          // carry a `content-visibility` class; see index.css.
          // `contain` so non-square cover art is shown whole rather than
          // centre-cropped (matches the InstalledApps grid). Square icons
          // still fill the square thumb edge-to-edge.
          className="h-full w-full object-contain"
          onError={onError}
        />
      ) : (
        <FallbackIcon size={20} className="text-[var(--color-muted)]" />
      )}
      </div>
    </div>
  );
}

/** Whether a confirmed delete / chmod may start: nothing else runs on the row, and it is not
 *  already under way (`running` covers a second press before `busy` has rendered). */
export function confirmRunAllowed(busy: string | null, running: boolean): boolean {
  return busy === null && !running;
}

/** An operation other than the confirm row's own began: the row closes. */
export function confirmClosesFor(busy: string | null): boolean {
  return busy !== null && busy !== "delete" && busy !== "chmod";
}

export function ConfirmRow({
  confirm,
  tied,
  drive = null,
  busy,
  onCancel,
  onRun,
}: {
  confirm: PendingConfirm;
  /** The row is registered or mounted on the console: a delete takes it off first. */
  tied: boolean;
  /** "Backup HDD (/mnt/usb0)" when the drive holding the row has a name (#1161): which of two
   *  look-alike drives the delete is on. */
  drive?: string | null;
  /** Something runs on this row: the action waits (no second delete, none during a Move). */
  busy: boolean;
  onCancel: () => void;
  onRun: () => void;
}) {
  const tr = useTr();
  const { kind, entry, image } = confirm;
  const message =
    kind === "delete"
      ? (drive ? `${tr("fs_delete_on_drive", { drive }, "On {drive}.")} ` : "") +
        (image
          ? tr(
              "library_confirm_delete_image",
              { name: entry.name, image },
              `"${entry.name}" is inside the disk image ${image}. Delete the whole image, with everything in it? This can't be undone.`,
            )
          : tr(
              "library_confirm_delete",
              { name: entry.name },
              `Delete "${entry.name}"? This removes the path recursively from your PS5 and can't be undone.`,
            )) +
        (tied
          ? ` ${tr("library_confirm_delete_tied", undefined, "It is registered or mounted on the PS5: it is taken off first, so its home-screen tile goes too.")}`
          : "")
      : tr(
          "library_confirm_chmod",
          { name: entry.name },
          `Apply Permission 777 recursively to "${entry.name}"? Anyone on your PS5 will be able to read/write/execute its contents.`,
        );
  const runLabel =
    kind === "delete"
      ? tr("library_confirm_delete_yes", undefined, "Yes, delete")
      : tr("library_confirm_chmod_yes", undefined, "Yes, set Permission 777");
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--glass-edge)] bg-[var(--color-surface)] px-3 py-2 text-xs">
      <span className="flex-1 basis-[12rem]">{message}</span>
      <div className="flex shrink-0 items-center gap-1">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {tr("cancel", undefined, "Cancel")}
        </Button>
        <Button
          variant={kind === "delete" ? "danger" : "primary"}
          size="sm"
          onClick={onRun}
          disabled={busy}
        >
          {runLabel}
        </Button>
      </div>
    </div>
  );
}

/** The Payloads library filtered to the kstuff builds. */
const KSTUFF_LIBRARY_LINK = "/payloads?tab=catalog&q=kstuff";

/**
 * One-line tip surfaced next to disk images (.ffpkg/.exfat): mount speed
 * depends on the kstuff build, so point users at the Payloads library,
 * filtered to kstuff, where every build is listed with its own notes. It
 * names no build and ranks none. Dismissible; the choice persists in
 * localStorage so it doesn't keep nagging.
 */
export function FpkgKstuffTip() {
  const tr = useTr();
  const [dismissed, setDismissed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return safeGetItem("ps5upload.fpkg-kstuff-tip.dismissed") === "1";
    } catch {
      return false;
    }
  });
  if (dismissed) return null;
  const dismiss = () => {
    try {
      safeSetItem("ps5upload.fpkg-kstuff-tip.dismissed", "1");
    } catch {
      // best-effort persistence
    }
    setDismissed(true);
  };
  return (
    <div className="mb-3 flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] px-4 py-2.5 text-xs">
      <Sparkles
        size={13}
        className="mt-0.5 shrink-0 text-[var(--color-accent)]"
      />
      <div className="min-w-0 flex-1 text-[var(--color-muted)]">
        {tr(
          "library_fpkg_kstuff_tip",
          undefined,
          "Tip: mounting speed for .ffpkg / .exfat images depends on the kstuff build. The Payloads library lists the kstuff builds with each one's notes; pick the one that fits your firmware and setup.",
        )}{" "}
        <Link
          to={KSTUFF_LIBRARY_LINK}
          className="underline decoration-dotted hover:text-[var(--color-text)]"
        >
          {tr("library_fpkg_kstuff_tip_open", undefined, "See the kstuff builds")}
        </Link>
      </div>
      <button
        type="button"
        onClick={dismiss}
        className="shrink-0 rounded p-1 text-[var(--color-muted)] hover:bg-[var(--color-surface)] hover:text-[var(--color-text)]"
        title={tr(
          "library_fpkg_kstuff_tip_dismiss",
          undefined,
          "Don't show again",
        )}
      >
        ✕
      </button>
    </div>
  );
}
