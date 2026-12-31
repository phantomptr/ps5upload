import { consoleAddr, hostOf } from "../../lib/addr";
import { useOnChange } from "../../lib/useOnChange";
import { isAndroid } from "../../lib/platform";
import { backupStamp, inBackupFolder } from "./backupStamp";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
// useEffect is consumed inside SaveThumbnail below.
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { gamePath, hasTitleId } from "../../lib/gamePage";
import {
  ArrowLeftRight,
  Save,
  RefreshCw,
  Download,
  Upload as UploadIcon,
  FolderOpen,
  HardDrive,
  LockOpen,
  Lock,
  Share2,
  FileDown,
  Users,
  X as XIcon,
  History,
  CheckCircle2,
  AlertTriangle,
  Info,
  Gamepad2,
  MoreHorizontal,
  Search,
} from "lucide-react";
import { saveBackupApi, type BackupWhich, type NowStep } from "../../api/saveBackup";
import { SaveBackupsList } from "../GameHub/SaveBackupsList";
import { agoText, backupKey, nowStepText } from "./backupStatus";
import { newestBackup, noteUsbBackup, readUsbDates, usbDateOf } from "./usbBackupDates";
import { useLangStore } from "../../state/lang";
import {
  convertSave,
  copySaveToUser,
  partLabel,
  putSharedSave,
  SaveCopyError,
  shareSave,
} from "../../api/saveShare";
import { useRosterStore } from "../../state/roster";
import { CopyToConsoleDialog, isEmulatorSave } from "./CopyToConsoleDialog";
import CopyToUserDialog from "./CopyToUserDialog";
import ConvertDialog from "./ConvertDialog";
import { convertTargets } from "./convertTargets";
import { partMissingText } from "./partMissing";
import { useBackupFolder } from "./useBackupFolder";
import { useBackUpAsking, waitsText } from "./whileRunning";
import { canCopyToOtherUser, copyTargets, localUserCount } from "./copyTargets";
import { saveImagesOf } from "./saveImages";
import type { LooseFound, LoosePick, LooseWhere } from "./LooseSaveFiles";
import { looseSearchRoot } from "./looseSaves";
import { openableCopyOf, openableMissing } from "./openableCopy";
import { saveFile } from "../../lib/rpCapture";
import { openInFileSystem } from "../../state/fsNavigation";
import {
  savesList,
  startTransferFile,
  checkDestinationFreeSpace,
  fsListDir,
  waitForJob,
  isPathMissingError,
  saveArchiveMakeTemp,
  saveArchiveCleanupTemp,
  saveArchiveZip,
  saveArchiveBackupFinalize,
  type SaveEntry,
  savesOpen,
  savesClose,
  type OpenSave,
  profileInfo,
  type ProfileUser,
} from "../../api/ps5";
import {
  backupZipName,
  defaultUserFilter,
  filterSaves,
  latestUsbBackup,
  holdsBackupZip,
  listUsbBackups,
  newSavePath,
  saveOwners,
  usbUserDir,
  userHex,
  userName,
  type UsbBackup,
  type UsbRestoreTarget,
  type UserFilter,
} from "./saveUsers";
import UsbBackupsDialog from "./UsbBackupsDialog";
import { beginTask, type TaskHandle } from "../../state/trackTask";
import { localFs } from "../../api/localFs";
import { useConnectionStore } from "../../state/connection";
import { getSavePath } from "../../state/saveSettings";
import { backupTimestamp } from "../../lib/backupTimestamp";
import {
  PageHeader,
  Button,
  EmptyState,
  ErrorCard,
  ConnectionGate,
  GameIcon,
  OverflowMenu,
  Spinner,
  Modal,
  Select,
} from "../../components";
// Direct import to avoid the barrel's circular-dep warning at build.
import { useConfirm } from "../../components/ConfirmDialog";
import { useTr } from "../../state/lang";
import { startTransferDownload } from "../../api/ps5";
import { formatBytes } from "../../lib/format";
import { iconTitleId } from "../../lib/titleId";
import { useInstalledTitles } from "../../state/installedTitles";
import {
  ConsoleNamesContext,
  SaveGamesContext,
  consoleNames,
  saveGameName,
  saveGames,
  useSaveGameName,
  useSaveNames,
} from "./gameNames";
import {
  SAVE_SORTS,
  linkSyncRows,
  matchesQuery,
  searchSaves,
  sortSaves,
  syncGroupOf,
  type SaveSort,
  type SyncFilter,
  type SyncLink,
} from "./saveList";
import { FoldSection } from "../../components/FoldSection";
import { fetchTitleInfo, retryTitleLookups } from "../../lib/titleDetails";
import { mgmtAddr } from "../../lib/addr";
import { useStaleHostGuard } from "../../lib/staleHostGuard";
import { pickSaveDest as saveDialog } from "../../lib/pickSaveDest";
import { pickPath } from "../../lib/pickPath";
import { pushNotification } from "../../state/notifications";
import { withConsolePrefix } from "../../state/roster";
import { isTauriEnv } from "../../lib/tauriEnv";
import { useAutoSaveBackupStore } from "../../state/autoSaveBackup";
import { useServerBackupStore } from "../../state/serverSaveBackup";
import { exportDests, type ExportDest } from "./BackupLayoutChoice";
import ExportDestDialog from "./ExportDestDialog";
import { engineIsOnThisDevice } from "../../state/engine";
import AutoBackupCard, { consoleDriveLabel } from "./AutoBackupCard";
import { BackupProgressModal } from "./BackupProgress";
import OfflineBackups, { BackupRows, type LatestBackup } from "./OfflineBackups";
import { hasNoSaveHere } from "./missingBackups";
import ServerBackupCard from "./ServerBackupCard";
import { PairController, SaveSyncSettings, SyncChip, useSyncPairs, type PairSync } from "./SaveSyncCard";
import MoveFromPs4 from "./MoveFromPs4";
import SwitchSaves from "./SwitchSaves";
import Ps2Saves from "./Ps2Saves";
import { formatDate, formatNumber } from "../../lib/formatDate";
import { humanizeCaught } from "../../lib/humanizeError";

/**
 * Save data manager.
 *
 * Lists every save folder under /user/home/<uid>/savedata_prospero
 * (PS5 native) and /user/home/<uid>/savedata (PS4 legacy) on the
 * connected PS5. Per-game grouping; each row offers a download
 * (using the existing download transfer pipeline).
 *
 * Why not also list the raw param.sfo metadata: save folders don't
 * always have one, and the title_id (folder name) is enough for the
 * user to identify their save. The Library tab handles game-name
 * resolution separately.
 */
const COPY_TIP_KEY = "ps5upload.saves.copyTipHidden";
const HOW_KEY = "ps5upload.saves.howHidden";
const SORT_KEY = "ps5upload.saves.sort";

