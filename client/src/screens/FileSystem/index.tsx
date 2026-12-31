import { isSystemPath } from "../../lib/consolePath";
import { gameFormatLabel, gameFormatTag } from "../../lib/gameFormatTag";
import { useOnChange } from "../../lib/useOnChange";
import { isFirstOfParts } from "../../lib/pkgParts";
import { splitPkgBytes } from "../../lib/splitPkgSize";
import { FileProperties } from "./FileProperties";
import { consoleAddr, hostOf } from "../../lib/addr";
import { trStatic } from "../../lib/trStatic";
import { rememberDestination } from "../../lib/moveTo";
import { LinkToFolder } from "./LinkToFolder";
import { MoveToDialog, type MoveItem } from "./MoveToDialog";
import { ExtractDialog, extractDest, type ExtractAfter, type ExtractChoice } from "./ExtractDialog";
import { extractCause, isExtractableArchive, needsPassword, partlyFreed } from "../../lib/archiveName";
import { extractedNext } from "../../lib/extractNext";
import { InstallNameDialog } from "../InstallPackage/InstallNameDialog";
import type { PkgRename } from "../../api/pkgName";
import { SendToConsoleDialog } from "./SendToConsoleDialog";
import { InstallOnConsoleDialog, offersInstallElsewhere } from "./InstallOnConsoleDialog";
import { BulkInstallDialog } from "./BulkInstallDialog";
import {
  hasInstallable,
  installAllInOrder,
  planBulkInstall,
  summarizeOutcomes,
  type BulkPkg,
  type BulkPlan,
} from "../../lib/bulkPkgInstall";
import { RenameFromTitleDialog } from "./RenameFromTitleDialog";
import { hiddenName, nameOverLimit, shownName } from "../../lib/nameFormats";
import {
  isConsolePayloadName,
  isHelperPayloadName,
  RowActionButtons,
  buildRowActions,
  rowActionMenuItems,
  RowActionsTrigger,
  RowMenu,
  SelectionMoreMenu,
  type RowActionsContext,
  type RowMenuItem,
} from "./RowActions";
import { SELECTION_ACTION, SelectionBar } from "./SelectionBar";
import { FilesViewFrame } from "./FilesViewFrame";
import { parseFilesView, type FilesView } from "./filesViews";
import { folderScopeOf, SearchPanel, type SearchRequest } from "../Search/SearchPanel";
import { fileSystemTargetFor } from "../Search/searchLink";
import { isMeshInternal, MESH_MARKER } from "../../lib/meshFiles";
import { DiskUsagePanel } from "../DiskUsage";
import { SnapshotsPanel, type SnapshotPrefill } from "../Backup";
import { queueConsoleSend } from "../../state/consoleSendQueue";
import type { SendItem } from "../../lib/consoleSend";
import { queueLinkFor } from "../../lib/gamePage";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate, useSearchParams } from "react-router";
import { usePackageViewer } from "../../state/packageViewer";
import { useShallow } from "zustand/react/shallow";
import {
  FolderTree,
  Folder,
  File as FileIcon,
  Search as SearchIcon,
  PieChart,
  Archive,
  MoreHorizontal,
  ChevronRight,
  Home,
  ArrowUp,
  Trash2,
  Pencil,
  FolderPlus,
  FolderUp,
  RefreshCw,
  Scissors,
  Copy,
  ClipboardPaste,
  Download,
  Upload,
  FileArchive,
  X,
  HardDrive,
  FolderSync,
  Usb,
  Eject,
  Eye,
  FolderOpen,
  Link2,
  FolderInput,
  KeyRound,
  Send,
  Network,
  ListChecks,
  Server,
  Columns2,
  Ruler,
  Square,
  PackagePlus,
} from "lucide-react";
import { useFolderSizes, useFolderSizesStore } from "../../state/folderSizes";
import { queueActive } from "../../api/folderSizes";
import { FolderSizeCell, folderSizeState, knownFolderBytes, knownFolderSize } from "./FolderSizeCell";
import { TwoPanesFrame, type PsSide } from "./TwoPanes";
import { readTwoPanes, TWO_PANES_QUERY, writeTwoPanes, type CopyOutcome } from "./panePlan";
import { useMediaQuery } from "../../lib/phoneLayout";
import type { Connection } from "../../api/remote";
import { takesFiles } from "../../lib/places";
import { useConnectionsStore } from "../../state/connections";
import { pickLocalPath } from "../../state/localPicker";
import { pickPath, pickPaths } from "../../lib/pickPath";
import { useWebviewDropAll } from "../../lib/useWebviewDrop";
import { writeClipboard } from "../../lib/clipboard";
import {
  fsKeyAction,
  keysBelongElsewhere,
  nextSort,
  normalizeTypedPath,
  pathSuggestions,
  sortEntries,
  type SortKey,
  type SortState,
} from "./fsBrowse";
import {
  archiveFullyExtracted,
  fsDragNames,
  fsDragPayload,
  listingIsCurrent,
  planPaste,
  type FsPlace,
} from "./fsGuards";
import { pickSaveDest as saveDialog } from "../../lib/pickSaveDest";
import { isTauriEnv } from "../../lib/tauriEnv";
import { browserDownloadUrl } from "../../lib/browserDownload";
import { consoleFileGetUrl } from "../../api/consoleFiles";
import { isIOS, isWindows } from "../../lib/platform";
import {
  PageHeader,
  Button,
  ConnectionGate,
  Spinner,
  ErrorCard,
} from "../../components";
import { BrowseButton } from "../../components/BrowseButton";
import EditSessionBanner from "../../components/EditSessionBanner";
// Direct import to avoid the barrel's circular-dep warning at build.
import {
  useConfirm,
  useAlert,
  usePrompt,
} from "../../components/ConfirmDialog";
import { useTr } from "../../state/lang";

import { useConnectionStore } from "../../state/connection";
import {
  fsDelete,
  fsUnpack,
  fsExtract,
  fsMove,
  fsChmod,
  fsMkdir,
  fsCopy,
  fsListDir,
  fsOpStatus,
  fsOpCancel,
  jobStatus,
  startTransferDownload,
  startTransferDownloadZip,
  generateTxIdHex,
  pathKind,
  loadConsolePayload,
  type SearchHit,
  type Volume,
} from "../../api/ps5";
import { baseNameOf, kindsOf, namesPreview, planFsUpload, type FsPickedItem } from "../../state/fsUploadPlan";
import { useConflictAsk } from "./ConflictAsk";
import {
  loadFsLastPath,
  saveFsLastPath,
  FS_DEFAULT_PATH,
} from "../../lib/fsLastPath";
import { useFsNavStore } from "../../state/fsNavigation";
import { isStagingCancelled } from "../../lib/browserStaging";
import {
  canPickFolder,
  droppedItems,
  picksFromDrop,
  picksFromInput,
  sendablePicks,
  stagePicksWithTask,
  type DevicePick,
} from "../../lib/devicePick";
import { dragOut, dragOutAvailable, isDragOutCopy } from "../../lib/dragOut";
import { beginTask, trackTask } from "../../state/trackTask";
import { useActivityHistoryStore } from "../../state/activityHistory";
import { audit } from "../../state/auditLog";
import { pushNotification } from "../../state/notifications";
import { pkgLibraryStore, usePkgLibrary } from "../../state/pkgLibrary";
import { isRemovableMount } from "../../lib/mountPaths";
import { useRecentPathsStore } from "../../state/recentPaths";
import { RecentPathsDropdown } from "./RecentPathsDropdown";
import { showOnConsoleItems, useConsolePins } from "./useConsolePins";
import { useToast } from "../../state/toasts";
import { useUploadSettingsStore } from "../../state/uploadSettings";
import {
  useFsClipboardStore,
  type ClipboardItem,
} from "../../state/fsClipboard";
import {
  useFsBulkOpStore,
  useFsDownloadOpStore,
  bulkOpForHost,
  otherActiveBulkHost,
  fsBulkOpHandle,
  downloadForHost,
  otherActiveDownloadHost,
  fsDownloadOpHandle,
} from "../../state/fsBulkOp";
import {
  archiveOpsForHost,
  fsArchiveOpHandle,
  useFsArchiveOpStore,
} from "../../state/fsArchiveOp";
import { pollFsDownload } from "../../state/fsDownloadPoll";
import { useElapsed } from "../../lib/useElapsed";
import {
  cancelFsUpload,
  fsUploadForHost,
  runFsUpload,
  clearFsUploadUnreadable,
  giveUpFsUploadStopped,
  resumeFsUpload,
  useFsUploadStore,
  type FsUploadActive,
} from "../../state/fsUpload";
import { enqueueFsUpload, fsUploadReservations, pauseFsUpload, pauseFsUploadQueue, resumeFsUploadItem, resumeFsUploadQueue, removeFsUploadQueued, sendFsUploadNow, useFsUploadQueue } from "../../state/fsUploadQueue";
import { nameKey, type FsExistingEntry } from "../../state/fsUploadPlan";
import { fsUploadDeps } from "../../state/fsUploadRuntime";
import { refreshVolumes, refreshVolumesAfterChange, useConsoleVolumes } from "../../state/volumes";
import { useScrollLock } from "../../lib/useScrollLock";
import { runBulkDelete as runBulkDeleteLoop } from "../../lib/bulkDelete";
import { krakenKeptPaths } from "../../lib/krakenGuard";
import { formatBytes } from "../../lib/format";
import { useWindowedRows } from "../../lib/useWindowedRows";
import { formatEtaSeconds } from "../../lib/uploadEta";
import { useRateEta } from "../../lib/useRateEta";
import { RateFigures } from "../../components/RateFigures";
import { resumedShown } from "../../lib/resumedProgress";
import { humanizePs5Error, humanizeCaught } from "../../lib/humanizeError";
import { leaseRefusalText } from "../../lib/consoleLeases";
import { consoleChangeRefusal } from "../../state/consoleSync";

/**
 * PS5 file explorer with multi-select + cut/copy/paste.
 *
 * Select model: checkboxes per row, plus a "select all" in the header.
 * Once ≥1 entry is selected a bulk-action toolbar appears (Cut / Copy /
 * Delete) that applies to the whole selection. Cut/Copy seeds the
 * shared clipboard store (see state/fsClipboard.ts); Paste is available
 * from the toolbar whenever the clipboard is non-empty, pasting into
 * the currently-browsed directory.
 *
 * Cross-volume note: fsMove is rename()-based, which only works within one
 * volume. Across mounts (e.g. USB → internal) the payload does NOT attempt the
 * rename — a cross-device rename panics the PS5 kernel — and returns
 * `fs_move_cross_mount`. fsCopy works across mounts because the payload reads +
 * writes bytes explicitly, so the UI falls back to "Copy, then delete" on that
 * error — matching how file managers on Linux/macOS handle cross-filesystem
 * moves.
 */

/** The console refused a move or copy because something already has that name. */
function isMoveExistsError(raw: string): boolean {
  return /fs_move_exists|fs_copy_dest_exists/.test(raw);
}

/** What to show for a failed move of `name`. */
function moveErrorText(
  tr: (key: string, vars?: Record<string, string | number>, fallback?: string) => string,
  raw: string,
  name: string,
): string {
  if (isMoveExistsError(raw)) {
    return tr(
      "fs_move_exists",
      { name },
      `"${name}" is already there, so nothing was replaced. Pick another name or delete it first.`,
    );
  }
  return humanizePs5Error(raw) || raw;
}

interface DirEntry {
  name: string;
  kind: string; // "file" | "dir" | "link" | "other" | "unknown"
  size: number;
  /** Seconds since the epoch; older helpers omit it. */
  mtime?: number;
}

// formatBytes moved to lib/format.ts.
// toMgmtAddr migrated to lib/addr::mgmtAddr in 2.12.0 — same name
// previously had two different signatures across screens (bare host
// vs transfer-port addr); the canonical helper accepts either.
import { mgmtAddr as toMgmtAddr } from "../../lib/addr";
import {
  profileNameForHost,
  useRosterStore,
  profileNameForAddr,
  withConsolePrefix,
} from "../../state/roster";
import { rememberRoute } from "../../lib/consoleRoutes";
import { labelEngineJob } from "../../lib/bgWork";
import { canEjectUsb, useUsbEject } from "../../lib/useUsbEject";
import { useMeshDriveShortcuts } from "./useMeshDriveShortcuts";
import { formatDate, formatNumber, formatDuration } from "../../lib/formatDate";
import { Modal } from "../../components/Modal";
import { childToReveal, REVEAL_MS } from "../../lib/revealChild";
import { useBackDismiss, useScreenBack } from "../../lib/systemBack";
import { usePhoneLayout } from "../../lib/phoneLayout";
import { ltr } from "../../i18n";
import NotificationInbox from "../../layout/NotificationInbox";
import { createLongPress } from "../../lib/longPress";
import { backUpTarget, filesBackStep, folderTitle, revealAboveKeyboard } from "./phoneFiles";
import { FilesColumn, PhoneFolderRow, PhoneSelectionActions, PhoneSelectionRow, PhoneStagedBar } from "./PhoneBars";
import { driveLabel, namedDriveOf } from "../../lib/driveNames";
import { jobLiveFromSnapshot } from "../../lib/jobLive";
import { consoleFilePath, isRemotePath } from "../../lib/remotePath";
import { savingHereText } from "../../lib/savingHere";

function parent(p: string): string {
  if (p === "/" || p === "") return "/";
  const i = p.lastIndexOf("/");
  if (i <= 0) return "/";
  return p.slice(0, i);
}

/** Before a cross-drive move deletes an original: why the copy isn't whole, or null when it
 *  is. Files are checked by size; a folder's copy reports its own errors. */
async function copyIsShort(
  addr: string,
  item: ClipboardItem,
  target: string,
): Promise<string | null> {
  if (item.kind !== "file" || !(item.size > 0)) return null;
  const name = target.slice(target.lastIndexOf("/") + 1);
  const entries = await fsListDir(addr, parent(target)).catch(() => null);
  if (!entries) return trStatic("fs_move_check_failed", "it couldn't be checked");
  const copy = entries.find((e) => e.name === name);
  if (!copy) return trStatic("fs_move_check_missing", "it isn't there");
  return copy.size === item.size
    ? null
    : `${formatBytes(copy.size)} / ${formatBytes(item.size)}`;
}

const isViewablePackage = (name: string) => /\.f?pkg$/i.test(name);

/** What the package viewer can show: a package, a game image, or a folder named like a game
 *  (a title id, as dumps are). */
/** Why a console payload load was refused, as a sentence (the engine's code, else its text). */
export function loadPayloadErrorText(tr: (key: string, vars?: Record<string, string | number>, fallback?: string) => string, e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/pkg_install_busy/.test(msg))
    return tr("fs_load_payload_err_installing", undefined, "A package is being installed on this PS5. Load the payload after it finishes.");
  if (/payload_is_helper/.test(msg))
    return tr("fs_load_payload_err_helper", undefined, "This is a ps5upload helper. Use Connection to send or update the helper.");
  if (/payload_not_elf|payload_not_payload/.test(msg))
    return tr("fs_load_payload_err_not_elf", undefined, "This file is not an ELF payload.");
  if (/payload_too_large/.test(msg))
    return tr("fs_load_payload_err_too_large", undefined, "This file is too large to be a payload (over 64 MiB).");
  if (/tailnet_away/.test(msg))
    return tr("payload_refused_tailnet", undefined, "This PS5 is reached through Tailscale right now, which doesn't carry payloads. Send it from the PS5's home network.");
  if (/loader_unreachable/.test(msg))
    return tr("fs_load_payload_err_loader", undefined, "The PS5's payload loader (port 9021) did not answer. Load the ELF loader again, then try again.");
  return msg;
}

export function viewableEntry(name: string, isDir: boolean): boolean {
  if (isDir) return /^[A-Z]{4}\d{5}/.test(name);
  return isViewablePackage(name) || /\.(exfat|ffpkg|ffpfsc)$/i.test(name);
}

/** A link that opens `path` in Files on the console at `host` (a notification's link). It names
 *  the console, so it opens there whichever console is selected when it is followed. */
export function filesLink(host: string | null | undefined, path: string): string {
  const q = new URLSearchParams({ path });
  if (host?.trim()) q.set("console", hostOf(host));
  return `/files?${q.toString()}`;
}

function joinPath(dir: string, name: string): string {
  if (dir.endsWith("/")) return `${dir}${name}`;
  return `${dir}/${name}`;
}

/** Apply a small DSL to a single name. Returns the new name, or
 *  the original name unchanged when the pattern doesn't match.
 *
 *  Grammar:
 *    s/old/new/         first-match substring replace
 *    s/old/new/g        global substring replace
 *    s/old/new/i        case-insensitive (combine with g: gi or ig)
 *    ^prefix_           prepend literal prefix
 *    _suffix$           append literal suffix (before file extension)
 *    lower              lowercase entire name
 *    upper              uppercase entire name
 *
 *  Deliberately not regex-based: PS5 filenames (e.g. CUSA00001-Backup.zip)
 *  contain regex metacharacters by default, and exposing regex to a
 *  bulk-rename UI is a sharp footgun. */
export function applyRenamePattern(name: string, pattern: string): string {
  const p = pattern.trim();
  if (!p) return name;

  // s/old/new/[flags] — split manually so old/new can contain `/`.
  if (p.startsWith("s/")) {
    // Find unescaped slashes; we don't support escapes, so look for
    // the first `/` after position 2 and the next one after that.
    const firstSlash = 2;
    const secondSlash = p.indexOf("/", firstSlash);
    if (secondSlash < 0) return name;
    const thirdSlash = p.indexOf("/", secondSlash + 1);
    if (thirdSlash < 0) return name;
    const old = p.slice(firstSlash, secondSlash);
    const next = p.slice(secondSlash + 1, thirdSlash);
    const flags = p.slice(thirdSlash + 1).toLowerCase();
    if (!old) return name;
    const global = flags.includes("g");
    const insensitive = flags.includes("i");
    if (insensitive) {
      // No regex — manual case-insensitive find loop.
      const lower = name.toLowerCase();
      const lowerOld = old.toLowerCase();
      let out = "";
      let i = 0;
      while (i < name.length) {
        if (lower.startsWith(lowerOld, i)) {
          out += next;
          i += old.length;
          if (!global) {
            out += name.slice(i);
            return out;
          }
        } else {
          out += name[i];
          i++;
        }
      }
      return out;
    }
    return global ? name.split(old).join(next) : name.replace(old, next);
  }

  if (p.startsWith("^") && p.length > 1) {
    return p.slice(1) + name;
  }
  if (p.endsWith("$") && p.length > 1) {
    const suffix = p.slice(0, -1);
    const dot = name.lastIndexOf(".");
    if (dot > 0) return name.slice(0, dot) + suffix + name.slice(dot);
    return name + suffix;
  }
  if (p === "lower") return name.toLowerCase();
  if (p === "upper") return name.toUpperCase();
  return name;
}

export function isSinglePathName(name: string): boolean {
  return (
    name.trim() !== "" &&
    name === name.trim() &&
    !name.includes("/") &&
    !name.includes("\\") &&
    name !== "." &&
    name !== ".."
  );
}

/** How long a reading of the drives counts as recent while folders are browsed. Refresh, and
 *  anything done here that changes free space, reads them again whatever their age. */
const DRIVES_FRESH_MS = 30_000;
/** The same for a dialog that says whether something fits on a drive. */
const DIALOG_FRESH_MS = 5_000;

/** The in-app drag of rows to move them (their folder and names: fsGuards.fsDragPayload). */
const FS_DRAG_MIME = "application/x-ps5upload-fs-move";

function crumbs(p: string): { label: string; path: string }[] {
  const parts = p.split("/").filter(Boolean);
  const out: { label: string; path: string }[] = [{ label: "/", path: "/" }];
  let cur = "";
  for (const part of parts) {
    cur += `/${part}`;
    out.push({ label: part, path: cur });
  }
  return out;
}

/** On a drive the PS5 installs from by way of a copy on its internal storage. */
const isRemovablePath = (p: string) => /^\/mnt\/(usb|ext)/i.test(p);