export default function SavesScreen() {
  const tr = useTr();
  const navigate = useNavigate();
  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  // The names the console gives its games (app.db, as Games shows them), ahead of the online ones.
  const installedTitles = useInstalledTitles(payloadStatus === "up" && host?.trim() ? host : undefined);
  const names = useMemo(() => consoleNames(installedTitles), [installedTitles]);
  const games = useMemo(() => saveGames(installedTitles), [installedTitles]);
  // A save opened decrypted on the console (one at a time), and the picker for a folder
  // holding more than one save image (Open save only: Share, Load and Copy take every image).
  const [openSave, setOpenSave] = useState<OpenSave | null>(null);
  const [openBusy, setOpenBusy] = useState(false);
  const [picker, setPicker] = useState<{ entry: SaveEntry; images: string[] } | null>(null);
  // Loading a shared save file: the save it goes into, while the file is being picked.
  const shareInput = useRef<HTMLInputElement>(null);
  const [useTarget, setUseTarget] = useState<SaveEntry | null>(null);
  // Copy to another user: the save being copied.
  const [copyFrom, setCopyFrom] = useState<SaveEntry | null>(null);
  const [convertFrom, setConvertFrom] = useState<SaveEntry | null>(null);
  const [copyToConsole, setCopyToConsole] = useState<SaveEntry | null>(null);
  // Save as a file, when a backup place is arranged by user: the save, while its place is picked.
  const [exportOf, setExportOf] = useState<SaveEntry | null>(null);
  const autoSettings = useAutoSaveBackupStore((st) => st.settings);
  const serverSettings = useServerBackupStore((st) => st.settings);
  const shareDests = exportDests(autoSettings, serverSettings);
  // `?backup=share|local`, from a running backup's row in Activity (#1412): its progress opens,
  // whatever is folded and with the PS5 off too. The parameter is then dropped, or the app would
  // open on it at the next start.
  const [params, setParams] = useSearchParams();
  const [progressOf, setProgressOf] = useState<BackupWhich | null>(null);
  const askedProgress = params.get("backup");
  useEffect(() => {
    if (askedProgress !== "share" && askedProgress !== "local") return;
    setProgressOf(askedProgress);
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("backup");
        return next;
      },
      { replace: true },
    );
  }, [askedProgress, setParams]);
  const hasOtherConsole = useRosterStore((r) => r.profiles.length > 1);
  // Restore…: the save whose backups are shown.
  const [restoreOf, setRestoreOf] = useState<SaveEntry | null>(null);
  // The newest backup of each game and user ("Backed up 2 h ago"), and Back up now in flight.
  const [latestList, setLatestList] = useState<LatestBackup[]>([]);
  const latest = useMemo(
    () => new Map(latestList.map((b) => [backupKey(b.title_id, b.user_id), b.stamp])),
    [latestList],
  );
  const [backingUp, setBackingUp] = useState<Set<string>>(() => new Set());
  // When the list was read: "2 hours ago" is counted from it.
  const [latestAt, setLatestAt] = useState(() => Date.now());
  // When each save was last backed up to the USB drive from here: the engine's list has no USB.
  const [usbDates, setUsbDates] = useState(() => readUsbDates());
  const usbBackedUp = useCallback((on: string, e: SaveEntry) => {
    const now = Date.now();
    setUsbDates(noteUsbBackup(on, e.title_id, e.user_id, now));
    setLatestAt(now);
  }, []);
  // What each Back up now still open on the engine is doing, by game and user (#1039).
  const [nowSteps, setNowSteps] = useState<Map<string, NowStep>>(() => new Map());
  // The saves backed up once their game is closed, by console, game and user.
  const [waiting, setWaiting] = useState<Set<string>>(() => new Set());
  const loadLatest = useCallback(async () => {
    try {
      const { latest: list, busy, waiting: waits } = await saveBackupApi.latest();
      setLatestList(list);
      setWaiting(new Set(waits.map((w) => `${w.addr} ${backupKey(w.title_id, w.user_id)}`)));
      setNowSteps(new Map(busy.map((s) => [backupKey(s.title_id, s.user_id), s])));
      setLatestAt(Date.now());
    } catch {
      // An older engine, or no backup folder: every save reads "Not backed up yet".
    }
  }, []);
  useEffect(() => {
    void loadLatest();
  }, [loadLatest]);
  // While a Back up now runs, its row follows it: the backup can be in the folder minutes before
  // its copy on the PS5 drive is made and checked, and the button waits for both.
  const backingUpAny = backingUp.size > 0;
  useEffect(() => {
    if (!backingUpAny) return;
    const t = window.setInterval(() => void loadLatest(), 2000);
    return () => window.clearInterval(t);
  }, [backingUpAny, loadLatest]);
  const waitingAny = waiting.size > 0;
  useEffect(() => {
    if (!waitingAny) return;
    const t = window.setInterval(() => void loadLatest(), 30_000);
    return () => window.clearInterval(t);
  }, [waitingAny, loadLatest]);
  const [howHidden, setHowHidden] = useState(() => {
    try {
      return window.localStorage.getItem(HOW_KEY) === "1";
    } catch {
      return false;
    }
  });
  const hideHow = () => {
    setHowHidden(true);
    try {
      window.localStorage.setItem(HOW_KEY, "1");
    } catch {
      // Only a convenience.
    }
  };
  useEffect(() => {
    // Another console's open save must not show here (its buttons would act on this one).
    setOpenSave(null);
    if (!host?.trim() || payloadStatus !== "up") return;
    let live = true;
    savesOpen(consoleAddr(host.trim()), "")
      .then((r) => live && setOpenSave(r.mounted ? r : null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [host, payloadStatus]);
  const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const doOpenSave = async (image: string) => {
    if (!host?.trim()) return;
    setOpenBusy(true);
    try {
      const r = await savesOpen(consoleAddr(host.trim()), image);
      setOpenSave(r.mounted ? r : null);
      pushNotification("success", tr("saves_opened", undefined, "Save open"), {
        body: tr("saves_opened_body", { path: r.mount_point }, "Browse and edit it under {path} in Files. Close it from Save data when done."),
      });
      openInFileSystem(navigate, r.mount_point);
    } catch (e) {
      pushNotification("error", tr("saves_open_failed", { error: errorText(e) }, "Could not open the save: {error}"));
    } finally {
      setOpenBusy(false);
    }
  };
  // The game's name for messages: the console's own name, else the online one (usually cached
  // by the group header); never waits long.
  const gameNameOf = async (titleId: string) =>
    saveGameName(titleId, names) ??
    (await Promise.race([
      fetchTitleInfo(iconTitleId(titleId) ?? titleId)
        .then((i) => i?.title ?? null)
        .catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), 1500)),
    ])) ??
    titleId;
  const whoseName = (e: SaveEntry) =>
    ownerName(e) ?? tr("saves_user_other", { id: userHex(e.user_id) }, "Other user ({id})");
  /** The engine's refusal in plain words: the parts the target's save is missing. */
  const missingText = (e: unknown, game: string, user: string, from: "file" | "copy") => {
    if (!(e instanceof SaveCopyError) || e.missing.length === 0) return errorText(e);
    return partMissingText(tr, e.missing, game, user, from);
  };
  // A file for a friend or another PS5: every part of this save in one .zip.
  const doShare = async (entry: SaveEntry) => {
    if (!host?.trim() || openBusy) return;
    setOpenBusy(true);
    markBusy(entry.path, true);
    try {
      const game = await gameNameOf(entry.title_id);
      pushNotification("info", tr("saves_share_working", { game }, "Saving {game}'s save as a file…"));
      const { blob, name } = await shareSave(consoleAddr(host.trim()), entry.path);
      const where = await saveFile(blob, name);
      pushNotification("success", tr("saves_shared_v2", undefined, "Save file ready"), {
        body: tr(
          "saves_shared_body_v2",
          { where: where ?? name, game },
          "Saved as {where}. Send it to your friend, or take it to your other PS5: there, in Save Data, pick Copy to… › Load a save file on {game}.",
        ),
      });
    } catch (e) {
      pushNotification("error", tr("saves_share_failed_v2", { error: errorText(e) }, "Could not save it as a file: {error}"));
    } finally {
      setOpenBusy(false);
      markBusy(entry.path, false);
    }
  };
  // The same file, straight into the user's Decrypted folder of a backup place (#886).
  const doExport = async (entry: SaveEntry, to: ExportDest) => {
    if (to === "device") return doShare(entry);
    if (!host?.trim() || openBusy) return;
    setOpenBusy(true);
    markBusy(entry.path, true);
    try {
      const game = await gameNameOf(entry.title_id);
      pushNotification("info", tr("saves_share_working", { game }, "Saving {game}'s save as a file…"));
      const { path } = await saveBackupApi.exportDecrypted({
        addr: consoleAddr(host.trim()),
        folder: entry.path,
        to,
      });
      pushNotification("success", tr("saves_shared_v2", undefined, "Save file ready"), {
        body: tr(
          "saves_shared_body_v2",
          { where: path, game },
          "Saved as {where}. Send it to your friend, or take it to your other PS5: there, in Save Data, pick Copy to… › Load a save file on {game}.",
        ),
      });
    } catch (e) {
      pushNotification("error", tr("saves_share_failed_v2", { error: errorText(e) }, "Could not save it as a file: {error}"));
    } finally {
      setOpenBusy(false);
      markBusy(entry.path, false);
    }
  };
  // Back up now: this user's save of the game, every part of it, into the backup folder (asked for
  // first when there is no place for backups yet).
  const { ensureFolder, folderDialog } = useBackupFolder();
  const { backUp: backUpAsking, dialog: runningDialog } = useBackUpAsking();
  const handleBackUpNow = async (entry: SaveEntry) => {
    if (!host?.trim() || !(await ensureFolder())) return;
    setBackingUp((p) => new Set(p).add(entry.path));
    try {
      const addr = consoleAddr(host.trim());
      const done = await backUpAsking(
        () => gameNameOf(entry.title_id),
        (while_running) =>
          saveBackupApi.now({ addr, title_id: entry.title_id, user_id: entry.user_id >>> 0, while_running }),
      );
      if (!done) return;
      const game = await gameNameOf(entry.title_id);
      if (done.running) {
        pushNotification("info", game, { body: waitsText(tr) });
        void loadLatest();
        return;
      }
      pushNotification("success", tr("saves_backed_up", { game }, "{game} is backed up"), {
        body: [
          tr(
            "saves_backed_up_body",
            undefined,
            "To put it back later, press Restore… on the save and pick this backup.",
          ),
          openableMissing(done.openable, tr),
        ]
          .filter(Boolean)
          .join(" "),
      });
      void loadLatest();
    } catch (e) {
      pushNotification("error", tr("saves_back_up_failed", { error: errorText(e) }, "Could not back up the save: {error}"));
    } finally {
      setBackingUp((p) => {
        const n = new Set(p);
        n.delete(entry.path);
        return n;
      });
    }
  };
  // Load a save file: the file chooser opens straight from the menu click (a browser only
  // allows it then), and the file goes into every matching part of this save.
  const pickSharedFile = (entry: SaveEntry) => {
    setUseTarget(entry);
    shareInput.current?.click();
  };
  const doUseShared = async (file: File) => {
    const target = useTarget;
    setUseTarget(null);
    if (!host?.trim() || !target) return;
    const game = await gameNameOf(target.title_id);
    const user = whoseName(target);
    const ok = await confirmDialog({
      title: tr("saves_use_shared_confirm_title_v2", { game, user }, "Load this save file into {user}'s save of {game}?"),
      message: tr(
        "saves_use_shared_confirm_body_v2",
        { user },
        "{user}'s save is replaced with the one in the file, and the PS5 keeps it as {user}'s. {user}'s current save is backed up first and put back if anything fails. Close the game first.",
      ),
      destructive: true,
      confirmLabel: tr("saves_use_shared_confirm_label", undefined, "Use it"),
    });
    if (!ok) return;
    setOpenBusy(true);
    markBusy(target.path, true);
    try {
      await putSharedSave(consoleAddr(host.trim()), target.path, target.user_id, file);
      pushNotification("success", tr("saves_use_shared_done_v2", { game, user }, "{game} for {user} now has the save from the file"), {
        body: tr("saves_use_shared_done_body_v2", { user }, "Start the game as {user} to load it. The save there before was backed up first."),
      });
      void refresh();
    } catch (e) {
      // The file's name too: a backup beside the shared file is easy to pick instead (#633).
      pushNotification("error", tr("saves_use_shared_failed_v2", { error: `${file.name}: ${missingText(e, game, user, "file")}` }, "Could not load the save file: {error}"));
    } finally {
      setOpenBusy(false);
      markBusy(target.path, false);
    }
  };
  // Open save works on one image: the picker shows only when the save has several.
  const handleOpenSave = async (entry: SaveEntry) => {
    if (!host?.trim() || openBusy) return;
    setOpenBusy(true);
    try {
      const children = await fsListDir(consoleAddr(host.trim()), entry.path);
      const images = saveImagesOf(entry, children);
      if (images.length === 0) {
        pushNotification("info", tr("saves_open_none", undefined, "No save image in this folder."));
        return;
      }
      setOpenBusy(false);
      if (images.length === 1) await doOpenSave(images[0]);
      else setPicker({ entry, images });
    } catch (e) {
      pushNotification("error", tr("saves_open_failed", { error: errorText(e) }, "Could not open the save: {error}"));
    } finally {
      setOpenBusy(false);
    }
  };
  const handleCloseSave = async () => {
    if (!host?.trim() || openBusy) return;
    setOpenBusy(true);
    try {
      const r = await savesClose(consoleAddr(host.trim()));
      setOpenSave(null);
      pushNotification("success", tr("saves_closed", undefined, "Save closed"), {
        body: r.written_back
          ? tr("saves_closed_written", undefined, "The image was written back into the save.")
          : tr("saves_closed_unchanged", undefined, "Nothing changed; the save is as it was."),
      });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      // Refused writing the edits back, but the save is closed: the helper says so.
      if (/the save is closed/.test(why)) setOpenSave(null);
      pushNotification("error", tr("saves_open_failed", { error: humanizeCaught(e) }, "Could not close the save: {error}"));
    } finally {
      setOpenBusy(false);
    }
  };
  const guard = useStaleHostGuard();
  const [allSaves, setSaves] = useState<SaveEntry[] | null>(null);
  // The console's local users (names) and whose saves are shown. On a shared console the
  // screen starts on the user at the console, so backups and restores can't pick up someone
  // else's save of the same game by mistake.
  const [users, setUsers] = useState<ProfileUser[]>([]);
  const [userFilter, setUserFilter] = useState<UserFilter>("all");
  const filterChosen = useRef(false);
  const saves = useMemo(
    () => (allSaves ? filterSaves(allSaves, userFilter) : null),
    [allSaves, userFilter],
  );
  // Backed up, but with no save here to press Restore… on: a reset or new PS5, a deleted save.
  const missing = useMemo(
    () => (allSaves ? latestList.filter((b) => hasNoSaveHere(b, allSaves, users)) : []),
    [allSaves, latestList, users],
  );
  const owners = useMemo(() => saveOwners(allSaves ?? [], users), [allSaves, users]);
  const ownerName = useCallback((e: SaveEntry) => userName(e.user_id, users), [users]);
  // A console with two or more users: point at Copy to another user, once (dismissible).
  const multiUser = useMemo(() => localUserCount(users, allSaves ?? []) >= 2, [users, allSaves]);
  const [tipHidden, setTipHidden] = useState(() => {
    try {
      return window.localStorage.getItem(COPY_TIP_KEY) === "1";
    } catch {
      return false;
    }
  });
  const hideTip = () => {
    setTipHidden(true);
    try {
      window.localStorage.setItem(COPY_TIP_KEY, "1");
    } catch {
      // Only a convenience.
    }
  };
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A restore or copy that failed: not the list failing, and Try again wouldn't redo it.
  const [actionError, setActionError] = useState<string | null>(null);
  // Bumped by each refresh, so the Switch emulator's saves are looked at again too.
  const [refreshCount, setRefreshCount] = useState(0);
  // Opened from a game's page: that game's saves are scrolled to and marked.
  const location = useLocation();
  const focusTitle =
    typeof (location.state as { titleId?: unknown } | null)?.titleId === "string"
      ? ((location.state as { titleId: string }).titleId).toUpperCase()
      : null;
  const focused = useRef(false);
  // Set of entry paths currently being backed up / restored. Used to
  // disable the per-row buttons so a rapid double-click doesn't race
  // two ops over the same PS5 save path (which would deletes-and-
  // uploads in undefined order and leave the live save corrupt).
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  // "Back up all to USB" is a single sequential run across every save, so
  // its busy flag is global rather than per-path like `busy` above.
  const [bulkBackupBusy, setBulkBackupBusy] = useState(false);
  // Same pattern for "Restore all from USB".
  const [bulkRestoreBusy, setBulkRestoreBusy] = useState(false);
  // Restore from a USB backup: open (every game, or `titleId`'s only), or closed.
  const [usbPicker, setUsbPicker] = useState<{ titleId?: string } | null>(null);
  const isBusy = useCallback((path: string) => busy.has(path), [busy]);
  const markBusy = useCallback((path: string, on: boolean) => {
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);
  const { confirm: confirmDialog, dialog: confirmDialogNode } = useConfirm();

  const refresh = useCallback(async () => {
    if (!host?.trim() || payloadStatus !== "up") return;
    // Host-stale guard (2.9.0, 2.12.0 migrated to canonical
    // useStaleHostGuard). savesList against host A can take seconds
    // on a console with many user accounts; if the user switches
    // roster to host B before it returns, the OLD list would
    // overwrite state and the UI would attribute A's saves to B —
    // dangerous when combined with handleRestore (a Restore click
    // on an entry shown under B would wipe B's actual save dir of
    // the same title_id, then upload A's data there).
    const probe = guard.capture();
    setLoading(true);
    setError(null);
    setRefreshCount((n) => n + 1);
    try {
      const [r, profile] = await Promise.all([
        savesList(mgmtAddr(probe.host)),
        // Names are a nicety: an older helper or a failed read just shows ids.
        profileInfo(mgmtAddr(probe.host)).catch(() => null),
      ]);
      if (probe.isStale()) return;
      setUsers(profile?.users ?? []);
      if (!filterChosen.current) {
        filterChosen.current = true;
        setUserFilter(defaultUserFilter(r.saves, profile?.uid ?? 0));
      }
      setSaves(r.saves);
    } catch (e) {
      if (probe.isStale()) return;
      setError(humanizeCaught(e));
    } finally {
      setLoading(false);
    }
  }, [host, payloadStatus, guard]);

  // Reset the rendered list the instant the active console changes, BEFORE
  // the new console's fetch resolves. The stale-host guard above already stops
  // a late result for the old console from overwriting state, but without this
  // the *previously rendered* rows (belonging to console A) stay on screen —
  // and clickable — until B's list arrives. A Restore/Delete click in that
  // window captures B's host (handleRestore reads the current host) but the
  // row's title_id/path from A, so it would operate on B with A's entry. Going
  // to a loading state removes that wrong-target hazard. Mirrors DiskUsage /
  // FileSystem, which already reset on [host].
  // Only a real change of console: coming back to this screen keeps the user picked in the filter.
  useOnChange(host, () => {
    setSaves(null);
    setError(null);
    setActionError(null);
    setUsers([]);
    setUserFilter("all");
    filterChosen.current = false;
  });

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Finding a save: one row per save, searched by game name, title ID or user, in the order
  // picked (last changed first unless the user chose otherwise; remembered in this browser).
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SaveSort>(() => {
    try {
      const v = window.localStorage.getItem(SORT_KEY);
      return SAVE_SORTS.includes(v as SaveSort) ? (v as SaveSort) : "recent";
    } catch {
      return "recent";
    }
  });
  const pickSort = (s: SaveSort) => {
    setSort(s);
    try {
      window.localStorage.setItem(SORT_KEY, s);
    } catch {
      // Not remembered: the order still changes.
    }
  };
  const folders = useMemo(() => [...new Set((saves ?? []).map((s) => s.title_id))], [saves]);
  const saveNames = useSaveNames(folders, names, games);
  const nameOf = useCallback((folder: string) => saveNames.get(folder) ?? null, [saveNames]);
  const found = useMemo(
    () => (saves ? sortSaves(searchSaves(saves, query, nameOf, whoseName), sort, nameOf) : []),
    // whoseName follows `users` (ownerName); the rest is listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [saves, query, sort, nameOf, users],
  );

  // Save sync, on the saves themselves: each console pair is checked once (PairController), and
  // where a save stands shows on its own row, its details and actions under it. A game is listed
  // once; the pair's own settings are with the other settings.
  const syncHost = hasOtherConsole && host?.trim() ? host.trim() : null;
  const { pairs: syncPairs, reload: reloadSync } = useSyncPairs(syncHost);
  const [syncs, setSyncs] = useState<ReadonlyMap<string, PairSync>>(() => new Map());
  const onSyncState = useCallback((id: string, s: PairSync | null) => {
    setSyncs((m) => {
      const n = new Map(m);
      if (s) n.set(id, s);
      else n.delete(id);
      return n;
    });
  }, []);
  const links = useMemo(() => linkSyncRows(syncs.values()), [syncs]);
  const [syncFilter, setSyncFilterState] = useState<SyncFilter>("all");
  // A sync group lists the saves of whichever user the pair keeps in step: all users shown.
  const setSyncFilter = (f: SyncFilter) => {
    setSyncFilterState(f);
    if (f !== "all") setUserFilter("all");
  };
  // Details under a row: open for a save that needs the user, until the user says otherwise.
  const [syncToggled, setSyncToggled] = useState<Record<string, boolean | undefined>>({});
  const groupOf = (l: SyncLink<PairSync>) => syncGroupOf(l.row.status, l.sync.keptState(l.row));
  const syncOpen = (id: string, l: SyncLink<PairSync>) => syncToggled[id] ?? groupOf(l) === "needs_you";
  const toggleSync = (id: string, l: SyncLink<PairSync>) =>
    setSyncToggled((m) => ({ ...m, [id]: !syncOpen(id, l) }));
  const inFilter = (l: SyncLink<PairSync> | undefined) =>
    syncFilter === "all" ||
    (!!l && (syncFilter === "kept" ? l.sync.keptState(l.row) !== null : groupOf(l) === syncFilter));
  const syncCounts: Record<Exclude<SyncFilter, "all">, number> = { needs_you: 0, not_synced: 0, settled: 0, kept: 0 };
  // Over every user's saves: a pair keeps one user's saves in step, often not the user shown.
  for (const l of [...(allSaves ?? []).flatMap((e) => links.byPath.get(e.path) ?? []), ...links.elsewhere]) {
    syncCounts[groupOf(l)] += 1;
    if (l.sync.keptState(l.row) !== null) syncCounts.kept += 1;
  }
  const rows = syncFilter === "all" ? found : found.filter((e) => inFilter(links.byPath.get(e.path)));
  // Saves only on the other console of a pair: listed apart, searched and filtered the same way.
  const elsewhere = links.elsewhere.filter(
    (l) => inFilter(l) && matchesQuery([nameOf(l.row.title_id), l.row.title_id], query),
  );

  // A pair keeps one user's saves in step: say so when the list shows another user's.
  const syncedUsers = [
    ...new Set(
      (syncPairs ?? []).map((p) =>
        userHex((syncHost && hostOf(p.a.host) === hostOf(syncHost) ? p.a : p.b).user_id),
      ),
    ),
  ];
  const unsyncedUser =
    syncedUsers.length > 0 && userFilter !== "all" && !syncedUsers.includes(userFilter) ? userFilter : null;
  const hexName = (hex: string) =>
    userName(parseInt(hex, 16), users) ?? tr("saves_user_other", { id: hex }, "Other user ({id})");

  const firstOfGame = useMemo(() => {
    const seen = new Set<string>();
    const out = new Set<number>();
    rows.forEach((e, i) => {
      if (!seen.has(e.title_id)) out.add(i);
      seen.add(e.title_id);
    });
    return out;
  }, [rows]);

  useEffect(() => {
    if (!focusTitle || focused.current) return;
    if (!rows.some((e) => e.title_id.toUpperCase() === focusTitle)) return;
    focused.current = true;
    document
      .querySelector(`[data-title-id="${focusTitle}"]`)
      ?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [rows, focusTitle]);

  async function handleDownload(entry: SaveEntry) {
    if (!host?.trim()) return;
    if (isBusy(entry.path)) return;
    // Claim the entry IMMEDIATELY (before any dialog) so a rapid
    // second click while the picker is open is rejected. The dialogs
    // are async-await-able from the user's POV — the window from
    // "click Backup" to "user picks file" can be many seconds and a
    // second click in that window would otherwise race two ops over
    // the same PS5 path.
    markBusy(entry.path, true);
    let tempDir: string | null = null;
    let task: TaskHandle | null = null;
    try {
      // File-save dialog so the user picks a .zip target directly. The
      // default name `<title_id>.zip` matches the layout we enforce on
      // restore — keep the two in sync.
      // Android's save dialog hands back a content:// file that the zip cannot be written into:
      // it stayed empty while the zip went to Downloads (#451, "0 byte zip"). There the backup
      // goes straight to Downloads, dated so a second backup does not replace the first.
      const android = isAndroid();
      // The game's name goes in too when it is known (usually cached by the group header);
      // never hold the dialog up for it.
      const gameName = await Promise.race([
        fetchTitleInfo(iconTitleId(entry.title_id) ?? entry.title_id)
          .then((i) => i?.title ?? null)
          .catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 1500)),
      ]);
      const destZipName = backupZipName(
        entry.title_id,
        ownerName(entry),
        android ? backupStamp(new Date()) : undefined,
        gameName,
      );
      const destZip = android
        ? ""
        : await saveDialog({
            // The save backup folder, where the automatic ones are (on this computer only).
            defaultPath: inBackupFolder(
              engineIsOnThisDevice() ? useAutoSaveBackupStore.getState().settings?.dir : null,
              destZipName,
            ),
            filters: [{ name: tr("saves_zip_filter", undefined, "ZIP archive"), extensions: ["zip"] }],
            title: tr("saves_download_picker", undefined, "Save backup as…"),
          });
      if (!android && (!destZip || typeof destZip !== "string")) return;
      // 1) Scratch dir under the OS temp root. The engine's download
      // walker will create `<scratch>/<title_id>/<files>` for us.
      task = beginTask({ kind: "save-backup", origin: "saves", label: tr("saves_task_backup", { id: entry.title_id }, "Save backup {id}"), consoleId: host.trim() });
      tempDir = await saveArchiveMakeTemp(entry.title_id);
      // 2) Pull the PS5 save folder into the scratch dir.
      const jobId = await startTransferDownload(
        entry.path,
        tempDir,
        consoleAddr(host.trim()),
        "folder",
      );
      await waitForJob(jobId);
      // 3) Format-aware cleanup: strip `sdimg_` prefix from PS4-format
      // images, drop Sony's nested emulator-bookkeeping subdirectories,
      // keep only the immediate files + `sce_sys/`. Matches garlic-
      // savemgr's view of the save and the cross-tool resigner format.
      await saveArchiveBackupFinalize(tempDir, entry.title_id);
      // 4) Zip the cleaned `<scratch>/<title_id>/` → user-picked .zip.
      const note = await saveBackupApi.note(hostOf(host.trim()), entry.user_id >>> 0, entry.title_id);
      const savedTo = await saveArchiveZip(tempDir, entry.title_id, destZip ?? "", destZipName, note);
      pushNotification(
        "success",
        withConsolePrefix(host, tr("saves_notif_backed_up", { id: entry.title_id }, "Backed up {id}")),
        {
          body: tr("saves_notif_saved_to", { path: savedTo }, "Saved to {path}"),
        },
      );
    } catch (e) {
      task?.fail(e);
      const msg = humanizeCaught(e);
      setActionError(msg);
      pushNotification(
        "error",
        withConsolePrefix(host, tr("saves_notif_backup_failed", { id: entry.title_id }, "Backup failed: {id}")),
        {
          body: msg,
        },
      );
    } finally {
      // 4) Best-effort cleanup. The Rust side refuses any path outside
      // the OS temp root, so a stale `tempDir` reference can't trash
      // user data even if state somehow got mixed up.
      task?.done();
      if (tempDir) await saveArchiveCleanupTemp(tempDir).catch(() => {});
      markBusy(entry.path, false);
    }
  }

  async function handleRestore(entry: SaveEntry) {
    if (!host?.trim()) return;
    if (isBusy(entry.path)) return;
    // Snapshot the host AT click time. The restore flow is many
    // seconds (confirm → file dialog → unzip → wipe → upload), and
    // the user can switch PS5 in the roster sidebar at any point.
    // Without this snapshot + re-check, the wipe-and-upload runs
    // against whatever IP is current at `await` resolution — i.e.
    // the WRONG console, recursively deleting somebody else's save
    // dir and then overwriting it with the wrong title's bytes.
    const restoreHost = host.trim();
    // Claim before any dialog — see comment in handleDownload.
    markBusy(entry.path, true);
    let task: TaskHandle | null = null;
    try {
      const ok = await confirmDialog({
        title: tr(
          "saves_restore_confirm_title",
          { title: entry.title_id },
          `Restore ${entry.title_id} from a .zip backup?`,
        ),
        message: tr(
          "saves_restore_confirm_body_v2",
          undefined,
          "Close the game first. Pick a .zip backup of this game made by this PS5 and this user. The save on the PS5 is copied, then replaced, and put back if the restore fails. That copy is kept afterwards only if a backup folder or server is set under Automatic backups." +
            (entry.kind === "ps4"
              ? "\n\n⚠ PS4-format save: the PS4 emulator may not pick up the restored data immediately. If the save doesn't appear in-game after restore, close and reopen the game or restart the console."
              : ""),
        ),
        destructive: true,
        confirmLabel: tr("saves_restore_confirm_label", undefined, "Restore"),
      });
      if (!ok) return;

      const localZip = await pickPath({
        purpose: "saves",
        mode: "file",
        filters: [{ name: "ZIP archive", extensions: ["zip"] }],
        title: tr(
          "saves_restore_picker",
          undefined,
          "Pick the .zip backup to restore from",
        ),
      });
      if (!localZip || typeof localZip !== "string") return;
      // The engine does the rest, on the console picked at click time, so this and Restore…
      // share one set of refusals, the backup first and the putting back if it fails.
      task = beginTask({ kind: "save-restore", origin: "saves", label: tr("saves_task_restore", { id: entry.title_id }, "Save restore {id}"), consoleId: restoreHost });
      await saveBackupApi.restoreFile({
        addr: hostOf(restoreHost),
        title_id: entry.title_id,
        zip: localZip,
        save_path: entry.path,
        user_id: entry.user_id >>> 0,
      });
      pushNotification(
        "success",
        withConsolePrefix(restoreHost, tr("saves_notif_restored", { id: entry.title_id }, "Restored {id}")),
        {
          body:
            tr(
              "saves_notif_restored_body",
              { file: `${entry.title_id}.zip`, path: entry.path },
              "Uploaded {file} back to {path}.",
            ) +
            (entry.kind === "ps4"
              ? ` ${tr("saves_notif_restored_ps4", undefined, "This is a PS4 save. If it doesn't appear in-game, close and reopen the game or restart the console.")}`
              : ""),
        },
      );
    } catch (e) {
      task?.fail(e);
      const msg = humanizeCaught(e);
      setActionError(msg);
      pushNotification(
        "error",
        withConsolePrefix(restoreHost, tr("saves_notif_restore_failed", { id: entry.title_id }, "Restore failed: {id}")),
        {
          body: msg,
        },
      );
    } finally {
      task?.done();
      markBusy(entry.path, false);
    }
  }

  /**
   * Core "Save to USB storage" flow: pull the save off the PS5 (same
   * download/finalize/zip steps as handleDownload), but instead of a
   * host file-save dialog, push the resulting zip BACK onto the PS5 at
   * `<savePath>/<title_id>/<timestamp>/<title_id>.zip` — typically a USB
   * stick or extended-storage drive plugged into the console itself.
   *
   * `skipPreflight` lets the bulk "Back up all to USB" button validate
   * the USB mount once up front instead of once per title.
   */
  async function backupOneToUsb(
    entry: SaveEntry,
    opts?: { skipPreflight?: boolean },
  ) {
    if (!host?.trim()) return false;
    // Busy (being restored, say): not copied, which the bulk count must say.
    if (isBusy(entry.path)) return false;
    const backupHost = host.trim();
    const addr = consoleAddr(backupHost);
    const base = getSavePath();
    markBusy(entry.path, true);
    let tempDir: string | null = null;
    let task: TaskHandle | null = null;
    try {
      if (!opts?.skipPreflight) {
        const preflight = await checkDestinationFreeSpace(addr, base, 0);
        if (!preflight.volume || !preflight.volume.writable || preflight.volume.is_placeholder) {
          throw new Error(
            tr(
              "saves_backup_usb_no_volume",
              { path: base },
              `No writable USB/external drive found at ${base}. Plug it into the PS5 and try again.`,
            ),
          );
        }
      }
      // 1) Scratch dir + pull the PS5 save folder, same as handleDownload.
      task = beginTask({ kind: "save-backup", origin: "saves", label: tr("saves_task_backup_usb", { id: entry.title_id }, "Save backup {id} to USB"), consoleId: backupHost });
      tempDir = await saveArchiveMakeTemp(entry.title_id);
      // The backup's note, asked before the save is read: it says what the save is now, so one
      // written to while it is copied shows as changed in "Before you reset this PS5".
      const note = await saveBackupApi.note(hostOf(backupHost), entry.user_id >>> 0, entry.title_id, entry.path);
      const jobId = await startTransferDownload(entry.path, tempDir, addr, "folder");
      await waitForJob(jobId);
      // 2) Format-aware cleanup (strip sdimg_ prefix, drop emulator
      // bookkeeping subdirs) — identical to handleDownload.
      await saveArchiveBackupFinalize(tempDir, entry.title_id);
      // 3) Zip into the scratch dir itself (no host file-save dialog —
      // the zip never needs to leave the temp dir before it's uploaded).
      const zipName = `${entry.title_id}.zip`;
      const hostZip = `${tempDir}/${zipName}`;
      await saveArchiveZip(tempDir, entry.title_id, hostZip, zipName, note);
      // 4) Size the zip (via the scratch dir listing) and confirm the USB
      // target has room for it. Best-effort: an unreadable size or an
      // unmatched volume just skips the check rather than blocking.
      // One folder per user (`<name>-<uid hex>`), so a shared console's users never restore
      // each other's backups of the same game (saveUsers.ts).
      const remoteDir = `${base}/${entry.title_id}/${usbUserDir(entry.user_id, ownerName(entry))}/${backupTimestamp()}`;
      const remoteZip = `${remoteDir}/${zipName}`;
      const tempEntries = await localFs.listDir(tempDir).catch(() => []);
      const zipSize = tempEntries.find((e) => e.name === zipName)?.size ?? 0;
      if (zipSize > 0) {
        const spaceCheck = await checkDestinationFreeSpace(addr, remoteZip, zipSize);
        if (spaceCheck.insufficient) {
          throw new Error(
            tr(
              "saves_backup_usb_low_space",
              { path: base },
              `Not enough free space at ${base} for this backup.`,
            ),
          );
        }
      }
      // (No check of the selected console here: the upload below goes to `addr`, this backup's
      // own console, whichever tab is on screen. Checking it failed every backup still running
      // when the user looked at another console.)
      // 6) Upload the zip to the PS5's USB path. The payload's
      // ensure_parent_dir auto-creates <title_id>/<timestamp>/ — no
      // manual mkdir needed.
      const jobId2 = await startTransferFile(hostZip, remoteZip, addr, null);
      await waitForJob(jobId2);
      usbBackedUp(backupHost, entry);
      // The backup is there: whatever comes of the copy for other PS5s never fails it.
      const openable = await saveBackupApi
        .openableBeside({ addr: hostOf(backupHost), folder: entry.path, backup: remoteZip, note })
        .catch((e) => ({ made: false, why: humanizeCaught(e) }));
      pushNotification(
        "success",
        withConsolePrefix(backupHost, tr("saves_notif_backed_up_usb", { id: entry.title_id }, "Backed up {id} to USB")),
        {
          body: [tr("saves_notif_saved_to", { path: remoteZip }, "Saved to {path}"), openableMissing(openable, tr)]
            .filter(Boolean)
            .join(". "),
        },
      );
    } catch (e) {
      task?.fail(e);
      const msg = humanizeCaught(e);
      setActionError(msg);
      pushNotification(
        "error",
        withConsolePrefix(backupHost, tr("saves_notif_usb_backup_failed", { id: entry.title_id }, "USB backup failed: {id}")),
        { body: msg },
      );
      throw e; // let the bulk handler count this as a failure
    } finally {
      task?.done();
      if (tempDir) await saveArchiveCleanupTemp(tempDir).catch(() => {});
      markBusy(entry.path, false);
    }
  }

  function handleBackupToUsb(entry: SaveEntry) {
    backupOneToUsb(entry).catch(() => {
      // Already surfaced via setError + pushNotification above.
    });
  }

  /**
   * The newest USB backup of `entry`'s title for `entry`'s user, relative to
   * `<base>/<title_id>/` (saveUsers.ts latestUsbBackup). Null when there is none.
   */
  async function resolveLatestUsbBackup(
    addr: string,
    base: string,
    entry: SaveEntry,
  ): Promise<string | null> {
    const titleDir = `${base}/${entry.title_id}`;
    const onlyUser = (allSaves ?? [])
      .filter((s) => s.title_id === entry.title_id)
      .every((s) => userHex(s.user_id) === userHex(entry.user_id));
    // No folder: no backup. Any other failure is not a fact about the backups.
    const list = (rel: string) =>
      fsListDir(addr, rel ? `${titleDir}/${rel}` : titleDir).catch((e) => {
        if (isPathMissingError(e)) return [];
        throw e;
      });
    return latestUsbBackup(
      async (rel) => (await list(rel)).filter((e) => e.kind === "dir").map((e) => e.name),
      entry.user_id,
      onlyUser,
      async (rel) => holdsBackupZip(await list(rel), entry.title_id),
    );
  }

  /**
   * Core "Restore from USB" flow: the reverse of backupOneToUsb.
   *
   * Finds the latest timestamped zip for the title on the USB save path,
   * pulls it to a host temp dir, validates + unzips it, then wipes and
   * re-uploads the live PS5 save — exactly as handleRestore does, but
   * sourcing the zip from the PS5's USB drive rather than a host file dialog.
   *
   * Returns "no-backup" if no USB backup exists for the title (so the bulk
   * handler can skip rather than fail). Throws on genuine errors.
   *
   * `skipPreflight` / `skipConfirm` let handleRestoreAllFromUsb validate
   * the USB volume and confirm once across all games instead of per-title.
   */
  async function restoreOneFromUsb(
    entry: SaveEntry,
    opts?: { skipPreflight?: boolean; skipConfirm?: boolean },
  ): Promise<"ok" | "no-backup"> {
    if (!host?.trim()) return "no-backup";
    if (isBusy(entry.path)) return "no-backup";
    const restoreHost = host.trim();
    const addr = consoleAddr(restoreHost);
    const base = getSavePath();
    // Claim before any async work — same reasoning as handleRestore.
    markBusy(entry.path, true);
    let tempDir: string | null = null;
    let task: TaskHandle | null = null;
    try {
      if (!opts?.skipPreflight) {
        // Only require the volume to exist and not be a placeholder;
        // restore reads from USB so we don't require `writable`.
        const preflight = await checkDestinationFreeSpace(addr, base, 0);
        if (!preflight.volume || preflight.volume.is_placeholder) {
          throw new Error(
            tr(
              "saves_backup_usb_no_volume",
              { path: base },
              `No USB/external drive found at ${base}. Plug it into the PS5 and try again.`,
            ),
          );
        }
      }
      // Resolve the newest backup. Return "no-backup" rather than
      // throwing so the bulk handler can skip quietly without incrementing
      // the failure count.
      const latestRel = await resolveLatestUsbBackup(addr, base, entry);
      if (!latestRel) {
        // None of this user's own: after a factory reset the backups are under the old user's
        // folder. Show every backup of the game, whoever's, to pick from (not in a bulk run).
        if (!opts?.skipConfirm) setUsbPicker({ titleId: entry.title_id });
        return "no-backup";
      }
      const latest = latestRel.split("/").pop() ?? latestRel;
      const zipName = `${entry.title_id}.zip`;
      const remoteZip = `${base}/${entry.title_id}/${latestRel}/${zipName}`;
      if (!opts?.skipConfirm) {
        const ok = await confirmDialog({
          title: tr(
            "saves_restore_usb_confirm_title",
            { title: entry.title_id, timestamp: latest },
            `Restore ${entry.title_id} from USB backup ${latest}?`,
          ),
          message: tr(
            "saves_restore_usb_confirm_body_v2",
            { title: entry.title_id, timestamp: latest },
            `Close the game first. The save for ${entry.title_id} is copied, then replaced with the backup from ${latest}, and put back if the restore fails. That copy is kept afterwards only if a backup folder or server is set under Automatic backups.`,
          ),
          destructive: true,
          confirmLabel: tr(
            "saves_restore_usb_confirm_label",
            undefined,
            "Restore from USB",
          ),
        });
        if (!ok) return "ok"; // user cancelled — not an error or a skip
      }
      // 1) Scratch dir + pull the zip off the USB drive (single-file download).
      task = beginTask({ kind: "save-restore", origin: "saves", label: tr("saves_task_restore_usb", { id: entry.title_id }, "Save restore {id} from USB"), consoleId: restoreHost });
      tempDir = await saveArchiveMakeTemp(entry.title_id);
      const jobId = await startTransferDownload(remoteZip, tempDir, addr, "file");
      await waitForJob(jobId);
      // 2) The engine does the rest, with the refusals, the backup first and the putting back
      // on failure of Restore…, on the console picked at click time.
      await saveBackupApi.restoreFile({
        addr: hostOf(restoreHost),
        title_id: entry.title_id,
        zip: `${tempDir}/${zipName}`,
        save_path: entry.path,
        user_id: entry.user_id >>> 0,
        openable: openableCopyOf(remoteZip),
      });
      pushNotification(
        "success",
        withConsolePrefix(restoreHost, tr("saves_notif_restored_usb", { id: entry.title_id }, "Restored {id} from USB")),
        { body: tr("saves_notif_restored_usb_body", { from: remoteZip, to: entry.path }, "Restored from {from} → {to}") },
      );
      return "ok";
    } catch (e) {
      task?.fail(e);
      const msg = humanizeCaught(e);
      setActionError(msg);
      pushNotification(
        "error",
        withConsolePrefix(restoreHost, tr("saves_notif_usb_restore_failed", { id: entry.title_id }, "USB restore failed: {id}")),
        { body: msg },
      );
      throw e; // let the bulk handler count this as a failure
    } finally {
      task?.done();
      if (tempDir) await saveArchiveCleanupTemp(tempDir).catch(() => {});
      markBusy(entry.path, false);
    }
  }

  /** Every backup on the USB drive (or one game's), whoever's it is. */
  const loadUsbBackups = useCallback(
    async (titleId?: string): Promise<UsbBackup[]> => {
      if (!host?.trim()) return [];
      const addr = consoleAddr(host.trim());
      const base = getSavePath();
      return listUsbBackups(async (rel) => {
        // No folder: no backup. Any other failure is not a fact about the backups.
        const list = await fsListDir(addr, rel ? `${base}/${rel}` : base).catch((e) => {
          if (isPathMissingError(e)) return [];
          throw e;
        });
        return list.filter((e) => e.kind === "dir").map((e) => e.name);
      }, titleId);
    },
    [host],
  );

  /** Whether `b` holds a save. Asked of the one that was picked: the list of folders does not say,
   *  and asking for every backup on the drive would take a request each. */
  async function usbBackupIsWhole(b: UsbBackup): Promise<boolean> {
    if (!host?.trim()) return true;
    const folder = `${getSavePath()}/${b.titleId}/${b.rel}`;
    return holdsBackupZip(await fsListDir(consoleAddr(host.trim()), folder), b.titleId);
  }

  /**
   * Restore from a USB backup: puts `b` into `t`'s save of the game, or makes it their save when
   * they have none. The zip is copied to this computer and handed to the engine, which backs up
   * the save there first and refuses while the game runs; the backup on the drive stays. A backup
   * of another user (the folder names whose it is) is made `t`'s.
   */
  async function restoreUsbBackup(b: UsbBackup, t: UsbRestoreTarget): Promise<void> {
    if (!host?.trim()) throw new Error(tr("saves_usb_restore_no_console", undefined, "No PS5 is selected."));
    const restoreHost = host.trim();
    const addr = consoleAddr(restoreHost);
    const base = getSavePath();
    const savePath = t.save?.path ?? newSavePath(t.uid, b.titleId);
    const zipName = `${b.titleId}.zip`;
    const remoteZip = `${base}/${b.titleId}/${b.rel}/${zipName}`;
    markBusy(savePath, true);
    let tempDir: string | null = null;
    const task = beginTask({
      kind: "save-restore",
      origin: "saves",
      label: tr("saves_task_restore_usb", { id: b.titleId }, "Save restore {id} from USB"),
      consoleId: restoreHost,
    });
    try {
      tempDir = await saveArchiveMakeTemp(b.titleId);
      const jobId = await startTransferDownload(remoteZip, tempDir, addr, "file");
      await waitForJob(jobId);
      await saveBackupApi.restoreFile({
        addr: hostOf(restoreHost),
        title_id: b.titleId,
        zip: `${tempDir}/${zipName}`,
        save_path: savePath,
        user_id: t.uid >>> 0,
        openable: openableCopyOf(remoteZip),
        ...(b.ownerHex ? { from_user: parseInt(b.ownerHex, 16) >>> 0 } : {}),
      });
      pushNotification(
        "success",
        withConsolePrefix(restoreHost, tr("saves_notif_restored_usb", { id: b.titleId }, "Restored {id} from USB")),
        { body: tr("saves_notif_restored_usb_body", { from: remoteZip, to: savePath }, "Restored from {from} → {to}") },
      );
    } catch (e) {
      task.fail(e);
      throw e;
    } finally {
      task.done();
      if (tempDir) await saveArchiveCleanupTemp(tempDir).catch(() => {});
      markBusy(savePath, false);
    }
  }

  /** Save files that are in no backup, on the drive of the save path or in a folder picked on
   *  this computer. */
  async function findLooseSaves(where: LooseWhere): Promise<LooseFound | null> {
    if (!host?.trim()) throw new Error(tr("saves_usb_restore_no_console", undefined, "No PS5 is selected."));
    const path =
      where === "drive" ? looseSearchRoot(getSavePath()) : await pickPath({ purpose: "saves", mode: "folder" });
    if (!path) return null;
    const r = await saveBackupApi.loose({ addr: hostOf(host.trim()), path, on_console: where === "drive" });
    return { where, path, ...r };
  }

  /** Puts save files into `t`'s save: the engine opens them on the PS5 first, away from the saves,
   *  and backs up the save there now before anything of it changes. */
  async function restoreLooseSave(p: LoosePick, t: UsbRestoreTarget): Promise<void> {
    if (!host?.trim()) throw new Error(tr("saves_usb_restore_no_console", undefined, "No PS5 is selected."));
    const restoreHost = host.trim();
    const savePath = t.save?.path ?? newSavePath(t.uid, p.titleId);
    markBusy(savePath, true);
    const task = beginTask({
      kind: "save-restore",
      origin: "saves",
      label: tr("saves_task_restore", { id: p.titleId }, "Save restore {id}"),
      consoleId: restoreHost,
    });
    try {
      const done = await saveBackupApi.looseRestore({
        addr: hostOf(restoreHost),
        path: p.file.path,
        on_console: p.where === "drive",
        title_id: p.titleId,
        to_user: t.uid >>> 0,
      });
      // The game the save files themselves name, when they name one.
      pushNotification(
        "success",
        withConsolePrefix(restoreHost, tr("saves_notif_restored", { id: p.titleId }, "Restored {id}")),
        done.game?.name ? { body: done.game.name } : undefined,
      );
    } catch (e) {
      task.fail(e);
      throw e;
    } finally {
      task.done();
      markBusy(savePath, false);
    }
  }

  function handleRestoreFromUsb(entry: SaveEntry) {
    restoreOneFromUsb(entry).catch(() => {
      // Already surfaced via setError + pushNotification above.
    });
  }

  async function handleRestoreAllFromUsb() {
    if (!host?.trim() || !saves || saves.length === 0 || bulkRestoreBusy) return;
    const restoreHost = host.trim();
    const addr = consoleAddr(restoreHost);
    const base = getSavePath();
    setBulkRestoreBusy(true);
    try {
      // Single up-front confirm covering all games — the user only has to
      // approve once rather than per-title like the per-row button.
      const confirmed = await confirmDialog({
        title: tr(
          "saves_restore_usb_all_confirm_title",
          undefined,
          "Restore all saves from USB?",
        ),
        message: tr(
          "saves_restore_usb_all_confirm_body_v2",
          undefined,
          "Close any running game first. Each game's save is copied, then replaced with its latest USB backup, and put back if its restore fails. " +
            "Games with no backup on the USB drive are skipped. Those copies are kept afterwards only if a backup folder or server is set under Automatic backups.",
        ),
        destructive: true,
        confirmLabel: tr(
          "saves_restore_usb_all_confirm_label",
          undefined,
          "Restore all",
        ),
      });
      if (!confirmed) return;
      // Volume check once up front (same as handleBackupAllToUsb).
      const preflight = await checkDestinationFreeSpace(addr, base, 0);
      if (!preflight.volume || preflight.volume.is_placeholder) {
        const msg = tr(
          "saves_backup_usb_no_volume",
          { path: base },
          `No USB/external drive found at ${base}. Plug it into the PS5 and try again.`,
        );
        setActionError(msg);
        pushNotification("error", withConsolePrefix(restoreHost, tr("saves_notif_usb_restore_failed_plain", undefined, "USB restore failed")), {
          body: msg,
        });
        return;
      }
      let ok = 0;
      let failed = 0;
      let skipped = 0;
      for (const entry of saves) {
        try {
          const result = await restoreOneFromUsb(entry, {
            skipPreflight: true,
            skipConfirm: true,
          });
          if (result === "no-backup") skipped++;
          else ok++;
        } catch {
          failed++;
        }
      }
      const hasSideEffects = failed > 0 || skipped > 0;
      pushNotification(
        failed === 0 ? "success" : "error",
        withConsolePrefix(
          restoreHost,
          !hasSideEffects
            ? tr(
                "saves_restore_usb_summary",
                { ok, total: saves.length },
                `Restored ${ok}/${saves.length} from USB`,
              )
            : tr(
                "saves_restore_usb_summary_partial",
                { ok, total: saves.length, failed, skipped },
                [
                  `Restored ${ok}/${saves.length} from USB`,
                  failed > 0 ? `${failed} failed` : "",
                  skipped > 0 ? `${skipped} skipped` : "",
                ]
                  .filter(Boolean)
                  .join("; "),
              ),
        ),
      );
    } finally {
      setBulkRestoreBusy(false);
    }
  }

  async function handleBackupAllToUsb() {
    if (!host?.trim() || !saves || saves.length === 0 || bulkBackupBusy) return;
    const backupHost = host.trim();
    const addr = consoleAddr(backupHost);
    const base = getSavePath();
    setBulkBackupBusy(true);
    try {
      const preflight = await checkDestinationFreeSpace(addr, base, 0);
      if (!preflight.volume || !preflight.volume.writable || preflight.volume.is_placeholder) {
        const msg = tr(
          "saves_backup_usb_no_volume",
          { path: base },
          `No writable USB/external drive found at ${base}. Plug it into the PS5 and try again.`,
        );
        setActionError(msg);
        pushNotification("error", withConsolePrefix(backupHost, tr("saves_notif_usb_backup_failed_plain", undefined, "USB backup failed")), {
          body: msg,
        });
        return;
      }
      let ok = 0;
      let failed = 0;
      for (const entry of saves) {
        try {
          if ((await backupOneToUsb(entry, { skipPreflight: true })) === false) failed++;
          else ok++;
        } catch {
          failed++;
        }
      }
      pushNotification(
        failed === 0 ? "success" : "error",
        withConsolePrefix(
          backupHost,
          failed === 0
            ? tr("saves_backup_usb_summary", { ok, total: saves.length }, `Backed up ${ok}/${saves.length} to USB`)
            : tr(
                "saves_backup_usb_summary_failed",
                { ok, total: saves.length, failed },
                `Backed up ${ok}/${saves.length} to USB; ${failed} failed`,
              ),
        ),
      );
    } finally {
      setBulkBackupBusy(false);
    }
  }

  return (
    <ConsoleNamesContext.Provider value={names}>
    <SaveGamesContext.Provider value={games}>
    <div className="app-page">
      {confirmDialogNode}
      {folderDialog}
      {runningDialog}
      {progressOf && (
        <BackupProgressModal which={progressOf} open onClose={() => setProgressOf(null)} owners={owners} />
      )}
      <PageHeader
        icon={Save}
        title={tr("saves_title", undefined, "Save Data")}
        count={saves?.length}
        loading={loading}
        description={
          // The app, not the web UI opened in a phone's browser (Backup is hidden there).
          isAndroid() && isTauriEnv()
            ? tr("saves_android_destination", undefined, "Backups are saved as dated ZIP files in this phone’s Download folder (/storage/emulated/0/Download). Restore copies encrypted files; it does not change the owning account or title ID.")
            : isTauriEnv()
            ? tr(
                "saves_description_v2",
                undefined,
                "Save data on the PS5, one entry per game. Back a game's saves up to a .zip on this computer and restore them later.",
              )
            : tr(
                "saves_description_browser",
                undefined,
                "Save data on the PS5, one entry per game. With Copy to…, save a game's saves as a file on this device or load one back; the engine can also back them up for you, below. Backups to USB need the desktop app.",
              )
        }
        right={
          <div className="flex items-center gap-2">
            {isTauriEnv() && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={
                    bulkBackupBusy ? (
                      <Spinner size={12} tone="inherit" />
                    ) : (
                      <HardDrive size={12} />
                    )
                  }
                  onClick={handleBackupAllToUsb}
                  disabled={
                    bulkBackupBusy ||
                    bulkRestoreBusy ||
                    loading ||
                    !host?.trim() ||
                    payloadStatus !== "up" ||
                    !saves ||
                    saves.length === 0
                  }
                >
                  {tr("saves_backup_usb_all", undefined, "Back up all to USB")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={
                    bulkRestoreBusy ? (
                      <Spinner size={12} tone="inherit" />
                    ) : (
                      <UploadIcon size={12} />
                    )
                  }
                  onClick={handleRestoreAllFromUsb}
                  disabled={
                    bulkRestoreBusy ||
                    bulkBackupBusy ||
                    loading ||
                    !host?.trim() ||
                    payloadStatus !== "up" ||
                    !saves ||
                    saves.length === 0
                  }
                >
                  {tr("saves_restore_usb_all", undefined, "Restore all from USB")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<History size={12} />}
                  onClick={() => setUsbPicker({})}
                  // Also with no saves at all: a factory-reset console has none yet.
                  disabled={loading || !host?.trim() || payloadStatus !== "up"}
                  data-testid="saves-usb-restore-pick"
                >
                  {tr("saves_usb_restore_open", undefined, "Restore from a USB backup…")}
                </Button>
              </>
            )}
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<RefreshCw size={12} />}
              onClick={() => {
                retryTitleLookups();
                void refresh();
              }}
              disabled={loading || !host?.trim() || payloadStatus !== "up"}
            >
              {tr("refresh", undefined, "Refresh")}
            </Button>
          </div>
        }
      />

      <ConnectionGate require="payload">
        {/* Set up once, then rarely looked at: folded to one line once backups run, so the
            saves are on the first screen. Open or folded is remembered in this browser. */}
        <FoldSection
          // Open or folded is decided when it first shows: again once the backup settings are
          // known, or it would open for everyone whose settings were still loading.
          key={autoSettings ? "known" : "loading"}
          id="saves-backup-setup"
          title={
            syncHost
              ? tr("saves_setup_fold_sync", undefined, "Backup and sync settings")
              : tr("saves_setup_fold", undefined, "Backup settings")
          }
          defaultOpen={!autoSettings?.enabled}
          summary={[
            autoSettings?.enabled
              ? tr("saves_setup_fold_on", { dir: autoSettings.dir }, "Automatic backups on, to {dir}")
              : tr("saves_setup_fold_off", undefined, "Automatic backups off"),
            ...[...syncs.values()].map((p) =>
              tr("saves_setup_fold_sync_with", { console: p.thereName }, "save sync with {console}"),
            ),
          ].join(" · ")}
        >
          {syncHost && syncPairs && (
            <SaveSyncSettings
              key={syncHost}
              host={syncHost}
              pairs={syncPairs}
              syncs={syncs}
              onChanged={() => void reloadSync()}
            />
          )}
          <AutoBackupCard owners={owners} />
          <ServerBackupCard owners={owners} />
          <MoveFromPs4 />
        </FoldSection>
        {/* Each pair checked and its actions kept here, whatever is folded; they draw only their
            confirmations. */}
        {syncHost &&
          syncPairs?.map((p) => (
            <PairController
              key={`${syncHost}|${p.id}`}
              pair={p}
              host={syncHost}
              onState={onSyncState}
              onRemoved={() => void reloadSync()}
            />
          ))}
        {error && (
          <div className="mb-4">
            <ErrorCard
              title={tr("saves_error", undefined, "Couldn't list saves")}
              detail={error}
              onRetry={() => void refresh()}
            />
          </div>
        )}

        {actionError && (
          <div className="mb-4">
            <ErrorCard
              title={tr("saves_action_failed", undefined, "That didn't work")}
              detail={actionError}
              onDismiss={() => setActionError(null)}
            />
          </div>
        )}

        {saves && saves.length === 0 && missing.length === 0 && (
          <EmptyState
            icon={Save}
            title={tr("saves_none_title", undefined, "No saves on this PS5.")}
            message={tr("saves_none_hint", undefined, "Once a game has saved, it shows up here.")}
            action={
              <Button variant="secondary" size="md" onClick={() => navigate("/games")}>
                {tr("saves_empty_cta", "Browse Library")}
              </Button>
            }
          />
        )}

        <div className="space-y-3">
          {saves?.some((e) => e.kind === "ps4") && (
            <div className="rounded-[var(--radius-card)] border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 p-3 text-xs text-[var(--color-warn)]">
              <strong>
                {tr("saves_ps4_warning_title", undefined, "PS4-format saves:")}
              </strong>{" "}
              {tr(
                "saves_ps4_warning_body",
                undefined,
                "PS4-format save restore has unresolved reliability reports. Restarting the game or console is not a verified fix. Restore does not re-sign saves or change their account or title ID. Keep a backup of the target save before restoring; see the FAQ for diagnostic details.",
              )}
            </div>
          )}
          {openSave?.mounted && (
            <div
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_45%,transparent)] bg-[var(--color-accent-soft)] p-3 text-xs"
              data-testid="save-open-banner"
            >
              <LockOpen size={14} className="shrink-0 text-[var(--color-accent-bright)]" aria-hidden />
              <span className="min-w-0 flex-1">
                {tr(
                  "saves_open_banner",
                  { name: openSave.image.split("/").pop() ?? openSave.image, path: openSave.mount_point },
                  "{name} is open at {path}. Changes are written back into the save when you close it.",
                )}
              </span>
              <Button size="sm" variant="secondary" leftIcon={<FolderOpen size={11} />} onClick={() => openInFileSystem(navigate, openSave.mount_point)}>
                {tr("saves_open_in_files", undefined, "Open in Files")}
              </Button>
              <Button size="sm" variant="primary" leftIcon={<Lock size={11} />} disabled={openBusy} onClick={() => void handleCloseSave()}>
                {tr("saves_close", undefined, "Close & write back")}
              </Button>
            </div>
          )}
          <input
            ref={shareInput}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            data-testid="save-use-shared-file"
            onChange={(ev) => {
              const f = ev.target.files?.[0];
              ev.target.value = "";
              if (f) void doUseShared(f);
              else setUseTarget(null);
            }}
          />
          {!howHidden && (
            <HowSavesWork onDismiss={hideHow} />
          )}
          {restoreOf && (
            <RestorePicker
              host={host}
              save={restoreOf}
              users={users}
              saves={allSaves ?? []}
              who={whoseName(restoreOf)}
              // Backups on the PS5's USB drive are not in the list: a way to them (desktop app).
              onLookUsb={
                isTauriEnv()
                  ? () => {
                      setUsbPicker({ titleId: restoreOf.title_id });
                      setRestoreOf(null);
                    }
                  : undefined
              }
              onClose={() => {
                setRestoreOf(null);
                void loadLatest();
                void refresh();
              }}
            />
          )}
          {picker && (
            <ImagePicker
              titleId={picker.entry.title_id}
              images={picker.images}
              onClose={() => setPicker(null)}
              onPick={(img) => {
                setPicker(null);
                void doOpenSave(img);
              }}
            />
          )}
          {exportOf && (
            <ExportFor
              entry={exportOf}
              who={whoseName(exportOf)}
              dests={shareDests.length > 0 ? shareDests : ["device"]}
              onClose={() => setExportOf(null)}
              onPick={(d) => {
                const entry = exportOf;
                setExportOf(null);
                void doExport(entry, d);
              }}
            />
          )}
          {usbPicker && host?.trim() && (
            <UsbBackupsDialog
              base={getSavePath()}
              titleId={usbPicker.titleId}
              users={users}
              saves={allSaves ?? []}
              gameName={(id) => saveGameName(id, names) ?? id}
              load={loadUsbBackups}
              isWhole={usbBackupIsWhole}
              restore={restoreUsbBackup}
              gameIds={(installedTitles ?? []).map((t) => t.titleId)}
              findLoose={findLooseSaves}
              restoreLoose={restoreLooseSave}
              onShowAll={() => setUsbPicker({})}
              onClose={() => setUsbPicker(null)}
              onDone={() => void refresh()}
            />
          )}
          {copyToConsole && host?.trim() && (
            <CopyToConsoleDialog
              entry={copyToConsole}
              owner={whoseName(copyToConsole)}
              fromHost={hostOf(host.trim())}
              titleId={copyToConsole.title_id}
              onClose={() => setCopyToConsole(null)}
            />
          )}
          {convertFrom && (
            <ConvertDialog
              from={convertFrom}
              targets={convertTargets(allSaves ?? [], convertFrom, (id) => saveGameName(id, names))}
              onClose={() => setConvertFrom(null)}
              onDone={() => void refresh()}
              run={async (to) => {
                if (!host?.trim()) return;
                await convertSave(consoleAddr(host.trim()), {
                  user: convertFrom.user_id,
                  from_title: convertFrom.title_id,
                  to_title: to.title_id,
                });
              }}
            />
          )}
          {copyFrom && (
            <CopyFor
              entry={copyFrom}
              targets={copyTargets(users, allSaves ?? [], copyFrom.title_id, copyFrom.user_id)}
              source={whoseName(copyFrom)}
              onClose={() => setCopyFrom(null)}
              onDone={() => void refresh()}
              run={async (t) => {
                if (!host?.trim()) return;
                try {
                  await copySaveToUser(consoleAddr(host.trim()), {
                    title_id: copyFrom.title_id,
                    from_user: copyFrom.user_id,
                    to_user: t.uid,
                  });
                } catch (e) {
                  const game = await gameNameOf(copyFrom.title_id);
                  // The same error, said plainly (the parts the target is missing).
                  if (e instanceof Error) {
                    e.message = missingText(e, game, t.name ?? tr("saves_user_other", { id: userHex(t.uid) }, "Other user ({id})"), "copy");
                  }
                  throw e;
                }
              }}
            />
          )}
          {multiUser && !tipHidden && (
            <div
              className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs"
              data-testid="saves-copy-tip"
            >
              <Users size={14} className="mt-0.5 shrink-0 text-[var(--color-accent-bright)]" aria-hidden />
              <span className="min-w-0 flex-1">
                {tr(
                  "saves_copy_tip",
                  undefined,
                  "Move a save to another account on this PS5: on the save, pick Copy to… › Another user on this PS5.",
                )}
              </span>
              <button
                type="button"
                className="shrink-0 text-[var(--color-muted)] hover:text-[var(--color-text)] phone:-me-2 phone:inline-grid phone:min-w-10 phone:place-items-center"
                aria-label={tr("saves_copy_tip_dismiss", undefined, "Dismiss")}
                title={tr("saves_copy_tip_dismiss", undefined, "Dismiss")}
                onClick={hideTip}
              >
                <XIcon size={14} />
              </button>
            </div>
          )}
          {saves && saves.length > 0 && (
            <div className="flex flex-wrap items-end gap-2" data-testid="saves-toolbar">
              <label className="relative min-w-0 flex-1 basis-[14rem]">
                <span className="sr-only">{tr("saves_search_label", undefined, "Search saves")}</span>
                <Search
                  size={14}
                  aria-hidden
                  className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-[var(--color-muted)]"
                />
                <input
                  type="search"
                  value={query}
                  onChange={(ev) => setQuery(ev.target.value)}
                  onKeyDown={(ev) => {
                    if (ev.key === "Escape") setQuery("");
                  }}
                  placeholder={tr("saves_search_placeholder", undefined, "Search by game, ID or user")}
                  className="h-9 w-full rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface)] ps-8 pe-2 text-sm placeholder:text-[var(--color-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
                  data-testid="saves-search"
                />
              </label>
              <div className="w-[11rem] phone:w-auto phone:min-w-0 phone:flex-1 phone:basis-[8rem]">
                <Select
                  label={tr("saves_sort", undefined, "Order")}
                  value={sort}
                  onChange={(ev) => pickSort(ev.target.value as SaveSort)}
                  options={[
                    { value: "recent", label: tr("saves_sort_recent", undefined, "Last changed") },
                    { value: "name", label: tr("saves_sort_name", undefined, "Name") },
                    { value: "size", label: tr("saves_sort_size", undefined, "Size") },
                  ]}
                  data-testid="saves-sort"
                />
              </div>
              {owners.length > 1 && (
                <div className="w-[11rem] phone:w-auto phone:min-w-0 phone:flex-1 phone:basis-[8rem]" data-testid="saves-user-filter">
                  <Select
                    label={tr("saves_user_filter", undefined, "Whose saves")}
                    value={userFilter}
                    onChange={(ev) => setUserFilter(ev.target.value)}
                    options={[
                      { value: "all", label: tr("saves_user_all", undefined, "All users") },
                      ...owners.map((o) => ({
                        value: userHex(o.id),
                        label: o.name ?? tr("saves_user_other", { id: userHex(o.id) }, "Other user ({id})"),
                      })),
                    ]}
                  />
                </div>
              )}
              {syncs.size > 0 && (
                <div className="w-[13rem]">
                  <Select
                    label={tr("saves_sync_filter", undefined, "Save sync")}
                    value={syncFilter}
                    onChange={(ev) => setSyncFilter(ev.target.value as SyncFilter)}
                    options={[
                      { value: "all", label: tr("saves_sync_filter_all", undefined, "All saves") },
                      {
                        value: "needs_you",
                        label: tr("saves_sync_filter_needs_you", { count: syncCounts.needs_you }, "Needs you ({count})"),
                      },
                      {
                        value: "not_synced",
                        label: tr(
                          "saves_sync_filter_not_synced",
                          { count: syncCounts.not_synced },
                          "Not synced yet ({count})",
                        ),
                      },
                      {
                        value: "kept",
                        label: tr("saves_sync_filter_kept", { count: syncCounts.kept }, "Kept in step ({count})"),
                      },
                      {
                        value: "settled",
                        label: tr(
                          "saves_sync_filter_settled",
                          { count: syncCounts.settled },
                          "In step or left out ({count})",
                        ),
                      },
                    ]}
                    data-testid="saves-sync-filter"
                  />
                </div>
              )}
            </div>
          )}
          {syncCounts.needs_you > 0 && syncFilter !== "needs_you" && (
            <div
              className="flex flex-wrap items-center gap-2 rounded-[var(--radius-field)] border border-[var(--color-warn)] bg-[var(--color-surface-2)] px-3 py-2 text-xs"
              role="status"
              data-testid="saves-sync-needs-you"
            >
              <ArrowLeftRight size={14} aria-hidden className="shrink-0" />
              <span className="min-w-0 flex-1">
                {tr(
                  "saves_sync_needs_you_banner",
                  { count: syncCounts.needs_you },
                  "Save sync needs you ({count}). Each save says what to do.",
                )}
              </span>
              <Button variant="secondary" size="sm" onClick={() => setSyncFilter("needs_you")}>
                {tr("saves_sync_needs_you_show", undefined, "Show only these")}
              </Button>
            </div>
          )}
          {unsyncedUser && (
            <div
              className="flex flex-wrap items-center gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2 text-xs"
              role="status"
              data-testid="saves-sync-other-user"
            >
              <ArrowLeftRight size={14} aria-hidden className="shrink-0" />
              <span className="min-w-0 flex-1">
                {tr(
                  "saves_sync_other_user",
                  { synced: syncedUsers.map(hexName).join(", "), user: hexName(unsyncedUser) },
                  "Save sync keeps {synced}'s saves the same on both PS5s, not {user}'s. To add {user}, use “Add another” under Backup and sync settings.",
                )}
              </span>
              {syncedUsers.map((hex) => (
                <Button key={hex} variant="secondary" size="sm" onClick={() => setUserFilter(hex)}>
                  {tr("saves_sync_other_user_show", { user: hexName(hex) }, "Show {user}'s saves")}
                </Button>
              ))}
            </div>
          )}
          {saves && saves.length > 0 && (query.trim() || syncFilter !== "all") && (
            <p className="text-xs text-[var(--color-muted)]" role="status" data-testid="saves-search-count">
              {rows.length === 0 && !query.trim()
                ? tr("saves_sync_filter_none", undefined, "No save here is in this sync group.")
                : rows.length === 0
                ? tr("saves_search_none", { query: query.trim() }, "No save matches “{query}”.")
                : tr(
                    "saves_search_count",
                    { count: formatNumber(rows.length), total: formatNumber(saves.length) },
                    "{count} of {total} saves",
                  )}
            </p>
          )}
          {rows.length > 0 && (
          // Not overflow-hidden for the round corners: it cut a row's ⋯ menu off at the list's edge,
          // all but its first line with a single save.
          <ul className="divide-y divide-[var(--color-border)] rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] [&>li:first-child]:rounded-t-[var(--radius-card)] [&>li:last-child]:rounded-b-[var(--radius-card)]">
            {rows.map((e, i) => {
              const link = links.byPath.get(e.path);
              return (
              <li
                key={e.path}
                data-testid="save-row"
                // The first row of a game: where a link to this game's saves scrolls to.
                data-title-id={firstOfGame.has(i) ? e.title_id : undefined}
                className={
                  "flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 text-xs phone:gap-x-2 phone:gap-y-0.5 phone:px-2.5 phone:py-1.5" +
                  (focusTitle && e.title_id.toUpperCase() === focusTitle
                    ? " bg-[var(--color-accent-soft)]"
                    : "")
                }
              >
                {/* One line per save: the game, whose save, size and when it changed, whether
                    it is backed up; the everyday actions, the rest under ⋯. flex-wrap with a
                    basis for the details keeps the buttons from squeezing them (#619). On a phone the
                    details and ⋯ stay beside the cover, the buttons on one line under them (#1396):
                    the details' basis leaves room for no button in that first line. */}
                <SaveTitle host={host} titleId={e.title_id} />
                <div className="min-w-0 flex-1 basis-[14rem] phone:basis-[calc(100%-7rem)]">
                  <SaveName titleId={e.title_id} />
                  <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-[var(--color-muted)] phone:gap-x-1" title={e.path}>
                    {e.kind !== "ps5" && (
                      // Not on a phone for a PS4 save: its CUSA number is right beside it there.
                      <span className={`rounded bg-[var(--color-surface-3)] px-1 uppercase${e.kind === "ps4" ? " phone:hidden" : ""}`}>{e.kind}</span>
                    )}
                    <SaveIdOnPhone titleId={e.title_id} />
                    <span>{whoseName(e)}</span>
                    <span aria-hidden>·</span>
                    <span>{formatBytes(e.size)}</span>
                    {/* No date when the console gave none (0): never "Dec 31, 1969". */}
                    {e.mtime > 0 && (
                      <>
                        <span aria-hidden className="phone:hidden">·</span>
                        <span className="phone:basis-full">{tr("saves_changed", { when: formatDate(e.mtime * 1000, "date") }, "changed {when}")}</span>
                      </>
                    )}
                    <span aria-hidden className="phone:hidden">·</span>
                    <BackupStatus
                      newest={newestBackup(
                        latest.get(backupKey(e.title_id, e.user_id)) ?? null,
                        usbDateOf(usbDates, host ?? "", e.title_id, e.user_id),
                      )}
                      now={latestAt}
                    />
                    {link && (
                      <>
                        <span aria-hidden>·</span>
                        <SyncChip
                          sync={link.sync}
                          row={link.row}
                          open={syncOpen(e.path, link)}
                          onToggle={() => toggleSync(e.path, link)}
                        />
                      </>
                    )}
                  </div>
                  {!backingUp.has(e.path) && waiting.has(`${consoleAddr(host ?? "")} ${backupKey(e.title_id, e.user_id)}`) && (
                    <div className="mt-0.5 text-xs text-[var(--color-muted)]" data-testid="save-waits-for-close">
                      {waitsText(tr)}
                    </div>
                  )}
                  {backingUp.has(e.path) && (
                    <BackupWaiting step={nowSteps.get(backupKey(e.title_id, e.user_id))} />
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1 phone:contents">
                  <Button
                    variant="secondary"
                    size="sm"
                    className="phone:order-1 phone:px-2.5!"
                    leftIcon={<Save size={11} className="phone:hidden" />}
                    onClick={() => void handleBackUpNow(e)}
                    loading={backingUp.has(e.path)}
                    disabled={isBusy(e.path) || backingUp.has(e.path)}
                    title={tr(
                      "saves_back_up_now_hint",
                      undefined,
                      "Back up this save now, every part of it, to the backup folder (Automatic backups).",
                    )}
                    data-testid="save-back-up-now"
                  >
                    {tr("saves_back_up_now", undefined, "Back up now")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="phone:order-1 phone:-ms-2.5 phone:px-2!"
                    leftIcon={<History size={11} className="phone:hidden" />}
                    onClick={() => setRestoreOf(e)}
                    disabled={isBusy(e.path)}
                    title={tr(
                      "saves_restore_pick_hint",
                      undefined,
                      "Pick a backup and put it back, every part of the save. The save there now is backed up first.",
                    )}
                    data-testid="save-restore-pick"
                  >
                    {tr("saves_restore_pick", undefined, "Restore…")}
                  </Button>
                  {hasOtherConsole && isEmulatorSave(e) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="phone:order-1 phone:-ms-2.5 phone:px-2!"
                      leftIcon={<Share2 size={11} className="phone:hidden" />}
                      onClick={() => setCopyToConsole(e)}
                      disabled={isBusy(e.path) || openBusy}
                      data-testid="save-copy-to-console"
                    >
                      {tr("saves_copy_to_console", undefined, "Another console")}
                    </Button>
                  )}
                  <div className="phone:order-none">
                  <OverflowMenu
                    triggerIcon={<MoreHorizontal size={14} />}
                    triggerVariant="ghost"
                    ariaLabel={tr("saves_row_menu_aria", undefined, "More for this save")}
                    buttonTitle={tr("saves_row_menu_aria", undefined, "More for this save")}
                    items={[
                      ...(e.kind === "ps5"
                        ? [
                            ...(canCopyToOtherUser(e, users, allSaves ?? [])
                              ? [
                                  {
                                    label: tr("saves_copy_to_user", undefined, "Another user on this PS5"),
                                    description: tr(
                                      "saves_copy_to_user_desc",
                                      undefined,
                                      "Put this save into another user's save of the game.",
                                    ),
                                    icon: <Users size={12} />,
                                    onSelect: () => setCopyFrom(e),
                                    disabled: isBusy(e.path) || openBusy,
                                    testId: "save-copy-to-user",
                                  },
                                ]
                              : []),
                            ...(hasOtherConsole
                              ? [
                                  {
                                    label: tr("saves_copy_to_console", undefined, "Another console"),
                                    description: tr(
                                      "saves_copy_to_console_desc",
                                      undefined,
                                      "Put this save into a user's save of the game on your other PS5.",
                                    ),
                                    icon: <Share2 size={12} />,
                                    onSelect: () => setCopyToConsole(e),
                                    disabled: isBusy(e.path) || openBusy,
                                    testId: "save-copy-to-console",
                                  },
                                ]
                              : []),
                            {
                              label: tr("saves_share_file", undefined, "Save as a file for a friend or another PS5"),
                              description: tr(
                                "saves_share_file_desc",
                                undefined,
                                "One .zip with the whole save. It loads on their PS5 under their own account.",
                              ),
                              icon: <Share2 size={12} />,
                              onSelect: () => (shareDests.length > 0 ? setExportOf(e) : void doShare(e)),
                              disabled: isBusy(e.path) || openBusy,
                              testId: "save-share",
                            },
                            {
                              label: tr("saves_load_file", undefined, "Load a save file"),
                              description: tr(
                                "saves_load_file_desc",
                                undefined,
                                "Replace this save with one from a .zip (a friend's, or one you downloaded). This save is backed up first.",
                              ),
                              icon: <FileDown size={12} />,
                              onSelect: () => pickSharedFile(e),
                              disabled: isBusy(e.path) || openBusy,
                              testId: "save-use-shared",
                            },
                          ]
                        : []),
                      // A PS4 save into the user's save of another version of the game (#1257).
                      ...(e.kind === "ps4"
                        ? [
                            {
                              label: tr("saves_convert_menu", undefined, "Another version of this game"),
                              description: tr(
                                "saves_convert_menu_desc",
                                undefined,
                                "Put this save into your save of another region or edition of the game (a disc and the digital version have different title IDs).",
                              ),
                              icon: <Gamepad2 size={12} />,
                              onSelect: () => setConvertFrom(e),
                              disabled: isBusy(e.path) || openBusy,
                              testId: "save-convert",
                            },
                          ]
                        : []),
                      {
                        label: tr("saves_open_v2", undefined, "Open"),
                        description: tr(
                          "saves_open_hint_v2",
                          undefined,
                          "For save editors: open the save on the PS5 and look inside it in Files. Close it here to write it back.",
                        ),
                        icon: <LockOpen size={12} />,
                        onSelect: () => void handleOpenSave(e),
                        disabled: isBusy(e.path) || openBusy,
                        separator: e.kind === "ps5",
                        testId: "save-open",
                      },
                      {
                        label: tr("saves_open_folder", undefined, "Open folder"),
                        description: tr(
                          "saves_open_folder_hint",
                          undefined,
                          "Open this save's folder in the File System browser",
                        ),
                        icon: <FolderOpen size={12} />,
                        onSelect: () => openInFileSystem(navigate, e.path),
                      },
                      ...(isTauriEnv()
                        ? [
                            {
                              label: tr("saves_download_zip", undefined, "Back up to a .zip on this computer"),
                              icon: <Download size={12} />,
                              onSelect: () => void handleDownload(e),
                              disabled: isBusy(e.path),
                              separator: true,
                            },
                            {
                              label: tr("saves_restore_zip", undefined, "Restore from a .zip"),
                              icon: <UploadIcon size={12} />,
                              onSelect: () => void handleRestore(e),
                              disabled: isBusy(e.path),
                              destructive: true,
                              title: tr(
                                "saves_restore_tooltip",
                                undefined,
                                "Pick a .zip backup and upload its contents back to this save's PS5 path. Overwrites the live save.",
                              ),
                            },
                            {
                              label: tr("saves_backup_usb", undefined, "Save to USB"),
                              icon: <HardDrive size={12} />,
                              onSelect: () => handleBackupToUsb(e),
                              disabled: isBusy(e.path) || bulkBackupBusy,
                              title: tr(
                                "saves_backup_usb_tooltip_v2",
                                undefined,
                                "Zip this save onto the drive at the save path set in Settings (a USB drive on the PS5). It is copied to this computer, zipped and sent back, so keep the app open; the copy here is deleted afterwards.",
                              ),
                            },
                            {
                              label: tr("saves_restore_usb", undefined, "Restore from USB"),
                              icon: <UploadIcon size={12} />,
                              onSelect: () => handleRestoreFromUsb(e),
                              disabled: isBusy(e.path) || bulkRestoreBusy,
                              destructive: true,
                              title: tr(
                                "saves_restore_usb_tooltip_v2",
                                undefined,
                                "Restore this save from its latest backup at the save path set in Settings. The zip is copied to this computer, unpacked and sent back to the PS5, so keep the app open. Overwrites the live save.",
                              ),
                            },
                          ]
                        : []),
                    ]}
                  />
                  </div>
                </div>
                {link && syncOpen(e.path, link) && <div className="basis-full phone:order-2">{link.sync.details(link.row)}</div>}
              </li>
              );
            })}
          </ul>
          )}
          {elsewhere.length > 0 && (
            <FoldSection
              id="saves-sync-elsewhere"
              title={tr("saves_sync_elsewhere", { count: elsewhere.length }, "Only on the other PS5 ({count})")}
              summary={tr("saves_sync_elsewhere_hint", undefined, "Saves of the synced user that this PS5 has none of")}
              defaultOpen={false}
            >
              <ul
                className="divide-y divide-[var(--color-border)] overflow-hidden rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)]"
                data-testid="saves-sync-elsewhere"
              >
                {elsewhere.map((l) => {
                  const id = `${l.sync.pair.id}|${l.row.key}`;
                  const there = l.sync.here === "a" ? l.row.b : l.row.a;
                  return (
                    <li key={id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 text-xs">
                      <SaveTitle host={host} titleId={l.row.title_id} />
                      <div className="min-w-0 flex-1 basis-[14rem]">
                        <SaveName titleId={l.row.title_id} />
                        <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-[var(--color-muted)]">
                          <SaveIdOnPhone titleId={l.row.title_id} />
                          {there && <span>{formatBytes(there.size)}</span>}
                          {there && <span aria-hidden>·</span>}
                          <SyncChip sync={l.sync} row={l.row} open={syncOpen(id, l)} onToggle={() => toggleSync(id, l)} />
                        </div>
                      </div>
                      {syncOpen(id, l) && <div className="basis-full">{l.sync.details(l.row)}</div>}
                    </li>
                  );
                })}
              </ul>
            </FoldSection>
          )}
          {payloadStatus === "up" && host?.trim() && missing.length > 0 && (
            <FoldSection
              id="saves-missing"
              title={tr("saves_missing_title", { n: missing.length }, "Backed up, not on this PS5 ({n})")}
              summary={tr("saves_missing_summary", undefined, "Restore any of them to a user here")}
              // Open when it first shows if this PS5 has no save at all, and it stays open as they
              // are put back one by one.
              defaultOpen={!allSaves?.length}
            >
              <div data-testid="saves-missing">
                <p className="text-xs text-[var(--color-muted)]">
                  {tr(
                    "saves_missing_hint",
                    undefined,
                    "Backups of games with no save on this PS5, such as after a reset. Restore to… puts one into a user's saves. The game must be closed.",
                  )}
                </p>
                <BackupRows
                  latest={missing}
                  now={latestAt}
                  into={{
                    host: host.trim(),
                    users,
                    saves: allSaves ?? [],
                    onDone: () => {
                      void refresh();
                      void loadLatest();
                    },
                  }}
                />
              </div>
            </FoldSection>
          )}
          {payloadStatus === "up" && host?.trim() && (
            <>
              <SwitchSaves host={host} refreshKey={refreshCount} />
              <Ps2Saves host={host} refreshKey={refreshCount} />
            </>
          )}
        </div>

        {loading && saves === null && (
          <div className="mt-4 text-center text-xs text-[var(--color-muted)]">
            <Spinner size={12} className="me-2 inline" />
            {tr("saves_loading", undefined, "Reading saves…")}
          </div>
        )}
      </ConnectionGate>
      {/* With no PS5 to ask: what is backed up, and when. */}
      {payloadStatus !== "up" && <OfflineBackups />}
    </div>
    </SaveGamesContext.Provider>
    </ConsoleNamesContext.Provider>
  );
}

/**
 * A save row's cover: from /user/appmeta/<id>/icon0.png (readable), not the save's own
 * icon0.png, which lives inside an unmounted PFS container. Falls back to the online cover for
 * games that aren't installed, then a glyph. A backup folder (`PPSA17221.bak`) and a folder
 * another edition shares (#1119) show that game's.
 */
function SaveTitle({ host, titleId }: { host: string; titleId: string }) {
  const { name, coverUrl, gameId } = useSaveGameName(titleId);
  return (
    <GameIcon
      host={host}
      titleId={gameId === (iconTitleId(titleId) ?? titleId).toUpperCase() ? titleId : gameId}
      fallbackSrc={coverUrl}
      label={name}
      size={32}
      rounded="rounded"
    />
  );
}

/** A save row's game: its name leads, the folder's title ID after it (what the folder on the
 *  PS5 is called); a link to the game's page when the folder names a game. */
function SaveName({ titleId }: { titleId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const { name, gameId } = useSaveGameName(titleId, ref);
  return (
    <div ref={ref} className="flex min-w-0 items-baseline gap-1.5 text-sm" title={titleId}>
      {/* plaintext: a long Latin name is cut at its end in Arabic and Persian too */}
      <span className="min-w-0 truncate font-medium [unicode-bidi:plaintext]">
        {hasTitleId(gameId) ? (
          <Link to={gamePath(gameId)} className="hover:underline">
            {name ?? titleId}
          </Link>
        ) : (
          (name ?? titleId)
        )}
      </span>
      {name && <span className="shrink-0 text-xs text-[var(--color-muted)] phone:hidden">{titleId}</span>}
    </div>
  );
}

/** A named save's title ID, on a phone in the line under the name, which needs the whole width. */
function SaveIdOnPhone({ titleId }: { titleId: string }) {
  return useSaveGameName(titleId).name ? (
    <>
      <span className="hidden phone:inline">{titleId}</span>
      <span aria-hidden className="hidden phone:inline">·</span>
    </>
  ) : null;
}

// formatBytes moved to lib/format.ts (and corrected to IEC binary).
// SaveThumbnail was removed: it read each save's own
// /user/home/<uid>/savedata_prospero/<id>/sce_sys/icon0.png, which lives
// inside an unmounted PFS container — so the read failed for every save and
// only produced warnings. The save rows now use the shared <GameIcon> (the
// game's appmeta cover), which is readable and actually shows art.

/** The game's name, or its title ID until (unless) it is known. */
function useGameName(titleId: string): string {
  return useSaveGameName(titleId).name ?? titleId;
}

/** Open save on a save with several images: which one, by a readable name. */
function ImagePicker({
  titleId,
  images,
  onPick,
  onClose,
}: {
  titleId: string;
  images: string[];
  onPick: (image: string) => void;
  onClose: () => void;
}) {
  const tr = useTr();
  const game = useGameName(titleId);
  const main = tr("saves_part_main", undefined, "main save");
  return (
    <Modal
      open
      onClose={onClose}
      title={tr("saves_open_pick_title_v2", { game }, "Which part of {game}'s save?")}
      size="md"
      bodyClassName="p-4 sm:p-5"
    >
      <ul className="flex flex-col gap-1" data-testid="save-open-picker">
        {images.map((img) => {
          const file = img.split("/").pop() ?? img;
          return (
            <li key={img}>
              <button
                type="button"
                className="w-full rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-start text-sm hover:bg-[var(--color-surface-raised)]"
                onClick={() => onPick(img)}
              >
                <span className="block">{partLabel(file, main)}</span>
                <span className="block font-mono text-[11px] text-[var(--color-muted)]">{file}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

/** Where to save a file of one save: the dialog with the game's name. */
function ExportFor({
  entry,
  who,
  dests,
  onPick,
  onClose,
}: {
  entry: SaveEntry;
  who: string;
  dests: ExportDest[];
  onPick: (dest: ExportDest) => void;
  onClose: () => void;
}) {
  const game = useGameName(entry.title_id);
  return <ExportDestDialog game={game} who={who} dests={dests} onPick={onPick} onClose={onClose} />;
}

/** Copy to another user, for one save: the dialog with the game's name. */
function CopyFor({
  entry,
  targets,
  source,
  run,
  onClose,
  onDone,
}: {
  entry: SaveEntry;
  targets: ReturnType<typeof copyTargets>;
  source: string;
  run: Parameters<typeof CopyToUserDialog>[0]["run"];
  onClose: () => void;
  onDone: () => void;
}) {
  const game = useGameName(entry.title_id);
  return (
    <CopyToUserDialog
      game={game}
      source={{ kind: "save", owner: source }}
      targets={targets}
      run={run}
      onClose={onClose}
      onDone={onDone}
    />
  );
}

/** "Backed up 2 h ago" or "Backed up to USB 2 h ago" (good), or "Not backed up yet" (warning). */
function BackupStatus({ newest, now }: { newest: { at: number; usb: boolean } | null; now: number }) {
  const tr = useTr();
  const lang = useLangStore((s) => s.lang);
  if (!newest) {
    return (
      <div className="mt-0.5 flex items-center gap-1 text-xs text-[var(--color-warn)]" data-testid="save-backup-status" data-backed-up="false">
        <AlertTriangle size={11} aria-hidden />
        {tr("saves_not_backed_up", undefined, "Not backed up yet")}
      </div>
    );
  }
  return (
    <div className="mt-0.5 flex items-center gap-1 text-xs text-[var(--color-good)]" data-testid="save-backup-status" data-backed-up="true">
      <CheckCircle2 size={11} aria-hidden />
      {newest.usb
        ? tr("saves_backed_up_usb_ago", { when: agoText(newest.at, now, lang) }, "Backed up to USB {when}")
        : tr("saves_backed_up_ago", { when: agoText(newest.at, now, lang) }, "Backed up {when}")}
    </div>
  );
}

/** Under a save whose Back up now is still open: what the button waits for (#1039). */
function BackupWaiting({ step }: { step: NowStep | undefined }) {
  const tr = useTr();
  const text = nowStepText(step, tr, (p) => consoleDriveLabel(p, tr));
  if (!text) return null;
  return (
    <div className="mt-0.5 text-xs text-[var(--color-muted)]" data-testid="save-backup-waiting" role="status">
      {text}
    </div>
  );
}

/** Restore…: this save's backups, newest first, each with Restore (and Restore to another user). */
function RestorePicker({
  host,
  save,
  users,
  saves,
  who,
  onLookUsb,
  onClose,
}: {
  host: string;
  save: SaveEntry;
  users: ProfileUser[];
  saves: SaveEntry[];
  who: string;
  onLookUsb?: () => void;
  onClose: () => void;
}) {
  const tr = useTr();
  const game = useGameName(save.title_id);
  return (
    <Modal
      open
      onClose={onClose}
      title={tr("saves_restore_pick_title", { game, user: who }, "Restore {game} for {user}")}
      size="lg"
      bodyClassName="p-4 sm:p-5"
    >
      <div className="flex flex-col gap-2 text-sm" data-testid="save-restore-dialog">
        <p className="text-xs text-[var(--color-muted)]">
          {tr(
            "saves_restore_pick_body",
            undefined,
            "Close the game first. A restore puts back every part of the save; the save there now is backed up first, so you can go back.",
          )}
        </p>
        <SaveBackupsList
          host={host}
          save={save}
          users={users}
          saves={saves}
          game={game}
          empty={
            <div className="flex flex-col items-start gap-2 text-xs text-[var(--color-muted)]" data-testid="save-restore-none">
              <p>
                {tr(
                  "saves_restore_none",
                  undefined,
                  "No backups of this save yet. Press Back up now, or turn on Automatic backups above.",
                )}
              </p>
              {onLookUsb && (
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<HardDrive size={12} />}
                  onClick={onLookUsb}
                  data-testid="save-restore-look-usb"
                >
                  {tr("saves_restore_look_usb", undefined, "Look on the USB drive")}
                </Button>
              )}
            </div>
          }
        />
      </div>
    </Modal>
  );
}

/** For first-timers: what this screen is for, in four lines. */
function HowSavesWork({ onDismiss }: { onDismiss: () => void }) {
  const tr = useTr();
  return (
    <div
      className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs"
      data-testid="saves-how"
    >
      <Info size={14} className="mt-0.5 shrink-0 text-[var(--color-accent-bright)]" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="mb-1 text-sm font-semibold">{tr("saves_how_title", undefined, "How saves work here")}</div>
        <ul className="list-disc space-y-0.5 ps-4">
          <li>
            {tr(
              "saves_how_backups",
              undefined,
              "Automatic backups copy each game's save to a folder on this computer (set it in Automatic backups). Back up now makes one at once.",
            )}
          </li>
          <li>
            {tr(
              "saves_how_restore",
              undefined,
              "Lost progress? Restore… puts a backup back, every part of the save. The save there now is backed up first.",
            )}
          </li>
          <li>
            {tr(
              "saves_how_copy",
              undefined,
              "Copy to… moves a save to another user on this PS5, or saves it as a file for a friend or another PS5. Load a save file puts one in.",
            )}
          </li>
          <li>
            {tr(
              "saves_how_open",
              undefined,
              "Open is for save editors: look inside a save in Files, then close it here to write it back.",
            )}
          </li>
        </ul>
      </div>
      <button
        type="button"
        className="shrink-0 text-[var(--color-muted)] hover:text-[var(--color-text)] phone:-me-2 phone:inline-grid phone:min-w-10 phone:place-items-center"
        aria-label={tr("saves_copy_tip_dismiss", undefined, "Dismiss")}
        title={tr("saves_copy_tip_dismiss", undefined, "Dismiss")}
        onClick={onDismiss}
      >
        <XIcon size={14} />
      </button>
    </div>
  );
}