export default function FileSystemScreen() {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const meshDrives = useMeshDriveShortcuts(host ?? "", payloadStatus === "up");
  const clipboard = useFsClipboardStore();
  const systemFileRead = useUploadSettingsStore((s) => s.systemFileRead);
  const setSystemFileRead = useUploadSettingsStore((s) => s.setSystemFileRead);
  const canDragOut = dragOutAvailable();
  // Install a .pkg straight from where it sits in the browser — saves the
  // round-trip through the Install Package screen's drive scan.
  const installFromConsolePath = usePkgLibrary(
    host,
    (s) => s.installFromConsolePath,
  );
  const pkgInstalling = usePkgLibrary(host, (s) => s.installing);
  const [installingPkgName, setInstallingPkgName] = useState<string | null>(
    null,
  );
  const [loadingPayloadName, setLoadingPayloadName] = useState<string | null>(
    null,
  );
  // Restore the user's last-browsed path for THIS host. The lazy
  // initializer reads from localStorage once on mount; later host
  // changes (the user typing a new IP into the Connection screen)
  // are handled by the effect below.
  const [searchParams, setSearchParams] = useSearchParams();
  const [path, setPath] = useState<string>(() => loadFsLastPath(host));
  // The console's drives, for the drive chips, the phone's drive menu and the Move/Extract
  // dialogs: the slot every screen shares (state/volumes), so the free space here is the
  // free space Volumes shows. null while not read (or with the helper not answering); an
  // empty array means the console reports no writable drive. A read that fails says nothing
  // here (the last list stays): another red banner would be noise for a state that works.
  const drives = useConsoleVolumes(host, payloadStatus === "up");
  const volumes = useMemo<Volume[] | null>(
    () =>
      payloadStatus === "up" && drives.volumes
        ? // Writable, real drives only: the chips are for going there, and a placeholder
          // ("nothing mounted here yet") would jump to a path that does not exist.
          drives.volumes.filter((v) => v.writable && !v.is_placeholder)
        : null,
    [drives.volumes, payloadStatus],
  );
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  // The folder on screen is a Mesh Drive's (its marker file is in it, hidden from the list).
  const [meshHome, setMeshHome] = useState(false);
  // Path of the most recent listing request — used to drop a stale (slower)
  // response from a folder the user already navigated away from. See refresh.
  const latestListReqRef = useRef<string>("");
  const listSeqRef = useRef(0);
  // The console and folder on screen as of the last commit, and that render's `refresh`.
  // An operation that ends after the user moved on still holds the `refresh` of the render
  // it started in; these let it see that and list the folder on screen instead.
  const placeRef = useRef<FsPlace>({ host, path });
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A failed action (delete, rename, paste, …) has its own card: the folder was read fine, so
  // it is not "Couldn't read this folder", and Retry there only lists again. Shown in the
  // folder on screen when it failed; opening another folder leaves it behind.
  const [actionFailure, setActionFailure] = useState<{ text: string; at: string } | null>(null);
  const setActionError = (text: string | null) =>
    setActionFailure(text ? { text, at: placeRef.current.path } : null);
  const actionError = actionFailure && actionFailure.at === path ? actionFailure.text : null;
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [mkdirDraft, setMkdirDraft] = useState<string | null>(null);
  /** The folder a "Download from a link" was opened for, while its card is up (#872). */
  const [linkInto, setLinkInto] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Selection mode on a phone with nothing ticked yet: "Select" in the ⋮ menu, the way in for a
  // keyboard or a D-pad (a finger long-presses a row). Ends with the selection (#936).
  const [selectMode, setSelectMode] = useState(false);
  const [localBusy, setBusyEntry] = useState<{
    name: string;
    op: "rename" | "mkdir" | "delete";
  } | null>(null);
  // An "Add files" / drag-in upload belongs to the console, not this screen (see
  // state/fsUpload): it keeps running, and stays visible here, across navigation. Narrow
  // selectors on purpose: the byte counters tick twice a second and only the progress
  // detail below reads them.
  const uploadQueue = useFsUploadQueue((s) => s.byHost[hostOf(host)]);
  const uploadName = useFsUploadStore(
    (s) => fsUploadForHost(s, host).active?.name ?? null,
  );
  const uploadStartedAtMs = useFsUploadStore(
    (s) => fsUploadForHost(s, host).active?.startedAtMs ?? 0,
  );
  const uploadStopped = useFsUploadStore(
    (s) => fsUploadForHost(s, host).stopped,
  );
  const uploadRuns = useFsUploadStore(
    (s) => fsUploadForHost(s, host).finishedRuns,
  );
  const uploadUnreadable = useFsUploadStore(
    (s) => fsUploadForHost(s, host).unreadable,
  );
  const stoppedAt = {
    name: uploadStopped?.name ?? "",
    done: uploadStopped?.doneCount ?? 0,
    count: uploadStopped?.count ?? 0,
  };
  const busyEntry: { name: string; op: "rename" | "mkdir" | "delete" | "upload" } | null =
    localBusy ??
    (uploadName !== null ? { name: uploadName, op: "upload" } : null);
  // Lifted into Zustand so the in-flight bulk op survives navigation.
  // The async runner writes to the store; the screen reads from it.
  // Re-mount after a tab switch sees the still-running operation.
  //
  // Deliberately narrowed selectors (NOT whole-store subscriptions):
  // the paste loop stamps `currentBytesCopied` every 500 ms and the
  // download poller stamps `bytesReceived` at poll rate. A whole-store
  // subscription made this 2000+ line screen re-render on every one of
  // those ticks. The per-tick fields are consumed by BulkOpBanner /
  // DownloadOpBanner via their own narrow subscriptions, so the screen
  // body only needs the slow-moving fields below.
  // Per-console bulk-op / download state: select THIS console's slot from
  // the per-host stores. Each console's op is fully independent, so the
  // screen always renders its own host's progress (never another console's).
  const bulkOp = useFsBulkOpStore(
    useShallow((s) => {
      const b = bulkOpForHost(s, host);
      return {
        op: b.op,
        total: b.total,
        done: b.done,
        currentName: b.currentName,
        currentSize: b.currentSize,
        fromPath: b.fromPath,
        toPath: b.toPath,
        startedAtMs: b.startedAtMs,
        errorBanner: b.errorBanner,
      };
    }),
  );
  const downloadOp = useFsDownloadOpStore(
    useShallow((s) => {
      const d = downloadForHost(s, host);
      return {
        active: d.active,
        rootName: d.rootName,
        rootSrcPath: d.rootSrcPath,
        destDir: d.destDir,
        startedAtMs: d.startedAtMs,
        errorBanner: d.errorBanner,
      };
    }),
  );
  const rosterProfiles = useRosterStore((s) => s.profiles);
  // "Here" is now always this console's own slot (selected above). The
  // "elsewhere" indicators surface that ANOTHER console has an op running,
  // so its tab shows a busy badge and switching to it reveals progress —
  // but it never hijacks this console's banner. Consoles run concurrently
  // (no app-wide single-flight anymore).
  const bulkOpHere = bulkOp.op !== null;
  const bulkOpElsewhereHost = useFsBulkOpStore((s) =>
    otherActiveBulkHost(s, host),
  );
  const bulkOpElsewhere = bulkOpElsewhereHost !== null;
  const downloadHere = downloadOp.active;
  const downloadElsewhereHost = useFsDownloadOpStore((s) =>
    otherActiveDownloadHost(s, host),
  );
  const downloadElsewhere = downloadElsewhereHost !== null;
  // Host-bound handles for the async runners + banner controls. Bound to
  // the host of the render they're created in; an onClick captures that
  // render's handle, so an op keeps writing to the console it started on
  // even if the user switches tabs mid-run.
  const fsBulk = fsBulkOpHandle(host);
  const fsDownload = fsDownloadOpHandle(host);
  // Saved servers, offered as download destinations (8.0.0).
  const allServers = useConnectionsStore((st) => st.connections);
  // Files are moved and copied to these: a cloud drive is only read from.
  const savedServers = useMemo(() => allServers.filter(takesFiles), [allServers]);
  const loadServers = useConnectionsStore((st) => st.load);
  const serversLoaded = useConnectionsStore((st) => st.loaded);
  useEffect(() => {
    if (!serversLoaded) void loadServers().catch(() => {});
  }, [serversLoaded, loadServers]);
  // Custom confirm modal — replaces window.confirm() which is a
  // no-op in Tauri webview and falls through to plugin-dialog's
  // ACL-gated confirm command.
  const { confirm: confirmDialog, dialog: confirmDialogNode } = useConfirm();
  // Eject next to each USB drive, as the console's own Files page has (#496). Browsing inside
  // the drive that went away returns to /data.
  const { eject: ejectUsb, ejectingPath, dialog: ejectDialogNode } = useUsbEject({
    onEjected: (ejectedOn, mountPoint) => {
      void refreshVolumesAfterChange(ejectedOn);
      setPath((p) => (p === mountPoint || p.startsWith(`${mountPoint}/`) ? "/data" : p));
    },
    onError: setActionError,
  });
  const { alert: alertDialog, dialog: alertDialogNode } = useAlert();
  const { prompt: promptDialog, dialog: promptDialogNode } = usePrompt();
  const { ask: askConflict, dialog: conflictDialogNode } = useConflictAsk(host);
  const elapsedMs = useElapsed(
    busyEntry !== null || bulkOp.op !== null || downloadOp.active,
  );
  // Note: no mountedRef needed for the download / bulk-op runners
  // anymore — both write to global Zustand stores, so an unmount
  // mid-run is harmless. The runner loops keep going (writing to
  // the store), the screen re-mount sees the in-flight progress.

  const listFolder = useCallback(async () => {
    if (!host?.trim()) return;
    // Stale-result guard (2.9.0). The user can navigate (changes
    // `path`) or switch PS5 (changes `host`) faster than ps5_list_dir
    // resolves on a deep `/data` tree — listings can take 1-3s. The
    // OLDER request's response, arriving SECOND, would otherwise
    // clobber state and the UI would display the old directory's
    // contents under the new URL. Worse: the per-row Delete handler
    // joins the CURRENT `path` with the displayed name, so the user
    // clicking Delete on a name they think belongs to `/data/foo`
    // would actually delete `/data/homebrew/foo` if a coincidentally-
    // named file exists there. Capture inputs at the top, re-read
    // store state after the await, drop the result if anything
    // changed. `path` is captured directly because it's the closure
    // value at refresh start; `host` we re-read because it lives in
    // a global store.
    // 2.12.0: canonical useStaleHostGuard for the host check;
    // probedPath is path-specific and stays inline (no general
    // "stale path" helper since path semantics are screen-local).
    // The host is this tree's own (the closure's). The live store's host is the
    // SELECTED console, so an operation finishing in a hidden console's tree used to list
    // the selected console's folder into it.
    const probed: FsPlace = { host, path };
    const probedPath = path;
    // A `refresh` from an older render (an operation that began in another folder and has
    // just ended). Listing its folder would mark that request as the latest and paint the
    // old folder's rows under the path on screen, where Delete/Rename/Cut join the new path
    // with an old row's name. List what is on screen instead, through the current render.
    if (!listingIsCurrent(probed, placeRef.current)) {
      const latest = refreshRef.current;
      // (That one's place is the one on screen: both are set in the same layout effect.)
      if (latest) await latest();
      return;
    }
    // The newest read wins, of the same folder too: an older one that answers late (a refresh
    // before a delete, landing after the refresh that followed it) would bring the old rows back.
    const seq = ++listSeqRef.current;
    const superseded = () =>
      listSeqRef.current !== seq ||
      latestListReqRef.current !== probedPath ||
      !listingIsCurrent(probed, placeRef.current);
    latestListReqRef.current = probedPath;
    setLoading(true);
    setError(null);
    try {
      const listing = await fsListDir(probed.host ?? "", probedPath);
      // Drop the result if a newer listing superseded this one, or the screen moved on.
      if (superseded()) return;
      const raw: DirEntry[] = listing;
      // A Mesh Drive's own sync files are hidden; the folder says it is a drive instead.
      setMeshHome(raw.some((e) => e.name === MESH_MARKER));
      setEntries(raw.filter((e) => !isMeshInternal(e.name)));
      // Prune selections for items that no longer exist (e.g. after a
      // refresh that followed a delete). Selections keyed by name are
      // cheap to re-validate.
      setSelected((s) => {
        const names = new Set(raw.map((e) => e.name));
        const next = new Set<string>();
        for (const n of s) if (names.has(n)) next.add(n);
        return next;
      });
    } catch (e) {
      // Same stale-guard on the error path: a failure for an
      // abandoned listing shouldn't replace a valid one the user is
      // currently looking at.
      if (superseded()) return;
      // Route through humanizePs5Error so payload-side errors like
      // `fs_unmount_busy`, `path_not_allowed`, etc. surface as
      // actionable copy instead of opaque snake_case codes.
      const raw = e instanceof Error ? e.message : String(e);
      // Dead-path safety net: rather than strand the user on a path that
      // can't be read — behind a scary error, forcing them to manually pick a
      // new place — fall back to the always-present internal /data root and
      // tell them why. Two cases:
      //   • a USB/external drive that was unplugged (its /mnt/usb*|/mnt/ext*
      //     mount is now dangling), and
      //   • a folder that no longer exists (e.g. a remembered path that was
      //     since deleted) — the payload reports `…opendir_errno_2` (ENOENT).
      // Guard on `!== FS_DEFAULT_PATH` so a genuine /data failure still
      // surfaces instead of looping.
      const onRemovable = isRemovableMount(probedPath);
      const pathGone = /opendir_errno_2\b/i.test(raw);
      if ((onRemovable || pathGone) && probedPath !== FS_DEFAULT_PATH) {
        setError(null);
        setEntries(null);
        setMeshHome(false);
        setPath(FS_DEFAULT_PATH);
        pushNotification(
          "info",
          pathGone && !onRemovable
            ? tr(
                "fs_path_gone",
                undefined,
                "That folder no longer exists — returned to /data",
              )
            : tr(
                "fs_drive_removed",
                undefined,
                "Drive unavailable — returned to /data",
              ),
          {
            body:
              pathGone && !onRemovable
                ? tr(
                    "fs_path_gone_body",
                    { path: probedPath },
                    `${probedPath} no longer exists on the PS5.`,
                  )
                : tr(
                    "fs_drive_removed_body",
                    { path: probedPath },
                    `${probedPath} could not be read (the drive may have been unplugged).`,
                  ),
          },
        );
        return;
      }
      setError(humanizePs5Error(raw) || raw);
      setEntries(null);
      setMeshHome(false);
    } finally {
      // Always clear loading — even on stale-drop, since some other
      // refresh has either already cleared it or will clear it next.
      // Leaving it true on the stale path would create the
      // "loading-spinner-stuck-forever" UX bug.
      setLoading(false);
    }
  }, [host, path, tr]);
  // Refresh, and the listing after anything done here (a delete, a paste, an extract, an
  // upload that ended): the folder AND the drives. The drive chips used to keep the free
  // space read when the screen opened, whatever was deleted or copied since (#944).
  const refresh = useCallback(async () => {
    void refreshVolumesAfterChange(host);
    await listFolder();
  }, [host, listFolder]);
  // Layout effects run before the passive ones below, so the listing effect of the same
  // commit already sees the new place.
  useLayoutEffect(() => {
    placeRef.current = { host, path };
    refreshRef.current = listFolder;
  }, [host, path, listFolder]);

  // Opening a folder lists it. The drives are read again only if their reading is not
  // recent: a job running from another screen moves free space while folders are browsed,
  // but one more console call per folder opened would be waste.
  useEffect(() => {
    if (payloadStatus !== "up") return;
    void refreshVolumes(host, { maxAgeMs: DRIVES_FRESH_MS });
    void listFolder();
  }, [payloadStatus, listFolder, host]);

  // An "Add files" run ended (here, or while another screen was open): list the folder
  // again so what landed shows. The count is per console, so a console switch is not a run.
  const seenUploadRuns = useRef({ host, runs: uploadRuns });
  useEffect(() => {
    const seen = seenUploadRuns.current;
    seenUploadRuns.current = { host, runs: uploadRuns };
    if (seen.host === host && seen.runs !== uploadRuns) void refresh();
  }, [host, uploadRuns, refresh]);

  // When the host changes (user typed a new IP), restore the
  // last-browsed path for THAT host. Without this, switching consoles
  // would leave you in the prior console's directory — a real
  // surprise if /mnt/ext1 doesn't exist on the new one and the dir
  // listing 502s.
  useEffect(() => {
    setPath(loadFsLastPath(host));
  }, [host]);

  // Deep link: `/files?path=/some/dir` jumps the browser there.
  //
  // Needed because `path` is seeded from localStorage ONCE on mount — so
  // writing the saved path and calling navigate("/files") does nothing when
  // the user is already on this screen. That is exactly the case the edit
  // session's "Open files" button hits, since its banner also renders here.
  // The param is consumed and stripped so a later reload or Back doesn't
  // re-pin the user to a folder they have since navigated away from.
  //
  // `&console=<host>` (filesLink) says which PS5 the folder is on. When that is not this one,
  // this console stays where it is and the link opens on the other: the address is stripped
  // here first, then that console is selected with the folder as where it was "left".
  const linkSwitchRef = useRef<{ id: string; host: string; path: string } | null>(null);
  useEffect(() => {
    const want = searchParams.get("path");
    const wantConsole = searchParams.get("console");
    if (!want && !wantConsole) {
      const go = linkSwitchRef.current;
      if (!go) return;
      linkSwitchRef.current = null;
      rememberRoute(go.host, filesLink(null, go.path));
      useRosterStore.getState().setActive(go.id);
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.delete("path");
    next.delete("console");
    if (want && wantConsole && hostOf(wantConsole) !== hostOf(host ?? "")) {
      const there = useRosterStore
        .getState()
        .profiles.find((p) => hostOf(p.host) === hostOf(wantConsole));
      if (there) linkSwitchRef.current = { id: there.id, host: there.host, path: want };
      else
        setActionFailure({
          text: tr("fs_link_console_gone", undefined, "That link is for a PS5 that is no longer in your list."),
          at: placeRef.current.path,
        });
    } else if (want) {
      setPath(want);
      saveFsLastPath(host, want);
    }
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, host, tr]);

  // The views Files opens over the listing (filesViews.ts): the all-drives search,
  // "What takes space?" and the console snapshots. The view is in the URL, so Back
  // closes it and the old /search, /disk-usage and /backup routes can land on one.
  const view = parseFilesView(searchParams.get("view"));
  const openView = (v: FilesView) => {
    const next = new URLSearchParams(searchParams);
    next.set("view", v);
    setSearchParams(next);
  };
  const closeView = () => {
    const next = new URLSearchParams(searchParams);
    for (const k of ["view", "q", "title"]) next.delete(k);
    setSearchParams(next);
  };
  // Search stays mounted once opened, so its results are still there after a hit
  // opened its folder and the search box opens the view again.
  const [searchKept, setSearchKept] = useState(false);
  const [searchReq, setSearchReq] = useState<SearchRequest | null>(null);
  const [searchDraft, setSearchDraft] = useState("");
  useEffect(() => {
    if (view === "search") setSearchKept(true);
  }, [view]);
  // The search's scope is the open folder (the panel's "This folder", #819): the toolbar
  // box searches there too, and says so.
  const [searchInFolder, setSearchInFolder] = useState(false);
  const searchFolder = folderScopeOf(path);
  const askSearch = (pattern: string, titleId?: string, inFolder = searchInFolder) =>
    setSearchReq((r) => ({ n: (r?.n ?? 0) + 1, pattern, titleId, inFolder: inFolder && !!searchFolder }));
  // `?q=` / `?title=` (a game's "search this game's files"): run it, then drop the params.
  useEffect(() => {
    const q = searchParams.get("q");
    const title = searchParams.get("title");
    if (view !== "search" || (q === null && title === null)) return;
    setSearchReq((r) => ({ n: (r?.n ?? 0) + 1, pattern: q ?? "", titleId: title ?? undefined }));
    if (q) setSearchDraft(q);
    const next = new URLSearchParams(searchParams);
    next.delete("q");
    next.delete("title");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, view]);
  const runToolbarSearch = () => {
    const pattern = searchDraft.trim();
    if (pattern) askSearch(pattern);
    if (view !== "search") openView("search");
  };
  // "What takes space?" starts at the folder or drive it was opened for; from a link,
  // at its `?path=` (read here, before the deep-link effect above moves Files there).
  const [spaceStart, setSpaceStart] = useState<string | null>(null);
  const spaceRoot = spaceStart ?? searchParams.get("path") ?? path;
  const openSpace = (p: string) => {
    setSpaceStart(p);
    openView("space");
  };
  // What "Snapshot…" asked to copy; the snapshots view fills its form with it.
  const [snapshotPrefill, setSnapshotPrefill] = useState<SnapshotPrefill | null>(null);
  const snapshotPaths = (paths: string[]) => {
    if (paths.length === 0) return;
    setSnapshotPrefill((cur) => ({ n: (cur?.n ?? 0) + 1, paths }));
    openView("snapshots");
  };
  // A search hit opens its folder; a file hit is then selected once the listing has it.
  const scrollToEntry = useRef<(name: string) => void>(() => {});
  const [pendingSelect, setPendingSelect] = useState<{ dir: string; name: string } | null>(null);
  const openHit = (hit: SearchHit) => {
    const t = fileSystemTargetFor(hit);
    setPath(t.dir);
    setPendingSelect(t.select ? { dir: t.dir, name: t.select } : null);
    closeView();
  };
  // The page's ⋯ menu (space, snapshots, search), against its button.
  const [moreMenu, setMoreMenu] = useState<DOMRect | null>(null);

  // Honor a cross-screen "open this directory" request (Saves, Install
  // Package, etc. call openInFileSystem then navigate here). Declared AFTER
  // the host-restore effect so on a fresh mount it runs last and wins. The
  // null→path→null transition is safe: the null branch is a no-op, so it
  // never clobbers the jumped-to path.
  const requestedPath = useFsNavStore((s) => s.requestedPath);
  useEffect(() => {
    if (requestedPath != null) {
      setPath(requestedPath);
      useFsNavStore.getState().consume();
    }
  }, [requestedPath]);

  // Persist `path` whenever it changes (and we have a real host).
  // Saved per-host so multiple PS5s remember their own last
  // location independently.
  useEffect(() => {
    saveFsLastPath(host, path);
    // Also push into the global recent-paths MRU so the dropdown
    // surfaces "places I've been recently" across PS5s. Skip "/"
    // since the recents store filters it anyway.
    useRecentPathsStore.getState().push(path);
  }, [host, path]);

  // Changing directories clears the selection — carrying selections
  // across directories would be confusing (what does "delete" act on?).
  // The rows go too: until the new folder's listing lands, the old folder's rows would sit
  // under the new path, and their actions join that path with their names.
  // A real change of folder only: coming back to Files keeps the rows, the scroll and the
  // selection (the listing that follows drops what is gone from it).
  useOnChange(`${host}\n${path}`, () => {
    setSelected(new Set());
    setSelectMode(false);
    setEntries(null);
    setMeshHome(false);
  });
  // Selection mode ends with the selection: the last row unticked, or an action that used it
  // (Copy, Move…). It stays only while nothing was ticked yet since "Select" opened it.
  const hadSelection = useRef(false);
  useEffect(() => {
    if (selected.size > 0) hadSelection.current = true;
    else if (hadSelection.current) {
      hadSelection.current = false;
      setSelectMode(false);
    }
  }, [selected]);

  const toggleSelected = (name: string) => {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleAll = () => {
    if (!entries) return;
    setSelected((s) => {
      if (s.size === entries.length) return new Set();
      return new Set(entries.map((e) => e.name));
    });
  };

  // Select the file a search hit pointed at once this folder's listing has it, and
  // bring its row into view.
  useEffect(() => {
    if (!pendingSelect) return;
    // Gone somewhere else first: nothing left to select.
    if (pendingSelect.dir !== path) {
      setPendingSelect(null);
      return;
    }
    if (!entries) return;
    if (!entries.some((x) => x.name === pendingSelect.name)) return;
    setSelected(new Set([pendingSelect.name]));
    setPendingSelect(null);
    const name = pendingSelect.name;
    requestAnimationFrame(() => {
      const row = document.querySelector(`[data-fs-name="${CSS.escape(name)}"]`);
      // A long folder renders only the rows near the screen.
      if (row) row.scrollIntoView({ block: "center" });
      else scrollToEntry.current(name);
    });
  }, [pendingSelect, path, entries]);

  // Bring a row into view and give it keyboard focus: its folder button (Enter opens it), or the
  // row itself for a file. A long folder renders only the rows near the screen, so a row not
  // rendered yet is scrolled to first and focused once it is there.
  const focusRow = useCallback((name: string) => {
    const find = () =>
      document.querySelector<HTMLElement>(`[data-fs-name="${CSS.escape(name)}"]`);
    const land = (row: HTMLElement) => {
      row.scrollIntoView({ block: "nearest" });
      const open = row.querySelector<HTMLButtonElement>("button[data-fs-open]:not(:disabled)");
      (open ?? row).focus({ preventScroll: true });
    };
    let tries = 0;
    const attempt = () => {
      const row = find();
      if (row) return land(row);
      if (tries === 0) scrollToEntry.current(name);
      if (++tries < 20) requestAnimationFrame(attempt);
    };
    requestAnimationFrame(attempt);
  }, []);

  // Going back out of a folder (Up, Backspace, a breadcrumb, a recent path): the folder you came
  // out of (or, several levels up, the one on the way) is brought into view, focused and lit for
  // a moment. Not selected: the selection stays what the user picked.
  const cameFrom = useRef<{ host: string; path: string } | null>(null);
  const [pendingReveal, setPendingReveal] = useState<{ dir: string; name: string } | null>(null);
  const [revealed, setRevealed] = useState<{ dir: string; name: string } | null>(null);
  useEffect(() => {
    const prev = cameFrom.current;
    cameFrom.current = { host, path };
    const name = prev && prev.host === host ? childToReveal(prev.path, path) : null;
    setPendingReveal(name ? { dir: path, name } : null);
    setRevealed(null);
  }, [host, path]);
  useEffect(() => {
    if (!pendingReveal) return;
    if (pendingReveal.dir !== path) {
      setPendingReveal(null);
      return;
    }
    if (!entries) return;
    setPendingReveal(null);
    const { name } = pendingReveal;
    if (!entries.some((x) => x.name === name && x.kind === "dir")) return;
    setRevealed({ dir: path, name });
    focusRow(name);
  }, [pendingReveal, path, entries, focusRow]);
  useEffect(() => {
    if (!revealed) return;
    const timer = setTimeout(() => setRevealed(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [revealed]);

  const selectedEntries = useMemo(
    () => (entries ? entries.filter((e) => selected.has(e.name)) : []),
    [entries, selected],
  );

  const navigate = useNavigate();
  /** Open the package viewer on an entry here, with the actions that fit it. */
  const viewEntry = (entry: DirEntry) => {
    const full = joinPath(path, entry.name);
    const source = `ps5://${host}${full}`;
    const viewer = usePackageViewer.getState();
    viewer.open(
      source,
      isViewablePackage(entry.name)
        ? [
            {
              label: tr("fs_install_action", undefined, "Install"),
              primary: true,
              onClick: () => {
                viewer.close();
                void runInstallPkg(entry);
              },
            },
          ]
        : [
            {
              label: tr("drop_convert", undefined, "Convert…"),
              primary: true,
              onClick: () => {
                viewer.close();
                navigate("/workshop", { state: { source } });
              },
            },
          ],
    );
  };

  // Asked in a dialog that also holds the name the game gets on the PS5 (#1230).
  const [askInstall, setAskInstall] = useState<{ entry: DirEntry; path: string; parts: boolean } | null>(null);
  const runInstallPkg = async (entry: DirEntry) => {
    setAskInstall({
      entry,
      path: joinPath(path, entry.name),
      // A package in parts installs as one, from where the parts are (#1317).
      parts: isFirstOfParts(entry.name, entries ?? []),
    });
  };
  const installPkg = async (entry: DirEntry, fullPath: string, rename: PkgRename | null, parts: boolean) => {
    setAskInstall(null);
    setInstallingPkgName(entry.name);
    try {
      // A split set's lead carries its parts' bytes too, for the queue's total.
      const r = await installFromConsolePath(fullPath, host, {
        sizeBytes: splitPkgBytes(entry.name, entry.size, entries ?? []),
        rename,
        parts,
      });
      if (r.ok && r.unverified) {
        // The PS5 took it but it could not be confirmed: say what to check, not "Installed".
        pushNotification(
          "warning",
          tr("pkg.check_the_ps5", { label: entry.name }, "{label}: check the PS5"),
          { body: r.message, jobOutcome: true },
        );
      } else if (r.ok) {
        pushNotification(
          r.mayNotLaunch ? "warning" : "success",
          tr(
            "fs_install_done",
            { name: entry.name },
            `Installed ${entry.name}`,
          ),
          r.mayNotLaunch
            ? {
                body: tr(
                  "fs_install_may_not_launch",
                  undefined,
                  "The install registered, but the title may not launch. Check it on the Games screen.",
                ),
                jobOutcome: true,
              }
            : { jobOutcome: true },
        );
      } else {
        pushNotification(
          "error",
          tr("fs_install_failed", { name: entry.name }, `Install failed`),
          { body: r.message, jobOutcome: true },
        );
      }
    } finally {
      setInstallingPkgName(null);
    }
  };

  // Install selected (#1121): the packages among the ticks, asked about in one dialog, then each
  // queued as its own install through the same path as a row's Install.
  const [bulkInstall, setBulkInstall] = useState<{ dir: string; plan: BulkPlan } | null>(null);
  const canInstallSelected =
    !!host?.trim() && hasInstallable(selectedEntries.map((e) => e.name), entries ?? []);
  const startInstallSelected = () => {
    setBulkInstall({ dir: path, plan: planBulkInstall(selectedEntries.map((e) => e.name), entries ?? []) });
  };
  const runInstallSelected = async (dir: string, ordered: BulkPkg[]) => {
    setBulkInstall(null);
    if (!host || ordered.length === 0) return;
    setSelected(new Set());
    setSelectMode(false);
    const n = ordered.length;
    pushNotification(
      "info",
      tr("fs_install_sel_queued", { n }, `Queued to install: ${n}`),
      { link: queueLinkFor(host, host) },
    );
    const outcomes = await installAllInOrder(ordered, (p) =>
      installFromConsolePath(joinPath(dir, p.name), host, { sizeBytes: p.size, parts: p.parts }),
    );
    const sum = summarizeOutcomes(outcomes);
    const result = tr(
      "fs_install_sel_result",
      { ok: sum.installed, n },
      `Installed: ${sum.installed} of ${n}`,
    );
    if (sum.failed.length === 0 && sum.unverified.length === 0) {
      pushNotification("success", result, { jobOutcome: true });
      return;
    }
    const lines = [
      ...sum.failed.map(
        (f) => `${f.name}: ${f.message || tr("fs_install_failed", { name: f.name }, "Install failed")}`,
      ),
      ...sum.unverified.map((u) => tr("pkg.check_the_ps5", { label: u.name }, "{label}: check the PS5")),
    ];
    pushNotification(
      sum.failed.length > 0 ? "error" : "warning",
      result,
      { body: lines.join("; "), jobOutcome: true },
    );
  };

  // Load payload, from its row button, its menu or a double-click (#1173): `onHost` is this
  // console, or another one shown in the second pane.
  const runLoadPayload = async (entry: { name: string }, onHost = host, fullPath = joinPath(path, entry.name)) => {
    if (!onHost) return;
    // The helper is never sent as a plain payload (the engine refuses it by its bytes too).
    if (isHelperPayloadName(entry.name)) {
      pushNotification(
        "error",
        tr("fs_load_payload_failed", { name: entry.name }, `Could not load ${entry.name}`),
        {
          body: tr(
            "fs_load_payload_err_helper",
            undefined,
            "This is a ps5upload helper. Use Connection to send or update the helper.",
          ),
        },
      );
      return;
    }
    const ok = await confirmDialog({
      title: tr(
        "fs_load_payload_confirm_title",
        { name: entry.name },
        `Load "${entry.name}"?`,
      ),
      message: tr(
        "fs_load_payload_confirm_body",
        undefined,
        "This sends the file to your PS5's payload loader (port 9021), which runs it at once. Only load payloads you trust.",
      ),
      confirmLabel: tr("fs_load_payload", undefined, "Load payload"),
    });
    if (!ok) return;
    setLoadingPayloadName(entry.name);
    try {
      await loadConsolePayload(onHost, fullPath);
      pushNotification(
        "success",
        tr(
          "fs_load_payload_done",
          { name: entry.name },
          `Sent ${entry.name} to the payload loader`,
        ),
      );
    } catch (e) {
      pushNotification(
        "error",
        tr("fs_load_payload_failed", { name: entry.name }, `Could not load ${entry.name}`),
        { body: loadPayloadErrorText(tr, e) },
      );
    } finally {
      setLoadingPayloadName(null);
    }
  };

  // A package or game folder Kraken Mount uses IS the game (#894): the confirmation says so.
  const krakenWarning = async (names: string[]): Promise<string> => {
    const items = names.map((n) => ({
      path: joinPath(path, n),
      isDir: (entries ?? []).some((x) => x.name === n && x.kind === "dir"),
    }));
    const kept = await krakenKeptPaths(host, items).catch(() => [] as string[]);
    if (kept.length === 0) return "";
    return `\n\n${tr(
      "fs_delete_kraken_warning",
      { n: kept.length },
      "Kraken Mount uses {n} of these as games: deleting them removes those games from the PS5.",
    )}`;
  };

  /** Another device (or the PS5 itself) is using one of `paths`: say who, and do nothing. An
   *  engine or helper without leases answers nothing here, and the action goes on as before. */
  const refusedByLease = async (paths: string[]): Promise<boolean> => {
    if (!host) return false;
    const why = await consoleChangeRefusal(host, paths, (k, v) => tr(k, v));
    if (why) setActionError(why);
    return !!why;
  };

  /** "On Backup HDD (/mnt/usb0)." ahead of a delete question, when the drive holding `dir` has a
   *  name (#1161): which of two look-alike drives the files are on. Nothing for an unnamed one. */
  const onDriveLine = async (dir: string): Promise<string> => {
    // Read the drives again (or use a read from the last 2 s): a drive swapped on the same
    // mount point must never be named in a delete question. A failed read names no drive.
    const fresh = host ? await refreshVolumes(host, { maxAgeMs: 2000 }) : null;
    const drive = fresh ? namedDriveOf(dir, fresh) : null;
    return drive ? `${tr("fs_delete_on_drive", { drive }, "On {drive}.")}\n\n` : "";
  };

  const runDelete = async (name: string) => {
    if (await refusedByLease([joinPath(path, name)])) return;
    const kraken = await krakenWarning([name]);
    const ok = await confirmDialog({
      title: tr("fs_delete_confirm_title", { name }, `Delete "${name}"?`),
      message:
        (await onDriveLine(path)) +
        tr(
          "fs_delete_confirm_body",
          undefined,
          "This removes the path recursively from your PS5. Can't be undone.",
        ) + kraken,
      confirmLabel: tr("delete", undefined, "Delete"),
      destructive: true,
    });
    if (!ok) return;
    setBusyEntry({ name, op: "delete" });
    setActionError(null);
    // Track in the global activity log so the ActivityBar shows
    // "Deleting <name>" while it's in flight. Single-item deletes on
    // a directory tree (a 100 GB game folder) can take minutes — the
    // user needs a global signal that the work is still happening
    // even if they navigate away. Bulk-delete already tracks via
    // useFsBulkOpStore + activityWiring; this single-item path
    // never went through that store, so it goes silent today.
    const itemPath = joinPath(path, name);
    const activityId = useActivityHistoryStore
      .getState()
      .start("fs-delete", tr("fs_activity_deleting", { name }, "Deleting {name}"), {
        fromPath: itemPath,
        files: 1,
      });
    let okOutcome = true;
    let errMsg: string | null = null;
    try {
      // The activity bar reads the task store; a big folder can take minutes to delete.
      await trackTask(
        {
          kind: "fs-delete",
          origin: "files.delete",
          label: tr("fs_task_delete", { name }, "Delete {name}"),
          consoleId: host,
        },
        () => fsDelete(consoleAddr(host), itemPath),
      );
      await refresh();
    } catch (e) {
      okOutcome = false;
      errMsg = e instanceof Error ? e.message : String(e);
      errMsg = leaseRefusalText(errMsg, (k, v) => tr(k, v)) ?? errMsg;
      setActionError(errMsg);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_fs_delete_failed", undefined, "Delete failed"),
        ),
        { body: errMsg },
      );
    } finally {
      useActivityHistoryStore
        .getState()
        .finish(activityId, okOutcome ? "done" : "failed", {
          error: errMsg ?? undefined,
        });
      audit("fs_delete", withConsolePrefix(host, itemPath), { failed: !okOutcome });
      setBusyEntry(null);
    }
  };

  const [titleRename, setTitleRename] = useState<{ name: string; folder: boolean } | null>(null);

  const runRename = async (oldName: string, chosen?: string) => {
    const newName = (chosen ?? renameDraft).trim();
    if (!newName || newName === oldName) {
      setRenaming(null);
      return;
    }
    if (!isSinglePathName(newName)) {
      setActionError(
        tr(
          "fs_name_invalid",
          undefined,
          'Name can\'t contain / or \\ and can\'t be "." or "..".',
        ),
      );
      return;
    }
    // A typed name ShadowMount+ wouldn't mount is asked about; the name is still the user's.
    const over = chosen === undefined ? nameOverLimit(newName) : 0;
    if (
      over > 0 &&
      !(await confirmDialog({
        title: tr(
          "fs_name_too_long_smp",
          { over },
          "{over} bytes too long for ShadowMount+ to mount. It won't show up on the console under this name.",
        ),
        confirmLabel: tr("fs_name_too_long_confirm", undefined, "Rename anyway"),
      }))
    ) {
      return;
    }
    // Say so before asking the console, which would refuse an existing name anyway
    // (`fs_move_exists`). The Move modal guards this too.
    if ((entries ?? []).some((en) => en.name === newName)) {
      setActionError(
        tr(
          "fs_rename_target_exists",
          { name: newName },
          `An item named "${newName}" already exists here — rename would overwrite it. Pick another name or delete it first.`,
        ),
      );
      return;
    }
    if (await refusedByLease([joinPath(path, oldName)])) return;
    setBusyEntry({ name: oldName, op: "rename" });
    setActionError(null);
    try {
      await fsMove(
        consoleAddr(host),
        joinPath(path, oldName),
        joinPath(path, newName),
      );
      setRenaming(null);
      await refresh();
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const human = moveErrorText(tr, raw, newName);
      setActionError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_fs_rename_failed", undefined, "Rename failed"),
        ),
        { body: human },
      );
    } finally {
      setBusyEntry(null);
    }
  };

  /** Bulk rename via a sed-ish pattern. Pattern grammar (kept tiny):
   *    - `s/old/new/`  → substring replace (first match, case-sens)
   *    - `s/old/new/g` → substring replace (all matches)
   *    - `s/old/new/i` → case-insensitive
   *    - `^prefix_`    → unconditional prefix
   *    - `_suffix$`    → unconditional suffix (before extension)
   *    - `lower` / `upper` → case transform
   *
   *  Shows a preview dialog of what would change before applying. */
  const moreLine = (count: number) =>
    tr("fs_list_and_more", { count }, "…and {count} more");
  const runBulkRename = async (selectedNames: string[]) => {
    const pattern = await promptDialog({
      title: tr(
        "fs_bulk_rename_prompt_title",
        { count: selectedNames.length },
        "Bulk rename. Items: {count}",
      ),
      message: tr(
        "fs_bulk_rename_grammar",
        undefined,
        "Pattern grammar:\n  s/old/new/[gi]   replace text\n  ^prefix_         add a prefix\n  _suffix$         add a suffix (before the extension)\n  lower / upper    change case",
      ),
      placeholder: tr(
        "fs_bulk_rename_placeholder",
        undefined,
        "e.g. s/CUSA/PCSA/  or  ^backup_  or  lower",
      ),
      okLabel: tr("fs_bulk_rename_next", undefined, "Next"),
    });
    if (!pattern) return;
    const renames: Array<{ from: string; to: string }> = [];
    const invalid: string[] = [];
    for (const name of selectedNames) {
      const next = applyRenamePattern(name, pattern);
      if (next && next !== name) {
        if (isSinglePathName(next)) {
          renames.push({ from: name, to: next });
        } else {
          invalid.push(`${name} → ${next}`);
        }
      }
    }
    if (invalid.length > 0) {
      await alertDialog({
        title: tr("fs_bulk_rename_invalid_title", undefined, "Invalid rename"),
        message:
          tr(
            "fs_bulk_rename_invalid_body",
            undefined,
            "Bulk rename produced names containing / or \\, or reserved names . / ...",
          ) +
          "\n\n" +
          invalid
            .slice(0, 10)
            .map((x) => `  ${x}`)
            .join("\n") +
          (invalid.length > 10 ? `\n  ${moreLine(invalid.length - 10)}` : ""),
      });
      return;
    }
    if (renames.length === 0) {
      await alertDialog({
        title: tr("fs_bulk_rename_no_change_title", undefined, "No changes"),
        message: tr(
          "fs_bulk_rename_no_change_body",
          undefined,
          "The pattern matched no selected file names.",
        ),
      });
      return;
    }
    // Overwrite guard: the payload's rename() silently destroys an existing
    // destination. Reject if any new name collides with a file already in
    // this folder (that isn't itself being renamed away), or if two renames
    // map onto the same target — otherwise the batch reports "N renamed, 0
    // failed" while the colliding files clobber each other.
    {
      const fromSet = new Set(renames.map((r) => r.from));
      const existing = new Set((entries ?? []).map((en) => en.name));
      const seenTargets = new Set<string>();
      const conflicts: string[] = [];
      for (const r of renames) {
        if (seenTargets.has(r.to)) {
          conflicts.push(
            `${r.to}  ${tr("fs_bulk_rename_conflict_twice", undefined, "(two items rename to this)")}`,
          );
        }
        seenTargets.add(r.to);
        if (existing.has(r.to) && !fromSet.has(r.to)) {
          conflicts.push(
            `${r.to}  ${tr("fs_bulk_rename_conflict_exists", undefined, "(already exists)")}`,
          );
        }
      }
      if (conflicts.length > 0) {
        await alertDialog({
          title: tr(
            "fs_bulk_rename_conflict_title",
            undefined,
            "Rename would overwrite files",
          ),
          message:
            tr(
              "fs_bulk_rename_conflict_body",
              undefined,
              "These target names collide and would destroy existing files — no files were renamed:",
            ) +
            "\n\n" +
            conflicts
              .slice(0, 10)
              .map((c) => `  ${c}`)
              .join("\n") +
            (conflicts.length > 10
              ? `\n  ${moreLine(conflicts.length - 10)}`
              : ""),
        });
        return;
      }
    }
    if (await refusedByLease(renames.map((r) => joinPath(path, r.from)))) return;
    const preview = renames
      .slice(0, 10)
      .map((r) => `  ${r.from} → ${r.to}`)
      .join("\n");
    const ok = await confirmDialog({
      title: tr(
        "fs_bulk_rename_confirm_title",
        { count: renames.length },
        `Apply rename to ${renames.length} item(s)?`,
      ),
      message:
        preview +
        (renames.length > 10 ? `\n  ${moreLine(renames.length - 10)}` : ""),
      confirmLabel: tr("fs_bulk_rename_apply", undefined, "Rename"),
    });
    if (!ok) return;
    setActionError(null);
    let okCount = 0;
    const failures: string[] = [];
    for (const r of renames) {
      try {
        await fsMove(
          consoleAddr(host),
          joinPath(path, r.from),
          joinPath(path, r.to),
        );
        okCount++;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        failures.push(`${r.from} → ${r.to}: ${moveErrorText(tr, msg, r.to)}`);
      }
    }
    if (failures.length > 0) {
      const firstFailure = tr(
        "fs_bulk_rename_first_failure",
        { error: failures[0] },
        "First failure: {error}",
      );
      setActionError(firstFailure);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_fs_rename_failed", undefined, "Rename failed"),
        ),
        { body: firstFailure },
      );
    }
    await alertDialog({
      title: tr(
        "fs_bulk_rename_done_title",
        { ok: okCount, failed: failures.length },
        `Renamed ${okCount} item(s); ${failures.length} failed.`,
      ),
      // Show WHICH renames failed and why, not just a count — a partial
      // batch otherwise gives no actionable detail.
      message:
        failures.length > 0
          ? failures
              .slice(0, 10)
              .map((f) => `  ${f}`)
              .join("\n") +
            (failures.length > 10
              ? `\n  ${moreLine(failures.length - 10)}`
              : "")
          : undefined,
    });
    setSelected(new Set());
    await refresh();
  };

  const runMkdir = async () => {
    const name = (mkdirDraft ?? "").trim();
    if (!name) {
      setMkdirDraft(null);
      return;
    }
    if (!isSinglePathName(name)) {
      setActionError(
        tr(
          "fs_name_invalid",
          undefined,
          'Name can\'t contain / or \\ and can\'t be "." or "..".',
        ),
      );
      return;
    }
    setBusyEntry({ name, op: "mkdir" });
    setActionError(null);
    try {
      await fsMkdir(consoleAddr(host), joinPath(path, name));
      setMkdirDraft(null);
      await refresh();
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const human = humanizePs5Error(raw) || raw;
      setActionError(human);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_fs_mkdir_failed", undefined, "Create folder failed"),
        ),
        { body: human },
      );
    } finally {
      setBusyEntry(null);
    }
  };

  /** Copy local files INTO the directory being browsed.
   *
   *  This is what makes a read-write mounted disk image editable: mount the
   *  image, browse to it, and drop replacement files straight in. Uploading
   *  to a path that already exists overwrites it, so "replace one file" and
   *  "add new files" are the same operation with a different destination —
   *  `replaceRemoteName` pins the destination name for the replace case so a
   *  patched file picked from disk under a different filename still lands on
   *  top of the original.
   *
   *  Sequential on purpose: these land inside one mounted image, and the
   *  payload writes a packed shard's records serially anyway. */
  const runUpload = async (srcPaths: string[], replaceRemoteName?: string) => {
    if (srcPaths.length === 0) return;
    setActionError(null);
    // The run reports its own end through the store (see the effects below), so it is
    // handled the same whether this screen is still mounted or was left and reopened.
    await runFsUpload(
      {
        host,
        addr: consoleAddr(host),
        destDir: path,
        srcPaths,
        replaceRemoteName,
      },
      {
        ...fsUploadDeps,
        onFailed: (raw) =>
          pushNotification(
            "error",
            withConsolePrefix(
              host,
              tr("notif_fs_upload_failed", undefined, "Copy to PS5 failed"),
            ),
            { body: humanizePs5Error(raw) || raw },
          ),
      },
    );
  };

  /** Stops an "Add files" upload: the engine ends the transfer job, and the batch stops
   *  before the next file. What already landed stays; the half-written file does not. */
  const cancelUpload = () => { pauseFsUploadQueue(host); return cancelFsUpload(host, fsUploadDeps); };

  /** Toolbar: pick one or more local files and copy them into this folder. */
  const addFilesHere = async () => {
    const picked = await pickPaths({
      purpose: "files-upload",
      title: tr(
        "fs_add_files_dialog_title",
        undefined,
        "Pick files to copy onto the PS5",
      ),
    });
    if (!picked || picked.length === 0) return;
    await addPicked(picked, "file");
  };

  const addFolderHere = async () => {
    const picked = await pickPath({
      purpose: "files-upload",
      mode: "folder",
      title: tr(
        "fs_add_folder_dialog_title",
        undefined,
        "Pick a folder to copy onto the PS5",
      ),
    });
    if (typeof picked !== "string") return;
    await addPicked([picked], "folder");
  };

  // Files and folders dragged in from the computer's file manager land in this folder
  // (a .pkg too: this screen copies it, it does not offer to install it).
  const canDropHere = !loading && !!host?.trim() && localBusy === null;
  const webviewDropActive = useWebviewDropAll(
    // A copy this screen made for a drag out, dropped back on the window, is not copied again.
    (paths) => void addPicked(paths.filter((p) => !isDragOutCopy(p))),
    canDropHere,
  );
  /** Web UI, "This device…" and a drop: the picks go up to the server the engine runs on (one
   *  task, with a Cancel), then into this folder like any picked file or folder. A cancel or a
   *  failure removes every copy made on the server. */
  const addFromDevice = async (picks: DevicePick[]) => {
    const { sendable, leftOut } = sendablePicks(picks);
    if (leftOut)
      pushNotification(
        "info",
        tr("fs_device_empty_folder", undefined, "Empty folders aren't sent from a browser"),
      );
    if (sendable.length === 0) return;
    setActionError(null);
    let paths: string[];
    try {
      paths = await stagePicksWithTask(sendable);
    } catch (e) {
      if (!isStagingCancelled(e)) setActionError(humanizeCaught(e));
      return;
    }
    const kind = sendable.every((p) => p.kind === "file")
      ? "file"
      : sendable.every((p) => p.kind === "folder")
        ? "folder"
        : undefined;
    await addPicked(paths, kind);
  };
  const deviceFilesInput = useRef<HTMLInputElement>(null);
  const deviceFolderInput = useRef<HTMLInputElement>(null);
  const onDeviceInput = (ev: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(ev.currentTarget.files ?? []);
    ev.currentTarget.value = "";
    if (files.length > 0) void addFromDevice(picksFromInput(files));
  };

  // The web UI gets the browser's own file drop instead: files and folders go up to the server
  // the engine runs on, then into this folder like any picked file.
  const [browserDropOver, setBrowserDropOver] = useState(false);
  const browserDrop = !isTauriEnv()
    ? {
        onDragOver: (ev: React.DragEvent) => {
          if (!canDropHere || !ev.dataTransfer.types.includes("Files")) return;
          ev.preventDefault();
          ev.dataTransfer.dropEffect = "copy";
          if (!browserDropOver) setBrowserDropOver(true);
        },
        onDragLeave: (ev: React.DragEvent) => {
          if (ev.currentTarget === ev.target) setBrowserDropOver(false);
        },
        onDrop: (ev: React.DragEvent) => {
          if (!ev.dataTransfer.types.includes("Files")) return;
          ev.preventDefault();
          setBrowserDropOver(false);
          if (!canDropHere) return;
          // The items are only readable while the event lasts: take them now, read them after.
          const items = droppedItems(ev.dataTransfer);
          void (async () => {
            let picks: DevicePick[];
            try {
              picks = await picksFromDrop(items);
            } catch (e) {
              setActionError(humanizeCaught(e));
              return;
            }
            await addFromDevice(picks);
          })();
        },
      }
    : {};
  const dropActive = webviewDropActive || browserDropOver;

  /** Upload picked files and folders (local or on a saved server) into this folder.
   *
   *  Every name already here is settled first (Skip / Keep both / Replace, see
   *  state/fsUploadPlan), against a fresh listing: the run that follows cannot stop to ask.
   *  Two or more local files then go up as ONE job, a folder as its own job, all of it one
   *  run (one task, one progress bar, one Cancel). `kind`: what the picker returned, when it
   *  only returns one kind (a drop is asked about). */
  const addPicked = async (
    picked: string[],
    kind?: "file" | "folder",
    // What each pick is, when the caller has listed it already (the two panes, #952).
    known?: FsPickedItem[],
  ) => {
    if (picked.length === 0) return;
    setActionError(null);
    // Another PS5's tab can come to the front while this waits: it goes on for the console and
    // folder it was started in, and a question waits there (an open one answers Cancel).
    const addr = consoleAddr(host);
    const destDir = path;
    const items = known ?? (await kindsOf(picked, pathKind, kind));
    let existing: Awaited<ReturnType<typeof fsListDir>>;
    try {
      existing = await fsListDir(addr, destDir);
    } catch (e) {
      // Never plan against a stale or empty listing: a name missed here would be overwritten
      // without asking.
      const raw = e instanceof Error ? e.message : String(e);
      setActionError(humanizePs5Error(raw) || raw);
      return;
    }
    const taken = new Map<string, FsExistingEntry>(existing.map((e) => [nameKey(e.name), e]));
    for (const e of fsUploadReservations(host, destDir)) {
      if (!taken.has(nameKey(e.name))) taken.set(nameKey(e.name), e);
    }
    const plannedExisting = [...taken.values()];
    const plan = await planFsUpload(items, plannedExisting, askConflict, generateTxIdHex);
    if (!plan || plan.steps.length === 0) return;
    enqueueFsUpload(
      { host, addr, destDir, srcPaths: [], steps: plan.steps },
      {
        ...fsUploadDeps,
        onFailed: (raw) =>
          pushNotification(
            "error",
            withConsolePrefix(
              host,
              tr("notif_fs_upload_failed", undefined, "Copy to PS5 failed"),
            ),
            { body: humanizePs5Error(raw) || raw },
          ),
      },
      plannedExisting,
    );
  };

  /** Row action: overwrite one existing file with a local one. */
  const replaceEntry = async (entry: DirEntry) => {
    const picked = await pickPath({
      purpose: "files-upload",
      mode: "file",
      title: tr(
        "fs_replace_dialog_title",
        { name: entry.name },
        'Pick the file to replace "{name}" with',
      ),
    });
    if (typeof picked !== "string") return;
    const ok = await confirmDialog({
      title: tr("fs_replace_confirm_title", undefined, "Replace this file?"),
      message: tr(
        "fs_replace_confirm_body",
        { name: entry.name },
        '"{name}" will be overwritten and the old contents are gone for good. If this is inside a mounted game image, a bad file can stop the game booting.',
      ),
      confirmLabel: tr("fs_replace_confirm_ok", undefined, "Replace"),
      destructive: true,
    });
    if (!ok) return;
    await runUpload([picked], entry.name);
  };

  // Bulk: delete all selected entries. Best-effort — surfaces the first
  // error but continues so a batch where one item fails doesn't abort
  // the rest.
  const runBulkDelete = async () => {
    // Single-flight PER CONSOLE: refuse if THIS console already has a bulk
    // op running. Without this, a tab-switch + return + click sequence could
    // double-fire since the runner is async and outlives the original event.
    // Other consoles are unaffected — they run their own ops concurrently.
    if (fsBulk.op !== null) return;
    const names = [...selected];
    if (names.length === 0) return;
    if (await refusedByLease(names.map((n) => joinPath(path, n)))) return;
    const kraken = await krakenWarning(names);
    const ok = await confirmDialog({
      title: tr(
        "fs_bulk_delete_confirm_title",
        { count: names.length },
        `Delete ${names.length} item${names.length === 1 ? "" : "s"}?`,
      ),
      message:
        (await onDriveLine(path)) +
        tr(
          "fs_bulk_delete_confirm_body",
          { path },
          `Removes from ${path}. This can't be undone.`,
        ) + kraken,
      confirmLabel: tr("delete", undefined, "Delete"),
      destructive: true,
    });
    if (!ok) return;
    // Asked again: a move dropped on a folder may have started while the question was up.
    if (fsBulk.op !== null) return;
    setActionError(null);
    fsBulk.begin({
      op: "delete",
      total: names.length,
      fromPath: path,
      toPath: "",
    });
    let result: { firstError: string | null } = { firstError: null };
    try {
      // Snapshot the per-name sizes from the current entries listing
      // so the busy banner can show "deleting 1.17 GiB foo.ffpkg"
      // even for items the user picked from the directory before
      // this op started — list_dir already gave us sizes; re-stat
      // would be a wasted round trip.
      const sizeByName = new Map<string, number>(
        (entries ?? []).map((e) => [e.name, e.size]),
      );
      const addr = consoleAddr(host);
      // Same op_id-tracked deleter shape as the cut/copy/paste loop:
      // mint a fresh 64-bit op_id per item, register it with the
      // bulk-op store, spawn a parallel poller that scrapes
      // FS_OP_STATUS into currentBytesCopied, and a separate cancel
      // watcher that fires FS_OP_CANCEL when the Stop button flips
      // the store's flag. The actual fsDelete call awaits at the
      // bottom — when it returns (or throws "cancelled" on user
      // stop), the finally block tears both watchers down. A
      // small-file-heavy game folder (PPSA01342: 223k files) takes
      // minutes; without the poller the user would stare at a static
      // banner for that whole time.
      result = await runBulkDeleteLoop({
        names,
        basePath: path,
        sizeByName,
        joinPath,
        deleter: async (itemPath) => {
          const opId = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
          fsBulk.setCurrentOpId(opId);
          let pollerStopped = false;
          const pollerDone = (async () => {
            await new Promise((r) => setTimeout(r, 250));
            while (!pollerStopped) {
              try {
                const snap = await fsOpStatus(addr, opId);
                fsBulk.setCurrentBytesCopied(snap.bytes_copied);
                // Directory-tree deletes start with currentSize=null
                // (list_dir doesn't surface dir sizes); the payload's
                // recursive_size pre-walk fills total_bytes — sync it
                // back so the banner can render a percentage.
                if (
                  snap.total_bytes > 0 &&
                  fsBulk.currentSize !== snap.total_bytes
                ) {
                  fsBulk.setProgress({
                    done: fsBulk.done,
                    currentPath: fsBulk.currentPath,
                    currentName: fsBulk.currentName,
                    currentSize: snap.total_bytes,
                  });
                  fsBulk.setCurrentBytesCopied(snap.bytes_copied);
                }
              } catch {
                // A 404 ("not in flight") arrives before the engine has registered the
                // op as well as after it ends, and a blip throws too. None of them may
                // end the poller: it stops when the delete call returns.
              }
              await new Promise((r) => setTimeout(r, 500));
            }
          })();
          const cancelWatcher = (async () => {
            while (!pollerStopped) {
              if (fsBulk.cancelRequested) {
                try {
                  await fsOpCancel(addr, opId);
                } catch (e) {
                  // Best effort — even if cancel RPC fails, the
                  // payload's rm_rf_op will exit on the next
                  // between-entries check and the loop will see
                  // cancelRequested in shouldCancel. But on a
                  // single huge file the between-iterations check
                  // never fires, so a lost cancel feels like Stop
                  // doesn't work. Greppable warn so we know when.
                  console.warn("fsOpCancel (delete) failed:", e);
                }
                break;
              }
              await new Promise((r) => setTimeout(r, 200));
            }
          })();
          try {
            await fsDelete(addr, itemPath, opId);
            audit("fs_delete", withConsolePrefix(host, itemPath));
          } catch (e) {
            // Engine maps payload's "fs_delete_cancelled" to HTTP 409
            // → fsDelete throws an Error containing "cancelled". The
            // user already requested cancel (cancelRequested=true);
            // swallow so bulkDelete doesn't count this as a failure.
            // The next iteration's shouldCancel guard breaks the loop.
            const msg = e instanceof Error ? e.message : String(e);
            if (!msg.includes("cancelled")) throw e;
          } finally {
            pollerStopped = true;
            await Promise.allSettled([pollerDone, cancelWatcher]);
            fsBulk.setCurrentOpId(null);
          }
        },
        onProgress: (p) => fsBulk.setProgress(p),
        shouldCancel: () => fsBulk.cancelRequested,
      });
    } finally {
      // Always release this console's bulk-op slot, even if a sync error in
      // the loop body throws. Without this finally, an exception would leave
      // op !== null in this console's slot, and the per-console single-flight
      // guard would permanently block future bulk ops on this console until
      // reload.
      fsBulk.end(result.firstError);
      if (result.firstError) {
        pushNotification(
          "error",
          withConsolePrefix(
            host,
            tr(
              "notif_fs_bulk_op_failed",
              undefined,
              "File operation finished with errors",
            ),
          ),
          { body: result.firstError },
        );
      }
    }
    if (result.firstError) setActionError(result.firstError);
    await refresh();
  };

  // Cut / Copy: stage selection into the shared clipboard. Clears local
  // selection so the UI reflects that the items are "in flight" via
  // the toolbar instead of by highlighting.
  // ── File-manager browsing: sort columns, keyboard, row menu, typed path ──
  const [sort, setSort] = useState<SortState>({ key: "name", desc: false });
  // Folder sizes already known (#974): measured on request, by What takes space?, or by a transfer.
  // Fetched once per listing; nothing is measured unless asked.
  const sizesAddr = host?.trim() ? consoleAddr(host) : null;
  const { sizes: folderSizes, queue: measureQueue } = useFolderSizes(sizesAddr, path, entries);
  // (Kept per console and folder, so these are always the open folder's.)
  const sizeChildren = folderSizes?.children;
  const sortedEntries = useMemo(
    () =>
      entries
        ? sortEntries(entries, sort, (name) => knownFolderBytes(sizeChildren, name))
        : [],
    [entries, sort, sizeChildren],
  );
  const measuringHere = queueActive(measureQueue);
  /** Measure these folders of the open one, in the background. */
  const measureFolders = (names: string[]) => {
    if (!sizesAddr || names.length === 0) return;
    useFolderSizesStore
      .getState()
      .measure(sizesAddr, names.map((n) => joinPath(path, n)))
      .catch((e) =>
        pushNotification("error", tr("fs_measure_failed", undefined, "Could not measure the folder size"), {
          body: humanizeCaught(e),
        }),
      );
  };
  const measureAllHere = () => {
    if (!sizesAddr) return;
    useFolderSizesStore
      .getState()
      .measureAllIn(sizesAddr, path)
      .catch((e) =>
        pushNotification("error", tr("fs_measure_failed", undefined, "Could not measure the folder size"), {
          body: humanizeCaught(e),
        }),
      );
  };
  const stopMeasuring = () => {
    if (!sizesAddr) return;
    useFolderSizesStore
      .getState()
      .cancel(sizesAddr)
      .catch(() => {});
  };
  // A folder can hold 100,000 entries: only those near the screen are rendered.
  const rowsListRef = useRef<HTMLUListElement | null>(null);
  // The phone layout (#936).
  const phone = usePhoneLayout();
  // Two panes (#952): a wide window with a mouse only; a phone or a tablet keeps the one list.
  const wideEnough = useMediaQuery(TWO_PANES_QUERY);
  const [twoPanesWanted, setTwoPanesWanted] = useState(readTwoPanes);
  const twoPanes = wideEnough && twoPanesWanted && !phone;
  const { start: rowsStart, end: rowsEnd, before: rowsBefore, after: rowsAfter, scrollToRow } = useWindowedRows(
    sortedEntries.length,
    rowsListRef,
    // On a phone the list scrolls by itself under the header (FilesColumn).
    phone && view === null,
  );
  useEffect(() => {
    scrollToEntry.current = (name) => scrollToRow(sortedEntries.findIndex((e) => e.name === name));
  }, [scrollToRow, sortedEntries]);
  // "Send to another console…" (#433): the items waiting for a console and folder.
  const [sendItems, setSendItems] = useState<SendItem[] | null>(null);
  // The console's own Files page: its pinned folders, and "Show on console".
  const consolePins = useConsolePins(host, payloadStatus === "up");
  const { toast } = useToast();
  const otherConsoles = useRosterStore(
    (s) => s.profiles.filter((p) => hostOf(p.host) !== hostOf(host)).length,
  );
  const startSend = (list: DirEntry[] = selectedEntries) => {
    if (list.length === 0) return;
    setSendItems(
      list.map((e) => ({
        path: joinPath(path, e.name),
        name: e.name,
        size: e.kind === "dir" ? 0 : e.size,
        isDir: e.kind === "dir",
      })),
    );
  };
  // "Install on another console…" (#1439): the package waiting for the PS5 that installs it.
  const [installElsewhere, setInstallElsewhere] = useState<{ name: string; path: string; size: number } | null>(null);
  /** The menu item for `entry`, beside Send to another console…; none for what can't be installed. */
  const installElsewhereItem = (entry: DirEntry | undefined): RowMenuItem[] =>
    entry && offersInstallElsewhere(entry, entries ?? [], otherConsoles)
      ? [
          {
            icon: PackagePlus,
            label: tr("fs_install_on_action", undefined, "Install on another console…"),
            run: () =>
              setInstallElsewhere({
                name: entry.name,
                path: joinPath(path, entry.name),
                size: splitPkgBytes(entry.name, entry.size, entries ?? []),
              }),
          },
        ]
      : [];
  const confirmInstallElsewhere = (target: string) => {
    const pkg = installElsewhere;
    setInstallElsewhere(null);
    if (!pkg) return;
    setSelected(new Set());
    // Its row in the target's queue says how it goes and ends, and stops it.
    void pkgLibraryStore(target)
      .getState()
      .installStream(consoleFilePath(hostOf(host), pkg.path), target, { displayName: pkg.name, sizeBytes: pkg.size });
    const name = profileNameForAddr(target, useRosterStore.getState().profiles) || target;
    pushNotification("info", tr("fs_send_queued", { n: 1, name }, `1 queued for ${name}`), {
      link: queueLinkFor(target, host),
    });
  };
  const confirmSend = (target: string, _destDir: string, dests: string[]) => {
    const items = sendItems ?? [];
    setSendItems(null);
    if (items.length === 0) return;
    setSelected(new Set());
    queueConsoleSend(host, target, items, dests);
    const name = profileNameForAddr(target, useRosterStore.getState().profiles) || target;
    pushNotification(
      "info",
      tr("fs_send_queued", { n: items.length, name }, `${items.length} queued for ${name}`),
      { link: queueLinkFor(target, host) },
    );
  };
  // "Move to…": the items waiting for a destination, or null when the dialog is closed.
  const [moveItems, setMoveItems] = useState<MoveItem[] | null>(null);
  const startMove = (list: DirEntry[] = selectedEntries) => {
    if (list.length === 0) return;
    setMoveItems(list.map((e) => ({ path: joinPath(path, e.name), name: e.name, size: e.kind === "dir" ? null : e.size })));
  };
  // The PS5 gives a folder's size as 0: Move to… uses the known (measured) one, and has the rest
  // measured when it needs them, stopped again when it closes.
  const moveAsked = useRef<string[]>([]);
  const moveItemsNow = useMemo(
    () =>
      moveItems?.map((i): MoveItem => {
        if (i.size !== null) return i;
        const known = knownFolderSize(sizeChildren, i.name);
        if (known) return { ...i, size: known.bytes, atLeast: known.partial };
        const st = folderSizeState(i.path, undefined, measureQueue).kind;
        return { ...i, measuring: st === "running" || st === "queued" };
      }) ?? null,
    [moveItems, sizeChildren, measureQueue],
  );
  const measureForMove = (paths: string[]) => {
    // One the user had measured already waits in the queue: not asked for, and not stopped, here.
    const ask = paths.filter((p) => folderSizeState(p, undefined, measureQueue).kind === "unknown");
    if (!sizesAddr || ask.length === 0) return;
    moveAsked.current = ask;
    // An engine that can't: the dialog says the size isn't known.
    useFolderSizesStore.getState().measure(sizesAddr, ask).catch(() => {});
  };
  const stopMoveMeasuring = () => {
    const asked = moveAsked.current;
    moveAsked.current = [];
    if (sizesAddr && asked.length > 0) useFolderSizesStore.getState().cancel(sizesAddr, asked).catch(() => {});
  };
  const closeMove = () => {
    stopMoveMeasuring();
    setMoveItems(null);
  };
  const confirmMove = async (dest: string, create: boolean) => {
    const items = moveItems ?? [];
    closeMove();
    if (items.length === 0) return;
    if (create) {
      try {
        await fsMkdir(consoleAddr(host), dest);
      } catch (e) {
        setActionError(humanizeCaught(e));
        return;
      }
    }
    rememberDestination(hostOf(host), dest);
    setSelected(new Set());
    const byPath = new Map((entries ?? []).map((e) => [joinPath(path, e.name), e]));
    void runPaste(dest, {
      op: "cut",
      items: items.map((i) => ({
        path: i.path,
        name: i.name,
        size: i.size ?? 0,
        kind: byPath.get(i.path)?.kind === "dir" ? "dir" : "file",
      })),
      sourceLabel: path,
    });
  };
  // Drag rows onto a folder (or a breadcrumb) to move them there, like the console's own web
  // file manager (Reddit ask). The move is the same cut-and-paste as Move to…, so a drop on
  // another drive copies and then removes. In the desktop app a drag takes the rows out to this
  // computer instead (files and folders, copied), and holding Alt/Option moves them here.
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  // The Windows app's window takes every drag for its own file drop (uploads), so no in-page
  // drag reaches a row there: offer none rather than one that does nothing.
  const dragMoveWorks = !(isTauriEnv() && isWindows());
  const dragStart = (e: DirEntry, isSelected: boolean) => (ev: React.DragEvent) => {
    const names = isSelected ? [...selected] : [e.name];
    if (canDragOut && !(ev.altKey && dragMoveWorks)) {
      ev.preventDefault();
      const byName = new Map((entries ?? []).map((x) => [x.name, x]));
      dragOut(
        {
          addr: consoleAddr(host),
          items: names
            .map((n) => byName.get(n))
            .filter((x): x is DirEntry => !!x && (x.kind === "file" || x.kind === "dir"))
            .map((x) => ({
              remotePath: joinPath(path, x.name),
              kind: x.kind === "dir" ? ("dir" as const) : ("file" as const),
              size: x.kind === "dir" ? 0 : x.size,
              mtime: x.mtime,
            })),
          unsafeRead: systemFileRead,
        },
        tr,
      );
      return;
    }
    if (!dragMoveWorks) {
      ev.preventDefault();
      return;
    }
    ev.dataTransfer.setData(FS_DRAG_MIME, fsDragPayload({ host: hostOf(host), path }, names));
    ev.dataTransfer.effectAllowed = "move";
  };
  const dropProps = (dest: string) => ({
    onDragOver: (ev: React.DragEvent) => {
      if (!ev.dataTransfer.types.includes(FS_DRAG_MIME)) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
      if (dropTarget !== dest) setDropTarget(dest);
    },
    onDragLeave: () => setDropTarget((cur) => (cur === dest ? null : cur)),
    onDrop: (ev: React.DragEvent) => {
      const raw = ev.dataTransfer.getData(FS_DRAG_MIME);
      setDropTarget(null);
      if (!raw) return;
      ev.preventDefault();
      // Only this pane's own drag: one from another tab or pane names another folder's rows.
      const names = fsDragNames(raw, { host: hostOf(host), path });
      if (!names) return;
      const byName = new Map((entries ?? []).map((x) => [x.name, x]));
      const items = names
        .map((n) => byName.get(n))
        .filter((x): x is DirEntry => !!x)
        .map((x) => ({
          path: joinPath(path, x.name),
          name: x.name,
          size: x.size,
          kind: x.kind === "dir" ? ("dir" as const) : ("file" as const),
        }))
        // Never into itself or below itself, and never where it already is.
        .filter((i) => dest !== i.path && !dest.startsWith(`${i.path}/`) && dest !== path);
      if (items.length === 0) return;
      setSelected(new Set());
      void runPaste(dest, { op: "cut", items, sourceLabel: path });
    },
  });
  // Set permissions to 777 (folders recursively): what games and payload folders need to be
  // readable and runnable, and what users reached for an FTP client to do (#411).
  const [chmodBusy, setChmodBusy] = useState(false);

  // Decompressing a .ffpfsc on the console (#453): one at a time, followed by its op id.
  // The run lives in a store for the console (state/fsArchiveOp), so the banner and Stop are
  // here again after leaving Files and coming back.
  const unpackOp = useFsArchiveOpStore((s) => archiveOpsForHost(s, host).unpack);
  const extractOp = useFsArchiveOpStore((s) => archiveOpsForHost(s, host).extract);
  const fsArchive = fsArchiveOpHandle(host);
  // A run that ended while this screen was away (or hidden) changed the folder: list it again.
  const archiveChanged = useFsArchiveOpStore((s) => archiveOpsForHost(s, host).changed);
  const archiveSeenRef = useRef(archiveChanged);
  useEffect(() => {
    if (archiveSeenRef.current === archiveChanged) return;
    archiveSeenRef.current = archiveChanged;
    void refresh();
  }, [archiveChanged, refresh]);
  const runUnpack = async (entry: DirEntry) => {
    if (!host?.trim() || fsArchive.current("unpack")) return;
    const src = joinPath(path, entry.name);
    const ok = await confirmDialog({
      title: tr("fs_unpack_confirm_title", { name: entry.name }, `Decompress "${entry.name}"?`),
      message: tr(
        "fs_unpack_confirm_body",
        undefined,
        "The console writes the game image inside it next to it, under the image's own name, and keeps this file. The drive needs room for the whole image, and it takes about as long as reading the image once. Close the game first if it is this one.",
      ),
      confirmLabel: tr("fs_unpack_confirm_label", undefined, "Decompress"),
    });
    if (!ok) return;
    const addr = consoleAddr(host);
    const opId = fsArchive.begin("unpack", entry.name);
    if (opId === null) return;
    const task = beginTask({
      kind: "fs-unpack",
      origin: "files",
      label: tr("fs_task_decompress", { name: entry.name }, "Decompress {name}"),
      consoleId: host.trim(),
    });
    let stopped = false;
    const poller = (async () => {
      while (!stopped) {
        try {
          const snap = await fsOpStatus(addr, opId);
          if (snap.total_bytes > 0) {
            fsArchive.setProgress("unpack", opId, snap.bytes_copied, snap.total_bytes);
            task.report({
              progress: { current: snap.bytes_copied, total: snap.total_bytes, unit: "bytes" },
            });
          }
        } catch {
          // Not registered yet, or already finished: the unpack call below decides.
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();
    try {
      const out = await fsUnpack(addr, src, opId);
      task.done();
      pushNotification(
        "success",
        withConsolePrefix(host, tr("fs_unpack_done", { name: entry.name }, `Decompressed ${entry.name}`)),
        { body: out.path },
      );
      fsArchive.touch();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("cancelled")) {
        task.done();
      } else {
        task.fail(e);
        pushNotification(
          "error",
          withConsolePrefix(host, tr("fs_unpack_failed", { name: entry.name }, `Couldn't decompress ${entry.name}`)),
          { body: humanizePs5Error(msg) || msg },
        );
      }
    } finally {
      stopped = true;
      await poller;
      fsArchive.end("unpack", opId);
    }
  };
  const stopUnpack = async () => {
    if (!unpackOp || !host?.trim()) return;
    fsArchive.setStopping("unpack");
    try {
      await fsOpCancel(consoleAddr(host), unpackOp.opId);
    } catch {
      // The helper also stops between blocks once the call above ends.
    }
  };
  // Extracting an archive on the console (the helper's extractor payload): one at a time,
  // followed by its op id like a decompress. The dialog asks where and how; a password-protected
  // archive reopens it for the password and runs again with the same choice.
  const [extractAsk, setExtractAsk] = useState<{
    entry: DirEntry;
    dir: string;
    passwordAsk: "required" | "wrong" | null;
    choice: ExtractChoice | null;
    after?: ExtractAfter;
  } | null>(null);
  // Move to and Extract show each drive's free space and say whether the items fit: they open
  // on a reading of now, not one from before a job running elsewhere filled the drive.
  const spaceDialogOpen = moveItems !== null || extractAsk !== null;
  useEffect(() => {
    if (spaceDialogOpen) void refreshVolumes(host, { maxAgeMs: DIALOG_FRESH_MS });
  }, [spaceDialogOpen, host]);
  const extractNameTaken = (n: string) => !!entries?.some((e) => e.name === n);
  const runExtract = async (
    entry: DirEntry,
    dir: string,
    choice: ExtractChoice,
    after: ExtractAfter = { deleteArchive: false },
  ) => {
    if (!host?.trim() || fsArchive.current("extract")) return;
    const src = joinPath(dir, entry.name);
    const dest = extractDest(choice);
    const addr = consoleAddr(host);
    const opId = fsArchive.begin("extract", entry.name);
    if (opId === null) return;
    const task = beginTask({
      kind: "fs-extract",
      origin: "files",
      label: tr("fs_task_extract", { name: entry.name }, "Extract {name}"),
      consoleId: host.trim(),
    });
    let stopped = false;
    const poller = (async () => {
      while (!stopped) {
        try {
          const snap = await fsOpStatus(addr, opId);
          if (snap.total_bytes > 0) {
            fsArchive.setProgress("extract", opId, snap.bytes_copied, snap.total_bytes);
            task.report({
              progress: { current: snap.bytes_copied, total: snap.total_bytes, unit: "bytes" },
            });
          }
        } catch {
          // Not registered yet, or already finished: the extract call below decides.
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();
    try {
      const out = await fsExtract(addr, src, dest, opId, {
        password: choice.password || undefined,
        merge: choice.merge,
        replace: choice.replace,
        top: choice.top,
        ...(after.freeArchive ? { free: true } : {}),
      });
      task.done();
      // Another folder than the archive's: offer it again next time, under Recent.
      if (choice.parent !== dir) rememberDestination(hostOf(host), choice.parent);
      const extra = [
        out.skipped > 0
          ? tr("fs_extract_done_skipped", { n: out.skipped }, `${out.skipped} files already there were skipped.`)
          : "",
        out.unsafe > 0
          ? tr("fs_extract_done_unsafe", { n: out.unsafe }, `${out.unsafe} entries with unsafe paths were not extracted.`)
          : "",
        out.links > 0
          ? tr("fs_extract_done_links", { n: out.links }, `${out.links} links or special files were not extracted.`)
          : "",
      ].filter(Boolean);
      const into = out.path || dest;
      // Delete the archive only when everything came out of it.
      let deleted = false;
      if (after.deleteArchive && archiveFullyExtracted(out)) {
        try {
          await fsDelete(addr, src);
          deleted = true;
        } catch (e) {
          extra.push(
            tr("fs_extract_delete_failed", { error: humanizePs5Error(String(e)) || String(e) }, `The archive could not be deleted: ${String(e)}`),
          );
        }
      } else if (after.deleteArchive) {
        extra.push(tr("fs_extract_kept_archive", undefined, "The archive was kept, since not every entry came out."));
      }
      if (deleted) extra.push(tr("fs_extract_deleted", undefined, "The archive was deleted."));
      if (after.freeArchive && out.partsFreed > 0)
        extra.push(
          tr("fs_extract_freed", { size: formatBytes(out.bytesFreed) }, `The archive was deleted as it unpacked (${formatBytes(out.bytesFreed)} freed).`),
        );
      // What came out decides the next step: packages to install, or a game folder to register.
      // Not for Extract here: the folder held other things before.
      const next = choice.here ? { packages: 0, game: false } : await extractedNext(addr, into);
      if (next.packages > 0)
        extra.push(
          tr("fs_extract_next_pkgs_v2", { n: next.packages }, `It holds ${next.packages} package(s): install them from Upload & Install, or from their row here.`),
        );
      else if (next.game)
        extra.push(tr("fs_extract_next_game", undefined, "It is a game folder: open the game in Games and use Add to home screen to put it on the PS5's home screen."));
      pushNotification(
        "success",
        withConsolePrefix(host, tr("fs_extract_done", { name: entry.name }, `Extracted ${entry.name}`)),
        {
          body: [
            tr("fs_extract_done_body", { n: out.files, path: into }, `${out.files} files into ${into}`),
            ...extra,
          ].join(" "),
          link: filesLink(host, into),
        },
      );
      fsArchive.touch();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Part of the archive is gone (it was deleted as it unpacked): never a quiet stop, and the
      // folder with everything unpacked so far is one click away.
      const gone = partlyFreed(msg);
      if (msg.includes("cancelled") && !gone) {
        task.done();
        fsArchive.touch();
      } else if (needsPassword(msg)) {
        // Not a failure yet: ask for the password and run again with the same choice.
        task.done();
        setExtractAsk({
          entry,
          dir,
          passwordAsk: extractCause(msg) === "fs_extract_wrong_password" ? "wrong" : "required",
          choice,
          after,
        });
      } else {
        task.fail(e);
        pushNotification(
          "error",
          withConsolePrefix(host, tr("fs_extract_failed", { name: entry.name }, `Couldn't extract ${entry.name}`)),
          {
            body: humanizePs5Error(msg) || msg,
            ...(gone ? { link: filesLink(host, gone.folder) } : {}),
          },
        );
        fsArchive.touch();
      }
    } finally {
      stopped = true;
      await poller;
      fsArchive.end("extract", opId);
    }
  };
  const stopExtract = async () => {
    if (!extractOp || !host?.trim()) return;
    fsArchive.setStopping("extract");
    try {
      await fsOpCancel(consoleAddr(host), extractOp.opId);
    } catch {
      // The helper also stops the extractor once the call above ends.
    }
  };
  const runChmod777 = async (list: DirEntry[] = selectedEntries) => {
    if (list.length === 0 || chmodBusy) return;
    setChmodBusy(true);
    setActionError(null);
    const failed: string[] = [];
    for (const e of list) {
      try {
        await fsChmod(consoleAddr(host), joinPath(path, e.name), "0777", e.kind === "dir");
      } catch (err) {
        failed.push(`${e.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setChmodBusy(false);
    if (failed.length > 0) {
      setActionError(failed.join(" · "));
      pushNotification(
        "error",
        withConsolePrefix(host, tr("fs_chmod_failed", undefined, "Couldn't set permissions")),
        { body: failed.join(" · ") },
      );
    } else {
      pushNotification(
        "success",
        withConsolePrefix(
          host,
          tr("fs_chmod_done", { count: list.length }, `Permissions set to 777 on ${list.length} item(s)`),
        ),
      );
      setSelected(new Set());
    }
    await refresh();
  };
  // `entry` is null for a right-click on the list's empty space: the folder
  // itself, so the menu offers what applies to it (New folder, Paste, Refresh).
  const [rowMenu, setRowMenu] = useState<{
    x: number;
    y: number;
    entry: DirEntry | null;
  } | null>(null);
  // The phone layout's ⋮ menu of one row: which row (by folder + name, so a
  // listing that changes under it simply drops it) and the ⋮ button's box.
  const [actionsMenu, setActionsMenu] = useState<{
    path: string;
    name: string;
    anchor: { left: number; right: number; top: number; bottom: number };
  } | null>(null);
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const recentPaths = useRecentPathsStore((s) => s.paths);

  const openEntry = (e: DirEntry) => {
    if (e.kind === "dir") setPath(joinPath(path, e.name));
    // A payload on the PS5 offers to run it (#1173), asking first.
    else if ((e.kind === "file" || e.kind === "link") && host && isConsolePayloadName(e.name)) void runLoadPayload(e);
    else viewEntry(e);
  };
  const startRename = (name: string) => {
    setRenaming(name);
    setRenameDraft(name);
  };
  const copyEntryPath = async (e: DirEntry) => {
    const ok = await writeClipboard(joinPath(path, e.name));
    if (!ok)
      setActionError(
        tr(
          "fs_copy_path_failed",
          undefined,
          "Couldn't copy the path to the clipboard.",
        ),
      );
  };

  const stageClipboard = (
    op: "cut" | "copy",
    list: DirEntry[] = selectedEntries,
  ) => {
    const items: ClipboardItem[] = list.map((e) => ({
      path: joinPath(path, e.name),
      name: e.name,
      size: e.size,
      kind: e.kind === "dir" ? "dir" : "file",
    }));
    if (items.length === 0) return;
    clipboard.set(op, items, path);
    // Selecting is done: on a phone the staged items' bar takes the selection's place.
    setSelected(new Set());
    setSelectMode(false);
  };

  // Paste: apply clipboard.op to every item, pasting into `path`.
  //
  // Failure modes tracked explicitly:
  //   - `errors[]`: any item that didn't succeed cleanly. Shown to the
  //     user so they see exactly which items failed and why.
  //   - `duplicated[]`: cut+EXDEV fallback did copy but couldn't delete
  //     the source. The file now lives in both places — flagged
  //     distinctly so the user knows it's not a silent loss.
  //
  // Clipboard clears only when every cut succeeded cleanly. Any
  // failure keeps the clipboard so the user can retry (maybe after
  // freeing space or fixing permissions).
  const runPaste = async (
    into: string = path,
    // Move to… hands its selection straight in, so it never touches the clipboard.
    staged?: { op: "cut" | "copy"; items: ClipboardItem[]; sourceLabel: string },
  ) => {
    // Single-flight guard PER CONSOLE: same rationale as runBulkDelete.
    if (fsBulk.op !== null) return;
    const op = staged ? staged.op : clipboard.op;
    const pasted = staged ? staged.items : clipboard.items;
    const sourceLabel = staged ? staged.sourceLabel : clipboard.sourceLabel;
    if (pasted.length === 0 || !op) return;
    // An item pasted where it already is would be offered "Replace" against itself, and a
    // folder cannot go into itself: those are left out and named, the rest go on.
    const plan = planPaste(pasted, into);
    const items = plan.ok;
    const refused = [
      ...plan.intoItself.map(
        (i) =>
          `${i.name}: ${tr("fs_move_into_itself", undefined, "A folder can't be moved into itself.")}`,
      ),
      ...plan.same.map((i) =>
        tr(
          "fs_move_exists",
          { name: i.name },
          `"${i.name}" is already there, so nothing was replaced. Pick another name or delete it first.`,
        ),
      ),
    ];
    if (items.length === 0) {
      setActionError(refused.join(" · "));
      return;
    }
    // A move changes its sources: none may be in use elsewhere.
    if (op === "cut" && (await refusedByLease(items.map((i) => i.path)))) return;

    // Name conflicts: the payload refuses to touch an existing destination
    // unless we explicitly ask it to merge, so find the collisions up front
    // and let the user decide once for the whole paste. Before this, pasting
    // a file over one that already existed just failed with
    // `fs_copy_dest_exists` and no way forward.
    // Pasting into a subfolder (the row menu's "Paste into"): its own listing decides the
    // conflicts, not the folder on screen.
    const existingNames =
      into === path
        ? new Set((entries ?? []).map((e) => e.name))
        : new Set(
            (await fsListDir(consoleAddr(host), into).catch(() => [])).map(
              (e) => e.name,
            ),
          );
    const conflicts = items.filter((i) => existingNames.has(i.name));
    let overwrite = false;
    if (conflicts.length > 0) {
      const names = conflicts
        .slice(0, 6)
        .map((c) => c.name)
        .join(", ");
      const more =
        conflicts.length > 6 ? ` ${moreLine(conflicts.length - 6)}` : "";
      overwrite = await confirmDialog({
        title: tr(
          "fs_paste_conflict_title",
          { count: conflicts.length },
          conflicts.length === 1
            ? `"${conflicts[0].name}" already exists here`
            : `${conflicts.length} items already exist here`,
        ),
        message: tr(
          "fs_paste_conflict_body",
          { names: names + more },
          `Replace ${names}${more}?\n\nFolders are merged, not emptied: files inside them that you aren't pasting are left exactly as they are. Files with the same name are overwritten, and that can't be undone.`,
        ),
        confirmLabel: tr("fs_paste_conflict_ok", undefined, "Replace"),
        destructive: true,
      });
      if (!overwrite) return;
    }
    // Asked again after the awaits above: two drops in a row (each waiting on its folder's
    // listing) both passed the first check, and two loops on one console share one progress
    // state, so the first to finish hid the banner and Stop of the other.
    if (fsBulk.op !== null) return;
    setActionError(null);
    fsBulk.begin({
      op: op === "cut" ? "paste-move" : "paste-copy",
      total: items.length,
      fromPath: sourceLabel ?? "",
      toPath: into,
    });
    const addr = consoleAddr(host);
    const errors: string[] = [...refused];
    const duplicated: string[] = [];
    // The items that went through cleanly: they leave the clipboard afterwards.
    const done: ClipboardItem[] = [];
    try {
      for (let i = 0; i < items.length; i++) {
        // Between-items cancel check. We *also* drive in-flight
        // cancellation for the current item via FS_OP_CANCEL below
        // — that's what gives a 28 GiB copy a sub-second Stop.
        if (fsBulk.cancelRequested) break;
        const item = items[i];
        const target = joinPath(into, item.name);
        fsBulk.setProgress({
          done: i,
          currentPath: item.path,
          currentName: item.name,
          currentSize: item.size ?? null,
        });
        // Generate a unique 64-bit op_id per item. Math.random() ×
        // 2^53 is plenty of entropy for a session — the payload only
        // needs uniqueness across the at-most-MAX_FS_OPS in-flight
        // copies, not collision-resistance.
        const opId = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
        fsBulk.setCurrentOpId(opId);
        // Spawn a parallel poller that updates byte-progress in the
        // store every 500 ms. The fsCopy/fsMove call below blocks
        // for the full duration of the copy; without this the user
        // would see no progress until the operation completes.
        let pollerStopped = false;
        const pollerDone = (async () => {
          // Initial delay matches the engine's status-call cost so
          // we don't spam an empty payload immediately.
          await new Promise((r) => setTimeout(r, 250));
          while (!pollerStopped) {
            try {
              const snap = await fsOpStatus(addr, opId);
              fsBulk.setCurrentBytesCopied(snap.bytes_copied);
              // Also keep currentSize in sync with the payload's
              // measured total — the directory case starts with
              // size=null but the recursive walk knows the total.
              if (
                snap.total_bytes > 0 &&
                fsBulk.currentSize !== snap.total_bytes
              ) {
                fsBulk.setProgress({
                  done: fsBulk.done,
                  currentPath: fsBulk.currentPath,
                  currentName: fsBulk.currentName,
                  currentSize: snap.total_bytes,
                });
                fsBulk.setCurrentBytesCopied(snap.bytes_copied);
              }
            } catch {
              // Breaking here used to end progress for the whole copy: a 404 arrives
              // before the engine registers the op (the console-ready check runs first)
              // as well as after it ends, and a blip throws too. Keep polling; the
              // poller stops when the copy call returns.
            }
            await new Promise((r) => setTimeout(r, 500));
          }
        })();
        // Hook the Stop button: a separate watcher fires
        // fsOpCancel as soon as the store's flag flips. Distinct
        // from the between-items cancel check — this lets the
        // current 28 GiB copy abort within ~one disk IO.
        const cancelWatcher = (async () => {
          while (!pollerStopped) {
            if (fsBulk.cancelRequested) {
              // Keep asking until the engine says the op took the cancel: an early press
              // lands before the engine has registered the copy, and a single try was
              // lost (the copy ran to the end). The engine also remembers an early
              // cancel, so this converges either way; the loop ends when the copy call
              // returns (`pollerStopped`).
              let acknowledged = false;
              try {
                acknowledged = await fsOpCancel(addr, opId);
              } catch (e) {
                // Best effort — a failed cancel RPC is retried below. On a single
                // 28 GiB file "between items" never fires, so log when this drops.
                console.warn("fsOpCancel (copy) failed:", e);
              }
              if (acknowledged) break;
              await new Promise((r) => setTimeout(r, 300));
              continue;
            }
            await new Promise((r) => setTimeout(r, 200));
          }
        })();
        try {
          if (op === "cut") {
            try {
              await fsMove(addr, item.path, target, opId, overwrite);
            } catch (e) {
              // Cross-filesystem move failure → fall back to copy + delete.
              // The payload emits "fs_move_cross_mount" for EXDEV; matching
              // on substring keeps us resilient to minor wording drift.
              const msg = e instanceof Error ? e.message : String(e);
              if (msg.includes("cross_mount") || msg.includes("EXDEV")) {
                await fsCopy(addr, item.path, target, opId, overwrite);
                // The original goes only once the copy is known whole: a file's size must
                // match before anything is deleted (a short copy used to cost the original).
                const short = await copyIsShort(addr, item, target);
                if (short) {
                  duplicated.push(
                    tr(
                      "fs_move_copy_short",
                      { name: item.name, detail: short },
                      `${item.name}: the copy is incomplete (${short}), so the original was kept.`,
                    ),
                  );
                  continue;
                }
                try {
                  await fsDelete(addr, item.path);
                } catch (delErr) {
                  // Copy succeeded, delete failed. The file exists in
                  // both locations — surface distinctly so the user
                  // knows the move was incomplete, not silently lost.
                  duplicated.push(
                    `${item.name} (copied to ${target}, couldn't remove original: ${
                      delErr instanceof Error ? delErr.message : String(delErr)
                    })`,
                  );
                  // Still where it was, so still staged.
                  continue;
                }
              } else {
                throw e;
              }
            }
          } else {
            await fsCopy(addr, item.path, target, opId, overwrite);
          }
          done.push(item);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // The engine maps the payload's "fs_copy_cancelled" error
          // to a `cancelled` message via HTTP 409. Don't push it
          // into the errors list — the user already knows they
          // cancelled, and a "cancelled" entry would look like a
          // failure in the post-op summary.
          if (!msg.includes("cancelled")) {
            errors.push(
              isMoveExistsError(msg)
                ? moveErrorText(tr, msg, item.name)
                : `${item.name}: ${msg}`,
            );
          }
        } finally {
          pollerStopped = true;
          await Promise.allSettled([pollerDone, cancelWatcher]);
          fsBulk.setCurrentOpId(null);
        }
      }
    } finally {
      const problemMsgs = [...duplicated, ...errors];
      // Always release this console's bulk-op slot so the per-console
      // single-flight guard doesn't strand it with op !== null after a sync
      // error in the loop body.
      fsBulk.end(problemMsgs.length > 0 ? problemMsgs.join(" · ") : null);
      if (problemMsgs.length > 0) {
        pushNotification(
          "error",
          withConsolePrefix(
            host,
            tr(
              "notif_fs_bulk_op_failed",
              undefined,
              "File operation finished with errors",
            ),
          ),
          { body: problemMsgs.join(" · ") },
        );
      }
    }
    const problemMsgs = [...duplicated, ...errors];
    if (problemMsgs.length > 0) {
      setActionError(problemMsgs.join(" · "));
    }
    // What went through leaves the clipboard, a copy as well as a cut (#936): the bar used to
    // stay after a copy had finished, as if there were still something to do. What failed, was
    // refused or was not reached before Stop stays staged, to try again. This console's
    // clipboard: the store's live half belongs to the SELECTED console, which this one may no
    // longer be. (A moved source has left it already: lib/fsPathsGone.)
    if (!staged)
      useFsClipboardStore.getState().drop(
        host,
        done.map((i) => i.path),
      );
    // A word that it is done, which goes by itself (#936).
    const notPasted = pasted.length - done.length;
    if (problemMsgs.length > 0)
      toast({
        tone: "warn",
        message: tr("fs_paste_failed", { count: notPasted }, `Items not pasted: ${notPasted}`),
      });
    else if (done.length > 0)
      toast({
        tone: "success",
        message:
          op === "cut"
            ? tr("fs_paste_done_move", { count: done.length }, `Items moved: ${done.length}`)
            : tr("fs_paste_done_copy", { count: done.length }, `Items copied: ${done.length}`),
      });
    await refresh();
  };

  const [preview, setPreview] = useState<{
    name: string;
    kind: "text" | "image";
    body: string;
    size: number;
  } | null>(null);
  // Lock background scroll while the (inline) file preview is open.
  useScrollLock(!!preview);

  /** Preview a small file inline. Text decodes as UTF-8; .png/.jpg
   *  show as a data URL. Capped at 256 KB; bigger files surface a
   *  "too large to preview" hint. */
  const runPreview = async (entry: DirEntry) => {
    if (entry.kind !== "file") return;
    if (entry.size > 256 * 1024) {
      await alertDialog({
        title: tr("fs_preview_too_large_title", undefined, "Preview too large"),
        message: tr(
          "fs_preview_too_large_body",
          { size: formatBytes(entry.size) },
          `File is ${formatBytes(entry.size)} — preview is capped at 256 KB. Use Download instead.`,
        ),
      });
      return;
    }
    try {
      const { fsReadPreview } = await import("../../api/ps5");
      const remote = joinPath(path, entry.name);
      const r = await fsReadPreview(toMgmtAddr(host), remote);
      const ext = (entry.name.split(".").pop() ?? "").toLowerCase();
      const isImg = ["png", "jpg", "jpeg", "gif", "bmp", "webp"].includes(ext);
      let body: string;
      let kind: "text" | "image";
      if (isImg) {
        const mime =
          ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
        body = `data:${mime};base64,${r.base64}`;
        kind = "image";
      } else {
        // Decode base64 → bytes → UTF-8 (lossy). Replacement
        // characters are fine for text preview; users get the gist.
        const bin = atob(r.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        body = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        kind = "text";
      }
      setPreview({ name: entry.name, kind, body, size: r.size });
    } catch (e) {
      await alertDialog({
        title: tr("fs_preview_failed", undefined, "Preview failed"),
        message: humanizeCaught(e),
      });
    }
  };

  // Verify and CRC32 read the whole file on the console, which takes a while for a big one:
  // the row and a banner say so meanwhile, and a second start on the same file does nothing.
  const [hashing, setHashing] = useState<Record<string, string>>({});
  const hashingRef = useRef(new Set<string>());
  const whileHashing = async <T,>(
    entry: DirEntry,
    work: (remote: string) => Promise<T>,
  ): Promise<{ value: T } | null> => {
    const remote = joinPath(path, entry.name);
    if (hashingRef.current.has(remote)) return null;
    hashingRef.current.add(remote);
    setHashing((h) => ({ ...h, [remote]: entry.name }));
    try {
      return { value: await work(remote) };
    } finally {
      hashingRef.current.delete(remote);
      setHashing((h) => Object.fromEntries(Object.entries(h).filter(([k]) => k !== remote)));
    }
  };

  /** BLAKE3 hash + CRC32 of a single file, side-by-side. Slow but
   *  thorough — call this when you suspect bit-rot or want crypto
   *  strength integrity. */
  const runVerify = async (entry: DirEntry) => {
    if (entry.kind !== "file") return;
    try {
      const { fsBlake3Hash, crc32File } = await import("../../api/ps5");
      const addr = toMgmtAddr(host);
      // Fire both in parallel — BLAKE3 is the slow one (~3s/GiB)
      // and CRC32 should overlap with it.
      const ran = await whileHashing(entry, (remote) =>
        Promise.allSettled([fsBlake3Hash(addr, remote), crc32File(addr, remote)]),
      );
      if (!ran) return;
      const [blake, crc] = ran.value;
      const failed = (what: string, reason: unknown) =>
        tr("fs_verify_part_failed", { what, error: humanizeCaught(reason) }, `${what}: failed (${humanizeCaught(reason)})`);
      const lines: string[] = [entry.name, ""];
      if (blake.status === "fulfilled") {
        lines.push(`BLAKE3: ${blake.value.hash}`);
        lines.push(tr("fs_verify_size", { n: blake.value.size }, `Size: ${blake.value.size} bytes`));
      } else {
        lines.push(failed("BLAKE3", blake.reason));
      }
      if (crc.status === "fulfilled") {
        const hex = (crc.value.crc32 ?? 0)
          .toString(16)
          .padStart(8, "0")
          .toUpperCase();
        lines.push(`CRC32: 0x${hex}`);
      } else {
        lines.push(failed("CRC32", crc.reason));
      }
      await alertDialog({
        title: tr("fs_verify_result", undefined, "Verify result"),
        message: lines.join("\n"),
      });
    } catch (e) {
      await alertDialog({
        title: tr("fs_verify_failed", undefined, "Verify failed"),
        message: humanizeCaught(e),
      });
    }
  };

  /** Compute CRC32 of a single file on the PS5 and show it in an
   *  alert. Useful for spot-checking file integrity post-upload
   *  without the full BLAKE3 reconcile. */
  const runCrc32 = async (entry: DirEntry) => {
    if (entry.kind !== "file") return;
    try {
      const { crc32File } = await import("../../api/ps5");
      const ran = await whileHashing(entry, (remote) => crc32File(toMgmtAddr(host), remote));
      if (!ran) return;
      const r = ran.value;
      if (r.err) {
        await alertDialog({
          title: tr("fs_crc32_failed", undefined, "CRC32 failed"),
          message: r.err,
        });
        return;
      }
      const hex = (r.crc32 ?? 0).toString(16).padStart(8, "0").toUpperCase();
      const expected = await promptDialog({
        title: tr(
          "fs_crc32_compare_title",
          { name: entry.name },
          `CRC32 of ${entry.name}`,
        ),
        message: tr(
          "fs_crc32_compare_body",
          { hex, size: r.size ?? 0 },
          `0x${hex}\n(${r.size ?? 0} bytes)\n\nPaste a known-good CRC32 (hex or decimal) to compare, or leave blank.`,
        ),
        okLabel: tr("fs_crc32_compare", undefined, "Compare"),
      });
      if (expected !== null && expected.trim()) {
        const trimmed = expected.trim().toLowerCase();
        const candidate = trimmed.startsWith("0x")
          ? parseInt(trimmed.slice(2), 16)
          : /^[0-9a-f]+$/i.test(trimmed) && trimmed.length === 8
            ? parseInt(trimmed, 16)
            : parseInt(trimmed, 10);
        if (!isNaN(candidate) && candidate === r.crc32) {
          await alertDialog({
            title: tr("fs_crc32_match", undefined, "✓ CRC32 matches"),
          });
        } else if (!isNaN(candidate)) {
          await alertDialog({
            title: tr("fs_crc32_mismatch", undefined, "✗ CRC32 mismatch"),
            message: tr(
              "fs_crc32_mismatch_body",
              { got: `0x${hex}`, expected: `0x${candidate.toString(16).padStart(8, "0").toUpperCase()}` },
              "This file: {got}. Expected: {expected}.",
            ),
          });
        }
      }
    } catch (e) {
      await alertDialog({
        title: tr("fs_crc32_error", undefined, "CRC32 error"),
        message: humanizeCaught(e),
      });
    }
  };

  /** Save a file or folder under the current dir to the host. Same
   *  flow as Library's per-row Download — pick a host folder, kick
   *  off `transfer_download`, poll jobStatus to terminal. Single-
   *  flight at the screen level: only one download at a time.
   *  `to`: a folder already picked (on `server`, or on this computer for the two panes), and
   *  `move` to delete the source once the engine checked the copy on the server (#953); `from`
   *  is the PS5 folder the entry is in when it is not the one shown (the two panes, #952).
   *  How it ended: done, failed, or stopped (also a cancelled picker). */
  const runDownload = async (
    entry: DirEntry,
    asZip = false,
    server?: Connection,
    to?: { dir: string; move?: boolean; from?: string },
  ): Promise<CopyOutcome> => {
    // Single-flight per console: only one download at a time on THIS
    // console (others download concurrently into their own slots).
    if (fsDownload.active) return "failed";
    const addr = consoleAddr(host);
    const remote = joinPath(to?.from ?? path, entry.name);
    const kind: "file" | "folder" = entry.kind === "dir" ? "folder" : "file";
    // The PS5's own folders are listed here, so a download from them has to work (#1327): asked
    // once, and then allowed for good (the switch in Settings). Reading only; nothing else opens up.
    let readSystem = systemFileRead;
    if (!readSystem && isSystemPath(remote)) {
      const ok = await confirmDialog({
        title: tr("fs_system_download_title", undefined, "Download one of the PS5's own files?"),
        message: tr(
          "fs_system_download_body",
          undefined,
          "This belongs to the PS5's system. Downloading a copy is safe: nothing on the PS5 changes. PS5Upload won't ask again.",
        ),
        confirmLabel: tr("fs_system_download_ok", undefined, "Download a copy"),
      });
      if (!ok) return "stopped";
      setSystemFileRead(true);
      readSystem = true;
    }

    // asZip: pick a .zip save path and stream-zip into it (no scratch dir).
    // Otherwise: pick a destination folder and pull the file/tree as-is.
    let dest: string;
    let rootName: string;
    let start: () => Promise<string>;
    if (asZip) {
      const destZip = await saveDialog({
        defaultPath: `${entry.name}.zip`,
        filters: [{ name: "ZIP archive", extensions: ["zip"] }],
        title: tr(
          "fs_download_zip_dialog_title",
          { name: entry.name },
          'Save "{name}" as a .zip',
        ),
      });
      if (!destZip || typeof destZip !== "string") return "stopped";
      dest = destZip;
      rootName = destZip.split(/[\\/]/).pop() || `${entry.name}.zip`;
      start = () =>
        startTransferDownloadZip(remote, destZip, addr, kind, readSystem);
    } else {
      // A saved server (8.0.0): the engine pulls it off the console and writes it there.
      const picked = to
        ? to.dir
        : server
        ? await pickLocalPath({
            mode: "folder",
            source: { connectionId: server.id },
            title: tr(
              "fs_download_server_title",
              { name: entry.name, server: server.name },
              'Pick a folder on {server} for "{name}"',
            ),
          })
        : await pickPath({
            purpose: "files-download",
            mode: "folder",
            title: !isTauriEnv()
              ? tr(
                  "fs_copy_to_server_dialog_title",
                  { name: entry.name },
                  'Pick a folder on the server for "{name}"',
                )
              : tr(
              "fs_download_dialog_title",
              { name: entry.name },
              'Pick a destination folder for "{name}"',
            ),
          });
      if (typeof picked !== "string") return "stopped";
      dest = picked;
      rootName = entry.name;
      start = () =>
        startTransferDownload(remote, picked, addr, kind, readSystem, !!to?.move);
    }
    setActionError(null);
    let jobId: string;
    try {
      jobId = await start();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const friendly = tr(
        "fs_download_start_failed",
        { error: msg },
        "Couldn't start the download: {error}",
      );
      setActionError(friendly);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_fs_download_failed", undefined, "Download failed"),
        ),
        { body: friendly },
      );
      fsDownload.end(friendly);
      return "failed";
    }
    labelEngineJob(jobId, "download", rootName);
    const myRunId = fsDownload.begin({
      jobId,
      rootName,
      rootSrcPath: remote,
      destDir: dest,
    });
    // Generation-counted abort: the runner captures myRunId and
    // bails when the store's runId moves on (begin() of a new
    // download OR explicit requestStop() from the UI). Without the
    // check, a navigation-away + back + new-download sequence
    // would leave the old runner still polling against the old
    // job and the new runner's setProgress writes would race with
    // it. The banner's Stop goes through store.requestStop(), which
    // cancels the engine job and flips runId; this loop exits at its
    // next check.
    const isLive = () => fsDownload.runId === myRunId;
    const fail = (friendly: string) => {
      setActionError(friendly);
      pushNotification(
        "error",
        withConsolePrefix(
          host,
          tr("notif_fs_download_failed", undefined, "Download failed"),
        ),
        { body: friendly, jobOutcome: true },
      );
      fsDownload.end(friendly);
    };
    // A failed status read keeps polling (the engine is still downloading);
    // the banner says contact is lost and its Cancel still stops the job.
    let outcome: CopyOutcome = "stopped";
    await pollFsDownload(
      jobId,
      {
        isLive,
        goesOn: !asZip && !server && !isRemotePath(dest),
        onProgress: (p) => fsDownload.setProgress(p),
        onLostContact: (e) => fsDownload.setLostContact(e),
        onDone: () => {
          outcome = "done";
          fsDownload.end(null);
          void warnIfChanged(jobId);
        },
        onFailed: (error) => {
          outcome = "failed";
          fail(
            tr("fs_download_failed", { error }, "Download failed: {error}"),
          );
        },
      },
      { jobStatus: (id) => jobStatus(id) },
    );
    return outcome;
  };

  /** A finished download some of whose files were written to on the PS5 while they were read. */
  const warnIfChanged = async (jobId: string) => {
    const snap = await jobStatus(jobId).catch(() => null);
    const live = snap ? jobLiveFromSnapshot(snap) : undefined;
    if (!live?.changedCount) return;
    const names = (live.changedFiles ?? []).slice(0, 3);
    const more = live.changedCount - names.length;
    pushNotification("warning", withConsolePrefix(host, tr("file_system", undefined, "Files")), {
      body: tr(
        "fs_download_changed",
        { count: live.changedCount, files: names.join(", ") + (more > 0 ? ` +${more}` : "") },
        "Changed on the PS5 while it was being copied ({count}): {files}. The copy may be a mix of old and new. Download it again once nothing is writing to it.",
      ),
    });
  };

  /** Copy or move `list` into one folder picked on `server` (#953), one item after another: a
   *  failed, cancelled or refused item stops the rest. A move deletes each source on the PS5
   *  only after the engine checked its copy on the server. */
  const runServerTransfer = async (list: DirEntry[], server: Connection, move: boolean) => {
    if (list.length === 0 || fsDownload.active) return;
    const what =
      list.length === 1
        ? list[0].name
        : tr("fs_move_n_items", { count: list.length }, `${list.length} items`);
    const dir = await pickLocalPath({
      mode: "folder",
      source: { connectionId: server.id },
      title: tr(
        "fs_download_server_title",
        { name: what, server: server.name },
        'Pick a folder on {server} for "{name}"',
      ),
    });
    if (typeof dir !== "string") return;
    setSelected(new Set());
    for (const entry of list) {
      if ((await runDownload(entry, false, server, { dir, move })) !== "done") break;
    }
    if (move) void refresh();
  };

  const selectionActive = selected.size > 0;
  const clipboardActive = clipboard.items.length > 0;

  // Which volume root contains the current path? Used to highlight
  // the corresponding option in the picker. Longest-prefix match
  // because volume mount points can nest (e.g. /mnt/ps5upload sits
  // under /mnt).
  //
  // Two normalizations matter:
  //   - The current path may carry a trailing slash from a stale
  //     URL or a careless setPath. Strip it before comparing so
  //     "/data/" still matches volume "/data".
  //   - The path "/" is technically a prefix of every volume, but
  //     it's not a meaningful match — it just means "outside any
  //     known volume root." Treat it as null so the picker shows
  //     "(custom path)" instead of arbitrarily picking the
  //     longest-named volume.
  // The keyboard map (fsBrowse.fsKeyAction). One window listener reading the newest state
  // through a ref, so it never re-subscribes per render; a text field or a dialog keeps its keys.
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    keyHandler.current = (e: KeyboardEvent) => {
      if (
        keysBelongElsewhere(e.target) ||
        // A view (search, space, snapshots) covers the listing: its keys are not the list's.
        view !== null ||
        renaming !== null ||
        mkdirDraft !== null
      )
        return;
      if (!entries || !host?.trim()) return;
      const action = fsKeyAction(e);
      if (!action) return;
      const sel = selectedEntries;
      const busy = busyEntry !== null || fsBulk.op !== null;
      switch (action) {
        case "select-all":
          setSelected(new Set(entries.map((x) => x.name)));
          break;
        case "copy":
        case "cut":
          if (sel.length === 0) return;
          stageClipboard(action);
          break;
        case "paste":
          if (busy || clipboard.items.length === 0) return;
          void runPaste();
          break;
        case "delete":
          if (busy || sel.length === 0) return;
          if (sel.length === 1) void runDelete(sel[0].name);
          else void runBulkDelete();
          break;
        case "rename":
          if (sel.length !== 1) return;
          startRename(sel[0].name);
          break;
        case "refresh":
          void refresh();
          break;
        case "up":
          if (path === "/") return;
          setPath(parent(path));
          break;
        case "open":
          if (sel.length !== 1) return;
          openEntry(sel[0]);
          break;
        case "clear":
          setSelected(new Set());
          setRowMenu(null);
          break;
      }
      e.preventDefault();
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const currentVolumePath = useMemo(() => {
    if (!volumes || volumes.length === 0) return null;
    if (path === "/" || path === "") return null;
    const norm =
      path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
    let best: string | null = null;
    for (const v of volumes) {
      if (norm === v.path || norm.startsWith(v.path + "/")) {
        if (best === null || v.path.length > best.length) {
          best = v.path;
        }
      }
    }
    return best;
  }, [volumes, path]);

  // ── The phone layout (#936) and system Back (#932) ─────────────────────────────────────
  // (`phone` is with the windowed list, which needs it first.)
  const selecting = selectMode || selectionActive;
  /** Selection mode as the phone shows it: checkboxes, the selection row, the bottom bar. */
  const phoneSelecting = phone && selecting && view === null;
  /** Something staged to copy or move, shown in a bar where the bottom navigation is (#936):
   *  not while selecting, whose actions have that place. */
  const phoneStaged = phone && clipboardActive && !selecting && view === null;
  const endSelection = () => {
    setSelected(new Set());
    setSelectMode(false);
  };
  // The header's menus on a phone: ⋮ (the page's actions), the drives, where "Add files" reads
  // from, and the bottom bar's More.
  const [phoneMenu, setPhoneMenu] = useState<{
    kind: "more" | "drives" | "add-file" | "add-folder" | "selection";
    anchor: DOMRect;
  } | null>(null);
  const togglePhoneMenu = (kind: NonNullable<typeof phoneMenu>["kind"], anchor: DOMRect) =>
    setPhoneMenu((cur) => (cur?.kind === kind ? null : { kind, anchor }));
  // Back on the listing once nothing covers it: selection mode first, then the staged items'
  // bar, then up one folder; from the drive's root it leaves Files. Menus, dialogs and the inline
  // editors close before that.
  const backState = {
    view: view !== null,
    selecting,
    staged: phoneStaged,
    path,
    driveRoot: currentVolumePath,
  };
  useScreenBack(filesBackStep(backState) !== null, () => {
    const step = filesBackStep(backState);
    if (step === "end-selection") endSelection();
    else if (step === "cancel-staged") clipboard.clear();
    else if (step === "up") {
      const to = backUpTarget(path, currentVolumePath);
      if (to !== null) setPath(to);
    }
  });
  useBackDismiss(renaming !== null, () => setRenaming(null));
  useBackDismiss(mkdirDraft !== null, () => setMkdirDraft(null));
  useBackDismiss(pathDraft !== null, () => setPathDraft(null));
  useBackDismiss(linkInto !== null, () => setLinkInto(null));
  // The selection's actions take the bottom navigation's place (index.css hides it). Only while
  // Files is on show: a kept, hidden screen has its effects torn down.
  // The staged items' bar the same way.
  const phoneBottomBar = phoneSelecting || phoneStaged;
  useEffect(() => {
    if (!phoneBottomBar) return;
    const root = document.documentElement;
    root.setAttribute("data-selection-bar", "");
    return () => root.removeAttribute("data-selection-bar");
  }, [phoneBottomBar]);
  // One bar at the top, not two (#936): on a phone the compact header carries the bell, and the
  // app's top bar gives it its place (`html[data-screen-bar]`, index.css). Held sideways too,
  // where the row beside the sidebar gives way and only its console tabs stay: two rows left
  // room for about two files. Not over a view, which has no such header. An iPhone keeps the
  // app's bar: its arrows are the only way back there.
  const ownTopBar = phone && view === null && !isIOS();
  useEffect(() => {
    if (!ownTopBar) return;
    const root = document.documentElement;
    root.setAttribute("data-screen-bar", "");
    return () => root.removeAttribute("data-screen-bar");
  }, [ownTopBar]);
  // A long press on a row starts selection mode with that row (a finger, in the phone layout);
  // in selection mode it ticks or unticks the row, as a tap does.
  const [longPress] = useState(() =>
    createLongPress<string>((name) =>
      setSelected((s) => {
        const next = new Set(s);
        if (next.has(name)) next.delete(name);
        else next.add(name);
        return next;
      }),
    ),
  );
  useEffect(() => {
    const end = () => longPress.end();
    // The finger lifting after a long press is not a tap on whatever is under it now (the row,
    // or the bar of actions that selecting just put there).
    const onClick = (ev: MouseEvent) => {
      if (!longPress.takeClick()) return;
      ev.preventDefault();
      ev.stopPropagation();
    };
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
    window.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      window.removeEventListener("click", onClick, true);
      longPress.dispose();
    };
  }, [longPress]);

  // What the row actions (desktop buttons and the phone ⋮ menu) need.
  const [properties, setProperties] = useState<{
    host: string;
    path: string;
    name: string;
    fsType?: string;
  } | null>(null);
  const openProperties = (e: { name: string }) => {
    if (host) setProperties({
      host,
      path: joinPath(path, e.name),
      name: e.name,
      fsType: volumes?.find((v) => v.path === currentVolumePath)?.fs_type,
    });
  };
  /** The web UI: the browser saves a console file on the device it runs on (its own download,
   *  with progress and resume there; the engine streams the file from the console). */
  const downloadToDevice = (name: string) => {
    if (!host) return;
    browserDownloadUrl(consoleFileGetUrl(host, joinPath(path, name)), name);
  };
  const rowActionsCtx: RowActionsContext = {
    tr,
    desktopApp: isTauriEnv(),
    hasHost: !!host,
    downloadActive: downloadOp.active,
    downloadingName: downloadHere ? downloadOp.rootName : null,
    entryBusy: busyEntry !== null,
    pkgInstalling,
    installingPkgName,
    properties: openProperties,
    viewable: viewableEntry,
    download: (e, asZip) => void runDownload(e, asZip),
    downloadToDevice: isTauriEnv() ? undefined : (e) => downloadToDevice(e.name),
    renameFromTitle: (e) => setTitleRename({ name: e.name, folder: e.kind === "dir" }),
    toggleHidden: (e) =>
      void runRename(e.name, e.name.startsWith(".") ? shownName(e.name) : hiddenName(e.name)),
    rename: (e) => {
      setRenaming(e.name);
      setRenameDraft(e.name);
    },
    replace: (e) => void replaceEntry(e),
    view: (e) => viewEntry(e),
    preview: (e) => void runPreview(e),
    crc32: (e) => void runCrc32(e),
    verify: (e) => void runVerify(e),
    install: (e) => void runInstallPkg(e),
    loadPayload: (e) => void runLoadPayload(e),
    loadingPayloadName,
    extract: (e) => {
      const entry = entries?.find((x) => x.name === e.name);
      if (entry) setExtractAsk({ entry, dir: path, passwordAsk: null, choice: null });
    },
    extractBusy: extractOp !== null,
    remove: (e) => void runDelete(e.name),
    snapshot: (e) => snapshotPaths([joinPath(path, e.name)]),
    space: (e) => openSpace(joinPath(path, e.name)),
    measure: sizesAddr ? (e) => measureFolders([e.name]) : undefined,
  };
  const actionsMenuEntry =
    actionsMenu && actionsMenu.path === path
      ? (entries?.find((x) => x.name === actionsMenu.name) ?? null)
      : null;

  // A const, so the menu items' closures keep the non-null narrowing.
  const menuEntry = rowMenu?.entry ?? null;

  /** The open folder's own view items, in its right-click menu and the page's ⋯ menu. A group
   *  of their own, named for this folder; the drive's items further down say "drive", and the
   *  snapshot pair says which one makes a snapshot and which one shows them (they read as twins:
   *  "What takes space here?" beside "What takes space?", "Snapshot this folder" beside
   *  "Snapshots"). */
  const folderViewItems = (): RowMenuItem[] => [
    {
      icon: PieChart,
      label: tr("fs_space_here_v2", undefined, "What takes space in this folder?"),
      run: () => openSpace(path),
      disabled: !host?.trim(),
      separator: true,
    },
    {
      icon: Archive,
      label: tr("fs_snapshot_folder_v2", undefined, "Make a snapshot of this folder"),
      run: () => snapshotPaths([path]),
      disabled: !host?.trim() || path === "/",
    },
    {
      icon: Ruler,
      label: tr("fs_measure_all_here", undefined, "Measure everything here"),
      run: measureAllHere,
      disabled: !sizesAddr || !(entries ?? []).some((x) => x.kind === "dir"),
    },
    ...(measuringHere
      ? [
          {
            icon: Square,
            label: tr("fs_measure_stop", undefined, "Stop measuring"),
            run: stopMeasuring,
          },
        ]
      : []),
  ];

  /** The page's ⋯ menu: the folder's views, a link download, the drive's tools and search. */
  const pageMoreItems = (): RowMenuItem[] => [
    ...folderViewItems(),
    {
      icon: Link2,
      label: tr("fs_link_download", undefined, "Download from a link"),
      run: () => setLinkInto(path),
      separator: true,
    },
    // The size map of the drive you are on (Disk usage, a Files view). With the other
    // whole-drive tools here, not among the drive chips, which only pick a drive.
    {
      icon: PieChart,
      label: tr("fs_space_drive", undefined, "What takes space on this drive?"),
      run: () => openSpace(currentVolumePath ?? path),
      separator: true,
    },
    {
      icon: Archive,
      label: tr("fs_snapshots_see", undefined, "See snapshots"),
      run: () => openView("snapshots"),
    },
    {
      icon: SearchIcon,
      label: tr("fs_search_all_drives", undefined, "Search all drives"),
      run: () => {
        // An empty box only opens the view: what was typed there stays.
        if (searchDraft.trim()) askSearch(searchDraft.trim(), undefined, false);
        openView("search");
      },
    },
    ...(searchFolder
      ? [
          {
            icon: SearchIcon,
            label: tr("fs_search_this_folder", undefined, "Search this folder"),
            run: () => {
              askSearch(searchDraft.trim(), undefined, true);
              openView("search");
            },
          },
        ]
      : []),
  ];

  /** Web UI: the device's own picker (the hidden inputs in the page header). */
  function pickOnDevice(mode: "file" | "folder") {
    if (mode === "file") deviceFilesInput.current?.click();
    else deviceFolderInput.current?.click();
  }
  /** Where "Add files" / "Add folder" read from on a phone: what the desktop's ▾ beside each
   *  button offers (BrowseButton), in the same order. The app reads this device; the web UI the
   *  server or the device the browser runs on. Files can come from a saved server too. */
  const app = isTauriEnv();
  /** Pick a file on a saved server and copy it into the open folder on the PS5. */
  const copyFromServer = (connectionId: string) =>
    void pickPath({
      mode: "file",
      title: tr("fs_add_files_dialog_title", undefined, "Pick files to copy onto the PS5"),
      source: { connectionId },
    }).then((p) => {
      if (typeof p === "string") void addPicked([p], "file");
    });
  const addSources: Record<"file" | "folder", RowMenuItem[]> = {
    file: [
      ...(app
        ? []
        : [{ icon: Server, label: tr("browse_on_server", undefined, "On the server…"), run: () => void addFilesHere() }]),
      {
        icon: HardDrive,
        label: tr("browse_this_device", undefined, "This device…"),
        run: app ? () => void addFilesHere() : () => pickOnDevice("file"),
      },
      ...allServers.map((c) => ({
        icon: Network,
        label: c.name,
        run: () => copyFromServer(c.id),
      })),
    ],
    folder: [
      ...(app
        ? []
        : [{ icon: Server, label: tr("browse_on_server", undefined, "On the server…"), run: () => void addFolderHere() }]),
      {
        icon: HardDrive,
        label: tr("browse_this_device", undefined, "This device…"),
        run: app ? () => void addFolderHere() : () => pickOnDevice("folder"),
      },
    ],
  };
  /** "Add files" / "Add folder" in the phone's ⋮: straight to the picker when there is only one
   *  place to read from, else a menu of them at the same button. */
  const startPhoneAdd = (mode: "file" | "folder") => {
    const sources = addSources[mode];
    if (sources.length === 1) sources[0].run();
    else if (phoneMenu)
      setPhoneMenu({ kind: mode === "file" ? "add-file" : "add-folder", anchor: phoneMenu.anchor });
  };
  const addBusy = loading || !host?.trim() || localBusy !== null;

  /** The phone's menus, by the button that opened them. */
  const phoneMenus: Record<Exclude<NonNullable<typeof phoneMenu>["kind"], "selection">, RowMenuItem[]> = {
    more: [
      {
        icon: Upload,
        label: tr("fs_add_files", "Add files"),
        run: () => startPhoneAdd("file"),
        disabled: addBusy,
      },
      {
        icon: FolderUp,
        label: tr("fs_add_folder", undefined, "Add folder"),
        run: () => startPhoneAdd("folder"),
        disabled: addBusy,
      },
      {
        icon: FolderPlus,
        label: tr("fs_new_folder", "New folder"),
        run: () => setMkdirDraft(""),
        disabled: loading || !host?.trim(),
      },
      {
        icon: RefreshCw,
        label: tr("fs_refresh", "Refresh"),
        run: () => void refresh(),
        disabled: loading || !host?.trim(),
      },
      // The way into selection mode without a long press (a keyboard, a D-pad).
      {
        icon: ListChecks,
        label: tr("fs_select_items", undefined, "Select"),
        run: () => setSelectMode(true),
        disabled: !entries?.length,
      },
      ...pageMoreItems(),
    ],
    drives: [
      ...(volumes ?? []).map((v) => {
        const external = v.path.startsWith("/mnt/usb") || v.path.startsWith("/mnt/ext");
        return {
          icon: external ? Usb : HardDrive,
          // The path and the size keep their order in a right-to-left language ("/data", not "data/").
          label: `${ltr(v.path)} · ${ltr(formatBytes(v.free_bytes))} ${tr("fs_free", "free")}`,
          run: () => setPath(v.path),
          current: currentVolumePath === v.path,
        };
      }),
      ...meshDrives.map((d) => ({
        icon: FolderSync,
        label: d.name,
        run: () => setPath(d.hub),
        current: path === d.hub || path.startsWith(`${d.hub}/`),
      })),
      ...(volumes ?? [])
        .filter((v) => canEjectUsb(v.path))
        .map((v) => ({
          icon: Eject,
          label: `${tr("volumes_eject", undefined, "Eject")} ${v.path}`,
          run: () => void ejectUsb(v.path),
          disabled: ejectingPath !== null,
        })),
      // Saved servers (Shared Folders): pick a file there and it is copied into the folder open
      // here, the same as Add files › the server (#1068).
      ...allServers.map((c, i) => ({
        icon: Network,
        label: tr("fs_copy_here_from_server", { name: c.name }, `Copy here from ${c.name}…`),
        run: () => copyFromServer(c.id),
        disabled: addBusy,
        separator: i === 0,
      })),
    ],
    "add-file": addSources.file,
    "add-folder": addSources.folder,
  };
  /** More in the bar of selection actions: `always` for any selection, `several` unless exactly
   *  one item is selected (then its row's own actions are there instead, SelectionMoreMenu). */
  const selectionMenu: { always: RowMenuItem[]; several: RowMenuItem[] } = {
    always: [
      {
        icon: Scissors,
        label: tr("fs_cut", undefined, "Cut"),
        run: () => stageClipboard("cut"),
        disabled: bulkOp.op !== null,
      },
      ...(otherConsoles > 0
        ? [
            {
              icon: Send,
              label: tr("fs_send_action", undefined, "Send to another console…"),
              run: () => startSend(),
            },
          ]
        : []),
      ...(selectedEntries.length === 1 ? installElsewhereItem(selectedEntries[0]) : []),
      {
        icon: KeyRound,
        label: tr("fs_chmod_777", undefined, "Set permissions (777)"),
        run: () => void runChmod777(),
        disabled: bulkOp.op !== null || chmodBusy,
      },
      ...(sizesAddr && selectedEntries.some((x) => x.kind === "dir")
        ? [
            {
              icon: Ruler,
              label: tr("fs_measure_size", undefined, "Measure size"),
              run: () => measureFolders(selectedEntries.filter((x) => x.kind === "dir").map((x) => x.name)),
            },
          ]
        : []),
    ],
    several: [
      ...(canInstallSelected
        ? [
            {
              icon: PackagePlus,
              label: tr("fs_install_selected", undefined, "Install selected"),
              run: startInstallSelected,
            },
          ]
        : []),
      {
        icon: Archive,
        label: tr("fs_snapshot_action", undefined, "Snapshot…"),
        run: () => snapshotPaths(selectedEntries.map((x) => joinPath(path, x.name))),
        disabled: !host?.trim(),
      },
    ],
  };

  // What the two panes (#952) use of this screen: its ticks, and its own Download and Add files.
  const psSide: PsSide = {
    host,
    path,
    selected: selectedEntries
      .filter((e) => e.kind === "file" || e.kind === "dir")
      .map((e) => ({
        name: e.name,
        path: joinPath(path, e.name),
        isDir: e.kind === "dir",
        size: e.kind === "dir" ? 0 : e.size,
      })),
    downloadBusy: downloadOp.active,
    download: (item, into, server) =>
      runDownload({ name: item.name, kind: item.isDir ? "dir" : "file", size: item.size }, false, server, into),
    upload: (paths, known) => addPicked(paths, undefined, known),
    clearSelection: () => setSelected(new Set()),
    refresh: () => void refresh(),
    runPayload: (onHost, fullPath, name) => void runLoadPayload({ name }, onHost, fullPath),
  };

  return (
    <div className="app-page" data-files-page="" {...browserDrop}>
      {properties && (
        <FileProperties
          key={`${properties.host}:${properties.path}`}
          host={properties.host}
          path={properties.path}
          fsType={properties.fsType}
          folder={folderSizeState(properties.path, knownFolderSize(sizeChildren, properties.name), measureQueue)}
          onMeasure={sizesAddr ? () => measureFolders([properties.name]) : undefined}
          onClose={() => setProperties(null)}
          onChanged={() => void refresh()}
        />
      )}
      {dropActive && (
        <div
          className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-[var(--color-accent-soft)] ring-4 ring-inset ring-[var(--color-accent)]"
          data-testid="fs-drop-overlay"
        >
          <div className="rounded-[var(--radius-card)] bg-[var(--color-surface)] px-5 py-3 text-sm font-medium shadow-lg">
            {tr("fs_drop_here", { path }, `Drop to copy into ${path}`)}
          </div>
        </div>
      )}
      {bulkInstall && host && (
        <BulkInstallDialog
          host={host}
          dir={bulkInstall.dir}
          plan={bulkInstall.plan}
          onCancel={() => setBulkInstall(null)}
          onConfirm={(ordered) => void runInstallSelected(bulkInstall.dir, ordered)}
        />
      )}
      {askInstall && (
        <InstallNameDialog
          host={host}
          path={askInstall.path}
          fileName={askInstall.entry.name}
          copied={isRemovablePath(askInstall.path)}
          parts={askInstall.parts}
          message={
            askInstall.parts
              ? tr(
                  "fs_install_parts_body",
                  undefined,
                  "This package is in parts. The PS5 installs them as one package, straight from where they are, so they need no extra space. The parts are only read and are not deleted.",
                )
              : isRemovablePath(askInstall.path)
              ? tr(
                  "fs_install_confirm_body_usb",
                  undefined,
                  "This stages the package to internal storage (the console can't install off USB directly), installs it, then removes the staged copy. The original on your drive is untouched.",
                )
              : tr("fs_install_confirm_body", undefined, "This installs the package on your PS5 via Sony's installer.")
          }
          onClose={() => setAskInstall(null)}
          onInstall={(rename) => void installPkg(askInstall.entry, askInstall.path, rename, askInstall.parts)}
        />
      )}
      {sendItems && (
        <SendToConsoleDialog
          fromHost={hostOf(host)}
          items={sendItems}
          startDir={parent(sendItems[0]?.path ?? path)}
          onCancel={() => setSendItems(null)}
          onConfirm={confirmSend}
        />
      )}
      {installElsewhere && (
        <InstallOnConsoleDialog
          fromHost={hostOf(host)}
          name={installElsewhere.name}
          size={installElsewhere.size}
          onCancel={() => setInstallElsewhere(null)}
          onConfirm={confirmInstallElsewhere}
        />
      )}
      {moveItems && (
        <MoveToDialog
          open
          host={hostOf(host)}
          addr={consoleAddr(host)}
          items={moveItemsNow ?? moveItems}
          volumes={volumes ?? []}
          startPath={parent(moveItems[0]?.path ?? path)}
          onCancel={closeMove}
          onConfirm={(dest, create) => void confirmMove(dest, create)}
          onMeasure={measureForMove}
          onStopMeasuring={stopMoveMeasuring}
          servers={savedServers}
          onServer={(id, move) => {
            const server = savedServers.find((c) => c.id === id);
            const names = new Set(moveItems.map((i) => i.name));
            closeMove();
            if (server) {
              void runServerTransfer(
                (entries ?? []).filter((e) => names.has(e.name)),
                server,
                move,
              );
            }
          }}
        />
      )}
      {rowMenu && menuEntry && (
        <RowMenu
          x={rowMenu.x}
          y={rowMenu.y}
          onClose={() => setRowMenu(null)}
          items={[
            {
              icon: menuEntry.kind === "dir" ? FolderOpen : Eye,
              label: tr("fs_menu_open", undefined, "Open"),
              run: () => openEntry(menuEntry),
            },
            ...(!isTauriEnv() && menuEntry.kind !== "dir"
              ? [
                  {
                    icon: Download,
                    label: tr("fs_menu_download", undefined, "Download"),
                    run: () => downloadToDevice(menuEntry.name),
                  },
                ]
              : []),
            {
              icon: Download,
              // In the web UI the destination is the server's disk, not the computer in front of you.
              label: isTauriEnv()
                ? tr("fs_menu_download", undefined, "Download")
                : tr("fs_menu_copy_to_server", undefined, "Copy to the server…"),
              run: () => void runDownload(menuEntry),
              disabled: downloadOp.active,
            },
            // 8.0.0: straight to a NAS share or another saved server.
            ...savedServers.slice(0, 6).map((c) => ({
              icon: Network,
              label: tr("fs_menu_download_to_server", { server: c.name }, "Download to {server}…"),
              run: () => void runDownload(menuEntry, false, c),
              disabled: downloadOp.active,
            })),
            {
              icon: FolderInput,
              label: tr("fs_move_to", undefined, "Move to…"),
              run: () => startMove([menuEntry]),
              disabled: fsBulk.op !== null || !volumes?.length,
            },
            ...(otherConsoles > 0
              ? [
                  {
                    icon: Send,
                    label: tr("fs_send_action", undefined, "Send to another console…"),
                    run: () => startSend([menuEntry]),
                  },
                ]
              : []),
            ...installElsewhereItem(menuEntry),
            {
              icon: Scissors,
              label: tr("fs_cut", "Cut"),
              run: () => stageClipboard("cut", [menuEntry]),
            },
            {
              icon: KeyRound,
              label: tr("fs_properties", undefined, "Properties & permissions"),
              run: () => openProperties(menuEntry),
              disabled: chmodBusy,
            },
            {
              icon: Copy,
              label: tr("fs_menu_copy", undefined, "Copy"),
              run: () => stageClipboard("copy", [menuEntry]),
            },
            ...showOnConsoleItems(consolePins, joinPath(path, menuEntry.name), tr, toast),
            ...(menuEntry.kind === "dir" && clipboard.items.length > 0
              ? [
                  {
                    icon: ClipboardPaste,
                    label: tr(
                      "fs_menu_paste_into",
                      undefined,
                      "Paste into this folder",
                    ),
                    run: () =>
                      void runPaste(joinPath(path, menuEntry.name)),
                    disabled: fsBulk.op !== null,
                  },
                ]
              : []),
            {
              icon: Pencil,
              label: tr("fs_rename", "Rename"),
              run: () => startRename(menuEntry.name),
            },
            ...(menuEntry.kind === "file" && /\.ffpfsc$/i.test(menuEntry.name)
              ? [
                  {
                    icon: FileArchive,
                    label: tr("fs_unpack_action", undefined, "Decompress to .exfat…"),
                    run: () => void runUnpack(menuEntry),
                    disabled: unpackOp !== null,
                  },
                ]
              : []),
            ...(menuEntry.kind === "file" && isExtractableArchive(menuEntry.name)
              ? [
                  {
                    icon: FileArchive,
                    label: tr("fs_extract_action", undefined, "Extract…"),
                    run: () => setExtractAsk({ entry: menuEntry, dir: path, passwordAsk: null, choice: null }),
                    disabled: extractOp !== null || !host?.trim(),
                  },
                ]
              : []),
            {
              icon: Link2,
              label: tr("fs_menu_copy_path", undefined, "Copy path"),
              run: () => void copyEntryPath(menuEntry),
            },
            ...(menuEntry.kind === "dir"
              ? [
                  {
                    icon: PieChart,
                    label: tr("fs_space_action", undefined, "What takes space?"),
                    run: () => openSpace(joinPath(path, menuEntry.name)),
                    disabled: !host?.trim(),
                  },
                  {
                    icon: Ruler,
                    label: tr("fs_measure_size", undefined, "Measure size"),
                    // Right-clicking one of several ticked rows measures every ticked folder.
                    run: () =>
                      measureFolders(
                        selected.has(menuEntry.name)
                          ? selectedEntries.filter((x) => x.kind === "dir").map((x) => x.name)
                          : [menuEntry.name],
                      ),
                    disabled: !sizesAddr,
                  },
                ]
              : []),
            {
              icon: Archive,
              label: tr("fs_snapshot_action", undefined, "Snapshot…"),
              run: () => snapshotPaths([joinPath(path, menuEntry.name)]),
              disabled: !host?.trim(),
            },
            {
              icon: FolderPlus,
              label: tr("fs_new_folder", "New folder"),
              run: () => setMkdirDraft(""),
              disabled: loading || !host?.trim(),
            },
            {
              icon: Trash2,
              label: tr("delete", undefined, "Delete"),
              run: () => void runDelete(menuEntry.name),
              destructive: true,
              disabled: busyEntry !== null,
            },
          ]}
        />
      )}
      {actionsMenu && actionsMenuEntry && (
        <RowMoreMenu
          entry={actionsMenuEntry}
          ctx={rowActionsCtx}
          anchor={actionsMenu.anchor}
          onClose={() => setActionsMenu(null)}
          // Three actions the right-click menu has and the row's buttons do not. A phone has
          // no right-click, so the row's ⋮ lists them too.
          extra={[
            ...(actionsMenuEntry.kind === "dir" && clipboard.items.length > 0
              ? [
                  {
                    icon: ClipboardPaste,
                    label: tr("fs_menu_paste_into", undefined, "Paste into this folder"),
                    run: () => void runPaste(joinPath(path, actionsMenuEntry.name)),
                    disabled: fsBulk.op !== null,
                  },
                ]
              : []),
            ...(actionsMenuEntry.kind === "file" && /\.ffpfsc$/i.test(actionsMenuEntry.name)
              ? [
                  {
                    icon: FileArchive,
                    label: tr("fs_unpack_action", undefined, "Decompress to .exfat…"),
                    run: () => void runUnpack(actionsMenuEntry),
                    disabled: unpackOp !== null,
                  },
                ]
              : []),
            ...installElsewhereItem(actionsMenuEntry),
            {
              icon: Link2,
              label: tr("fs_menu_copy_path", undefined, "Copy path"),
              run: () => void copyEntryPath(actionsMenuEntry),
            },
          ]}
        />
      )}
      {titleRename && (
        <RenameFromTitleDialog
          source={`ps5://${hostOf(host)}${joinPath(path, titleRename.name)}`}
          name={titleRename.name}
          folder={titleRename.folder}
          onCancel={() => setTitleRename(null)}
          onRename={(newName) => {
            const from = titleRename.name;
            setTitleRename(null);
            void runRename(from, newName);
          }}
        />
      )}
      {rowMenu && !menuEntry && (
        <RowMenu
          x={rowMenu.x}
          y={rowMenu.y}
          onClose={() => setRowMenu(null)}
          items={[
            {
              icon: FolderPlus,
              label: tr("fs_new_folder", "New folder"),
              run: () => setMkdirDraft(""),
              disabled: loading || !host?.trim(),
            },
            ...(clipboard.items.length > 0
              ? [
                  {
                    icon: ClipboardPaste,
                    label: tr("fs_paste_here", undefined, "Paste here"),
                    run: () => void runPaste(),
                    disabled: fsBulk.op !== null,
                  },
                ]
              : []),
            ...showOnConsoleItems(consolePins, path, tr, toast),
            ...folderViewItems(),
            {
              icon: RefreshCw,
              label: tr("fs_refresh", "Refresh"),
              run: () => void refresh(),
              disabled: loading || !host?.trim(),
            },
          ]}
        />
      )}
      {moreMenu && (
        <RowMenu
          x={moreMenu.right}
          y={moreMenu.bottom}
          anchor={moreMenu}
          onClose={() => setMoreMenu(null)}
          items={pageMoreItems()}
        />
      )}
      {phoneMenu?.kind === "selection" && (
        <SelectionMoreMenu
          {...selectionMenu}
          // One item selected: what its own ⋮ offers, so nothing is out of reach of a long press.
          sole={selectedEntries.length === 1 ? selectedEntries[0] : null}
          ctx={rowActionsCtx}
          done={endSelection}
          anchor={phoneMenu.anchor}
          onClose={() => setPhoneMenu(null)}
        />
      )}
      {phoneMenu && phoneMenu.kind !== "selection" && (
        <RowMenu
          // A new menu at the same button (⋮, then where to add from) measures itself again.
          key={phoneMenu.kind}
          x={phoneMenu.anchor.right}
          y={phoneMenu.anchor.bottom}
          anchor={phoneMenu.anchor}
          onClose={() => setPhoneMenu(null)}
          items={phoneMenus[phoneMenu.kind]}
        />
      )}
      {confirmDialogNode}
      {extractAsk && (
        <ExtractDialog
          open
          name={extractAsk.entry.name}
          dir={extractAsk.dir}
          exists={extractAsk.dir === path ? extractNameTaken : undefined}
          passwordAsk={extractAsk.passwordAsk}
          initial={extractAsk.choice}
          archiveBytes={extractAsk.entry.size}
          host={hostOf(host)}
          addr={consoleAddr(host)}
          volumes={volumes ?? []}
          onCancel={() => setExtractAsk(null)}
          onConfirm={(choice, after) => {
            const ask = extractAsk;
            setExtractAsk(null);
            void runExtract(ask.entry, ask.dir, choice, ask.after ?? after);
          }}
        />
      )}
      {ejectDialogNode}
      {conflictDialogNode}
      {alertDialogNode}
      {promptDialogNode}
      <PageHeader
        icon={FolderTree}
        title={tr("file_system", undefined, "Files")}
        loading={loading}
        // A phone has the compact header pinned over the list instead (#936).
        className="phone:hidden"
        right={
          // On a phone, Add folder / New folder / Refresh / ⋯ show their icon alone
          // so they fit one line under the title, and the search box takes the
          // whole next line (order-last + basis-full) instead of squeezing them.
          <div className="flex items-center gap-1 sm:gap-1.5 max-sm:gap-y-1.5">
            {/* Searches every writable drive, the same search the Search screen ran;
                the results open as a view here (SearchPanel). */}
            <form
              role="search"
              onSubmit={(ev) => {
                ev.preventDefault();
                runToolbarSearch();
              }}
              className="relative max-sm:order-last max-sm:basis-full"
            >
              <SearchIcon
                size={12}
                className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-[var(--color-muted)]"
              />
              <input
                type="search"
                value={searchDraft}
                onChange={(ev) => setSearchDraft(ev.target.value)}
                disabled={!host?.trim()}
                placeholder={
                  searchInFolder && searchFolder
                    ? tr("fs_search_folder_placeholder", undefined, "Search this folder (*.pkg)")
                    : tr("fs_search_placeholder", undefined, "Search all drives (*.pkg)")
                }
                aria-label={
                  searchInFolder && searchFolder
                    ? tr("fs_search_this_folder", undefined, "Search this folder")
                    : tr("fs_search_all_drives", undefined, "Search all drives")
                }
                title={tr(
                  "search_description",
                  undefined,
                  "Searches every writable drive on your PS5. Use * and ? as wildcards (e.g. *.pkg, PPSA?????)",
                )}
                className="input input-sm w-full text-xs sm:w-52 lg:w-64"
                // Room for the icon: `.input`'s own padding outranks a utility class.
                style={{ paddingInlineStart: "1.75rem" }}
              />
            </form>
            <BrowseButton
              purpose="files-upload"
              mode="file"
              remote
              icon={<Upload size={12} />}
              label={tr("fs_add_files", "Add files")}
              title={tr(
                "fs_add_files_dialog_title",
                undefined,
                "Pick files to copy onto the PS5",
              )}
              disabled={loading || !host?.trim() || localBusy !== null}
              onMainClick={() => void addFilesHere()}
              onPick={(p) => void addPicked([p], "file")}
              // Web UI: the server (the default) or the device the browser runs on (#730).
              thisDevice={!isTauriEnv() ? () => deviceFilesInput.current?.click() : undefined}
            />
            {isTauriEnv() ? (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<FolderUp size={12} />}
                onClick={() => void addFolderHere()}
                className="max-sm:min-w-10! max-sm:px-0 max-sm:[&>span]:sr-only"
                disabled={loading || !host?.trim() || localBusy !== null}
                title={tr(
                  "fs_add_folder_dialog_title",
                  undefined,
                  "Pick a folder to copy onto the PS5",
                )}
              >
                {tr("fs_add_folder", undefined, "Add folder")}
              </Button>
            ) : (
              <BrowseButton
                purpose="files-upload"
                mode="folder"
                icon={<FolderUp size={12} />}
                label={tr("fs_add_folder", undefined, "Add folder")}
                title={tr(
                  "fs_add_folder_dialog_title",
                  undefined,
                  "Pick a folder to copy onto the PS5",
                )}
                disabled={loading || !host?.trim() || localBusy !== null}
                onMainClick={() => void addFolderHere()}
                onPick={(p) => void addPicked([p], "folder")}
                thisDevice={canPickFolder() ? () => deviceFolderInput.current?.click() : undefined}
              />
            )}
            {!isTauriEnv() && (
              <>
                <input
                  ref={deviceFilesInput}
                  type="file"
                  multiple
                  hidden
                  onChange={onDeviceInput}
                  data-testid="fs-device-files"
                />
                <input
                  ref={(el) => {
                    deviceFolderInput.current = el;
                    // React has no prop for it: a folder picker, its files with their paths.
                    el?.setAttribute("webkitdirectory", "");
                  }}
                  type="file"
                  hidden
                  onChange={onDeviceInput}
                  data-testid="fs-device-folder"
                />
              </>
            )}
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<FolderPlus size={12} />}
              onClick={() => setMkdirDraft("")}
              disabled={loading || !host?.trim()}
              // A phone shows the icon alone; the label stays for screen readers.
              className="max-sm:min-w-10! max-sm:px-0 max-sm:[&>span]:sr-only"
              title={tr("fs_new_folder", "New folder")}
            >
              {tr("fs_new_folder", "New folder")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<RefreshCw size={12} />}
              onClick={refresh}
              disabled={loading || !host?.trim()}
              loading={loading}
              className="max-sm:min-w-10! max-sm:px-0 max-sm:[&>span]:sr-only"
              title={tr("fs_refresh", "Refresh")}
            >
              {tr("fs_refresh", "Refresh")}
            </Button>
            {wideEnough && (
              <Button
                variant={twoPanes ? "primary" : "secondary"}
                size="sm"
                leftIcon={<Columns2 size={12} />}
                aria-pressed={twoPanes}
                onClick={() => {
                  writeTwoPanes(!twoPanesWanted);
                  setTwoPanesWanted(!twoPanesWanted);
                }}
                title={tr(
                  "two_panes_toggle_title",
                  undefined,
                  "Show another place beside the PS5, to copy or move between them",
                )}
                data-testid="fs-two-panes-toggle"
              >
                {tr("two_panes_toggle", undefined, "Two panes")}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<MoreHorizontal size={12} />}
              aria-haspopup="menu"
              aria-expanded={moreMenu !== null}
              // The open menu closes on any mousedown outside it; without this the
              // click that should close it would close it and reopen it.
              onMouseDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                const box = ev.currentTarget.getBoundingClientRect();
                setMoreMenu((cur) => (cur ? null : box));
              }}
              className="min-w-10! px-0 [&>span]:sr-only"
              title={tr("fs_more_actions", undefined, "More: what takes space, snapshots")}
            >
              {tr("fs_more", undefined, "More")}
            </Button>
          </div>
        }
      />

      <ConnectionGate require="payload">
        {/* An open edit session means the browsed mount is a game image
            checked out of ShadowMount+ — and that the game is missing from
            the PS5 home screen until it's finished. This is the screen the
            user does the editing on, so the way back has to be here too. */}
        <div className="mb-2 empty:hidden">
          {/* Re-list on check-in: the mount the user was browsing has just
              been unmounted, so the current listing is gone. */}
          <EditSessionBanner onFinished={() => void refresh()} />
        </div>

        {/* The views that used to be their own screens (Search, Disk usage, Console
            snapshots), opened over the listing; the listing below stays mounted. */}
        {(searchKept || view === "search") && (
          <div hidden={view !== "search"}>
            <FilesViewFrame
              icon={SearchIcon}
              title={tr("search", undefined, "Search")}
              description={tr(
                "search_description",
                undefined,
                "Searches every writable drive on your PS5. Use * and ? as wildcards (e.g. *.pkg, PPSA?????)",
              )}
              backLabel={tr("fs_view_back", undefined, "Back to files")}
              onBack={closeView}
            >
              <SearchPanel
                request={searchReq}
                onOpenHit={openHit}
                folder={searchFolder}
                onScope={setSearchInFolder}
              />
            </FilesViewFrame>
          </div>
        )}
        {view === "space" && (
          <FilesViewFrame
            icon={PieChart}
            title={tr("fs_space_title", undefined, "What takes space?")}
            description={tr(
              "disk_usage_description_v3",
              undefined,
              "See what is taking up space on the PS5. Each block is a file or a folder, and a folder counts everything inside it, subfolders included. Click a folder to look inside.",
            )}
            backLabel={tr("fs_view_back", undefined, "Back to files")}
            onBack={() => {
              setSpaceStart(null);
              closeView();
            }}
          >
            <DiskUsagePanel
              key={spaceRoot}
              initialPath={spaceRoot}
              onOpenFolder={(p) => {
                setPath(p);
                setSpaceStart(null);
                closeView();
              }}
            />
          </FilesViewFrame>
        )}
        {view === "snapshots" && (
          <FilesViewFrame
            icon={Archive}
            title={tr("console_snapshots", undefined, "Console snapshots")}
            description={tr(
              "backup_subtitle_v3",
              undefined,
              "Copy files and folders into a snapshot kept on the PS5 itself, and put them back later. Nothing is copied to this computer. For game saves, use Save data.",
            )}
            backLabel={tr("fs_view_back", undefined, "Back to files")}
            onBack={closeView}
          >
            <SnapshotsPanel prefill={snapshotPrefill} />
          </FilesViewFrame>
        )}

        <TwoPanesFrame on={twoPanes} ps={psSide} servers={allServers} hidden={view !== null}>
        <div hidden={view !== null} data-files-main="">

          {/* Volume picker. Renders only when we have at least one
            writable volume — otherwise it's clutter. Selecting a
            volume jumps to its root, mirroring how Library's Move
            modal lets users pick a destination volume. The picker
            shows path + free-space so users can spot which mount has
            headroom for an upload at a glance. */}
          {/* Drives — internal + external/USB storage as a dedicated, always-
              visible category (rather than a separate Volumes section). Each
              chip jumps to that drive's root; external/USB drives get a USB icon
              + accent border so they stand out. The active drive is highlighted. */}
          {volumes && volumes.length > 0 && (
            // A phone picks the drive from the header's drive button instead.
            <div className="mb-2 flex items-center gap-1 text-xs max-sm:overflow-x-auto sm:flex-wrap sm:gap-1.5 phone:hidden">
              <span className="me-0.5 inline-flex items-center gap-1 text-[var(--color-muted)] max-sm:sr-only">
                <HardDrive size={12} />
                {tr("fs_drives_label", undefined, "Drives")}
              </span>
              {volumes.map((v) => {
                const external =
                  v.path.startsWith("/mnt/usb") || v.path.startsWith("/mnt/ext");
                const active = currentVolumePath === v.path;
                const Icon = external ? Usb : HardDrive;
                const ejectable = canEjectUsb(v.path);
                const chip = (
                  <button
                    key={v.path}
                    type="button"
                    onClick={() => setPath(v.path)}
                    // A path and a size: left to right in every language ("250 GiB", not "GiB 250").
                    dir="ltr"
                    title={`${driveLabel(v)} · ${formatBytes(v.free_bytes)} ${tr("fs_free", "free")}`}
                    aria-current={active ? "true" : undefined}
                    // Exactly ONE thing is highlighted: the drive you are
                    // currently in. Nothing else competes for that meaning.
                    //
                    // Before, external drives carried a coloured (ps4) border
                    // whether or not they were active, so /mnt/ext1 always
                    // looked selected while /data lit up and dimmed as you
                    // moved — two different signals wearing the same clothes.
                    // Drive TYPE is now carried solely by the icon, leaving
                    // border and background to mean "you are here".
                    aria-pressed={active}
                    className="chip shrink-0 gap-1 px-2 py-1 font-mono sm:gap-1.5 sm:px-3 sm:py-1.5"
                  >
                    {/* Type lives in the icon: USB glyph for removable
                        drives, platter for internal. It stays tinted so the
                        distinction survives, without implying selection. */}
                    <Icon
                      size={12}
                      className={
                        external
                          ? "text-[var(--color-ps4)]"
                          : "text-[var(--color-muted)]"
                      }
                    />
                    {/* The user's name for the drive (#1161) before its path. */}
                    {v.drive_name && <span className="font-sans font-medium">{v.drive_name}</span>}
                    {v.path}
                    <span className="opacity-60">
                      · {formatBytes(v.free_bytes)}
                    </span>
                  </button>
                );
                if (!ejectable) return chip;
                const ejecting = ejectingPath === v.path;
                return (
                  <span key={v.path} className="inline-flex shrink-0 items-center gap-0.5">
                    {chip}
                    <button
                      type="button"
                      onClick={() => void ejectUsb(v.path)}
                      disabled={ejectingPath !== null}
                      title={tr("volumes_eject_tooltip", undefined, "Unmount the USB drive so it can be unplugged safely.")}
                      aria-label={`${tr("volumes_eject", undefined, "Eject")} ${v.path}`}
                      className="chip shrink-0 px-1.5 py-1 sm:py-1.5"
                      data-eject={v.path}
                    >
                      {ejecting ? <Spinner size={12} /> : <Eject size={12} />}
                    </button>
                  </span>
                );
              })}
              {/* Mesh Drives: a shortcut to each drive's home on the console. */}
              {meshDrives.map((d) => {
                const here = path === d.hub || path.startsWith(`${d.hub}/`);
                return (
                  <button
                    key={`mesh:${d.id}`}
                    type="button"
                    onClick={() => setPath(d.hub)}
                    title={tr("fs_mesh_drive_shortcut", { name: d.name, path: d.hub }, `Mesh Drive ${d.name}: ${d.hub}`)}
                    aria-current={here ? "true" : undefined}
                    aria-pressed={here}
                    className="chip shrink-0 gap-1 px-2 py-1 sm:gap-1.5 sm:px-3 sm:py-1.5"
                  >
                    <FolderSync size={12} className="text-[var(--color-accent-bright)]" />
                    {d.name}
                  </button>
                );
              })}
              {/* When the current path sits under no known volume, mirror the old
                  picker's "(custom path)" affordance so the lack of an active
                  chip isn't mysterious. */}
              {currentVolumePath === null && (
                <span className="rounded-[var(--radius-card)] border border-dashed border-[var(--glass-edge)] shrink-0 whitespace-nowrap px-2 py-1 font-mono text-[var(--color-muted)]">
                  {tr("fs_volume_picker_custom", undefined, "(custom path)")}
                </span>
              )}
            </div>
          )}

          {/* Breadcrumbs + up-button.

              The crumbs scroll horizontally on their own (`overflow-x-auto` on
              the INNER row), but the Recent dropdown is a sibling OUTSIDE that
              scroll container. Critical: a parent with `overflow-x:auto` makes
              `overflow-y` compute to `auto` too (CSS spec), which would clip the
              dropdown's absolutely-positioned panel to the thin breadcrumb bar
              — the cramped/scrollbar'd overlay users saw. Keeping the dropdown
              out of the scrolling row lets its panel open freely.

              On a phone this sits in a compact header pinned over the list (#936): the open
              folder with search, the drive and ⋮ on top (or the selection, while selecting),
              the path under it (beside it on a phone held sideways, where height is short).
              Wider windows keep the page header and the drive chips.

              Pinned by sitting outside what scrolls: on a phone the list under it is the only
              scroller (FilesColumn). As a sticky header inside the page's scroller it moved and
              stretched with the list when Android's overscroll pulled the list past its ends. */}
          <div
            data-testid="fs-header"
            className={
              "phone:relative phone:z-30 phone:mb-2 phone:shrink-0 phone:rounded-[var(--radius-card)] phone:border phone:border-[var(--glass-edge)] phone:bg-[var(--color-float)] phone:p-1 phone:shadow-[var(--edge-highlight),var(--shadow-2)] phone:backdrop-blur-xl phone:landscape:flex phone:landscape:items-center phone:landscape:gap-2" +
              // Typing a path, a phone held sideways gives the path row a line of its own (#936).
              (pathDraft !== null ? " phone:landscape:flex-wrap" : "")
            }
          >
            {phoneSelecting ? (
              <PhoneSelectionRow
                countLabel={tr("fs_selected_count", { count: selected.size }, `${selected.size} selected`)}
                cancelLabel={tr("fs_clear_selection", undefined, "Clear selection")}
                onCancel={endSelection}
                selectAllLabel={tr("fs_select_all", undefined, "Select all")}
                allSelected={!!entries?.length && selected.size === entries.length}
                onSelectAll={toggleAll}
              />
            ) : (
              <PhoneFolderRow
                title={folderTitle(path) ?? tr("file_system", undefined, "Files")}
                loading={loading}
                searchLabel={tr("search", undefined, "Search")}
                onSearch={runToolbarSearch}
                driveIcon={
                  volumes?.length || meshDrives.length || allServers.length
                    ? currentVolumePath?.startsWith("/mnt/usb") || currentVolumePath?.startsWith("/mnt/ext")
                      ? Usb
                      : HardDrive
                    : null
                }
                driveLabel={tr("fs_drives_label", undefined, "Drives")}
                drivesOpen={phoneMenu?.kind === "drives"}
                onDrives={(box) => togglePhoneMenu("drives", box)}
                moreLabel={tr("fs_more", undefined, "More")}
                moreOpen={phoneMenu?.kind === "more" || phoneMenu?.kind === "add-file" || phoneMenu?.kind === "add-folder"}
                onMore={(box) => togglePhoneMenu("more", box)}
                bell={ownTopBar ? <NotificationInbox variant="row" /> : undefined}
                disabled={!host?.trim()}
              />
            )}
            <div className={"mb-2 flex items-center gap-1 rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-1.5 py-0.5 text-xs sm:mb-4 sm:px-2.5 sm:py-1.5 shadow-[var(--edge-highlight),var(--shadow-1)] phone:mb-0! phone:landscape:min-w-0 phone:landscape:flex-1 phone:landscape:py-0.5!" + (pathDraft !== null ? " phone:landscape:basis-full" : "")}>
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => setPath(parent(path))}
                  disabled={path === "/"}
                  title={tr("fs_parent_dir", undefined, "Parent directory")}
                  className="shrink-0 rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)] disabled:opacity-30"
                >
                  <ArrowUp size={14} />
                </button>
                {pathDraft !== null ? (
                  <>
                  <datalist id="fs-path-suggestions">
                    {pathSuggestions(
                      recentPaths,
                      consolePins.pins ?? [],
                      (volumes ?? []).map((v) => v.path),
                    )
                      .filter((p) => p !== path)
                      .map((p) => (
                        <option key={p} value={p} />
                      ))}
                  </datalist>
                  <input
                    autoFocus
                    list="fs-path-suggestions"
                    value={pathDraft}
                    onChange={(ev) => setPathDraft(ev.target.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter") {
                        const next = normalizeTypedPath(pathDraft);
                        if (next) {
                          setPath(next);
                          setPathDraft(null);
                        } else {
                          toast({
                            tone: "warn",
                            message: tr(
                              "fs_go_to_path_bad",
                              undefined,
                              "That isn't a folder on the PS5. Type it like /data/homebrew.",
                            ),
                          });
                        }
                      }
                      if (ev.key === "Escape") setPathDraft(null);
                    }}
                    onBlur={() => setPathDraft(null)}
                    spellCheck={false}
                    aria-label={tr("fs_go_to_path", undefined, "Go to path")}
                    onFocus={(ev) => revealAboveKeyboard(ev.currentTarget, phone)}
                    enterKeyHint="go"
                    data-testid="fs-path-input"
                    className="input input-sm min-w-0 flex-1 font-mono text-xs phone:text-sm"
                  />
                  </>
                ) : (
                  <>
                    {crumbs(path).map((c, i, arr) => (
                      <span
                        key={c.path}
                        className="flex shrink-0 items-center gap-1"
                      >
                        <button
                          type="button"
                          onClick={() => setPath(c.path)}
                          // The first crumb is only an icon: its name is the path it opens.
                          aria-label={i === 0 ? c.path : undefined}
                          title={i === 0 ? c.path : undefined}
                          {...(i < arr.length - 1 ? dropProps(c.path) : {})}
                          className={
                            (dropTarget === c.path ? "ring-2 ring-[var(--color-accent)] " : "") +
                            "rounded px-1.5 py-0.5 font-mono " +
                            (i === arr.length - 1
                              ? "font-medium text-[var(--color-text)]"
                              : "text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]")
                          }
                        >
                          {i === 0 ? (
                            <Home size={12} className="inline -translate-y-[1px]" />
                          ) : (
                            c.label
                          )}
                        </button>
                        {i < arr.length - 1 && (
                          <ChevronRight
                            size={12}
                            className="text-[var(--color-muted)] rtl:rotate-180"
                          />
                        )}
                      </span>
                    ))}
                    <button
                      type="button"
                      onClick={() => setPathDraft(path)}
                      title={tr("fs_go_to_path", undefined, "Go to path")}
                      data-testid="fs-path-edit"
                      className="ms-1 shrink-0 rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]"
                    >
                      <Pencil size={12} />
                    </button>
                  </>
                )}
              </div>
              <RecentPathsDropdown
                onPick={(p) => setPath(p)}
                currentPath={path}
                onOpen={consolePins.refresh}
                console={
                  consolePins.pins
                    ? {
                        pins: consolePins.pins,
                        pinned: consolePins.isPinned(path),
                        onTogglePin: () =>
                          void consolePins.toggle(path).catch((e: unknown) =>
                            toast({
                              tone: "warn",
                              message: tr(
                                "fs_console_pin_failed",
                                { error: humanizeCaught(e) },
                                `Couldn't change the console's pinned folders: ${e instanceof Error ? e.message : String(e)}`,
                              ),
                            }),
                          ),
                      }
                    : undefined
                }
              />
            </div>
          </div>

          {/* Everything under the header: on a phone, the one part that scrolls. */}
          <div data-files-scroll="" data-scroll-inner="">
          {/* Clipboard banner: non-empty clipboard shows what's staged and
            where it came from; paste target is always the current path. A phone has a bar
            at the bottom instead (PhoneStagedBar). */}
          {clipboardActive && (
            <div data-testid="fs-staged-banner" className="mb-3 phone:hidden flex items-center gap-2 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-accent-soft)] p-2 text-xs">
              <ClipboardPaste size={14} className="text-[var(--color-accent)]" />
              <span>
                <span className="font-medium">
                  {tr("fs_item_count", { count: clipboard.items.length }, "Items: {count}")}
                </span>{" "}
                {clipboard.op === "cut"
                  ? tr("fs_to_move", undefined, "to move")
                  : tr("fs_to_copy", undefined, "to copy")}
                {clipboard.sourceLabel
                  ? ` ${tr("fs_from", undefined, "from")} ${clipboard.sourceLabel}`
                  : ""}
              </span>
              <div className="ms-auto flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void runPaste()}
                  disabled={bulkOp.op !== null || !host?.trim()}
                  className="rounded-full flex items-center gap-1 bg-[image:var(--accent-fill)] shadow-[var(--accent-glow)] px-2 py-1 text-xs font-medium text-[var(--color-accent-contrast)] disabled:opacity-50"
                >
                  {tr("fs_paste_here", undefined, "Paste here")}
                </button>
                <button
                  type="button"
                  onClick={() => clipboard.clear()}
                  className="rounded-full border shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] border-[var(--glass-edge)] bg-[var(--color-surface-raised)] p-1"
                  title={tr(
                    "fs_cancel_clipboard",
                    undefined,
                    "Cancel — forget the staged items",
                  )}
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          )}

          {/* Selection toolbar: only visible with ≥1 selected. */}
          {selectionActive && (
            <SelectionBar
              countLabel={tr(
                "fs_selected_count",
                { count: selected.size },
                `${selected.size} selected`,
              )}
              clearLabel={tr("fs_clear_selection", undefined, "Clear selection")}
              onClear={() => setSelected(new Set())}
              // A phone has the count in the header and the actions at the bottom (#936).
              className="phone:hidden"
            >
              {canInstallSelected && (
                <button
                  type="button"
                  onClick={startInstallSelected}
                  data-testid="fs-install-selected"
                  className={`${SELECTION_ACTION} border-[color-mix(in_srgb,var(--color-accent)_40%,transparent)] font-medium`}
                >
                  <PackagePlus size={12} />
                  {tr("fs_install_selected", undefined, "Install selected")}
                </button>
              )}
              <button
                type="button"
                onClick={() => startMove()}
                disabled={bulkOp.op !== null || !volumes?.length}
                className={`${SELECTION_ACTION} border-[color-mix(in_srgb,var(--color-accent)_40%,transparent)] font-medium`}
              >
                <FolderInput size={12} />
                {tr("fs_move_to", undefined, "Move to…")}
              </button>
              {otherConsoles > 0 && (
                <button
                  type="button"
                  onClick={() => startSend()}
                  data-testid="fs-send-console"
                  className={`${SELECTION_ACTION} border-[var(--glass-edge)]`}
                >
                  <Send size={12} />
                  {tr("fs_send_action", undefined, "Send to another console…")}
                </button>
              )}
              <button
                type="button"
                onClick={() => stageClipboard("cut")}
                disabled={bulkOp.op !== null}
                className={`${SELECTION_ACTION} border-[var(--glass-edge)]`}
              >
                <Scissors size={12} />
                {tr("fs_cut", undefined, "Cut")}
              </button>
              <button
                type="button"
                onClick={() => stageClipboard("copy")}
                disabled={bulkOp.op !== null}
                className={`${SELECTION_ACTION} border-[var(--glass-edge)]`}
              >
                <Copy size={12} />
                {tr("copy", undefined, "Copy")}
              </button>
              <button
                type="button"
                onClick={() => void runChmod777()}
                disabled={bulkOp.op !== null || chmodBusy}
                className={`${SELECTION_ACTION} border-[var(--glass-edge)]`}
              >
                <KeyRound size={12} />
                {tr("fs_chmod_777", undefined, "Set permissions (777)")}
              </button>
              <button
                type="button"
                onClick={() => snapshotPaths(selectedEntries.map((x) => joinPath(path, x.name)))}
                disabled={!host?.trim()}
                title={tr("fs_snapshot_tooltip", undefined, "Copy into a snapshot kept on the PS5, to put back later")}
                className={`${SELECTION_ACTION} border-[var(--glass-edge)]`}
              >
                <Archive size={12} />
                {tr("fs_snapshot_action", undefined, "Snapshot…")}
              </button>
              <button
                type="button"
                onClick={() => runBulkRename(Array.from(selected))}
                disabled={bulkOp.op !== null || selected.size === 0}
                title={tr(
                  "fs_bulk_rename_tooltip",
                  undefined,
                  "Bulk rename via pattern (s/old/new/, ^prefix_, _suffix$, lower, upper)",
                )}
                className={`${SELECTION_ACTION} border-[var(--glass-edge)]`}
              >
                <Pencil size={12} />
                {tr("fs_bulk_rename", undefined, "Bulk rename")}
              </button>
              <button
                type="button"
                onClick={runBulkDelete}
                disabled={bulkOp.op !== null}
                className={`${SELECTION_ACTION} border-[color-mix(in_srgb,var(--color-bad)_40%,transparent)] text-[var(--color-bad)]`}
              >
                <Trash2 size={12} />
                {tr("library_delete", undefined, "Delete")}
              </button>
            </SelectionBar>
          )}

          {mkdirDraft !== null && (
            // On a phone (#936) the name gets a line of its own across the card, under where it
            // goes, and Create and Cancel a line under it: in one row the field was a few pixels
            // wide and the buttons broke their words.
            <div
              data-testid="fs-mkdir"
              className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mb-3 flex items-center gap-2 p-2 text-sm phone:flex-wrap"
            >
              <FolderPlus size={14} className="shrink-0 text-[var(--color-muted)]" />
              <span className="text-xs text-[var(--color-muted)] phone:min-w-0 phone:flex-1 phone:[overflow-wrap:anywhere]">
                {tr("fs_create_in", undefined, "Create in")}{" "}
                <span className="font-mono">{path}</span>
              </span>
              <input
                autoFocus
                value={mkdirDraft}
                placeholder={tr("fs_folder_name", undefined, "folder name")}
                aria-label={tr("fs_folder_name", undefined, "folder name")}
                enterKeyHint="done"
                spellCheck={false}
                onChange={(e) => setMkdirDraft(e.target.value)}
                onFocus={(e) => revealAboveKeyboard(e.currentTarget.parentElement, phone)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") runMkdir();
                  if (e.key === "Escape") setMkdirDraft(null);
                }}
                data-testid="fs-mkdir-name"
                className="input input-sm min-w-0 flex-1 text-xs phone:basis-full phone:text-base"
              />
              <button
                type="button"
                onClick={runMkdir}
                className="shrink-0 whitespace-nowrap rounded-full bg-[image:var(--accent-fill)] shadow-[var(--accent-glow)] px-3 py-1 text-xs font-medium text-[var(--color-accent-contrast)] phone:flex-1 phone:text-sm"
              >
                {tr("fs_create", undefined, "Create")}
              </button>
              <button
                type="button"
                onClick={() => setMkdirDraft(null)}
                className="shrink-0 whitespace-nowrap rounded-full border shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-3 py-1 text-xs phone:flex-1 phone:text-sm"
              >
                {tr("cancel", undefined, "Cancel")}
              </button>
            </div>
          )}

          {linkInto !== null && host?.trim() && (
            <LinkToFolder
              host={host}
              dir={linkInto}
              onSaved={() => void refresh()}
              onClose={() => setLinkInto(null)}
            />
          )}

          {bulkOpHere && bulkOp.op !== null && (
            <BulkOpBanner
              host={host}
              op={bulkOp.op}
              total={bulkOp.total}
              done={bulkOp.done}
              currentName={bulkOp.currentName}
              currentSize={bulkOp.currentSize}
              fromPath={bulkOp.fromPath}
              toPath={bulkOp.toPath}
              startedAtMs={bulkOp.startedAtMs}
            />
          )}

          {/* An op running on ANOTHER console no longer blocks this one (ops are
            per-console now), but we still surface it so the user knows work is
            happening elsewhere and where to look — without rendering the other
            console's progress here as if it were this console's. */}
          {(bulkOpElsewhere || downloadElsewhere) && (
            <div className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mb-3 flex items-center gap-2 p-2 text-xs text-[var(--color-muted)]">
              <Spinner size={12} />
              <span>
                {tr(
                  "fs_op_on_other_console",
                  {
                    name: profileNameForHost(
                      bulkOpElsewhereHost ?? downloadElsewhereHost ?? "",
                      rosterProfiles,
                    ),
                  },
                  "A file operation is running on {name} — switch to that console's tab to see its progress.",
                )}
              </span>
            </div>
          )}

          {uploadQueue && uploadQueue.items.length > 0 && (
            <div className="mb-3 rounded-[var(--radius-card)] border border-[var(--color-border)] p-3 text-xs" data-testid="fs-upload-queue">
              <strong>{tr("queue_title", undefined, "Queue")} · {uploadQueue.items.length}</strong>
              {uploadQueue.error && <p role="alert">{uploadQueue.error}</p>}
              {uploadQueue.items.map((item) => (
                // Wraps: on a phone the buttons go below the name, which used to be squeezed to a few letters a line beside them (#794).
                <div key={item.id} className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 basis-[12rem] break-all" data-testid="fs-upload-queue-text">
                    {item.paused && <span className="me-1 inline-block whitespace-nowrap break-normal rounded bg-[var(--color-warn)]/15 px-1.5 py-px text-[10px] font-medium uppercase tracking-wide text-[var(--color-warn)]" data-testid="fs-upload-paused">{tr("queue_paused", undefined, "Paused")}</span>}
                    {item.request.steps?.flatMap((s) => s.kind === "list" ? s.files.map((f) => f.name) : [s.name]).join(", ")} → {item.request.destDir}
                    {item.paused === "sendNow" && <span className="block text-[var(--color-muted)]">{tr("queue_paused_for_send_now", undefined, "Paused for a Send now. It carries on by itself after.")}</span>}
                    {item.error && <span className="block text-[var(--color-bad)]">{humanizePs5Error(item.error) || item.error}</span>}
                  </span>
                  <span className="ms-auto flex max-w-full flex-wrap items-center gap-2">
                  {item.paused ? (
                    <Button size="sm" variant="secondary" data-testid="fs-upload-resume-item" onClick={() => resumeFsUploadItem(host, item.id, fsUploadDeps)}>
                      {tr("queue_resume", undefined, "Resume")}
                    </Button>
                  ) : !(uploadQueue.running && uploadQueue.currentId === item.id) && (
                    <Button size="sm" variant="ghost" data-testid="fs-upload-send-now" title={tr("queue_send_now_tip", undefined, "Send now: pauses the current upload and carries it on after this one")} onClick={() => sendFsUploadNow(host, item.id, fsUploadDeps)}>
                      {tr("queue_send_now", undefined, "Send now")}
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" disabled={uploadQueue.running && uploadQueue.currentId === item.id} onClick={() => removeFsUploadQueued(host, item.id, fsUploadDeps)}>
                    {tr("queue_remove", undefined, "Remove from queue")}
                  </Button>
                  </span>
                </div>
              ))}
              {/* Only when it would start something: a pick paused by itself has its own Resume,
                  and a second "Resume" under it did nothing (#794). */}
              {uploadQueue.paused && !uploadStopped && uploadQueue.items.some((i) => !i.paused) && (
                <Button size="sm" onClick={() => resumeFsUploadQueue(host, fsUploadDeps)}>{tr("queue_resume", undefined, "Resume")}</Button>
              )}
            </div>
          )}
          {busyEntry && bulkOp.op === null && (
            <div className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mb-3 flex flex-wrap items-center gap-2 p-2 text-xs">
              <Spinner size={12} tone="accent" />
              <span className="font-medium">
                {busyEntry.op === "rename"
                  ? tr("fs_busy_renaming", undefined, "Renaming")
                  : busyEntry.op === "delete"
                    ? tr("fs_busy_deleting", undefined, "Deleting")
                  : busyEntry.op === "upload"
                    ? tr("fs_busy_uploading", undefined, "Copying to PS5")
                    : tr("fs_busy_creating_folder", undefined, "Creating folder")}
              </span>
              <span className="text-[var(--color-muted)]">
                {busyEntry.name} ·{" "}
                {busyEntry.op === "upload" && uploadStartedAtMs > 0 ? (
                  <ElapsedSince sinceMs={uploadStartedAtMs} />
                ) : (
                  formatDuration(elapsedMs / 1000)
                )}
              </span>
              {busyEntry.op === "upload" && (
                <FsUploadProgress host={host} onCancel={cancelUpload} onPause={() => pauseFsUpload(host, fsUploadDeps)} />
              )}
            </div>
          )}

          {Object.entries(hashing).map(([remote, name]) => (
            <div
              key={remote}
              className="mb-3 flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2 text-sm"
              data-testid="fs-hash"
              role="status"
            >
              <Spinner size={14} />
              <span className="min-w-0 flex-1 truncate">
                {tr("fs_hash_running", { name }, `Checking ${name}`)}
              </span>
            </div>
          ))}

          {unpackOp && (
            <div className="mb-3 flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2 text-sm" data-testid="fs-unpack">
              <Spinner size={14} />
              <span className="min-w-0 flex-1 truncate">
                {tr("fs_unpack_running", { name: unpackOp.name }, `Decompressing ${unpackOp.name}`)}
                {unpackOp.total > 0 &&
                  ` · ${formatBytes(unpackOp.done)} / ${formatBytes(unpackOp.total)} (${Math.floor((unpackOp.done / unpackOp.total) * 100)}%)`}
                {unpackOp.total > 0 && !unpackOp.stopping && (
                  <RateFigures id={`unpack:${unpackOp.name}`} done={unpackOp.done} total={unpackOp.total} prefix=" · " />
                )}
              </span>
              <Button variant="secondary" size="sm" disabled={unpackOp.stopping} onClick={() => void stopUnpack()}>
                {tr("fs_unpack_stop", undefined, "Stop")}
              </Button>
            </div>
          )}

          {extractOp && (
            <div className="mb-3 flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2 text-sm" data-testid="fs-extract">
              <Spinner size={14} />
              <span className="min-w-0 flex-1 truncate">
                {tr("fs_extract_running", { name: extractOp.name }, `Extracting ${extractOp.name}`)}
                {extractOp.total > 0 &&
                  ` · ${formatBytes(extractOp.done)} / ${formatBytes(extractOp.total)} (${Math.min(100, Math.floor((extractOp.done / extractOp.total) * 100))}%)`}
                {extractOp.total > 0 && !extractOp.stopping && (
                  <RateFigures id={`extract:${extractOp.name}`} done={extractOp.done} total={extractOp.total} prefix=" · " />
                )}
              </span>
              <Button variant="secondary" size="sm" disabled={extractOp.stopping} onClick={() => void stopExtract()}>
                {tr("fs_extract_stop", undefined, "Stop")}
              </Button>
            </div>
          )}

          {downloadHere && (
            <DownloadOpBanner
              host={host}
              rootName={downloadOp.rootName}
              rootSrcPath={downloadOp.rootSrcPath}
              destDir={downloadOp.destDir}
              startedAtMs={downloadOp.startedAtMs}
            />
          )}

          {actionError && (
            <div className="mb-3" data-testid="fs-action-error">
              <ErrorCard
                title={tr("fs_action_failed_title", undefined, "That didn't work")}
                detail={actionError}
                action={
                  <Button variant="secondary" size="sm" onClick={() => setActionFailure(null)}>
                    {tr("dismiss", undefined, "Dismiss")}
                  </Button>
                }
              />
            </div>
          )}

          {error && (
            <div className="mb-3">
              <ErrorCard
                title={tr("fs_list_failed_title", undefined, "Couldn't read this folder")}
                detail={error}
                action={
                  <Button variant="secondary" size="sm" onClick={() => void refresh()}>
                    {tr("fs_retry", undefined, "Retry")}
                  </Button>
                }
              />
            </div>
          )}

          {/* An "Add files" upload that ended on a failure. It lives in the store, so it is
            here on every visit until the user resumes it or dismisses it. */}
          {uploadStopped && uploadName === null && (
            <div
              className={`mb-3 rounded-[var(--radius-card)] border bg-[var(--color-surface-raised)] px-4 py-3.5 text-sm shadow-[var(--edge-highlight),var(--shadow-1)] ${uploadStopped.why === "failed" ? "border-[color-mix(in_srgb,var(--color-bad)_40%,transparent)]" : "border-[var(--glass-edge)]"}`}
              data-testid="fs-upload-stopped"
            >
              <div className="font-medium">
                {uploadStopped.why === "user"
                  ? tr(
                      "fs_upload_stopped_by_user",
                      stoppedAt,
                      "You stopped this copy at {name} ({done} of {count} done)",
                    )
                  : uploadStopped.why === "interrupted"
                    ? tr(
                        "fs_upload_stopped_interrupted",
                        stoppedAt,
                        "This copy was interrupted when the app closed, at {name} ({done} of {count} done)",
                      )
                    : tr(
                        "fs_upload_stopped_title",
                        stoppedAt,
                        "Copy to PS5 stopped at {name} ({done} of {count} done)",
                      )}
              </div>
              {uploadStopped.error && (
                <div className="mt-1 break-words text-xs text-[var(--color-muted)]">
                  {humanizePs5Error(uploadStopped.error) || uploadStopped.error}
                </div>
              )}
              {/* A stopped multi-file job: the files not (known to be) in place yet. */}
              {uploadStopped.notLanded && uploadStopped.notLanded.length > 0 && (
                <div
                  className="mt-1 break-words text-xs text-[var(--color-muted)]"
                  data-testid="fs-upload-not-landed"
                >
                  {tr(
                    "fs_upload_not_landed",
                    { names: namesPreview(uploadStopped.notLanded) },
                    `Not on the PS5 yet: ${namesPreview(uploadStopped.notLanded)}`,
                  )}
                </div>
              )}
              <div className="mt-1 text-xs text-[var(--color-muted)]">
                {tr(
                  "fs_upload_stopped_hint",
                  undefined,
                  "What already reached the PS5 is kept. Resume sends only the rest.",
                )}{" "}
                {tr(
                  "fs_upload_dismiss_hint",
                  undefined,
                  "Dismiss gives up the rest and deletes the unfinished item from the PS5.",
                )}
              </div>
              <div className="mt-2 flex gap-2">
                <Button
                  size="sm"
                  onClick={() => void resumeFsUpload(host, fsUploadDeps).then((r) => {
                    if (r.ok) resumeFsUploadQueue(host, fsUploadDeps);
                  })}
                >
                  {tr("upload_dialog_resume", undefined, "Resume")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => giveUpFsUploadStopped(host, fsUploadDeps)}
                >
                  {tr("dismiss", undefined, "Dismiss")}
                </Button>
              </div>
            </div>
          )}

          {uploadUnreadable && uploadUnreadable.length > 0 && (
            <div
              className="mb-3 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-surface-raised)] px-4 py-3.5 text-sm shadow-[var(--edge-highlight),var(--shadow-1)]"
              data-testid="fs-upload-unreadable"
            >
              <div className="break-words">
                {tr(
                  "fs_upload_unreadable",
                  { names: namesPreview(uploadUnreadable.map(baseNameOf)) },
                  `These files could not be read on this computer, so they were not copied: ${namesPreview(uploadUnreadable.map(baseNameOf))}`,
                )}
              </div>
              <div className="mt-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => clearFsUploadUnreadable(host)}
                >
                  {tr("dismiss", undefined, "Dismiss")}
                </Button>
              </div>
            </div>
          )}

          {/* Errors written to the bulk-op or download stores are
            surfaced here too — local `error` state is lost on screen
            unmount, but the store survives navigation. Without this
            banner, a paste/delete/download that fails while the user
            is on another tab silently drops the error and the user
            gets no signal that the op finished badly. Each banner is
            dismissible (clearError) so it doesn't block subsequent
            operations. */}
          {bulkOp.errorBanner && (
            <div className="mb-3">
              <ErrorCard
                title={tr("fs_bulk_error_title", "Error")}
                detail={humanizePs5Error(bulkOp.errorBanner) || bulkOp.errorBanner}
                onDismiss={() => fsBulk.clearError()}
              />
            </div>
          )}

          {downloadOp.errorBanner && !downloadOp.active && (
            <div className="mb-3">
              <ErrorCard
                title={tr("fs_download_error_title", "Download failed")}
                detail={humanizePs5Error(downloadOp.errorBanner) || downloadOp.errorBanner}
                onDismiss={() => fsDownload.clearError()}
              />
            </div>
          )}

          {/* No entries yet and no error → we're connected (this whole block is
              inside ConnectionGate require="payload") and simply still listing
              the directory. Show a loading state, not the old "connect first"
              message — by here the console is already reachable, so that copy
              was both stale and confusing. */}
          {entries === null && !error && (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--color-muted)]">
              <Spinner size={14} />
              {tr("fs_listing", undefined, "Reading directory…")}
            </div>
          )}

          {/* Right-click on the list's empty space opens the folder menu (New folder,
              Paste, Refresh); a row's own handler stops the event first. */}
          <div
            data-testid="fs-list-area"
            className="min-h-[12rem]"
            onContextMenu={(ev) => {
              if (!entries) return;
              ev.preventDefault();
              setRowMenu({ x: ev.clientX, y: ev.clientY, entry: null });
            }}
          >
            {meshHome && (
              <div
                className="mb-2 flex items-start gap-2 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-accent-soft)] px-3 py-2 text-xs"
                data-testid="fs-mesh-home"
              >
                <FolderSync size={14} className="mt-0.5 shrink-0 text-[var(--color-accent-bright)]" aria-hidden />
                <span>
                  {tr(
                    "fs_mesh_home_note",
                    undefined,
                    "This folder is a Mesh Drive, kept the same on every device in it. Its sync file is hidden here: leave the folder where it is and don't rename it, or the drive treats it as offline.",
                  )}
                </span>
              </div>
            )}
            {entries && entries.length === 0 && (
              <div className="rounded-[var(--radius-card)] border border-dashed border-[var(--glass-edge)] p-4 text-center text-xs text-[var(--color-muted)]">
                {tr("fs_empty_folder", "Empty folder.")}
              </div>
            )}

            {entries && entries.length > 0 && (
              <div className="mb-1 flex items-center gap-2 px-2 text-xs text-[var(--color-muted)]">
                <input
                  type="checkbox"
                  checked={selected.size > 0 && selected.size === entries.length}
                  ref={(el) => {
                    if (el)
                      el.indeterminate =
                        selected.size > 0 && selected.size < entries.length;
                  }}
                  onChange={toggleAll}
                  // A phone has Select all in the header while selecting.
                  className="h-3.5 w-3.5 rounded border-[var(--color-border)] phone:hidden"
                  title={tr("fs_select_all", undefined, "Select all")}
                  aria-label={tr("fs_select_all", undefined, "Select all")}
                />
                <span>
                  {tr("fs_item_count", { count: entries.length }, "Items: {count}")}
                </span>
                <span className="ms-auto flex items-center gap-1">
                  {(
                    [
                      ["name", tr("fs_sort_name", undefined, "Name")],
                      ["size", tr("fs_sort_size", undefined, "Size")],
                      ["mtime", tr("fs_sort_modified", undefined, "Modified")],
                    ] as [SortKey, string][]
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setSort((cur) => nextSort(cur, k))}
                      className="chip border-transparent px-2 py-0.5 sm:px-2.5 sm:py-1"
                      aria-pressed={sort.key === k}
                    >
                      {label}
                      {sort.key === k ? (sort.desc ? " ↓" : " ↑") : ""}
                    </button>
                  ))}
                </span>
              </div>
            )}

            <ul
              ref={rowsListRef}
              data-files-rows=""
              className={phone ? "grid" : "grid gap-1.5"}
              style={{ paddingTop: rowsBefore, paddingBottom: rowsAfter }}
              // ↑ / ↓ from a focused row move to the row above or below it.
              onKeyDown={(ev) => {
                if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
                if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
                if (renaming !== null) return;
                const li = (ev.target as HTMLElement).closest<HTMLElement>("[data-fs-name]");
                if (!li) return;
                const at = sortedEntries.findIndex((x) => x.name === li.dataset.fsName);
                const next = sortedEntries[at + (ev.key === "ArrowDown" ? 1 : -1)];
                if (at < 0 || !next) return;
                ev.preventDefault();
                focusRow(next.name);
              }}
            >
              {sortedEntries.slice(rowsStart, rowsEnd).map((e) => {
                const isDir = e.kind === "dir";
                const Icon = isDir ? Folder : FileIcon;
                const isRenaming = renaming === e.name;
                const isSelected = selected.has(e.name);
                const folderSize = isDir
                  ? folderSizeState(joinPath(path, e.name), knownFolderSize(sizeChildren, e.name), measureQueue)
                  : null;
                // Nothing to say under a folder's name on a phone but its date: that goes beside
                // the name, or under it when the name is long (#936).
                const dateBeside = phone && folderSize?.kind === "unknown";
                const isRevealed =
                  revealed !== null && revealed.dir === path && revealed.name === e.name;
                // The row's box. A wide window has it before the icon, always. A phone shows it
                // only while selecting, at the end of the row where ⋮ was, so the icon and the
                // name stay where they are when selection mode starts (#936).
                const rowBox = (
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggleSelected(e.name)}
                    aria-label={e.name}
                    className="h-3.5 w-3.5! shrink-0 phone:h-5 phone:w-5!"
                  />
                );
                return (
                  <li
                    key={e.name}
                    data-fs-name={e.name}
                    data-fs-revealed={isRevealed ? "" : undefined}
                    // Focusable from the keyboard (arrows) without being a tab stop of its own.
                    tabIndex={-1}
                    onKeyDown={(ev) => {
                      // Enter on the row itself (a file row: its name is not a button) opens it.
                      if (ev.key !== "Enter" || ev.target !== ev.currentTarget || isRenaming) return;
                      ev.preventDefault();
                      ev.stopPropagation();
                      // Selecting on a phone, Enter ticks the row as a tap does.
                      if (phoneSelecting) toggleSelected(e.name);
                      else openEntry(e);
                    }}
                    // Drag rows out of the window onto this computer (desktop app), or onto
                    // another folder here to move them (Alt/Option in the desktop app). Not in
                    // the phone layout: there a held finger selects, and a draggable row turns
                    // the hold into a drag that cancels it (#936).
                    draggable={!phone && (canDragOut || dragMoveWorks)}
                    {...(isDir ? dropProps(joinPath(path, e.name)) : {})}
                    onDragStart={dragStart(e, isSelected)}
                    // A drag let go outside any folder gets no drop or leave: clear the highlight.
                    onDragEnd={() => setDropTarget(null)}
                    onDoubleClick={(ev) => {
                      if ((ev.target as HTMLElement).closest("input,button"))
                        return;
                      // Selecting on a phone, two quick taps tick and untick the row.
                      if (phoneSelecting) return;
                      openEntry(e);
                    }}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      // A finger's long press selects on a phone: the browser's own long press
                      // (this event, on Android) opens no menu there.
                      if (phone && longPress.contextMenu()) return;
                      setRowMenu({ x: ev.clientX, y: ev.clientY, entry: e });
                    }}
                    // A long press with a finger starts selection mode on a phone (#936).
                    onPointerDown={(ev) => {
                      if (phone && !isRenaming) longPress.down(e.name, ev.clientX, ev.clientY, ev.pointerType);
                    }}
                    onPointerMove={(ev) => longPress.move(ev.clientX, ev.clientY)}
                    onClickCapture={(ev) => {
                      // Selecting on a phone, a tap anywhere on the row ticks it; the checkbox
                      // and a rename field keep their own clicks.
                      if (!phoneSelecting || (ev.target as HTMLElement).closest("input")) return;
                      ev.preventDefault();
                      ev.stopPropagation();
                      toggleSelected(e.name);
                    }}
                    className={
                      // A phone has one flat list from edge to edge, a line between the rows, as
                      // low as a finger allows (#936); wider windows a card for each row.
                      (phone
                        ? "relative flex min-h-[max(3rem,48px)] items-center gap-2.5 border-b py-1 ps-[var(--files-pad-x,0.5rem)] text-sm transition-colors select-none [-webkit-touch-callout:none] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--color-accent)] "
                        : "flex items-center gap-2 rounded-[var(--radius-card)] border px-2.5 py-1 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-[var(--color-accent)] sm:gap-3 sm:px-3.5 sm:py-2.5 ") +
                      (isRevealed ? "fs-reveal " : "") +
                      (isDir && dropTarget === joinPath(path, e.name)
                        ? "ring-2 ring-[var(--color-accent)] "
                        : "") +
                      (isSelected
                        ? "border-[color-mix(in_srgb,var(--color-accent)_40%,transparent)] bg-[var(--color-accent-soft)]"
                        : phone
                          ? "border-[var(--glass-edge)] active:bg-[var(--color-surface-raised)]"
                          : "border-[var(--glass-edge)] bg-[var(--color-surface-raised)] hover:bg-[var(--color-float)]")
                    }
                  >
                    {!phone && rowBox}
                    <Icon
                      size={phone ? 28 : 16}
                      strokeWidth={phone ? 1.5 : 2}
                      className={
                        isDir
                          ? "shrink-0 text-[var(--color-accent)] phone:fill-[var(--color-accent-soft)]"
                          : "shrink-0 text-[var(--color-muted)]"
                      }
                    />
                    {isRenaming ? (
                      <input
                        autoFocus
                        value={renameDraft}
                        aria-label={tr("fs_rename_input_label", { name: e.name }, "New name for {name}")}
                        onChange={(ev) => setRenameDraft(ev.target.value)}
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter") runRename(e.name);
                          if (ev.key === "Escape") setRenaming(null);
                        }}
                        onBlur={() => setRenaming(null)}
                        onFocus={(ev) => revealAboveKeyboard(ev.currentTarget, phone)}
                        enterKeyHint="done"
                        spellCheck={false}
                        data-testid="fs-rename-input"
                        className="input input-sm min-w-0 flex-1 phone:text-base"
                      />
                    ) : (
                      <div
                        className={
                          "flex min-w-0 flex-1 " +
                          (dateBeside
                            ? "flex-wrap items-center gap-x-2"
                            : "flex-col roomy:flex-row roomy:items-center roomy:gap-3")
                        }
                      >
                        <button
                          type="button"
                          data-fs-open=""
                          onClick={() => {
                            if (isDir) setPath(joinPath(path, e.name));
                          }}
                          title={e.name}
                          className={
                            // On a phone a long name wraps (up to three lines) instead of being cut off
                            // early, with the tag and size on the line below (#923); a phone held
                            // sideways too (#931). A file's name (a disabled button) lets a phone's
                            // taps and long presses through to the row (#936): a disabled button
                            // swallows them. The button is only as tall as the name, so the size
                            // sits right under it; a folder's covers its whole row for the finger.
                            "min-w-0 truncate text-start text-sm phone:line-clamp-3 phone:min-h-0! phone:leading-tight phone:whitespace-normal phone:[overflow-wrap:anywhere] phone:disabled:pointer-events-none roomy:flex-1 " +
                            (isDir
                              ? "font-medium hover:text-[var(--color-accent)] phone:after:absolute phone:after:inset-0 phone:after:content-['']"
                              : "")
                          }
                          disabled={!isDir}
                        >
                          {/* A name keeps its own order in a right-to-left language ("(1).pkg"). */}
                          <bdi>{e.name}</bdi>
                        </button>
                        <div className={"flex items-center gap-x-2 phone:flex-wrap roomy:contents" + (dateBeside ? " ms-auto" : "")} data-testid="fs-row-meta">
                          {!isDir && hashing[joinPath(path, e.name)] !== undefined && (
                            <span className="shrink-0" data-testid="fs-row-hashing">
                              <Spinner size={12} tone="accent" />
                            </span>
                          )}
                          {(() => {
                            const tag = gameFormatTag(e.name, isDir);
                            if (!tag) return null;
                            return (
                              <span
                                data-testid="fs-format-tag"
                                className={
                                  "shrink-0 rounded border border-[var(--glass-edge)] px-1 text-[10px] leading-4 font-medium text-[var(--color-muted)] sm:text-[11px] " +
                                  // A folder already shows its icon: the word only where there is room.
                                  (tag === "folder" ? "hidden roomy:inline" : "")
                                }
                              >
                                {gameFormatLabel(tag, tr("fs_tag_folder", undefined, "Folder"))}
                              </span>
                            );
                          })()}
                          {folderSize ? (
                            <FolderSizeCell
                              state={folderSize}
                              tr={tr}
                              // A folder's dash would be a line of its own on a phone.
                              className={folderSize.kind === "unknown" ? "phone:hidden" : ""}
                              sizeOnly={phone}
                            />
                          ) : (
                            <span className="shrink-0 text-xs text-[var(--color-muted)] tabular-nums">
                              {formatBytes(e.size)}
                            </span>
                          )}
                          {/* When it was changed, at the end of a phone's row (#936). */}
                          {phone && !!e.mtime && (
                            <span className="ms-auto shrink-0 text-xs text-[var(--color-muted)] tabular-nums" data-testid="fs-row-date">
                              <span className="sr-only">{tr("fs_sort_modified", undefined, "Modified")} </span>
                              {formatDate(e.mtime * 1000, "date")}
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                    <RowActionButtons entry={e} ctx={rowActionsCtx} />
                    {/* On a phone ⋮ and the box share one place: selecting, ⋮ keeps its room but
                        is not shown, and the box sits over it. Renaming, the name has its room (#936). */}
                    <span
                      className={
                        phone
                          ? isRenaming
                            ? "hidden"
                            : "relative -ms-2 grid min-w-11 shrink-0 place-items-center *:col-start-1 *:row-start-1"
                          : "contents"
                      }
                      data-testid="fs-row-end"
                    >
                      <RowActionsTrigger
                        label={tr(
                          "fs_row_actions",
                          { name: e.name },
                          `Actions for ${e.name}`,
                        )}
                        open={actionsMenuEntry?.name === e.name}
                        hidden={phoneSelecting}
                        onToggle={(r) =>
                          setActionsMenu((cur) =>
                            cur && cur.path === path && cur.name === e.name
                              ? null
                              : {
                                  path,
                                  name: e.name,
                                  anchor: {
                                    left: r.left,
                                    right: r.right,
                                    top: r.top,
                                    bottom: r.bottom,
                                  },
                                },
                          )
                        }
                      />
                      {phone && selecting && rowBox}
                    </span>
                  </li>
                );
              })}
            </ul>
            {canDragOut && sortedEntries.length > 0 && (
              <p className="mt-2 text-xs text-[var(--color-muted)]" data-testid="fs-drag-hint">
                {dragMoveWorks
                  ? tr(
                      "fs_drag_hint_move",
                      undefined,
                      "Drag files and folders out of the window to copy them to this computer, or drag them in to copy them here. Hold Alt (⌥ Option on a Mac) while dragging to move them into a folder here.",
                    )
                  : tr(
                      "fs_drag_hint",
                      undefined,
                      "Drag files and folders out of the window to copy them to this computer, or drag them in to copy them here.",
                    )}
              </p>
            )}
          </div>
          {phoneSelecting && (
            <>
              {/* Room under the last row: the bar floats over the bottom of the list. */}
              <div aria-hidden className="h-20 roomy:hidden" />
              <PhoneSelectionActions
                label={tr("fs_selection_actions", undefined, "Actions for the selected items")}
                actions={[
                  {
                    id: "copy",
                    icon: Copy,
                    label: tr("copy", undefined, "Copy"),
                    run: () => stageClipboard("copy"),
                    disabled: bulkOp.op !== null || selected.size === 0,
                  },
                  {
                    id: "move",
                    icon: FolderInput,
                    label: tr("fs_move_to", undefined, "Move to…"),
                    run: () => startMove(),
                    disabled: bulkOp.op !== null || !volumes?.length || selected.size === 0,
                  },
                  {
                    id: "rename",
                    icon: Pencil,
                    label: tr("fs_rename", "Rename"),
                    // One item: its name in place, as the row's own Rename. Several: the pattern.
                    run: () => {
                      const names = Array.from(selected);
                      if (names.length === 1) {
                        endSelection();
                        startRename(names[0]);
                      } else void runBulkRename(names);
                    },
                    disabled: bulkOp.op !== null || selected.size === 0,
                  },
                  {
                    id: "delete",
                    icon: Trash2,
                    label: tr("library_delete", undefined, "Delete"),
                    run: () => void runBulkDelete(),
                    disabled: bulkOp.op !== null || selected.size === 0,
                    tone: "bad",
                  },
                  {
                    id: "more",
                    icon: MoreHorizontal,
                    label: tr("fs_more", undefined, "More"),
                    run: (box) => togglePhoneMenu("selection", box),
                    disabled: selected.size === 0,
                    menu: phoneMenu?.kind === "selection",
                  },
                ]}
              />
            </>
          )}
          {phoneStaged && (
            <>
              <div aria-hidden className="h-20 roomy:hidden" />
              <PhoneStagedBar
                label={tr("fs_staged_bar", undefined, "Items to paste")}
                countLabel={
                  clipboard.op === "cut"
                    ? tr("fs_staged_move", { count: clipboard.items.length }, `Items to move: ${clipboard.items.length}`)
                    : tr("fs_staged_copy", { count: clipboard.items.length }, `Items to copy: ${clipboard.items.length}`)
                }
                fromLabel={
                  clipboard.sourceLabel
                    ? tr("fs_staged_from", { path: clipboard.sourceLabel }, `From ${clipboard.sourceLabel}`)
                    : null
                }
                pasteLabel={tr("fs_paste_here", undefined, "Paste here")}
                onPaste={() => void runPaste()}
                pasteDisabled={bulkOp.op !== null || !host?.trim()}
                cancelLabel={tr("cancel", undefined, "Cancel")}
                onCancel={() => clipboard.clear()}
              />
            </>
          )}
          </div>
          <FilesColumn on={phone && view === null} />
          {preview && (
            <Modal
              open
              onClose={() => setPreview(null)}
              title={preview.name}
              size="xl"
              bodyClassName="p-3"
            >
              <div className="mb-2 text-xs text-[var(--color-muted)]">
                {formatBytes(preview.size)} · {preview.kind}
              </div>
              {preview.kind === "image" ? (
                <img
                  src={preview.body}
                  alt={preview.name}
                  className="mx-auto max-h-full"
                />
              ) : (
                <pre className="whitespace-pre-wrap break-all font-mono text-xs">
                  {preview.body}
                </pre>
              )}
            </Modal>
          )}
        </div>
        </TwoPanesFrame>
      </ConnectionGate>
    </div>
  );
}

/**
 * Rich progress banner for bulk file ops (delete, paste-move, paste-copy).
 *
 * Shows the per-file size + source/destination paths so users know
 * what's actually moving and where it's going. The progress bar is
 * "determinate by file count" but the per-file copy is still an
 * opaque payload-side fs_copy — for a single 10 GiB file the bar
 * sits at 0% for the whole copy. We layer an indeterminate animated
 * stripe on top so the bar still LOOKS alive during long single-
 * file copies. Real byte-level progress would need payload-side
 * incremental fs_copy events; future work.
 */
/** Byte progress of an "Add files" upload (see `runUpload`). */
type UploadProgress = Pick<
  FsUploadActive,
  "sent" | "total" | "index" | "count" | "jobId" | "live" | "retry" | "resumed"
>;

/** Time since `sinceMs`, ticking: a run that outlives the screen keeps its real age. */
/** A row's ⋮ menu (the phone layout): the row's own actions, then `extra`, then Delete, which
 *  stays last. */
function RowMoreMenu({
  entry,
  ctx,
  extra,
  anchor,
  onClose,
}: {
  entry: DirEntry;
  ctx: RowActionsContext;
  extra: RowMenuItem[];
  anchor: { left: number; right: number; top: number; bottom: number };
  onClose: () => void;
}) {
  const own = rowActionMenuItems(buildRowActions(entry, ctx));
  const last = Math.max(0, own.length - 1);
  return (
    <RowMenu
      x={anchor.right}
      y={anchor.bottom}
      anchor={anchor}
      onClose={onClose}
      items={[...own.slice(0, last), ...extra, ...own.slice(last)]}
    />
  );
}

function ElapsedSince({ sinceMs }: { sinceMs: number }) {
  const [now, setNow] = useState(sinceMs);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const t = window.setInterval(tick, 500);
    return () => window.clearInterval(t);
  }, [sinceMs]);
  return <>{formatDuration(Math.max(0, now - sinceMs) / 1000)}</>;
}

/** The console's running upload, read straight from the store so only this part of the
 *  screen re-renders at the poll rate. */
function FsUploadProgress({
  host,
  onCancel,
  onPause,
}: {
  host: string;
  onCancel: () => void;
  onPause: () => void;
}) {
  const active = useFsUploadStore((s) => fsUploadForHost(s, host).active);
  if (!active) return null;
  return <UploadProgressDetail progress={active} onCancel={onCancel} onPause={onPause} />;
}

/** Bytes, percent, speed, time left and a bar for an "Add files" upload, and Cancel. Once every
 *  byte is sent the console still has to make the files permanent: that phase says so (with the
 *  console's own count when it sends one) instead of sitting at 100%. */
function UploadProgressDetail({
  progress,
  onCancel,
  onPause,
}: {
  progress: UploadProgress;
  onCancel: () => void;
  /** Absent: no Pause (the copy cannot be paused). */
  onPause?: () => void;
}) {
  const tr = useTr();
  const { sent, total, index, count, jobId, live, retry, resumed } = progress;
  // `sent` includes what a resumed upload found already on the console: the bar starts there,
  // while speed and time left are measured on this run's bytes alone.
  const had = Math.max(0, Math.min(sent, resumed ?? 0));
  const { rate, etaSeconds } = useRateEta(jobId, sent - had, Math.max(0, total - had));
  const resumedHave = resumedShown(resumed, total);
  const pct = total > 0 ? Math.min(100, (sent / total) * 100) : null;
  const finishing = total > 0 && sent >= total;
  const settleLeft = live?.settling ? live.settleLeft : undefined;
  return (
    <div className="mt-1 basis-full" data-testid="fs-upload-progress">
      {resumedHave !== null && (
        <div className="mb-1 text-[var(--color-muted)]" data-testid="fs-upload-resumed">
          {tr(
            "upload_resumed_have",
            { have: formatBytes(resumedHave) },
            "Resumed: {have} was already on the PS5.",
          )}
        </div>
      )}
      {retry && (
        <div
          className="mb-1 text-[var(--color-warn)]"
          data-testid="fs-upload-retrying"
        >
          {tr(
            "fs_upload_retrying",
            { attempt: retry.attempt, of: retry.of },
            "Connection lost. Trying again ({attempt} of {of})…",
          )}
        </div>
      )}
      <div className="mb-1 flex flex-wrap items-center gap-x-2 font-mono text-[var(--color-muted)]">
        {count > 1 && (
          <span>
            {tr(
              "fs_bulk_progress",
              { done: index + 1, total: count },
              "{done} of {total}",
            )}
          </span>
        )}
        <span>
          {pct !== null
            ? `${formatBytes(sent)} / ${formatBytes(total)} (${pct.toFixed(0)}%)`
            : formatBytes(sent)}
        </span>
        {!finishing && rate > 0 && <span>{formatBytes(rate)}/s</span>}
        {!finishing && etaSeconds !== null && (
          <span>
            {tr(
              "fs_progress_eta",
              { time: formatEtaSeconds(etaSeconds) },
              `about ${formatEtaSeconds(etaSeconds)} left`,
            )}
          </span>
        )}
        {finishing && live?.verifying && !live.settling && (
          <span className="text-[var(--color-muted)]" data-testid="fs-upload-verifying">
            {tr("upload_phase_verifying", undefined, "Verifying on the PS5…")}
          </span>
        )}
        {finishing && !(live?.verifying && !live.settling) && (
          <span className="text-[var(--color-warn)]">
            {tr(
              "upload_phase_settling",
              undefined,
              "Finishing on the console…",
            )}
            {settleLeft !== undefined &&
              ` ${tr(
                "fs_finishing_files_left",
                { left: formatNumber(settleLeft) },
                `${formatNumber(settleLeft)} files left`,
              )}`}
          </span>
        )}
        {onPause && (
          <button
            type="button"
            data-testid="fs-upload-pause"
            onClick={onPause}
            title={tr("queue_pause_tip", undefined, "Pause: keeps what is sent and lets the next item go")}
            className="rounded-full border shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] border-[var(--glass-edge)] bg-[var(--color-surface-raised)] ms-auto px-3 py-1"
          >
            {tr("queue_pause", undefined, "Pause")}
          </button>
        )}
        <button
          type="button"
          onClick={onCancel}
          className={`rounded-full border shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-3 py-1 ${onPause ? "" : "ms-auto"}`}
        >
          {tr("cancel", undefined, "Cancel")}
        </button>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-surface-3)]">
        <div
          className={`h-full bg-[image:var(--accent-fill)] transition-[width] duration-300 ${
            pct === null || finishing ? "animate-pulse" : ""
          }`}
          style={{ width: `${Math.max(pct ?? 0, 4)}%` }}
        />
      </div>
    </div>
  );
}

function BulkOpBanner({
  host,
  op,
  total,
  done,
  currentName,
  currentSize,
  fromPath,
  toPath,
  startedAtMs,
}: {
  /** Console this banner belongs to — scopes the per-tick subscriptions
   *  and the Stop button to this console's bulk-op slot. */
  host: string;
  op: "delete" | "paste-move" | "paste-copy";
  total: number;
  done: number;
  currentName: string;
  currentSize: number | null;
  fromPath: string;
  toPath: string;
  startedAtMs: number;
}) {
  const tr = useTr();
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  const elapsedSec =
    startedAtMs > 0 ? Math.max(0, (now - startedAtMs) / 1000) : 0;
  const pctByFiles = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  const verb =
    op === "delete"
      ? tr("library_busy_delete", undefined, "Deleting")
      : op === "paste-move"
        ? tr("fs_busy_moving", undefined, "Moving")
        : tr("fs_busy_copying", undefined, "Copying");

  const cancelRequested = useFsBulkOpStore(
    (s) => bulkOpForHost(s, host).cancelRequested,
  );
  // Per-item byte progress fed by the paste-loop poller via
  // FS_OP_STATUS. 0 for delete (no per-byte concept) and during
  // the brief window between item-start and the first poll reply.
  const currentBytesCopied = useFsBulkOpStore(
    (s) => bulkOpForHost(s, host).currentBytesCopied,
  );
  const itemPct =
    currentSize !== null && currentSize > 0 && currentBytesCopied > 0
      ? Math.min(100, (currentBytesCopied / currentSize) * 100)
      : null;
  // Rate and time left for the item being copied, from the byte counter the poller
  // keeps current (a trailing window: a big copy moves in bursts). The key restarts the
  // window for each item, so an earlier item's pace never leaks into the next one.
  const { rate: itemSpeed, etaSeconds: itemEta } = useRateEta(
    `${currentName}|${done}`,
    currentBytesCopied,
    currentSize ?? 0,
  );
  // Every byte is written but the item is not done yet: the console is renaming into
  // place (and, for a move, deleting the original). It moves no bytes, so say so rather
  // than sit on 100%.
  const finishing =
    op !== "delete" &&
    currentSize !== null &&
    currentSize > 0 &&
    currentBytesCopied >= currentSize;
  // Whole-batch bar: finished items plus the current item's fraction.
  const pctOverall =
    total > 0
      ? Math.min(100, ((done + (itemPct ?? 0) / 100) / total) * 100)
      : pctByFiles;

  return (
    <div className="mb-3 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-accent-soft)] p-3 text-xs">
      {/* Wraps: on a phone the figures go below the verb and the button, which used to squeeze the
          verb to a few letters a line ("Mo/vin/g"); each figure stays whole, so a speed is never
          split from its unit (#794). */}
      <div className="mb-2 flex flex-wrap items-center gap-2" data-testid="fs-bulk-head">
        <Spinner size={14} tone="accent" />
        <span className="shrink-0 whitespace-nowrap font-semibold" data-testid="fs-bulk-verb">{verb}</span>
        <span className="min-w-0 text-[var(--color-muted)]" data-testid="fs-bulk-figures">
          {[
            tr("fs_bulk_progress", { done: done + 1, total }, "{done} of {total}"),
            formatDuration(elapsedSec),
            !finishing && itemSpeed > 0 ? `${formatBytes(itemSpeed)}/s` : null,
            !finishing && itemEta !== null
              ? tr(
                  "fs_progress_eta",
                  { time: formatEtaSeconds(itemEta) },
                  `about ${formatEtaSeconds(itemEta)} left`,
                )
              : null,
            finishing ? tr("upload_phase_settling", undefined, "Finishing on the console…") : null,
          ]
            .filter((f): f is string => !!f)
            .map((f, i) => (
              <span key={i} className="inline-block whitespace-nowrap" data-testid="fs-bulk-figure">
                {i > 0 && <span aria-hidden="true">{"\u00a0· "}</span>}
                {f}
              </span>
            ))}
        </span>
        {/* Cancel drives a real cancel: the loop asks the engine to end the console's
            copy job (job.cancel), which stops within a moment however big the file is, and
            the engine then removes the half-written destination. The source is never
            touched. Delete has no mid-file cancel, so its button waits for the item. */}
        <button
          type="button"
          onClick={() => useFsBulkOpStore.getState().requestCancel(host)}
          disabled={cancelRequested}
          data-testid="fs-bulk-cancel"
          className="rounded-full border shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] border-[var(--glass-edge)] bg-[var(--color-surface-raised)] ms-auto shrink-0 whitespace-nowrap px-3 py-1 text-xs disabled:opacity-50"
          title={
            op === "delete"
              ? tr(
                  "fs_bulk_stop_tooltip",
                  undefined,
                  "Stop after the current item finishes",
                )
              : tr(
                  "fs_bulk_cancel_copy_tooltip",
                  undefined,
                  "Cancel the current copy and skip the rest. The original is not touched; the half-copied files are removed.",
                )
          }
        >
          {cancelRequested
            ? tr("fs_bulk_stopping", undefined, "Stopping…")
            : op === "delete"
              ? tr("fs_bulk_stop", undefined, "Stop")
              : tr("fs_bulk_cancel_copy", undefined, "Cancel copy")}
        </button>
      </div>

      {currentName && (
        <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 font-mono text-xs">
          <span className="text-[var(--color-text)]">{currentName}</span>
          {currentBytesCopied > 0 && currentSize !== null && currentSize > 0 ? (
            <span className="text-[var(--color-muted)]">
              {formatBytes(currentBytesCopied)} / {formatBytes(currentSize)}
              {itemPct !== null && ` (${itemPct.toFixed(0)}%)`}
            </span>
          ) : currentSize !== null && currentSize > 0 ? (
            <span className="text-[var(--color-muted)]">
              {formatBytes(currentSize)}
            </span>
          ) : null}
        </div>
      )}

      {/* Per-item progress bar. Only renders when we have both bytes
          and a total — avoids a misleading 0% bar while the first
          FS_OP_STATUS reply is in flight. */}
      {currentBytesCopied > 0 &&
        currentSize !== null &&
        currentSize > 0 &&
        itemPct !== null && (
          <div className="mb-2 h-1 overflow-hidden rounded-full bg-[var(--color-surface-3)]">
            <div
              className="h-full bg-[image:var(--accent-fill)] transition-[width] duration-300"
              style={{ width: `${itemPct}%` }}
            />
          </div>
        )}

      {cancelRequested && op !== "delete" && (
        <div className="mb-2 rounded-[var(--radius-field)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-warn-soft)] p-2 text-xs text-[var(--color-warn)]">
          {op === "paste-move"
            ? tr(
                "fs_bulk_cancel_move_explainer",
                undefined,
                "Cancelling: the PS5 is stopping the move. If it was almost done, it finishes instead. Wait for its answer.",
              )
            : tr(
                "fs_bulk_cancel_copy_explainer",
                undefined,
                "Cancelling: the PS5 is stopping the copy and removing the half-copied files. Your original files are not touched.",
              )}
        </div>
      )}

      {cancelRequested && op === "delete" && (
        // Delete has no per-byte cancel; explain why it's slower.
        <div className="mb-2 rounded-[var(--radius-field)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-warn-soft)] p-2 text-xs text-[var(--color-warn)]">
          {tr(
            "fs_bulk_stop_explainer_delete",
            { name: currentName },
            "Waiting for the current item ({name}) to finish on the PS5 — fs_delete can't be interrupted mid-file. The next items in this batch will be skipped.",
          )}
        </div>
      )}

      {(fromPath || toPath) && (
        <div className="mb-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-[var(--color-muted)]">
          {fromPath && (
            <>
              <span>{tr("fs_bulk_from", undefined, "From")}</span>
              <span className="break-all font-mono">{fromPath}</span>
            </>
          )}
          {toPath && op !== "delete" && (
            <>
              <span>{tr("fs_bulk_to", undefined, "To")}</span>
              <span className="break-all font-mono">{toPath}</span>
            </>
          )}
        </div>
      )}

      {/* Determinate-by-file-count bar with a subtle pulse so single-
          file copies (where the bar sits at 0% the whole copy) still
          LOOK alive. The spinner icon at top is the secondary
          motion signal. Real byte-level progress would need
          payload-side incremental fs_copy events; future work. */}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-surface-3)]">
        <div
          className={`h-full bg-[image:var(--accent-fill)] transition-[width] duration-300 ${
            done < total && (itemPct === null || finishing)
              ? "animate-pulse"
              : ""
          }`}
          style={{ width: `${Math.max(pctOverall, 4)}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Rich progress banner for downloads. Similar shape to BulkOpBanner
 * but with real bytes/total since download progresses are streamed
 * (the engine sums fs_read chunks into the shared progress AtomicU64).
 */
function DownloadOpBanner({
  host,
  rootName,
  rootSrcPath,
  destDir,
  startedAtMs,
}: {
  /** Console this download belongs to — scopes the per-tick byte
   *  subscriptions and the Stop button to this console's slot. */
  host: string;
  rootName: string;
  rootSrcPath: string;
  destDir: string;
  startedAtMs: number;
}) {
  const tr = useTr();
  // Byte progress is subscribed HERE rather than passed via props so
  // the per-poll-tick store writes only re-render this banner, not the
  // whole FileSystem screen (same pattern as BulkOpBanner's
  // currentBytesCopied).
  const bytesReceived = useFsDownloadOpStore(
    (s) => downloadForHost(s, host).bytesReceived,
  );
  const totalBytes = useFsDownloadOpStore(
    (s) => downloadForHost(s, host).totalBytes,
  );
  const saving = useFsDownloadOpStore((s) => downloadForHost(s, host).saving);
  const lostContact = useFsDownloadOpStore(
    (s) => downloadForHost(s, host).lostContact,
  );
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  const elapsedSec =
    startedAtMs > 0 ? Math.max(0, (now - startedAtMs) / 1000) : 0;
  const pct =
    totalBytes > 0 ? Math.min(100, (bytesReceived / totalBytes) * 100) : 0;

  return (
    <div className="mb-3 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-accent-soft)] p-3 text-xs">
      <div className="mb-2 flex items-center gap-2">
        <Spinner size={14} tone="accent" />
        <span className="font-semibold">
          {tr("fs_busy_downloading", undefined, "Downloading from PS5")}
        </span>
        <span className="text-[var(--color-muted)]">
          {formatDuration(elapsedSec)}
        </span>
        {/* Stop cancels the engine job (the partial download is
            dropped) and the runner exits at its next poll. */}
        <button
          type="button"
          onClick={() => useFsDownloadOpStore.getState().requestStop(host)}
          className="rounded-full border shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] border-[var(--glass-edge)] bg-[var(--color-surface-raised)] ms-auto px-3 py-1 text-xs"
          title={tr(
            "fs_download_stop_tooltip",
            undefined,
            "Cancel this download. The partly downloaded file is removed.",
          )}
        >
          {tr("fs_download_stop", undefined, "Cancel")}
        </button>
      </div>

      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 font-mono text-xs">
        <span>{rootName}</span>
        {totalBytes > 0 ? (
          <span className="text-[var(--color-muted)]">
            {formatBytes(bytesReceived)} / {formatBytes(totalBytes)} (
            {pct.toFixed(0)}%)
          </span>
        ) : (
          <span className="text-[var(--color-muted)]">
            {formatBytes(bytesReceived)}
          </span>
        )}
        {/* Speed over the last seconds and the time left (#981), not an average since the start. */}
        {saving ? (
          <span className="text-[var(--color-warn)]" role="status" data-testid="fs-download-saving">
            {savingHereText(saving)}
          </span>
        ) : (
          <RateFigures
            id={`download:${rootName}:${startedAtMs}`}
            done={bytesReceived}
            total={totalBytes}
            className="text-[var(--color-muted)]"
          />
        )}
      </div>

      {lostContact && (
        <div role="status" className="mb-2 text-[var(--color-warn)]">
          {tr(
            "fs_download_poll_failed",
            { error: lostContact },
            "Lost contact with the engine while downloading: {error}",
          )}
        </div>
      )}

      <div className="mb-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-[var(--color-muted)]">
        <span>{tr("fs_bulk_from", undefined, "From")}</span>
        <span className="break-all font-mono">{rootSrcPath}</span>
        <span>{tr("fs_bulk_to", undefined, "To")}</span>
        <span className="break-all font-mono">{destDir}</span>
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-surface-3)]">
        <div
          className="h-full bg-[image:var(--accent-fill)] transition-[width] duration-300"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}
