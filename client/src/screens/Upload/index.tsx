import BrowserFilePicker from "./BrowserFilePicker";
import { UploadElsewhereDialog } from "./UploadElsewhereDialog";
import { canSaveFolder, cleanFolder, readUploadFolders, removeUploadFolder, saveUploadFolder } from "../../lib/uploadFolders";
import { splitUploadFolder } from "../../lib/uploadDest";
import { OPEN_FOLD } from "../Send/sendEvents";
import { consoleAddr } from "../../lib/addr";
import { useEffect, useMemo, useRef, useState } from "react";
import { PackagePanel } from "../../components/PackagePanel";
import {
  Upload as UploadIcon,
  FolderOpen,
  FileIcon,
  HardDrive,
  Gamepad2,
  FileArchive,
  AlertTriangle,
  Info,
  Check,
  Package,
  X,
  Plus,
  type LucideIcon,
  Moon,
  Link2,
} from "lucide-react";
import clsx from "clsx";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isMobile } from "../../lib/platform";
import { pkgKindLabel } from "./pkgKind";
import { isTauriEnv, safeUnlisten } from "../../lib/tauriEnv";
import { engineIsOnThisDevice } from "../../state/engine";
import { localFileSrc } from "../../lib/fileSrc";
import { useShallow } from "zustand/react/shallow";

import {
  clearUploadPick,
  uploadSourceFor,
  useUploadStore,
  isSplitPkg,
  payloadCanMountImage,
  archiveExtension,
  archiveFormat,
  type ExcludeMode,
  type PickedSource,
  type PkgSourceInfo,
  type SourceKind,
} from "../../state/upload";
import {
  pathKind,
  probeDestination,
  volumeAllocatableBytes,
  volumeLikelyFitsBytes,
  type PlannedFile,
  type Volume,
  type ZipInspect,
} from "../../api/ps5";
import {
  useTransferStore,
  phaseForHost,
  type TransferPhase,
  type UploadStrategy,
} from "../../state/transfer";
import { useConnectionStore } from "../../state/connection";
import { redeployWhyText, useRedeployWhy } from "../../state/redeployStatus";
import { useConsoleWake } from "../../lib/useConsoleWake";
import { fitOnDrive, uploadDrive, uploadDriveNow } from "../../lib/uploadDrive";
import { askAboutPackages, factToShow, gamesComing, usePkgFacts, type PkgToCheck } from "../../state/pkgChecks";
import type { InstallConsent } from "../../state/consoleQueueBridge";
import { InstallWayNote, PkgFactLine, PkgRoomLine } from "./PkgNotes";
import {
  installWay,
  reachForPress,
  useStreamReach,
  type InstallWay,
  type ReachState,
} from "../../state/installWay";
import { log } from "../../state/logs";
import { hostOf } from "../../lib/addr";
import { Modal } from "../../components/Modal";
import { pushNotification } from "../../state/notifications";
import { useRosterStore } from "../../state/roster";
import { Link, useNavigate } from "react-router";
import { gamePath, hasTitleId } from "../../lib/gamePage";
import {
  PageHeader,
  WarningCard,
  ErrorCard,
  Button,
  ConsoleChip,
  Spinner,
  Input,
  Select,
  Toggle,
  ProgressBar,
  OverflowMenu,
} from "../../components";
import { usePhoneLayout } from "../../lib/phoneLayout";
import { SendHelperButton } from "../../components/SendHelperButton";
import {
  parseArchivePart,
  siblingParts,
  siblingPartPaths,
  diagnoseArchiveSet,
  type ArchiveSetIssue,
} from "../../lib/archiveParts";
import { localFs } from "../../api/localFs";
import FfpkgInspectorPanel from "./FfpkgInspectorPanel";
import FolderDiffPanel from "./FolderDiffPanel";
import { AddSources } from "../../components/AddSources";
import { convertFirstState } from "../../lib/convertFirst";
import { isRemotePath } from "../../lib/remotePath";
import { useUploadSettingsStore } from "../../state/uploadSettings";
import { useUploadQueueStore } from "../../state/uploadQueue";
import { useConsoleVolumes } from "../../state/volumes";
import { SendAsImageCard } from "./SendAsImageCard";
import { isImageFolder } from "./imageDirNote";
import { pkgLibraryStore } from "../../state/pkgLibrary";
import { pkgStorageFor } from "../../lib/pkgStorage";
import { useInstallSettingsStore } from "../../state/installSettings";
import { useRecentHostMetricsStore } from "../../state/recentHostMetrics";
import {
  computeUploadEta,
  formatEtaSeconds,
  pickBannerMode,
} from "../../lib/uploadEta";
import {
  buildUploadQueueItem,
  type UploadItemOptions,
} from "../../lib/uploadQueueItem";
import { validateBatch } from "../../lib/uploadBatch";
import { archiveDefault } from "../../lib/archiveDefault";
import { archiveKindOf } from "../../state/rarPackages";
import { canChooseEntries, withArchiveChoice, type ArchiveChoice } from "../../lib/archiveChoice";
import { ArchiveChooseCard } from "./ArchiveChooseCard";
import { scanChildren } from "../../lib/folderScan";
import {
  stillWanted,
  useUploadBatch,
  type BatchEntry,
  type BatchRow,
} from "../../state/uploadBatch";
import { BatchReview } from "./BatchReview";
import { PackageNameCard } from "./PackageNameCard";
import { PkgChoiceField, PkgCopyHint } from "./PkgChoiceField";
import {
  krakenCopyDestination,
  krakenPrefillStep,
  type KrakenReplaced,
  pkgChoiceOf,
  type PkgChoice,
} from "../../lib/pkgUploadChoice";
import { krakenRuns, useMounterFor } from "../../lib/mounter";
import { useSmpState } from "../GameHub/SmpNeeded";
import { STICKY_ACTIONS } from "./stickyActions";
import { streamPackages } from "./streamPackages";
import { resolveUploadDest } from "../../lib/uploadDest";
import { QueuePanel } from "./QueuePanel";
import { UnfinishedUploads } from "./UnfinishedUploads";
import { addAllToQueue, showQueueRow } from "./queueAdds";
import { RunningEngineJobs } from "../../components/RunningEngineJobs";
import { BottleneckLine, JobLiveNotes, ChangedFilesLine, DamagedLine, UnsettledLine } from "./Bottleneck";
import { WhySlowPanel } from "./WhySlow";
import { SlowTransferHint } from "./SlowTransferHint";
import { ElfSourceHint } from "./ElfSourceHint";
import { humanizePs5Error, humanizeCaught } from "../../lib/humanizeError";
import { formatBytes } from "../../lib/format";
import { useSlowPathGuard } from "./slowPath";
import { FoldSection } from "../../components/FoldSection";
import { resumeSummary } from "../../lib/resumeSummary";
import { helperTooOldText, showsHelperTooOld } from "../../lib/helperTooOld";
import { progressFigures, resumedShown } from "../../lib/resumedProgress";
import { useTr, type Translator } from "../../state/lang";
import { formatNumber, formatDuration } from "../../lib/formatDate";
import { useOnChange } from "../../lib/useOnChange";

// formatBytes moved to lib/format.ts.

/** Map discriminated SourceKind to its one-line "Detected: ..." string.
 *  Localized (takes the screen's `tr`) and, for archives, format-aware: it
 *  shows the actual `.zip` / `.7z` / `.rar` extension instead of a hardcoded
 *  ".zip / .7z" that was wrong for the other two formats. */
/** A staged package's unique name parts, taken when it is queued (never during render). */
function freshStamp(): [string, number] {
  return [Math.random().toString(36).slice(2), Date.now()];
}

function detectedLabel(
  source: PickedSource,
  tr: Translator,
): {
  icon: LucideIcon;
  label: string;
} {
  switch (source.kind) {
    case "file":
      return { icon: FileIcon, label: tr("upload_kind_file", "Plain file") };
    case "image": {
      // Show the actual extension in the label so users know whether
      // it's exFAT (.exfat) or UFS2 (.ffpkg) — both are "disk images"
      // to us but require different fstype args to nmount.
      const ext = source.path.toLowerCase().endsWith(".ffpkg")
        ? ".ffpkg"
        : ".exfat";
      return {
        icon: FileArchive,
        label: tr("upload_kind_image", { ext }, "Disk image ({ext})"),
      };
    }
    case "folder":
      return { icon: FolderOpen, label: tr("upload_kind_folder", "Folder") };
    case "game-folder":
      return {
        icon: Gamepad2,
        label: tr("upload_kind_game_folder", "Game folder"),
      };
    case "archive": {
      const ext = archiveExtension(source.path) ?? "";
      return {
        icon: FileArchive,
        label: tr("upload_kind_archive", { ext }, "Compressed archive ({ext})"),
      };
    }
    case "pkg":
      return {
        icon: Package,
        label: pkgKindLabel(source.pkgInfo?.platform, (k, f) => tr(k, f)),
      };
  }
}

/** What happens to an archive source: unpacked into a folder named after it, unpacked straight
 *  into the destination, or sent as the file it is (#645). */
type ArchiveMode = "subfolder" | "flat" | "as-is";

/**
 * Sending from this computer (or a saved server): pick or drop anything, and the app works out
 * what it is and what to do with it. `embedded` is Upload & Install's use: no page header (the
 * screen has its own) and no queue (Upload & Install shows the one queue below its other ways in).
 */
export default function UploadScreen({
  embedded = false,
}: { embedded?: boolean } = {}) {
  const tr = useTr();
  // A large upload over a relayed Tailscale path or on phone data asks first.
  const { guard: guardSlowPath, dialog: slowPathDialog } = useSlowPathGuard();
  const {
    source,
    detecting,
    detectError,
    zipInspectEntries,
    mountAfterUpload,
    mountReadOnly,
    registerAfterUpload,
    destinationVolume: chosenVolume,
    destinationSubpath,
    excludeMode,
    excludes,
    rarPassword,
    pickFile,
    pickFolder,
    setMountAfterUpload,
    setMountReadOnly,
    setRegisterAfterUpload,
    setDestination,
    chooseDestination: storeDestination,
    setPkgChoice,
    setExcludeMode,
    toggleExclude,
    addExclude,
    removeExclude,
  } = useUploadStore(
    useShallow((s) => ({
      source: s.source,
      detecting: s.detecting,
      detectError: s.detectError,
      zipInspectEntries: s.zipInspectEntries,
      mountAfterUpload: s.mountAfterUpload,
      mountReadOnly: s.mountReadOnly,
      registerAfterUpload: s.registerAfterUpload,
      destinationVolume: s.destinationVolume,
      destinationSubpath: s.destinationSubpath,
      excludeMode: s.excludeMode,
      excludes: s.excludes,
      rarPassword: s.rarPassword,
      pickFile: s.pickFile,
      pickFolder: s.pickFolder,
      setMountAfterUpload: s.setMountAfterUpload,
      setMountReadOnly: s.setMountReadOnly,
      setRegisterAfterUpload: s.setRegisterAfterUpload,
      setPkgChoice: s.setPkgChoice,
      setDestination: s.setDestination,
      chooseDestination: s.chooseDestination,
      setExcludeMode: s.setExcludeMode,
      toggleExclude: s.toggleExclude,
      addExclude: s.addExclude,
      removeExclude: s.removeExclude,
    })),
  );

  const [dropActive, setDropActive] = useState(false);

  // An archive source: unpack it into a folder named after it ("subfolder"), straight into the
  // destination ("flat"), or send the archive file as it is ("as-is", #645). Each archive starts
  // from what it holds (lib/archiveDefault): a game or packages unpack, anything else is sent as
  // it is, and an archive whose listing is unknown has nothing chosen until the user picks.
  // Where to unpack stays sticky across sources within a session.
  const [unpackPlacement, setUnpackPlacement] = useState<"subfolder" | "flat">(
    "subfolder",
  );
  const [archivePick, setArchivePick] = useState<{
    path: string;
    mode: ArchiveMode;
  } | null>(null);
  // A part of a multi-part set (`Game.part2.zip`) unpacks: one part's listing need not show
  // the game, and the parts only make sense together.
  const archiveIsPart =
    source?.kind === "archive" &&
    !!parseArchivePart(source.path.split(/[\\/]/).pop() ?? "");
  const archiveSuggestion =
    source?.kind !== "archive"
      ? null
      : archiveIsPart
        ? "unpack"
        : archiveDefault(source.zipInfo);
  const archiveExtractMode: ArchiveMode | null =
    source?.kind !== "archive"
      ? null
      : archivePick?.path === source.path
        ? archivePick.mode
        : archiveSuggestion === "unpack"
          ? unpackPlacement
          : archiveSuggestion;
  const setArchiveExtractMode = (mode: ArchiveMode) => {
    if (!source) return;
    setArchivePick({ path: source.path, mode });
    if (mode !== "as-is") setUnpackPlacement(mode);
  };
  const archiveAsIs = archiveExtractMode === "as-is";
  // "Choose files" (#969): the entries of this archive to unpack, when not all of them.
  const [archiveChosen, setArchiveChosen] = useState<{
    path: string;
    choice: ArchiveChoice;
  } | null>(null);
  const chosenOfSource =
    source?.kind === "archive" &&
    !archiveAsIs &&
    archiveChosen?.path === source.path &&
    archiveChosen.choice.paths
      ? { paths: archiveChosen.choice.paths, bytes: archiveChosen.choice.bytes }
      : null;
  const archiveIntoSubfolder = archiveExtractMode
    ? archiveExtractMode === "subfolder"
    : unpackPlacement === "subfolder";

  // Subscribe to the webview's drag-drop events. Tauri delivers the paths
  // already resolved to the host filesystem, so we only need to stat one
  // to decide file-vs-folder and route to the right picker.
  //
  // Cleanup covers two races:
  //   • `onDragDropEvent` returns a promise; if the component unmounts
  //     before it resolves, `unlisten` would still be null when the
  //     cleanup fn runs and the listener would leak. The `cancelled`
  //     flag lets the resolution chain unregister immediately when the
  //     promise finally fires post-unmount.
  //   • The event callback does `await pathKind(...)`; if the user
  //     navigates away mid-await and Upload remounts later, the stale
  //     callback could touch the store for the wrong screen. Short-
  //     circuit on `cancelled` at entry.
  useEffect(() => {
    if (!isTauriEnv()) return; // browser dev/test contexts skip Tauri-only APIs
    if (isMobile()) return; // no drag-and-drop on a phone; pickers below cover it
    // A dropped folder is a path on this device; a remote engine can't read it.
    if (!engineIsOnThisDevice()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    const p = getCurrentWebview().onDragDropEvent(async (e) => {
      if (cancelled) return;
      if (e.payload.type === "enter" || e.payload.type === "over") {
        setDropActive(true);
      } else if (e.payload.type === "leave") {
        setDropActive(false);
      } else if (e.payload.type === "drop") {
        setDropActive(false);
        const paths = e.payload.paths ?? [];
        const first = paths[0];
        if (!first) return;
        // Several at once (or onto a list already started) go to the review list; one is
        // picked as always. A .pkg is a "pkg" source: uploaded, then installed.
        if (paths.length > 1 || useUploadBatch.getState().rows.length > 0) {
          const kinds = await Promise.all(paths.map((p) => pathKind(p)));
          if (cancelled) return;
          addToBatch(
            paths
              .map((p, i) => ({
                path: p,
                isDir: kinds[i] === "folder",
                ok: kinds[i] === "folder" || kinds[i] === "file",
              }))
              .filter((x) => x.ok)
              .map(({ path, isDir }) => ({ path, isDir })),
          );
          return;
        }
        const kind = await pathKind(first);
        if (cancelled) return;
        if (kind === "folder") await pickFolder(first);
        else if (kind === "file") await pickFile(first);
      }
    });
    p.then((fn) => {
      if (cancelled) safeUnlisten(fn);
      else unlisten = fn;
    }).catch(() => {
      // onDragDropEvent's Promise can reject if the webview is gone
      // before subscription completes. Silently ignore — there's no
      // listener to unregister.
    });
    return () => {
      cancelled = true;
      if (unlisten) safeUnlisten(unlisten);
    };
  }, [pickFile, pickFolder]);

  /** Start or extend the review list; a single source picked before joins it. */
  const addToBatch = (entries: BatchEntry[]) => {
    const batch = useUploadBatch.getState();
    const single = useUploadStore.getState().source;
    if (batch.rows.length === 0 && single) {
      batch.add([
        {
          path: single.path,
          isDir: single.kind === "folder" || single.kind === "game-folder",
        },
      ]);
    }
    useUploadStore.getState().reset();
    batch.add(entries);
  };

  // What AddSources picked (components/AddSources: the same buttons as the Workshop's). Several
  // things, or anything while a review list is open, go to the review list; one goes straight to
  // its options. A .pkg is a first-class "pkg" source of pickFile (upload → install → clean up).
  const handlePickedPaths = async (list: string[], isDir: boolean) => {
    try {
      if (list.length === 0) return;
      if (list.length > 1 || useUploadBatch.getState().rows.length > 0) {
        addToBatch(list.map((path) => ({ path, isDir })));
        return;
      }
      await (isDir ? pickFolder(list[0]) : pickFile(list[0]));
    } catch (e) {
      // A throw would otherwise surface only as an uncategorized unhandled rejection — log which
      // gesture failed for the bug bundle.
      log.warn(
        "upload",
        `${isDir ? "folder" : "file"} pick failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };

  const handleScanFolder = async (folder: string) => {
    try {
      addToBatch(await scanChildren(folder));
    } catch (e) {
      log.warn(
        "upload",
        `folder scan failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };

  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const navigate = useNavigate();

  // Per-console one-shot phase: bind to THIS console's slot so switching tabs
  // shows the right upload (and a one-shot on another console never appears
  // here). phaseForHost falls back to the shared IDLE_PHASE singleton, so the
  // selector stays referentially stable. Only the phase KIND is read here:
  // the live numbers change every poll (500 ms) and belong to TransferStatus,
  // so the whole screen does not re-render with each tick.
  const transferKind = useTransferStore((s) => phaseForHost(s, host).kind);
  const resetTransfer = useTransferStore((s) => s.reset);
  const alwaysOverwrite = useUploadSettingsStore((s) => s.alwaysOverwrite);
  const reconcileMode = useUploadSettingsStore((s) => s.reconcileMode);
  const queueAdd = useUploadQueueStore((s) => s.add);
  const queueStartAdded = useUploadQueueStore((s) => s.startAdded);
  const activeExcludes =
    excludeMode === "rules"
      ? excludes.filter((rule) => rule.enabled).map((rule) => rule.pattern)
      : [];

  // Live list of writable PS5 volumes for the destination dropdown.
  // Refreshed when the host changes; previously the dropdown was a
  // hardcoded `/data /mnt/ext0 /mnt/usb0` list which hid every other
  // mount point (e.g. `/mnt/ext1`, `/mnt/usbN` for N>0, and any
  // ps5upload-mounted images).
  //
  // The shared reading of the drives (state/volumes), not a copy made when the screen opened:
  // the "usable" figure beside each drive, and the will-it-fit check on a batch, used the free
  // space of before the last upload until the screen was left and opened again (#944).
  const drives = useConsoleVolumes(host);
  const availableVolumes = useMemo<Volume[]>(
    // Only writable, real drives are upload targets. A placeholder is a mount point the
    // helper reports even when nothing is mounted there.
    () => (drives.volumes ?? []).filter((v) => v.writable && !v.is_placeholder),
    [drives.volumes],
  );
  // The drive really used: the one chosen, else the console's drive for packages, else internal.
  // Everything below reads this one, so what is shown, checked and sent is the same place.
  const destDrive = uploadDrive(host ?? "", chosenVolume, drives.volumes);
  const destinationVolume = destDrive.volume;

  /** Snapshot the current source + destination + options into a queue
   *  item. Captured at click time, so subsequent edits to the form
   *  don't bleed into the queued item. */
  /** The shared options every queued upload from this screen takes. Also tells the user when
   *  a package falls back to internal storage. */
  const uploadItemOptions = (
    strategy: "overwrite" | "resume",
    hasPackage: boolean,
    /** A package's staged name is unique by these; a preview passes fixed ones. */
    nonce: string,
    now: number,
  ): UploadItemOptions => {
    // The console's default package drive (Volumes screen), or internal storage when that
    // drive is not connected.
    const storage = pkgStorageFor(
      host ?? "",
      availableVolumes.length > 0 ? availableVolumes : null,
    );
    if (hasPackage && storage.fellBack) {
      pushNotification(
        "info",
        tr("pkg_storage_fallback_title", undefined, "Using internal storage"),
        {
          body: tr(
            "pkg_storage_fallback_body",
            { drive: storage.chosen ?? "" },
            "The default package drive ({drive}) isn't available, so this package goes to internal storage.",
          ),
        },
      );
    }
    const settings = useInstallSettingsStore.getState();
    return {
      addr: consoleAddr(host),
      destinationVolume,
      destinationSubpath,
      archiveIntoSubfolder,
      sendArchiveAsIs: archiveAsIs,
      reconcileMode,
      strategy,
      excludes: activeExcludes,
      mountAfterUpload,
      mountReadOnly,
      registerAfterUpload,
      installAfterUpload: settings.autoInstallAfterUpload,
      deletePkgAfterInstall: settings.autoRemoveAfterInstall,
      pkgDir: storage.dir,
      nonce,
      now,
      archiveOnly: chosenOfSource,
    };
  };

  // Another tab of this browser runs the queue: nothing was added. Said, with what was picked
  // left as it is (a silent button, or a batch list emptied for nothing, otherwise).
  const notQueued = () =>
    pushNotification(
      "warning",
      tr("queue_other_tab", undefined, "The queue is running in another tab of this browser. Use that tab to change it."),
    );

  /** Snapshot the current source + destination + options into a queue
   *  item. Captured at click time, so subsequent edits to the form
   *  don't bleed into the queued item. */
  const handleAddToQueue = (
    strategy: "overwrite" | "resume",
    consent?: InstallConsent,
    /** Install was pressed: it installs once it is there, whatever the switch says. */
    install = false,
  ): string | null => {
    if (!source || !host?.trim()) return null;
    if (source.kind === "archive" && !archiveExtractMode) return null;
    // A split package is not copied to the PS5 first: that copy would be one of its parts.
    if (isSplitPkg(source)) return null;
    const item = buildUploadQueueItem(
      source,
      rarPassword,
      uploadItemOptions(strategy, source.kind === "pkg", ...freshStamp()),
    );
    // The same source to the same place on this PS5 is already waiting or sending (a second
    // click): that one, not a second copy that uploads the same data again.
    const same = useUploadQueueStore
      .getState()
      .items.find(
        (q) =>
          (q.status === "pending" || q.status === "running") &&
          hostOf(q.addr) === hostOf(item.addr) &&
          q.sourcePath === item.sourcePath &&
          q.resolvedDest === item.resolvedDest,
      );
    if (same) return same.id;
    const added = addAllToQueue(queueAdd, [
      { ...item, ...(consent ? { consent } : {}), ...(install ? { installAfterUpload: true } : {}) },
    ]);
    if (!added) {
      notQueued();
      return null;
    }
    return added[0];
  };

  /** Queue every part of a multi-part archive set in one click.
   *
   *  A game published as `Game.part01.zip` … `Game.part06.zip` is six
   *  separate archives that each have to be uploaded. Users reasonably
   *  expect picking part 1 to handle the rest — desktop unpackers behave
   *  that way for SPANNED sets — and were finishing part 1, seeing
   *  "Upload complete", and assuming the whole game had arrived.
   *
   *  Every part resolves to the SAME destination (resolveUploadDest strips
   *  the `.partN` marker), so the queue runs them in order into one folder.
   */
  const queueAllParts = (paths: string[]): string[] | null => {
    if (!host?.trim() || paths.length === 0) return null;
    // Nothing chosen yet: never unpack (or send) the set without the user's say.
    if (source?.kind === "archive" && !archiveExtractMode) return null;
    const addr = consoleAddr(host);
    const parts: Parameters<typeof queueAdd>[0][] = [];
    for (const partPath of paths) {
      // Sent as they are, the parts are plain files, each under its own name.
      const { dest } = resolveUploadDest(
        destinationVolume,
        destinationSubpath,
        partPath,
        !archiveAsIs,
        archiveIntoSubfolder,
      );
      const displayName =
        partPath
          .replace(/[\\/]+$/, "")
          .split(/[\\/]/)
          .pop() ?? partPath;
      parts.push({
        sourceKind: archiveAsIs ? "file" : "archive",
        sourcePath: partPath,
        displayName,
        resolvedDest: dest,
        addr,
        // Overwrite: a fresh set of parts, each into the shared folder.
        strategy: "overwrite",
        reconcileMode,
        excludes: archiveAsIs ? [] : activeExcludes,
        rarPassword: archiveAsIs ? null : rarPassword,
        mountAfterUpload: false,
        mountReadOnly,
        registerAfterUpload: false,
      });
    }
    const ids = addAllToQueue(queueAdd, parts);
    if (!ids) notQueued();
    return ids;
  };

  const [pendingAsk, setPending] = useState<null | {
    dest: string;
    addr: string;
    source: string;
    entryCount: number;
    more: boolean;
    isFolder: boolean;
    flat: boolean;
    intent: UploadIntent;
  }>(null);
  // The question is about what was checked: that console, that source. After a switch while the
  // check ran, "Overwrite" would have replaced a folder on a PS5 nobody looked at.
  const pending =
    pendingAsk && host && pendingAsk.addr === consoleAddr(host) && pendingAsk.source === source?.path ? pendingAsk : null;
  // Separate from transferPhase — covers the pre-flight window (probe
  // in flight, dialog not yet open) where phase is still "idle" but
  // the button shouldn't accept a second click.
  const [preflightBusy, setPreflightBusy] = useState(false);
  // Preflight probe can fail (engine down, PS5 unreachable, port refused);
  // before the catch was added the button silently de-busied and nothing
  // happened. Surface the error inline so the user knows why the upload
  // dialog never appeared. We clear on source change (useEffect below)
  // because otherwise a "preflight failed for /old/path" banner sticks
  // around after the user picks a fresh source — misleading.
  const [preflightError, setPreflightError] = useState<string | null>(null);
  // "Another folder" in the already-on-the-PS5 question: the picker, then the same check again
  // for the new place once the destination has changed.
  const [elsewhereFrom, setElsewhereFrom] = useState<{
    dest: string;
    addr: string;
    flat: boolean;
    intent: UploadIntent;
  } | null>(null);
  /** Set while the picked folder becomes the destination: what the re-check is for. */
  const recheckAfterMove = useRef<UploadIntent | null>(null);
  // handleUpload is past its first check and waiting on the slow-path check.
  const uploadStarting = useRef(false);

  // Clear preflight error whenever the source changes (new file/folder
  // pick, or source cleared). The error is tied to the OLD source's
  // destination probe and would otherwise stick around as a misleading
  // banner over an entirely different upload.
  // Destination changes clear it too: the error names a specific probed
  // path ("…/old-dest not found"), so after the user picks a different
  // volume/subpath to FIX the problem, the stale banner would still
  // accuse the new destination.
  useOnChange(`${source?.path}\n${source?.kind}\n${destinationVolume}\n${destinationSubpath}`, () =>
    setPreflightError(null),
  );
  // The destination as the user picks it (not a prefill): a prefill never overrides it.
  const userChoseDest = useRef(false);
  const chooseDestination = (volume: string | null, subpath?: string) => {
    userChoseDest.current = true;
    // Only the folder was changed: a drive nobody picked, or one that is away right now, stays so.
    storeDestination(volume === destinationVolume ? chosenVolume : volume, subpath);
  };

  // A .pkg copied as a file (for Kraken Mount): when Kraken Mount runs on this console, the
  // destination is set once to a folder it scans; the user can still change it.
  const pkgCopyIds = [
    pkgChoiceOf(source) === "copy" ? source?.path ?? "" : "",
    useUploadBatch((s) =>
      s.rows
        .filter((r) => r.pkgChoice === "copy")
        .map((r) => r.id)
        .join("|"),
    ),
  ]
    .filter(Boolean)
    .join("|");
  useSmpState(pkgCopyIds && host?.trim() ? host : "");
  const mounterSnap = useMounterFor(host);
  const kraken = krakenRuns(mounterSnap) ? (mounterSnap?.kraken ?? null) : null;
  const krakenPrefilled = useRef<string | null>(null);
  // What the prefill replaced, put back once no copied package remains.
  const krakenReplaced = useRef<KrakenReplaced | null>(null);
  useEffect(() => {
    const h = hostOf(host ?? "");
    const key = `${h}|${pkgCopyIds}`;
    if (pkgCopyIds && (!kraken || krakenPrefilled.current === key)) return;
    krakenPrefilled.current = pkgCopyIds ? key : null;
    const step = krakenPrefillStep({
      host: h,
      copying: !!pkgCopyIds,
      userChose: userChoseDest.current,
      current: { volume: chosenVolume, subpath: destinationSubpath },
      target: kraken
        ? krakenCopyDestination(destinationVolume, kraken, availableVolumes.map((v) => v.path))
        : null,
      replaced: krakenReplaced.current,
    });
    krakenReplaced.current = step.replaced;
    if (step.set) setDestination(step.set.volume, step.set.subpath);
    // Once per copied package (and console): a later edit of the destination stays.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pkgCopyIds, kraken, host]);
  // The hint says the folder is one Kraken Mount scans only while it is.
  const krakenDest = kraken
    ? krakenCopyDestination(
        destinationVolume,
        kraken,
        availableVolumes.map((v) => v.path),
      )
    : null;
  const inKrakenFolder =
    !!krakenDest &&
    krakenDest.volume === destinationVolume &&
    krakenDest.subpath === destinationSubpath.replace(/^\/+|\/+$/g, "");

  const clearPick = () => {
    resetTransfer(host);
    clearUploadPick(host);
    // Also dismiss the Override/Resume dialog if it's open —
    // it refers to a source the user just cleared, and leaving
    // it visible would let them click Override on a gone source
    // (beginUpload silently returns when source is null).
    setPending(null);
  };

  /** Upload now: the item goes into this console's queue, which then starts as every add
   *  does (#536: the whole queue in order, or nothing until Start when "Start the queue when
   *  you add something" is off), so its progress, install, mount and result show on its queue
   *  row like every other send. There is one way things go to the
   *  console: the one-shot transfer this replaced showed the same progress in a card of
   *  its own and could not run beside the queue. Add to queue (`start` false) only adds it. */
  const sendNow = (
    strategy: "overwrite" | "resume",
    { start, parts, install }: UploadIntent,
    consent?: InstallConsent,
  ) => {
    const one = parts ? null : handleAddToQueue(strategy, consent, install);
    const ids = parts ? queueAllParts(parts) : one ? [one] : null;
    if (!ids?.length || !host) return;
    if (start) queueStartAdded(host, ids);
    // It is on the queue now: the form is free for the next thing (left there, it joined the
    // next list dropped and was sent again), and its row is brought into view.
    clearPick();
    showQueueRow(ids[0]);
  };

  const pickAnotherFolder = (folder: string) => {
    const intent = elsewhereFrom?.intent ?? { start: true };
    setElsewhereFrom(null);
    const { volume, subpath } = splitUploadFolder(
      folder,
      availableVolumes.map((v) => v.path),
    );
    if (volume === destinationVolume && subpath === destinationSubpath.replace(/^\/+|\/+$/g, "")) {
      void handleUpload(intent);
      return;
    }
    recheckAfterMove.current = intent;
    // For this upload: the usual place stays the one remembered.
    userChoseDest.current = true;
    setDestination(volume, subpath);
  };
  useEffect(() => {
    const recheck = recheckAfterMove.current;
    if (!recheck) return;
    recheckAfterMove.current = null;
    void handleUpload(recheck);
    // Runs once the picked folder is the destination; handleUpload reads it from this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [destinationVolume, destinationSubpath]);

  const beginUpload = (strategy: UploadStrategy) => {
    if (!source || !pending) return;
    setPending(null);
    sendNow(strategy === "resume" ? "resume" : "overwrite", pending.intent);
  };

  /** Upload, or Add to queue (`start` false): the same check of the destination for both. */
  const handleUpload = async (intent: UploadIntent) => {
    const { start, parts } = intent;
    // detectError set = source couldn't be inspected (corrupt/unreadable
    // zip, failed folder walk). Don't ship a half-detected source — for an
    // archive that's `zipInfo: null`, which would fail deep in the flow.
    // An archive sent as it is needs no listing; one with nothing chosen waits for a choice.
    if (!source || detecting || preflightBusy || uploadStarting.current) return;
    if (detectError && !archiveAsIs) return;
    if (source.kind === "archive" && !archiveExtractMode) return;
    // A .pkg installs via the queue's finisher (the single-shot transfer path
    // has no installer). "Upload now" therefore enqueues it and starts this
    // console's queue immediately — same end state, just routed through the
    // unified queue so it uploads → installs → cleans up as one item.
    if (!host?.trim()) {
      // No console selected — store the error under the "" sentinel key so
      // phaseForHost(s, "") (this screen with an empty host) renders it.
      // Hoisted ABOVE the .pkg branch so a .pkg upload with no console gives
      // the same inline feedback instead of a silent dead click.
      useTransferStore.setState((s) => ({
        phasesByHost: {
          ...s.phasesByHost,
          "": {
            kind: "failed",
            error: tr("upload_err_no_console", undefined, "Set your PS5's IP on the Connection tab first."),
          },
        },
      }));
      return;
    }
    // Busy before the slow-path check: a second click while it waits must not send twice.
    // (The ref: a double click lands before the state's re-render.)
    uploadStarting.current = true;
    setPreflightBusy(true);
    let goOn: boolean;
    try {
      // Only something sent now is asked about a slow way to the PS5.
      goOn =
        !start ||
        (await guardSlowPath(
          host,
          source.meta?.total_size ?? source.pkgInfo?.totalBytes ?? source.zipInfo?.total_uncompressed ?? null,
        ));
    } finally {
      uploadStarting.current = false;
      setPreflightBusy(false);
    }
    if (!goOn) return;
    if (source.kind === "pkg") {
      setPreflightBusy(true);
      const consents = await (intent.install || useInstallSettingsStore.getState().autoInstallAfterUpload
        ? askPackages(pkgList)
        : Promise.resolve(new Map<string, InstallConsent>())
      ).finally(() => setPreflightBusy(false));
      if (consents && uploadSourceFor(host)?.path === source.path)
        sendNow("overwrite", intent, consents.get(source.path));
      return;
    }
    // Archives extract into a directory, so the pre-flight probe treats them
    // as a folder destination (check the named subdir, not a same-named file).
    // One sent as it is is a plain file.
    const unpacks = source.kind === "archive" && !archiveAsIs;
    const isFolder =
      source.kind === "folder" || source.kind === "game-folder" || unpacks;
    const destOf = (path: string) =>
      resolveUploadDest(destinationVolume, destinationSubpath, path, unpacks, archiveIntoSubfolder).dest;
    // Unpacked, the parts of a set share one folder; sent as they are, each is a file of its own.
    const dests = [...new Set((parts ?? [source.path]).map(destOf))];
    const addr = consoleAddr(host);

    // Pre-flight: does the destination already have content? If no,
    // just go. If yes, the user needs to pick Override / Resume / Cancel
    // (unless they've set "always overwrite" in Settings).
    if (alwaysOverwrite) {
      sendNow("overwrite", intent);
      return;
    }
    setPreflightBusy(true);
    setPreflightError(null);
    try {
      // Always probe the FINAL destination path — for folders that means
      // listing `.../<folder-name>` to see if the named subdir exists and
      // how full it is; for files it means checking the parent for a
      // same-named entry. Either way we want the dialog to reflect what
      // the upload will actually land on, not the parent dir.
      let dest = dests[0];
      let probe = await probeDestination(addr, dest, isFolder);
      for (const next of dests.slice(1)) {
        if (probe.exists && probe.entryCount > 0) break;
        dest = next;
        probe = await probeDestination(addr, dest, isFolder);
      }
      // Another source was picked on this console while the check ran: this answer is not about it.
      // Another PS5's tab in front changes nothing: this was pressed for this one.
      if (uploadSourceFor(host)?.path !== source.path) return;
      if (!probe.exists || probe.entryCount === 0) {
        sendNow("overwrite", intent);
        return;
      }
      setPending({
        dest,
        addr,
        source: source.path,
        entryCount: probe.entryCount,
        more: probe.more === true,
        isFolder,
        // Extracted straight into the destination: the destination is the folder itself.
        flat: unpacks && !archiveIntoSubfolder,
        intent,
      });
    } catch (e) {
      // A PS5 that is off or asleep can still have things queued for later; nothing is sent now.
      if (!start) {
        sendNow("overwrite", intent);
        return;
      }
      // Network/engine failure on probe — surface inline. Without this
      // catch the try/finally swallowed the throw and the button just
      // de-busied with no UI feedback, so the user clicked Upload and
      // nothing visible happened.
      setPreflightError(humanizeCaught(e));
    } finally {
      setPreflightBusy(false);
    }
  };

  // ── Several sources: the review list ──
  const batchRows = useUploadBatch((s) => s.rows);
  const batch = useUploadBatch.getState();

  // ── What the PS5 says about the picked packages ──
  // Read as they are picked, shown beside them, and asked about once when they are sent, not
  // hours later at each install's own turn.
  const pkgList = packagesIn(
    batchRows.length > 0 ? batchRows.filter((r) => r.include) : source ? [{ path: source.path, source }] : [],
  );
  const reach = useStreamReach(host, payloadStatus === "up" && pkgList.length > 0);
  const pkgFacts = usePkgFacts(host, payloadStatus === "up", pkgList);
  const queueGames = useUploadQueueStore(
    useShallow((s) => [...gamesComing([], s.items, host ?? "")].sort()),
  );
  const pkgGamesComing = new Set([...gamesComing(pkgList, [], host ?? ""), ...queueGames]);
  /** The answers to put on the packages' rows; null: do nothing (no). */
  const askPackages = async (pkgs: PkgToCheck[]) => {
    if (!host || pkgs.length === 0 || payloadStatus !== "up") return new Map<string, InstallConsent>();
    return askAboutPackages(host, pkgs, useUploadQueueStore.getState().items, drives.volumes);
  };
  const [batchStrategy, setBatchStrategy] = useState<"overwrite" | "resume">(
    "resume",
  );
  // Only what the batch check reads, flattened so a progress tick on a queued item (its bytes,
  // twice a second) doesn't re-render this whole screen.
  const queueOccupied = useUploadQueueStore(
    useShallow((s) =>
      s.items
        .filter(
          (q) =>
            (q.status === "pending" || q.status === "running") &&
            hostOf(q.addr) === hostOf(host ?? ""),
        )
        .flatMap((q) => [q.sourcePath, q.resolvedDest]),
    ),
  );
  const autoInstall = useInstallSettingsStore((s) => s.autoInstallAfterUpload);
  const hasBatchPkg = batchRows.some((r) => r.source?.kind === "pkg");
  // The preview uses fixed name parts; the add below makes real ones.
  // Each archive in the list is unpacked or sent as it is by its own row's choice (#645).
  const batchItemFor = (r: BatchRow, notify = false, nonce = r.id, now = 0) =>
    r.source
      ? buildUploadQueueItem(r.source, r.password, {
          ...uploadItemOptions(batchStrategy, notify && hasBatchPkg, nonce, now),
          archiveIntoSubfolder: unpackPlacement === "subfolder",
          sendArchiveAsIs: r.archiveChoice === "as-is",
        })
      : null;
  const batchSizeFor = (r: BatchRow): number | null =>
    r.size ??
    r.source?.pkgInfo?.totalBytes ??
    r.source?.zipInfo?.total_uncompressed ??
    r.source?.meta?.total_size ??
    null;
  const included = batchRows.filter((r) => r.include && r.status !== "error");
  const batchCheck = validateBatch(
    included
      .filter((r) => r.source || r.status === "needs-password")
      .map((r) => ({
        id: r.id,
        sourcePath: r.path,
        dest: batchItemFor(r)?.resolvedDest ?? r.path,
        size: batchSizeFor(r),
        needsPassword: r.status === "needs-password",
        setIssue: r.setIssue,
      })),
    queueOccupied.flatMap((sourcePath, i, all) =>
      i % 2 === 0 ? [{ sourcePath, resolvedDest: all[i + 1] }] : [],
    ),
    new Map(
      availableVolumes.map(
        (v) => [v.path, volumeAllocatableBytes(v)] as [string, number | null],
      ),
    ),
    new Map(
      availableVolumes.map(
        (v) => [v.path, volumeLikelyFitsBytes(v)] as [string, number | null],
      ),
    ),
  );
  const toAdd = included.filter(
    (r) => r.source && r.status === "ready" && !batchCheck.skip.has(r.id),
  );
  // An archive with nothing chosen holds the list back until the user picks (#645).
  const batchUndecided = included.some(
    (r) =>
      r.status === "ready" &&
      r.source?.kind === "archive" &&
      !r.archiveChoice,
  );
  const batchReady =
    !!host?.trim() &&
    toAdd.length > 0 &&
    !batchCheck.blocked &&
    !batchUndecided &&
    included.every((r) => r.status !== "inspecting");
  // Asking the PS5 first can take seconds: one press sends the list once (the ref: a double click
  // lands before the re-render), and what was dropped on it meanwhile stays.
  const batchSending = useRef(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const sendBatch = async (send: () => Promise<unknown>) => {
    if (batchSending.current) return;
    batchSending.current = true;
    setBatchBusy(true);
    try {
      await send();
    } finally {
      batchSending.current = false;
      setBatchBusy(false);
    }
  };
  const clearSentRows = () => batchRows.forEach((r) => batch.remove(r.id));
  /** `install`: by Install, so the packages install whatever the switch below the list says. */
  const addBatch = async (startNow: boolean, install = false) => {
    const [, now] = freshStamp();
    if (!batchReady) return;
    // Another tab runs the queue: nothing would be queued, so the list stays as it is.
    if (!useUploadQueueStore.getState().isLeader) return notQueued();
    const installs = toAdd.filter(
      (r) => install || isSplitPkg(r.source) || useInstallSettingsStore.getState().autoInstallAfterUpload,
    );
    const consents = await askPackages(packagesIn(installs));
    if (!consents) return;
    const wanted = stillWanted(toAdd);
    if (wanted.length === 0) return;
    // Split packages go as Stream & install even here (#1295): a copy put on the PS5 first would
    // be one of their parts.
    const split = wanted.filter((r) => isSplitPkg(r.source));
    if (split.length && host) {
      void Promise.all(
        streamPackages(
          pkgLibraryStore(host).getState().installStream,
          host,
          split.map((r) => ({
            path: r.path,
            category: r.source?.pkgInfo?.category ?? undefined,
            contentId: r.source?.pkgInfo?.contentId || undefined,
            size: r.source?.pkgInfo?.totalBytes || null,
            consent: consents.get(r.path),
          })),
          startNow,
        ),
      );
    }
    const items = wanted
      .filter((r) => !isSplitPkg(r.source))
      .map((r, i) => batchItemFor(r, i === 0, `${r.id}${Math.random().toString(36).slice(2, 6)}`, now))
      .filter((it): it is NonNullable<typeof it> => !!it)
      .map((it) =>
        it.sourceKind === "pkg"
          ? { ...it, consent: consents.get(it.sourcePath), ...(install ? { installAfterUpload: true } : {}) }
          : it,
      );
    const ids = addAllToQueue(queueAdd, items);
    // Not added (another tab runs the queue): the list stays, to send from that tab or later.
    if (!ids) return notQueued();
    clearSentRows();
    // Start: the console's queue runs as every add does (#536). "Add to queue" only adds.
    if (startNow && host) queueStartAdded(hostOf(host), ids);
  };
  // Packages in the list stream & install from this computer (nothing copied to the PS5 first,
  // as one package's main button does); the rest upload as Upload {count} now would.
  const batchPkgs = included.filter(
    (r) => r.source?.kind === "pkg" && r.status === "ready",
  );
  const batchRest = toAdd.filter((r) => r.source?.kind !== "pkg");
  const canStreamBatch =
    !!host?.trim() &&
    batchPkgs.length > 0 &&
    included.every((r) => r.status !== "inspecting") &&
    (batchRest.length === 0 || (!batchCheck.blocked && !batchUndecided));
  // `start`: Stream & install starts the console's queue as any add does; Add to queue only adds
  // the rows (packages as stream installs too), and they wait for Start queue.
  const streamBatch = async (start = true) => {
    const [, now] = freshStamp();
    if (!canStreamBatch || !host) return;
    // Another tab runs the queue: nothing would be queued, so the list stays as it is.
    if (!useUploadQueueStore.getState().isLeader) return notQueued();
    const consents = await askPackages(packagesIn(batchPkgs));
    if (!consents) return;
    const pkgs = stillWanted(batchPkgs);
    const rest = stillWanted(batchRest);
    if (pkgs.length + rest.length === 0) return;
    const restItems = rest
      .map((r, i) => batchItemFor(r, i === 0, `${r.id}${Math.random().toString(36).slice(2, 6)}`, now))
      .filter((it): it is NonNullable<typeof it> => !!it);
    const ids = addAllToQueue(queueAdd, restItems);
    if (!ids) return notQueued();
    clearSentRows();
    if (start && ids.length) queueStartAdded(hostOf(host), ids);
    // Games, then updates, then DLC (as Install Package's picker did before 8.7.0), each in the
    // list's order.
    // Not waited for: each resolves when its install is over.
    const lib = pkgLibraryStore(host).getState();
    void Promise.all(
      streamPackages(
        lib.installStream,
        host,
        pkgs.map((r) => {
          const info = r.source?.kind === "pkg" ? r.source.pkgInfo : null;
          return {
            path: r.path,
            category: info?.category ?? undefined,
            contentId: info?.contentId || undefined,
            size: info?.totalBytes ? info.totalBytes : null,
            consent: consents.get(r.path),
          };
        }),
        start,
      ),
    );
  };
  /** Install on the list: the way that works for this PS5, as for one package. */
  const installBatch = async (start: boolean) => {
    if (!host) return;
    if (installWay(await reachForPress(host)) === "upload") await addBatch(start, true);
    else await streamBatch(start);
  };
  const batchKindLabel = (r: BatchRow) =>
    r.source
      ? detectedLabel(r.source, tr).label
      : r.isDir
        ? tr("upload_kind_folder", "Folder")
        : "";

  return (
    <div className={embedded ? undefined : "app-page"}>
      {slowPathDialog}
      {pending && (
        <ExistingDestinationDialog
          entryCount={pending.entryCount}
          more={pending.more}
          dest={pending.dest}
          isFolder={pending.isFolder}
          onOverride={() => beginUpload("overwrite")}
          onResume={() => beginUpload("resume")}
          onElsewhere={() => {
            setElsewhereFrom({ dest: pending.dest, addr: pending.addr, flat: pending.flat, intent: pending.intent });
            setPending(null);
          }}
          onCancel={() => setPending(null)}
        />
      )}
      {elsewhereFrom && (
        <UploadElsewhereDialog
          open
          addr={elsewhereFrom.addr}
          dest={elsewhereFrom.dest}
          flat={elsewhereFrom.flat}
          onCancel={() => setElsewhereFrom(null)}
          onPick={pickAnotherFolder}
        />
      )}
      {!embedded && (
        <PageHeader
          icon={UploadIcon}
          title={tr("upload", undefined, "Upload")}
          description={tr(
            "upload_description",
            undefined,
            "Drag a game folder, an .exfat image, or any file onto this window — or use the buttons below. ps5upload figures out what to do based on what you drop.",
          )}
        />
      )}

      <PayloadReadinessBanner />

      {!isTauriEnv() && (
        <BrowserFilePicker
          onDropActive={setDropActive}
          onPicked={(entries) => {
            // What is chosen now, not when the copy to the server began: that can be an hour ago.
            const [one] = entries;
            if (
              entries.length === 1 &&
              !useUploadStore.getState().source &&
              useUploadBatch.getState().rows.length === 0
            )
              void (one.isDir ? pickFolder(one.path) : pickFile(one.path));
            else addToBatch(entries);
          }}
        />
      )}

      <Step1Picker
        active={!source}
        compact={!!source || batchRows.length > 0}
        dropActive={dropActive}
        onFiles={(paths) => void handlePickedPaths(paths, false)}
        onFolders={(paths) => void handlePickedPaths(paths, true)}
        onRemote={(p, isDir) =>
          batchRows.length > 0
            ? addToBatch([{ path: p, isDir }])
            : void (isDir ? pickFolder(p) : pickFile(p))
        }
        onScanFolder={(folder) => void handleScanFolder(folder)}
        // Upload & Install's link and on-PS5 installs live further down the page and need the
        // helper, like the folds they open.
        otherWays={embedded && payloadStatus === "up" && !!host?.trim()}
      />

      {batchRows.length > 0 && (
        <BatchReview
          rows={batchRows}
          check={batchCheck}
          destFor={(r) => batchItemFor(r)?.resolvedDest ?? null}
          sizeFor={batchSizeFor}
          kindLabel={batchKindLabel}
          destination={
            <DestinationCard
              volume={destinationVolume}
              subpath={destinationSubpath}
              onChange={chooseDestination}
              missing={destDrive.fellBack ? chosenVolume : null}
              resolvedDest={`${destinationVolume}/${destinationSubpath.replace(/^\/+|\/+$/g, "")}/…`}
              availableVolumes={availableVolumes}
            />
          }
          strategy={batchStrategy}
          onStrategy={setBatchStrategy}
          options={
            <>
              {batchRows.some((r) => r.source?.kind === "image") && (
                <Toggle
                  checked={mountAfterUpload}
                  onChange={setMountAfterUpload}
                  label={tr(
                    "batch_mount",
                    undefined,
                    "Mount images after upload",
                  )}
                />
              )}
              {batchRows.some((r) => r.source?.kind === "game-folder") && (
                <Toggle
                  checked={registerAfterUpload}
                  onChange={setRegisterAfterUpload}
                  label={tr(
                    "batch_register",
                    undefined,
                    "Add game folders to the home screen",
                  )}
                />
              )}
              {batchRows.some((r) => r.pkgChoice === "copy") && (
                <PkgCopyHint krakenRuns={inKrakenFolder} />
              )}
              {hasBatchPkg && (
                <Toggle
                  checked={autoInstall}
                  onChange={(v) =>
                    useInstallSettingsStore
                      .getState()
                      .setAutoInstallAfterUpload(v)
                  }
                  label={tr(
                    "batch_install",
                    undefined,
                    "Install packages after upload",
                  )}
                />
              )}
            </>
          }
          addCount={toAdd.length}
          canAdd={batchReady}
          onAdd={(startNow) => void sendBatch(() => addBatch(startNow))}
          installCount={batchPkgs.length}
          restCount={batchRest.length}
          way={installWay(reach.reach)}
          canInstall={installWay(reach.reach) === "upload" ? batchReady : canStreamBatch}
          onInstall={(start) => void sendBatch(() => installBatch(start))}
          onStream={() => void sendBatch(() => streamBatch())}
          busy={batchBusy}
          installsAfterUpload={autoInstall}
          canStream={canStreamBatch}
          onRemove={(id) => batch.remove(id)}
          onInclude={(id, v) => batch.setInclude(id, v)}
          onPassword={(id, pw) => batch.setPassword(id, pw)}
          onArchiveChoice={(id, c) => batch.setArchiveChoice(id, c)}
          onPkgChoice={(id, c) => batch.setPkgChoice(id, c)}
          onAddParts={(id) => void batch.addOtherParts(id)}
          noteFor={(r) => {
            const p = pkgList.find((x) => x.path === r.path);
            return p ? <PkgFactLine facts={factToShow(p, pkgFacts.get(p.path), pkgGamesComing)} /> : null;
          }}
          packagesNote={
            <>
              <PkgRoomLine bytes={pkgList.reduce((n, p) => n + p.bytes, 0)} volumes={drives.volumes} />
              {pkgList.length > 0 && <InstallWayNote {...reach} />}
            </>
          }
          onClear={() => batch.clear()}
          onConvert={(state) => navigate("/workshop", { state })}
        />
      )}

      {source && batchRows.length === 0 && (
        <Step2Options
          source={source}
          detecting={detecting}
          detectError={detectError}
          zipInspectEntries={zipInspectEntries}
          mountAfterUpload={mountAfterUpload}
          mountReadOnly={mountReadOnly}
          registerAfterUpload={registerAfterUpload}
          archiveExtractMode={archiveExtractMode}
          onSetArchiveExtractMode={setArchiveExtractMode}
          archiveChosen={chosenOfSource}
          rarPassword={rarPassword}
          onChooseArchive={(choice) =>
            setArchiveChosen({ path: source.path, choice })
          }
          destinationVolume={destinationVolume}
          destinationMissing={destDrive.fellBack ? chosenVolume : null}
          destinationSubpath={destinationSubpath}
          availableVolumes={availableVolumes}
          excludeMode={excludeMode}
          excludes={excludes}
          transferKind={transferKind}
          preflightBusy={preflightBusy}
          preflightError={preflightError}
          onClear={clearPick}
          onUseWrappedHint={(p) => pickFolder(p)}
          onSetMountAfterUpload={setMountAfterUpload}
          onSetMountReadOnly={setMountReadOnly}
          onSetRegisterAfterUpload={setRegisterAfterUpload}
          onSetDestination={chooseDestination}
          onSetPkgChoice={(c) => void setPkgChoice(c)}
          krakenRuns={inKrakenFolder}
          onSetExcludeMode={setExcludeMode}
          onToggleExclude={toggleExclude}
          onAddExclude={addExclude}
          onRemoveExclude={removeExclude}
          pkgNote={
            pkgList.length > 0 && (
              <>
                <PkgFactLine
                  facts={factToShow(pkgList[0], pkgFacts.get(pkgList[0].path), pkgGamesComing)}
                />
                <PkgRoomLine bytes={pkgList[0].bytes} volumes={drives.volumes} />
              </>
            )
          }
          onAskPackage={() => askPackages(pkgList)}
          reach={reach}
          onInstallByUpload={(start) => void handleUpload({ start, install: true })}
          onUpload={(parts) => void handleUpload({ start: true, parts })}
          onAddToQueue={(parts) => void handleUpload({ start: false, parts })}
          consoleHost={host?.trim() ? host : null}
        />
      )}

      <RunningEngineJobs />
      {!embedded && <QueuePanel host={host?.trim() ? host : undefined} />}
      {/* Embedded (Upload & Install), the queue and this list are shown once, by Install Package's
          part of the page (screens/InstallPackage, beside its QueuePanel). */}
      {!embedded && <UnfinishedUploads key={host?.trim() ? hostOf(host) : ""} host={host?.trim() ? host : undefined} />}
    </div>
  );
}

/** The packages to install among picked sources, for the checks on the PS5. */
function packagesIn(rows: readonly { path: string; source: PickedSource | null }[]): PkgToCheck[] {
  return rows.flatMap(({ path, source }) => {
    const info = source?.kind === "pkg" ? source.pkgInfo : null;
    if (!info) return [];
    return [
      {
        path,
        label: info.title?.trim() || path.split(/[\\/]/).pop() || path,
        contentId: info.contentId,
        category: info.category,
        platform: info.platform || null,
        appVer: info.appVer ?? null,
        bytes: info.totalBytes,
      },
    ];
  });
}

/** What was pressed: Upload (`start`) or Add to queue, for the source or for every part of its set. */
interface UploadIntent {
  start: boolean;
  parts?: string[];
  /** A package, by Install: it installs once it is on the PS5, whatever "install automatically once
   *  the upload finishes" says. */
  install?: boolean;
}

// ─── Step 1: picker ────────────────────────────────────────────────────────

function Step1Picker({
  active,
  compact = false,
  dropActive,
  onFiles,
  onFolders,
  onRemote,
  onScanFolder,
  otherWays,
}: {
  active: boolean;
  /** Something is chosen already: one slim row (still a drop target, still adds more), so
   *  what was chosen and its buttons sit near the top of the window. */
  compact?: boolean;
  dropActive: boolean;
  onFiles: (paths: string[]) => void;
  onFolders: (paths: string[]) => void;
  onRemote: (path: string, isDir: boolean) => void;
  /** Add a folder's games (its immediate children) to the review list. */
  onScanFolder: (folder: string) => void;
  /** Offer the page's other installs (from a link, already on the PS5 or USB). */
  otherWays?: boolean;
}) {
  const tr = useTr();
  const title = isMobile()
    ? tr(
        "upload_pick_here_mobile3",
        undefined,
        "Choose packages, games, disk images, archives or any file",
      )
    : tr(
        "upload_drop_here3",
        undefined,
        "Drop or choose packages, games, disk images, archives or any file",
      );
  const otherWaysRow = otherWays && (
    <div
      className={clsx(
        "relative flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-muted)]",
        compact ? "" : "mt-2 justify-center",
      )}
    >
      <span>{tr("upload_other_ways", undefined, "Or install a package:")}</span>
      <Button
        size="sm"
        variant="ghost"
        leftIcon={<Link2 size={12} />}
        onClick={() => window.dispatchEvent(new CustomEvent(OPEN_FOLD, { detail: "send-more" }))}
      >
        {tr("send_choice_link_btn", undefined, "From a link")}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        leftIcon={<HardDrive size={12} />}
        onClick={() => window.dispatchEvent(new CustomEvent(OPEN_FOLD, { detail: "send-on-ps5" }))}
      >
        {tr("send_choice_drive_btn", undefined, "On the PS5 or USB")}
      </Button>
    </div>
  );
  return (
    <section
      data-testid="send-drop"
      data-compact={compact ? "true" : undefined}
      className={clsx(
        // A soft dashed glass well: the drop target reads as a place, not a form field. Kept
        // modest (users found the tall well pushed the buttons below the fold), and a slim row
        // once something is chosen.
        "relative mb-4 overflow-hidden rounded-[var(--radius-panel)] border-2 border-dashed transition-colors",
        compact ? "px-3 py-2" : "px-4 py-5 text-center sm:px-6",
        dropActive
          ? "border-[var(--color-accent-bright)] bg-[var(--color-accent-soft)]"
          : "border-[var(--color-border-strong)] bg-[var(--color-surface)]",
        !active && !dropActive && "opacity-80",
      )}
    >
      <div
        aria-hidden
        className="dot-texture pointer-events-none absolute inset-0 opacity-60"
      />
      {compact ? (
        <div className="relative flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
            <UploadIcon size={16} aria-hidden className="shrink-0 text-[var(--color-accent-bright)]" />
            <span className="min-w-0">{title}</span>
          </div>
          {/* Drag-drop needs no choice at all (it stats the path and works out what it is);
              the ▾ on each button picks from a saved server instead. */}
          <AddSources
            purpose="upload"
            className="justify-start!"
            onFiles={onFiles}
            onFolders={onFolders}
            onRemote={onRemote}
            onScanFolder={onScanFolder}
          />
          {otherWaysRow}
        </div>
      ) : (
        <>
          <div className="relative flex items-center justify-center gap-3">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] text-[var(--color-accent-bright)] shadow-[var(--edge-highlight),var(--shadow-1)]">
              <UploadIcon size={18} aria-hidden />
            </div>
            <div className="text-start text-sm font-semibold tracking-[-0.01em] sm:text-base">
              {title}
            </div>
          </div>
          <AddSources
            purpose="upload"
            className="relative mt-3"
            onFiles={onFiles}
            onFolders={onFolders}
            onRemote={onRemote}
            onScanFolder={onScanFolder}
          />
          {/* What each kind becomes: the drop zone is the page's one way in, so it says it
              all — in two columns where there is room, to keep the well short. */}
          <ul
            className="relative mx-auto mt-3 grid max-w-3xl gap-x-6 gap-y-0.5 text-start text-xs leading-snug text-[var(--color-muted)] sm:grid-cols-2"
            data-testid="send-drop-kinds"
          >
            {(
              [
                ["upload_drop_kind_pkg", "Packages (.pkg, .fpkg): installed as a game, update or DLC, streamed from here or uploaded first."],
                ["upload_drop_kind_game", "Game folders and game dumps: copied to the PS5; they can go on the home screen."],
                ["upload_drop_kind_image", "Disk images (.exfat, .ffpkg, .ffpfs, .ffpfsc): copied to the PS5; they can be mounted."],
                ["upload_drop_kind_archive", "Archives (.zip, .7z, .rar, .tar, .tar.zst, .tar.gz, .tar.xz, .tar.bz2, .zst): unpacked onto the PS5, or sent as they are — you choose."],
                ["upload_drop_kind_other", "Any other file or folder: copied as it is."],
              ] as const
            ).map(([key, text]) => (
              <li key={key} className="flex gap-2">
                <span aria-hidden className="text-[var(--color-accent-bright)]">
                  •
                </span>
                <span className="min-w-0">{tr(key, undefined, text)}</span>
              </li>
            ))}
          </ul>
          {otherWaysRow}
          <p className="relative mx-auto mt-2 max-w-xl text-xs leading-snug text-[var(--color-muted)]">
            {tr(
              "upload_picker_from_ps5_hint",
              undefined,
              "Copying from another PS5? Select the files in File System and choose Send to another console.",
            )}
          </p>
        </>
      )}
    </section>
  );
}

// ─── Step 2: options (branching by kind) ───────────────────────────────────

function Step2Options(props: {
  source: PickedSource;
  detecting: boolean;
  detectError: string | null;
  zipInspectEntries: number | null;
  mountAfterUpload: boolean;
  mountReadOnly: boolean;
  registerAfterUpload: boolean;
  archiveExtractMode: ArchiveMode | null;
  onSetArchiveExtractMode: (m: ArchiveMode) => void;
  /** "Choose files" (#969): the chosen entries of the archive, or null for all of it. */
  archiveChosen: { paths: string[]; bytes: number } | null;
  rarPassword: string | null;
  onChooseArchive: (choice: ArchiveChoice) => void;
  destinationVolume: string;
  /** The drive chosen before, when it is not there now. */
  destinationMissing: string | null;
  destinationSubpath: string;
  availableVolumes: Volume[];
  excludeMode: ExcludeMode;
  excludes: { pattern: string; enabled: boolean }[];
  transferKind: TransferPhase["kind"];
  preflightBusy: boolean;
  preflightError: string | null;
  onClear: () => void;
  onUseWrappedHint: (path: string) => void;
  onSetMountAfterUpload: (on: boolean) => void;
  onSetMountReadOnly: (on: boolean) => void;
  onSetRegisterAfterUpload: (on: boolean) => void;
  onSetDestination: (v: string | null, s?: string) => void;
  /** A .pkg: install it, or copy it as a file. */
  onSetPkgChoice: (c: PkgChoice) => void;
  /** Kraken Mount runs on the console and the destination is a folder it scans. */
  krakenRuns: boolean;
  onSetExcludeMode: (m: ExcludeMode) => void;
  onToggleExclude: (p: string) => void;
  onAddExclude: (p: string) => void;
  onRemoveExclude: (p: string) => void;
  /** What the PS5 has of the picked package, and the room it needs. */
  pkgNote?: React.ReactNode;
  /** Whether the PS5 can fetch from this computer: decides how Install sends a package. */
  reach: ReachState;
  /** Install, by copying the package to the PS5 first. */
  onInstallByUpload: (start: boolean) => void;
  /** Asks what the picked package needs asking; the answers to put on its row, or null for no. */
  onAskPackage: () => Promise<Map<string, InstallConsent> | null>;
  /** `parts`: every part of the set the source belongs to, sent one after the other. */
  onUpload: (parts?: string[]) => void;
  onAddToQueue: (parts?: string[]) => void;
  /** The console being uploaded to, for the package viewer's checks. */
  consoleHost: string | null;
}) {
  const {
    source,
    detecting,
    detectError,
    zipInspectEntries,
    mountAfterUpload,
    mountReadOnly,
    registerAfterUpload,
    archiveExtractMode,
    onSetArchiveExtractMode,
    archiveChosen,
    rarPassword,
    onChooseArchive,
    destinationVolume,
    destinationMissing,
    destinationSubpath,
    availableVolumes,
    excludeMode,
    excludes,
    transferKind,
    preflightBusy,
    preflightError,
    onClear,
    onUseWrappedHint,
    onSetMountAfterUpload,
    onSetMountReadOnly,
    onSetRegisterAfterUpload,
    onSetDestination,
    onSetPkgChoice,
    krakenRuns: krakenRunning,
    onSetExcludeMode,
    onToggleExclude,
    onAddExclude,
    onRemoveExclude,
    onUpload,
    onAddToQueue,
    consoleHost,
    pkgNote,
    onAskPackage,
    reach,
    onInstallByUpload,
  } = props;
  const [asking, setAsking] = useState(false);
  // A package's main action (#81, #580's report): Stream & install from this computer, nothing
  // copied to the PS5 first; queued on the console's queue, and the pick is done. Add to queue
  // queues the same stream install without starting the queue (`start` false).
  const streamPkg =
    source?.kind === "pkg" && consoleHost
      ? async (start: boolean) => {
          // Another tab runs the queue: nothing would be queued, so the pick stays.
          if (!useUploadQueueStore.getState().isLeader) {
            pushNotification(
              "warning",
              tr("queue_other_tab", undefined, "The queue is running in another tab of this browser. Use that tab to change it."),
            );
            return;
          }
          setAsking(true);
          const consents = await onAskPackage().finally(() => setAsking(false));
          // No, or something else was picked meanwhile.
          if (!consents || useUploadStore.getState().source?.path !== source.path) return;
          void Promise.all(
            streamPackages(
              pkgLibraryStore(consoleHost).getState().installStream,
              consoleHost,
              [
                {
                  path: source.path,
                  category: source.pkgInfo?.category ?? undefined,
                  contentId: source.pkgInfo?.contentId || undefined,
                  size: source.pkgInfo?.totalBytes ?? null,
                  consent: consents.get(source.path),
                },
              ],
              start,
            ),
          );
          onClear();
        }
      : undefined;
  const isPkg = source.kind === "pkg";
  const way = installWay(reach.reach, isSplitPkg(source));
  /** Install (or Add to queue, without `start`): the way that works, decided at the press. */
  const install = async (start: boolean) => {
    if (!streamPkg || !consoleHost) return onUpload();
    setAsking(true);
    const now = await reachForPress(consoleHost).finally(() => setAsking(false));
    if (installWay(now, isSplitPkg(source)) === "upload") onInstallByUpload(start);
    else await streamPkg(start);
  };
  const addToQueue = () => (streamPkg ? void install(false) : onAddToQueue(allParts));
  // The .pkg source is open in the package viewer.
  const [viewingPkg, setViewingPkg] = useState(false);
  const tr = useTr();
  const navigate = useNavigate();
  const convertState = convertFirstState([
    { path: source.path, isDir: source.kind !== "image", kind: source.kind },
  ]);

  // Multi-part archive detection. `Game.part01.zip` … `Game.part06.zip` are
  // SEPARATE self-contained archives (unlike a rar volume set, which UnRAR
  // pulls in from the first volume), so uploading one sends only its slice
  // of the game. Nothing downstream can fix that for the user — but saying
  // so up front is the difference between "why is my game broken" and a
  // known five-more-uploads-to-go.
  const [partSet, setPartSet] = useState<{
    index: number;
    total: number;
    paths: string[];
  } | null>(null);
  const [issue, setIssue] = useState<Exclude<
    ArchiveSetIssue,
    { kind: "manual-parts" }
  > | null>(null);
  /** A single file's own size, from the folder it is in. */
  const [fileBytes, setFileBytes] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    setPartSet(null);
    setIssue(null);
    setFileBytes(null);
    // Not just archives: a natively-split volume (`Game.7z.001`, `Game.z01`,
    // `Game.r00`) doesn't end in a known archive extension, so it arrives
    // here as kind "file". That is exactly the case that needs warning
    // about — left alone it uploads as a raw blob.
    // (An image is listed for its size only.)
    if (source.kind !== "archive" && source.kind !== "file" && source.kind !== "image") return;
    const path = source.path;
    const sep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    if (sep <= 0) return;
    const dir = path.slice(0, sep);
    const name = path.slice(sep + 1);
    void (async () => {
      try {
        const entries = await localFs.listDir(dir);
        if (cancelled) return;
        setFileBytes(entries.find((e) => !e.is_dir && e.name === name)?.size || null);
        if (source.kind === "image") return;
        const names = entries.filter((e) => !e.is_dir).map((e) => e.name);
        const issue = diagnoseArchiveSet(name, names);
        if (!issue) return;
        if (issue.kind !== "manual-parts") {
          // Everything except a plain zip/7z part set is a problem to
          // explain, not a queue to build: the neighbouring parts are a
          // different format, or this is a split volume we cannot open.
          // Saying "upload the rest too" would send the user down hours of
          // uploads that cannot work.
          log.debug("upload", `archive set issue: ${issue.kind}`, issue);
          setIssue(issue);
          return;
        }
        const self = parseArchivePart(name);
        if (!self) return;
        const paths = siblingPartPaths(path, names);
        // Debug, not trace: bug reports are captured at debug, and "did the
        // multi-part warning fire?" is the first question we ask when a user
        // says only part of their game arrived.
        log.debug(
          "upload",
          `multi-part set detected: part ${self.index} of ${paths.length}`,
          { name, total: paths.length },
        );
        setPartSet({
          index: self.index,
          total: siblingParts(name, names).length,
          paths,
        });
      } catch {
        // Listing the folder is best-effort: a permission error or an
        // Android content:// path just means no hint, never a failed upload.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source]);

  /** Every part of the set this is one of: together they are the game, so they go together. */
  const allParts = partSet && partSet.paths.length > 1 ? partSet.paths : undefined;

  const { icon: KindIcon, label: kindLabel } = detectedLabel(source, tr);
  // A .rar source has its own dedicated card (RarSourceCard) that owns ALL of
  // its messaging — password prompt, wrong-password, missing-volume. So the
  // generic detectError box below is suppressed for rar; otherwise the raw
  // `rar_password_required` token would show in red next to the friendly card.
  const isRarSource =
    source.kind === "archive" && archiveFormat(source.path) === "rar";
  // A .pkg picked to install ("pkg") or to copy as a file ("file"); null for anything else.
  const pkgChoice = pkgChoiceOf(source);
  // A rar whose inspect hasn't succeeded yet (needs/wrong password, missing
  // volume, or still scanning) — the downstream extract-mode config is
  // premature until we can actually read the archive, so lead with the rar
  // card and hold the rest until it's readable.
  const rarBlocked = isRarSource && !source.zipInfo;
  // An archive sent as it is (#645) is a plain file from here on: no excludes, lands under its
  // own name. One with nothing chosen yet holds the upload buttons until the user picks.
  const isArchive = source.kind === "archive";
  const asIs = isArchive && archiveExtractMode === "as-is";
  const unpacks = isArchive && !asIs;
  const archiveUndecided = isArchive && !archiveExtractMode;
  // What this takes on the PS5. Not for one part of a set: the others are not counted in it.
  const sendBytes =
    archiveUndecided || allParts
      ? null
      : unpacks
        ? (archiveChosen?.bytes ?? source.zipInfo?.total_uncompressed ?? null)
        : (source.meta?.total_size ?? fileBytes);
  const showExcludes =
    source.kind === "folder" || source.kind === "game-folder" || unpacks;
  // Only offer ps5upload's own mount-after-upload for images the payload can
  // attach itself (exFAT/UFS/PFS). A .ffpfsc (compressed/nested PFS container)
  // is mountable only by ShadowMount+, so we hide the toggle and let SMP pick
  // it up from a scan folder.
  const showMountToggle =
    source.kind === "image" && payloadCanMountImage(source.path);
  const inFlight = transferKind === "starting" || transferKind === "running";
  // (2.11.0) Mutual-exclusion with QueuePanel. The PS5 payload's
  // transfer port is single-client — concurrent transfer connections
  // serialize at the socket, but the UI would say both are
  // "running" while one silently waits. Worse: a user clicking
  // "Upload" with a queue already running can stack work the user
  // doesn't realise will take twice as long. Disable both Upload
  // buttons while the queue runs; QueuePanel does the symmetric
  // disable of its Start button while a one-shot is in flight.
  //
  // (2.31.0) Scoped per console: the single-client constraint is per
  // PS5, and the queue drains each console independently. Console B's
  // queue running must not grey out console A's one-shot Upload — they
  // are different consoles with different transfer ports.
  const stepHost = useConnectionStore((s) => s.host);
  const queueRunning = useUploadQueueStore(
    (s) => !!s.runningHosts[hostOf(stepHost)],
  );
  const queueAutoStart = useUploadSettingsStore((s) => s.queueAutoStart);
  // With two consoles in the roster, surface WHICH one this upload targets via
  // a chip next to the actions (not in the button label — a long profile name
  // would bloat the button). The form is shared across tabs, so this is where
  // the user confirms the destination console.
  const rosterProfiles = useRosterStore((s) => s.profiles);
  const multiConsole = rosterProfiles.length > 1;
  // Upload adds to the queue and starts it, so a running queue does not block it: the item
  // goes after what is running. Only a one-shot transfer from before 8.10 still in flight
  // (`inFlight`) holds it, since the two share the console's transfer port.
  // A split package installs with Stream & install only (#1295).
  const splitPkg = isSplitPkg(source);
  const splitPkgHint = tr(
    "upload_split_pkg_stream_only",
    undefined,
    "This package is in several parts. Stream & install sends them to the PS5 as one package; copying it to the PS5 first isn't possible.",
  );
  const uploadDisabled =
    detecting ||
    asking ||
    inFlight ||
    preflightBusy ||
    (!!detectError && !asIs) ||
    archiveUndecided ||
    splitPkg;
  const addToQueueDisabled =
    detecting || asking || preflightBusy || (!!detectError && !asIs) || archiveUndecided;
  const uploadLabel = preflightBusy
    ? tr("upload_checking", "Checking…")
    : inFlight
      ? transferKind === "starting"
        ? tr("upload_starting", "Starting…")
        : tr("upload_uploading", "Uploading…")
      : isPkg
        ? tr("pkglib.install", undefined, "Install")
        : allParts
          ? tr("upload_all_parts", { count: allParts.length }, "Upload all {count} parts")
          : tr("upload_now", "Upload");
  const uploadMain = () => (isPkg ? void install(true) : onUpload(allParts));
  const mainDisabled = isPkg
    ? detecting || inFlight || asking || preflightBusy || !!detectError
    : uploadDisabled;
  // The way Install does not take, for whoever wants it anyway. With "Install automatically once the
  // upload finishes" off, copying it first only copies it, so that is what it is called.
  const autoInstall = useInstallSettingsStore((s) => s.autoInstallAfterUpload);
  const otherWay = streamPkg && {
    label:
      way === "stream"
        ? autoInstall
          ? tr("install.uploadInstall", "Upload & install")
          : tr("upload_now", "Upload")
        : tr("pkglib.streamInstall", undefined, "Stream & install"),
    onSelect: way === "stream" ? () => onUpload() : () => void streamPkg(true),
    disabled: way === "stream" ? uploadDisabled : mainDisabled,
    description: splitPkg
      ? splitPkgHint
      : way === "stream"
        ? autoInstall
          ? tr("upload_phone_upload_first", undefined, "Copies it to the PS5 first, then installs it.")
          : undefined
        : tr("upload_other_way_stream", undefined, "The PS5 fetches it from this computer, without a copy first."),
    testId: "upload-other-way",
  };
  const onlyThisPart = tr("upload_only_this_part", undefined, "Only this part");
  // One row of actions on a phone (below): the main one, the rest behind ⋯.
  const phone = usePhoneLayout();
  // Why Upload / Add to queue are greyed out while an archive waits for its choice.
  const undecidedHint = tr(
    "upload_archive_choose_first",
    undefined,
    "Choose what to do with the archive first",
  );

  return (
    <>
      <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-field)] bg-[var(--color-surface-3)]">
            <KindIcon size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-[var(--color-surface-3)] px-2 py-0.5 text-xs font-medium">
                {tr("upload_detected_label", "Detected:")} {kindLabel}
              </span>
              {detecting && (
                <span className="inline-flex items-center gap-1 text-xs text-[var(--color-muted)]">
                  <Spinner size={12} />
                  {tr("upload_inspecting", "Inspecting…")}
                </span>
              )}
            </div>
            <div className="mt-1 truncate font-mono text-xs text-[var(--color-muted)]">
              {source.path}
            </div>
            {issue && (
              <div className="mt-2 rounded-[var(--radius-field)] border border-[var(--color-danger,var(--color-border))] bg-[var(--color-surface-3)] p-2.5 text-xs">
                {issue.kind === "mixed-extensions" && (
                  <>
                    <div className="font-medium">
                      {tr(
                        "upload_partset_mismatch_title",
                        {
                          selected: issue.selectedExt.toUpperCase(),
                          other: issue.otherExt.toUpperCase(),
                          count: String(issue.otherCount),
                        },
                        `The other ${issue.otherCount} parts are .${issue.otherExt} files, but you picked a .${issue.selectedExt}`,
                      )}
                    </div>
                    <div className="mt-1 text-[var(--color-muted)]">
                      {tr(
                        "upload_partset_mismatch_body",
                        { other: issue.otherExt.toUpperCase() },
                        `They belong to a different download, so this archive can't open them — uploading it sends only its own files. The parts don't mix.`,
                      )}
                    </div>
                    {issue.missingFirst && (
                      <div className="mt-1 text-[var(--color-muted)]">
                        {tr(
                          "upload_partset_mismatch_fix",
                          { name: issue.missingFirst },
                          `To use the other parts you need their first volume, "${issue.missingFirst}", which isn't in this folder. Re-download it from the same source, then pick it instead.`,
                        )}
                      </div>
                    )}
                  </>
                )}
                {issue.kind === "pick-entry-volume" && (
                  <>
                    <div className="font-medium">
                      {tr(
                        "upload_split_pick_entry_title",
                        { name: issue.entryName },
                        `Pick "${issue.entryName}" instead`,
                      )}
                    </div>
                    <div className="mt-1 text-[var(--color-muted)]">
                      {tr(
                        "upload_split_pick_entry_body",
                        { name: issue.entryName },
                        `This is one volume of a split set, not the whole archive. Choose the file above and the remaining volumes are read automatically — you don't need to upload them separately.`,
                      )}
                    </div>
                  </>
                )}
                {issue.kind === "split-unsupported" && (
                  <>
                    <div className="font-medium">
                      {tr(
                        "upload_split_unsupported_title",
                        { count: String(issue.volumeCount) },
                        `This is a split archive (${issue.volumeCount} volumes) that ps5upload can't open`,
                      )}
                    </div>
                    <div className="mt-1 text-[var(--color-muted)]">
                      {tr(
                        "upload_split_unsupported_body",
                        undefined,
                        "Uploading it sends the raw volume to your PS5, which can't use it. Join the volumes back into one archive first — open the first volume with 7-Zip or WinRAR and extract, then upload the extracted folder or a single archive of it.",
                      )}
                    </div>
                    {issue.entryName && (
                      <div className="mt-1 font-mono text-[var(--color-muted)]">
                        {tr(
                          "upload_split_unsupported_target",
                          { name: issue.entryName },
                          `Joins into: ${issue.entryName}`,
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
            {partSet && (
              <div className="mt-2 rounded-[var(--radius-field)] border border-[var(--color-warn-border,var(--color-border))] bg-[var(--color-surface-3)] p-2.5 text-xs">
                <div className="font-medium">
                  {tr(
                    "upload_multipart_title",
                    {
                      index: String(partSet.index),
                      total: String(partSet.total),
                    },
                    `This is part ${partSet.index} of ${partSet.total}`,
                  )}
                </div>
                <div className="mt-1 text-[var(--color-muted)]">
                  {tr(
                    "upload_multipart_body2",
                    undefined,
                    "Each part holds different files, so the game needs all of them.",
                  )}
                </div>
              </div>
            )}
            <ElfSourceHint path={source.path} />
            {detecting && (
              // Prominent scanning banner. The small inline spinner up
              // top is easy to miss for users staring at the disabled
              // Upload / Add-to-Queue buttons further down the page —
              // a 200k-file game folder walks for ~30 sec on an
              // external HDD with no visible feedback explaining why
              // those buttons aren't clickable. The banner lives
              // inside the source card so it's the second thing the
              // user reads after the path, and a hint line tells them
              // it's normal and what to expect.
              //
              // For .zip dumps the engine streams a live entry-count
              // via the inspect SSE channel; we surface it inline so
              // the user can see the central-directory walk is
              // actually moving (especially valuable when the
              // archive is on a spun-down USB HDD).
              <div className="mt-2 flex items-start gap-2 rounded-[var(--radius-field)] border border-[color-mix(in_srgb,var(--color-accent)_40%,transparent)] bg-[var(--color-accent)]/5 p-2 text-xs">
                <Spinner size={14} tone="accent" className="mt-0.5 shrink-0" />
                <div>
                  <div className="font-medium text-[var(--color-text)]">
                    {source.kind === "archive"
                      ? zipInspectEntries !== null
                        ? tr(
                            "upload_scanning_archive_title_with_count",
                            "Scanning archive… {count} entries",
                          ).replace(
                            "{count}",
                            formatNumber(zipInspectEntries),
                          )
                        : tr(
                            "upload_scanning_archive_title",
                            "Scanning archive…",
                          )
                      : tr("upload_scanning_title", "Scanning game folder…")}
                  </div>
                  <div className="text-[var(--color-muted)]">
                    {source.kind === "archive"
                      ? tr(
                          "upload_scanning_archive_hint_v2",
                          "Reading the archive index and parsing embedded game metadata. Upload buttons will enable when this finishes.",
                        )
                      : tr(
                          "upload_scanning_hint",
                          "Counting files and building the upload plan. Large folders (100k+ files) take 30 seconds or so. Upload buttons will enable when this finishes.",
                        )}
                  </div>
                </div>
              </div>
            )}
            {detectError && !isRarSource && (
              <div className="mt-2">
                <ErrorCard
                  title={tr("upload_detect_error_title", "Error")}
                  detail={humanizePs5Error(detectError)}
                />
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onClear}
            title={tr("upload_choose_diff_source", "Choose a different source")}
            className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]"
          >
            <X size={16} />
          </button>
        </div>

        {/* Local UFS2 inspector — only meaningful for .ffpkg images.
            Lets the user see "what's in this image" before uploading
            multiple GB. Read-only, no PS5 needed. */}
        {source.kind === "image" &&
          source.path.toLowerCase().endsWith(".ffpkg") && (
            // key on path so swapping one .ffpkg for another resets the panel's
            // internal inspection state (meta/extractResult) — otherwise it
            // shows image A's tree for image B and Extract targets the wrong
            // entry. Mirrors the RarSourceCard reset.
            <FfpkgInspectorPanel key={source.path} path={source.path} />
          )}

        {source.wrappedHint && (
          <WrappedHintChip
            hint={source.wrappedHint}
            onUse={() => onUseWrappedHint(source.wrappedHint!.path)}
          />
        )}
      </section>

      {/* What was found in the source: worth a look, not a decision, so it folds to one line
          that still says the essentials. */}
      {(source.kind === "folder" || source.kind === "game-folder") &&
        source.meta && (
          <FoldSection
            id="send-source-about"
            title={tr("send_about_source", undefined, "About this source")}
            summary={[
              source.kind === "game-folder" ? source.meta.title : null,
              formatBytes(source.meta.total_size),
              tr(
                "send_about_files",
                { n: source.meta.file_count },
                "{n} files",
              ),
            ]
              .filter(Boolean)
              .join(" · ")}
          >
            {source.kind === "game-folder" && (
              <GameMetaCard meta={source.meta} />
            )}
            {source.kind === "folder" && (
              <FolderStatsCard
                totalBytes={source.meta.total_size}
                fileCount={source.meta.file_count}
              />
            )}
            <PreflightEtaBanner
              fileCount={source.meta.file_count}
              totalBytes={source.meta.total_size}
            />
          </FoldSection>
        )}

      {/* Lead with the RAR card (multi-part guidance + password) so a blocked
          archive prompts first, before the extract/destination config. */}
      {isRarSource && <RarSourceCard key={source.path} />}

      {source.kind === "archive" && source.zipInfo && (
        <ZipArchiveCard info={source.zipInfo} unpacks={unpacks} />
      )}

      {/* A rar that can't be read yet can still be sent as it is. */}
      {source.kind === "archive" &&
        (!rarBlocked || (!detecting && !!detectError)) && (
        <ArchiveExtractModeCard
          mode={archiveExtractMode}
          detecting={detecting}
          canUnpack={!detectError}
          // A rar volume (`Game.part1.rar`) is only part of the archive: sent as it is, the
          // other volumes would stay behind.
          canSendAsIs={
            !(
              archiveKindOf(source.path) === "rar" &&
              !!parseArchivePart(source.path.split(/[\\/]/).pop() ?? "")
            )
          }
          onChange={onSetArchiveExtractMode}
          destinationVolume={destinationVolume}
          destinationSubpath={destinationSubpath}
          sourcePath={source.path}
        />
      )}

      {/* An archive that is unpacked: choose which of its entries go (#969). */}
      {unpacks &&
        !archiveUndecided &&
        !detecting &&
        !detectError &&
        !isRemotePath(source.path) &&
        canChooseEntries(source.path) && (
          <ArchiveChooseCard
            key={source.path}
            archivePath={source.path}
            password={rarPassword}
            chosen={archiveChosen?.paths ?? null}
            chosenBytes={archiveChosen?.bytes ?? null}
            onChoose={onChooseArchive}
          />
        )}

      <FolderDiffSlot
        source={source}
        destinationVolume={destinationVolume}
        destinationSubpath={destinationSubpath}
        // The same files the upload sends: with "upload everything" on, none are left out.
        excludes={excludeMode === "rules" ? excludes : []}
      />

      {showMountToggle && (
        <MountAfterUploadCard
          checked={mountAfterUpload}
          onChange={onSetMountAfterUpload}
          readOnly={mountReadOnly}
          onChangeReadOnly={onSetMountReadOnly}
        />
      )}

      {source.kind === "game-folder" && (
        <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
          <Toggle
            checked={registerAfterUpload}
            onChange={(c) => onSetRegisterAfterUpload(c)}
            label={
              <div>
                <div className="font-medium">
                  {tr(
                    "upload_register_after_title",
                    "Add to PS5 home screen when done",
                  )}
                </div>
                <div className="mt-0.5 text-xs text-[var(--color-muted)]">
                  {tr(
                    "upload_register_after_desc",
                    "Registers the game with the PS5 right after the upload finishes, so it's ready to launch. If this step fails the upload itself is unaffected and you can still register it from the game's page in Games.",
                  )}
                </div>
              </div>
            }
          />
        </section>
      )}

      {source.kind === "game-folder" && !isRemotePath(source.path) && (
        <SendAsImageCard
          sourcePath={source.path}
          destinationVolume={destinationVolume}
          destinationSubpath={destinationSubpath}
        />
      )}

      {/* A .pkg: install it, or copy it to the destination as a plain file (Kraken Mount
          mounts packages from the folders it scans). The choice is remembered. */}
      {pkgChoice && (
        <section
          className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 grid gap-2 p-4"
          data-testid="pkg-choice-card"
        >
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
            <Package size={16} className="text-[var(--color-muted)]" />
            <span className="me-auto">
              {tr("upload_pkg_choice_title", undefined, "Package")}
            </span>
            <PkgChoiceField
              choice={pkgChoice}
              onChoose={onSetPkgChoice}
              disabled={detecting}
            />
          </div>
          {pkgChoice === "copy" && <PkgCopyHint krakenRuns={krakenRunning} />}
        </section>
      )}

      {/* A .pkg has a fixed destination (the package library) and installs
          itself after upload — show the finisher summary instead of the
          volume/bandwidth/excludes config that doesn't apply. */}
      {source.kind === "pkg" ? (
        <>
          {/* The name the package gives its game, changed in the package before it is sent
              (#937). A package on a saved server or on the PS5 is not a file the engine can
              change. */}
          {!isRemotePath(source.path) && !source.path.startsWith("ps5://") && (
            <PackageNameCard
              path={source.path}
              disabled={inFlight || detecting}
              onRenamed={(p) => void useUploadStore.getState().pickFile(p)}
            />
          )}
          <PkgFinisherCard
            pkgInfo={source.pkgInfo ?? null}
            onView={
              isRemotePath(source.path) ? undefined : () => setViewingPkg(true)
            }
            way={way}
            reach={reach}
            note={pkgNote}
          />
          <PackagePanel
            path={viewingPkg ? source.path : null}
            host={consoleHost}
            onClose={() => setViewingPkg(false)}
            actions={[
              {
                label: tr("upload_add_to_queue", undefined, "Add to queue"),
                primary: true,
                onClick: () => {
                  setViewingPkg(false);
                  addToQueue();
                },
              },
            ]}
          />
        </>
      ) : (
        <>
          <DestinationCard
            volume={destinationVolume}
            subpath={destinationSubpath}
            onChange={onSetDestination}
            missing={destinationMissing}
            size={sendBytes}
            availableVolumes={availableVolumes}
            gameFolder={
              source.kind === "game-folder" && !isRemotePath(source.path)
            }
            resolvedDest={
              resolveUploadDest(
                destinationVolume,
                destinationSubpath,
                source.path,
                unpacks,
                archiveExtractMode === "subfolder",
              ).dest
            }
          />

          <FoldSection
            id="send-more-options"
            title={tr("send_more_options", undefined, "More options")}
            summary={
              // Skipping files is a choice the user must still see when folded.
              showExcludes &&
              excludeMode === "rules" &&
              excludes.some((rule) => rule.enabled)
                ? tr(
                    "send_more_options_skipping",
                    { n: excludes.filter((rule) => rule.enabled).length },
                    "Skipping {n} kinds of file",
                  )
                : showExcludes
                  ? tr(
                      "send_more_options_summary",
                      undefined,
                      "Speed limit, files to skip",
                    )
                  : tr("send_more_options_speed", undefined, "Speed limit")
            }
          >
            <BandwidthCard />
            {showExcludes && (
              <ExcludesCard
                mode={excludeMode}
                excludes={excludes}
                onSetMode={onSetExcludeMode}
                onToggle={onToggleExclude}
                onAdd={onAddExclude}
                onRemove={onRemoveExclude}
              />
            )}
          </FoldSection>
        </>
      )}

      <TransferStatus onRetry={uploadMain} />

      {/* The actions stay in view at the bottom of the window however long the options above
          are (a game folder with every fold open is taller than a laptop screen). On a phone
          they are one row, above the tab bar: the main action, the rest behind ⋯ (three
          stacked buttons covered a third of the screen, and the bar sat behind the tab bar). */}
      {phone ? (
        <div className={STICKY_ACTIONS + " flex-nowrap"} data-testid="upload-actions" data-compact="">
          {multiConsole && (
            <span className="min-w-0 shrink">
              <ConsoleChip addr={stepHost} />
            </span>
          )}
          <OverflowMenu
            ariaLabel={tr("more_actions", undefined, "More actions")}
            align="left"
            triggerVariant="secondary"
            triggerClassName="h-10 w-10 shrink-0 justify-center rounded-full px-0"
            items={[
              ...(otherWay ? [otherWay] : []),
              ...(allParts
                ? [
                    {
                      label: onlyThisPart,
                      onSelect: () => onUpload(),
                      disabled: uploadDisabled,
                      testId: "upload-only-this-part",
                    },
                  ]
                : []),
              {
                label: tr("upload_add_to_queue", "Add to queue"),
                onSelect: addToQueue,
                disabled: addToQueueDisabled,
                testId: "upload-add-to-queue",
              },
              ...(convertState
                ? [
                    {
                      label: tr("upload_convert_first", undefined, "Convert first"),
                      onSelect: () => navigate("/workshop", { state: convertState }),
                      testId: "convert-first",
                    },
                  ]
                : []),
              {
                label: tr("upload_change_source", undefined, "Change source"),
                onSelect: onClear,
                separator: true,
                testId: "upload-change-source",
              },
            ]}
          />
          <button
            type="button"
            onClick={uploadMain}
            disabled={mainDisabled}
            className={ACTION_PRIMARY + " min-w-0 flex-1 truncate"}
            data-testid={isPkg ? "upload-install" : "upload-now"}
          >
            {uploadLabel}
          </button>
        </div>
      ) : (
        <div
          className={STICKY_ACTIONS + " justify-end"}
          data-testid="upload-actions"
        >
          {/* Which PS5 this upload targets — a chip instead of baking a
              (possibly long) console name into the button label. Auto-hides for
              single-console users. Pushed to the left; actions stay right. */}
          {multiConsole && (
            <span className="me-auto inline-flex items-center gap-1.5 text-xs text-[var(--color-muted)]">
              {tr("upload_target_label", "Uploading to")}
              <ConsoleChip addr={stepHost} />
            </span>
          )}
          {/* Nothing has started yet, so this is not a Cancel: it clears the source. */}
          <button type="button" onClick={onClear} className={ACTION_PLAIN}>
            {tr("upload_change_source", undefined, "Change source")}
          </button>
          {/* A game, folder or image can be made into a package, image or folder first. */}
          {convertState && (
            <button
              type="button"
              onClick={() => navigate("/workshop", { state: convertState })}
              className={ACTION_PLAIN}
              data-testid="convert-first"
            >
              {tr("upload_convert_first", undefined, "Convert first")}
            </button>
          )}
          {otherWay && (
            <OverflowMenu
              ariaLabel={tr("more_actions", undefined, "More actions")}
              triggerVariant="secondary"
              triggerClassName="h-10 w-10 shrink-0 justify-center rounded-full px-0"
              items={[otherWay]}
            />
          )}
          {/* Add-to-queue: capture the current source + options into the
              persisted upload queue without starting the transfer. The
              Resume variant only makes sense for folders (single files
              don't reconcile), so it's hidden for image/file sources. */}
          <button
            type="button"
            onClick={addToQueue}
            disabled={addToQueueDisabled}
            className={ACTION_PLAIN}
            data-testid="upload-add-to-queue"
            title={
              detecting
                ? tr(
                    "upload_disabled_scanning",
                    undefined,
                    "Scanning game folder — wait for the scan to finish, then this button enables.",
                  )
                : archiveUndecided
                  ? undecidedHint
                  : streamPkg
                    ? tr(
                        "upload_add_install_to_queue_tooltip",
                        undefined,
                        "Adds the install to the queue without starting it",
                      )
                    : tr(
                        "upload_add_to_queue_tooltip",
                        "Add this upload to the queue without starting it",
                      )
            }
          >
            {tr("upload_add_to_queue", "Add to queue")}
          </button>
          {allParts && (
            <button
              type="button"
              onClick={() => onUpload()}
              disabled={uploadDisabled}
              className={ACTION_PLAIN}
              data-testid="upload-only-this-part"
            >
              {onlyThisPart}
            </button>
          )}
          <button
            type="button"
            onClick={uploadMain}
            disabled={mainDisabled}
            data-testid={isPkg ? "upload-install" : undefined}
            title={
              detecting
                ? tr(
                    "upload_disabled_scanning",
                    undefined,
                    "Scanning game folder — wait for the scan to finish, then this button enables.",
                  )
                : archiveUndecided
                  ? undecidedHint
                  : queueRunning
                    ? tr(
                        "upload_after_running",
                        undefined,
                        "Starts after what the queue is sending now",
                      )
                    : queueAutoStart
                      ? tr(
                          "upload_starts_queue",
                          undefined,
                          "Starts the queue: anything already waiting goes first, in order",
                        )
                      : tr(
                          "upload_waits_for_start",
                          undefined,
                          "Adds to the queue. It runs when you press Start queue (Start the queue when you add something is off)",
                        )
            }
            className={ACTION_PRIMARY}
          >
            {uploadLabel}
          </button>
        </div>
      )}
      {preflightError && (
        <div className="mt-2">
          <ErrorCard
            title={tr("upload_preflight_error_title", "Preflight check failed")}
            detail={tr(
              "upload_preflight_failed",
              { msg: preflightError },
              `Couldn't check the destination: ${preflightError}. Make sure the PS5 is reachable, then try again.`,
            )}
            action={
              <Button variant="primary" size="sm" onClick={uploadMain}>
                {tr("upload_failed_retry", "Retry")}
              </Button>
            }
          />
        </div>
      )}
      {!archiveUndecided && (
      <MirrorToRosterButton
        sourceKind={asIs ? "file" : source.kind}
        srcPath={source.path}
        archiveIntoSubfolder={archiveExtractMode === "subfolder"}
        destinationVolume={destinationVolume}
        destinationSubpath={destinationSubpath}
        excludes={withArchiveChoice(
          excludeMode === "rules" ? excludes.filter((e) => e.enabled).map((e) => e.pattern) : [],
          unpacks ? archiveChosen?.paths : null,
        )}
      />
      )}
    </>
  );
}

/** Fan-out the current upload to every other PS5 in the roster.
 *  Bypasses the regular transfer store — each mirrored upload runs
 *  via direct invoke so it doesn't compete for the store's
 *  single-job slot. Each appears in the Activity tab as its own
 *  entry. Best-effort: failures are logged as notifications, the
 *  rest of the fan-out continues. */
function MirrorToRosterButton({
  sourceKind,
  srcPath,
  archiveIntoSubfolder,
  destinationVolume,
  destinationSubpath,
  excludes,
}: {
  sourceKind: PickedSource["kind"];
  srcPath: string;
  archiveIntoSubfolder: boolean;
  destinationVolume: string;
  destinationSubpath: string;
  excludes: string[];
}) {
  const tr = useTr();
  const profiles = useRosterStore((s) => s.profiles);
  const activeId = useRosterStore((s) => s.active_id);
  const others = profiles.filter((p) => p.id !== activeId);
  const [busy, setBusy] = useState(false);
  if (others.length === 0) return null;
  if (
    sourceKind !== "folder" &&
    sourceKind !== "game-folder" &&
    sourceKind !== "file" &&
    sourceKind !== "archive"
  ) {
    return null;
  }

  async function fanOut() {
    setBusy(true);
    try {
      const {
        startTransferDir,
        startTransferFile,
        startTransferZip,
        startTransfer7z,
        startTransferRar,
        startTransferTar,
        waitForJob,
      } = await import("../../api/ps5");
      const kind = archiveFormat(srcPath);
      // Same path rule as the one-shot upload, so a mirror lands exactly
      // where the primary PS5 got it — including the archive subfolder /
      // flat-extract choice.
      const tasks = others.map(async (p) => {
        const addr = consoleAddr(p.host);
        // Drives differ between consoles: one this PS5 does not have falls back as here.
        const { volume } = await uploadDriveNow(p.host, destinationVolume);
        const { dest } = resolveUploadDest(
          volume,
          destinationSubpath,
          srcPath,
          sourceKind === "archive",
          archiveIntoSubfolder,
        );
        try {
          // startTransferFile/Dir only ENQUEUE the job; pre-fix we
          // fired a success notification here and walked away. A
          // 30 GB mirror to four PS5s would toast "Mirrored to X"
          // within a second per peer, even if half of them later
          // failed mid-stream (offline, full, path-denied). Await
          // waitForJob so the notification reflects actual outcome.
          const jobId =
            sourceKind === "file"
              ? await startTransferFile(srcPath, dest, addr)
              : sourceKind === "archive"
                ? kind === "7z"
                  ? await startTransfer7z(srcPath, dest, addr, null, excludes)
                  : kind === "rar"
                    ? await startTransferRar(srcPath, dest, addr, null, null, excludes)
                    : kind === "tar"
                      ? await startTransferTar(srcPath, dest, addr, null, excludes)
                      : await startTransferZip(srcPath, dest, addr, null, excludes)
                : await startTransferDir(srcPath, dest, addr, null, excludes);
          await waitForJob(jobId);
          pushNotification("info", tr("upload_notif_mirrored", { name: p.name }, "Mirrored to {name}"), {
            body: `${srcPath} → ${dest}`,
          });
        } catch (e) {
          pushNotification("error", tr("upload_notif_mirror_failed", { name: p.name }, "Mirror failed: {name}"), {
            body: humanizeCaught(e),
          });
        }
      });
      await Promise.allSettled(tasks);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mt-3 border-dashed p-2 text-xs">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[var(--color-muted)]">
          {tr(
            "upload_mirror_label",
            { count: others.length },
            `Also send to other PS5s in roster (${others.length})`,
          )}
        </span>
        <button
          type="button"
          onClick={fanOut}
          disabled={busy}
          className="rounded-full border shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-3 py-1 text-xs hover:bg-[var(--color-surface-2)] disabled:opacity-50"
        >
          {busy
            ? tr("upload_mirror_busy", undefined, "Mirroring…")
            : tr("upload_mirror_send", undefined, "Mirror now")}
        </button>
      </div>
    </div>
  );
}

/** The action row under the form: the next step filled, the rest plain. */
const ACTION_PLAIN =
  "rounded-full border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-5 py-2 text-sm font-medium text-[var(--color-text)] shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] disabled:opacity-50";
const ACTION_PRIMARY =
  "rounded-full bg-[image:var(--accent-fill)] px-6 py-2 text-sm font-semibold text-[var(--color-accent-contrast)] shadow-[var(--accent-glow)] hover:brightness-105 disabled:opacity-50";

/** The upload confirm's choices: one shape for all, the primary one filled with the accent. */
const DIALOG_OPTION =
  "flex items-start gap-3 rounded-[var(--radius-card)] border p-3.5 text-start text-sm transition";
const DIALOG_PRIMARY =
  "border-transparent bg-[image:var(--accent-fill)] text-[var(--color-accent-contrast)] shadow-[var(--accent-glow)] hover:brightness-105";
const DIALOG_PLAIN =
  "border-[var(--glass-edge)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-raised)]";

function ExistingDestinationDialog({
  entryCount,
  more,
  dest,
  isFolder,
  onOverride,
  onResume,
  onElsewhere,
  onCancel,
}: {
  entryCount: number;
  more: boolean;
  dest: string;
  isFolder: boolean;
  onOverride: () => void;
  onResume: () => void;
  /** Pick another folder on the PS5 (offered when something is already there). */
  onElsewhere?: () => void;
  onCancel: () => void;
}) {
  const tr = useTr();
  // Folders: Resume / Merge / Another folder / Cancel. A single file has nothing to resume.
  // An empty destination is not asked about at all (handleUpload).
  const canResume = isFolder;

  // The path goes in the subtitle (it wraps there); a long name in the title
  // was cut off on phones.
  const title = tr("send_on_ps5", undefined, "Already on the PS5");

  const subtitle = (
    <>
      <span className="font-mono text-xs break-all">{dest}</span>
      <br />
      {isFolder
        ? tr(
            "upload_dialog_folder_item_count",
            { count: `${formatNumber(entryCount)}${more ? "+" : ""}` },
            "Items already in this folder: {count}",
          )
        : tr("upload_dialog_file_on_ps5", undefined, "This file is already on your PS5.")}
    </>
  );

  return (
    <Modal
      open
      onClose={onCancel}
      title={title}
      role="alertdialog"
      closeOnScrim={false}
      bodyClassName="p-5"
    >
        <p className="mb-4 text-sm text-[var(--color-muted)]">{subtitle}</p>

        <div className="grid gap-2">
          {canResume && (
            <button
              type="button"
              onClick={onResume}
              className={`${DIALOG_OPTION} ${DIALOG_PRIMARY}`}
            >
              <span className="font-medium">
                {tr("upload_dialog_resume", "Resume")}
              </span>
              <span className="text-xs opacity-90">
                {tr(
                  "upload_dialog_resume_desc",
                  "Skip files that are already there; only send what's new or changed. Compares file sizes -- per-shard BLAKE3 verification on the actual upload catches any mismatch.",
                )}
              </span>
            </button>
          )}
          {/* With files already there this is the risky one, so it stays plain. */}
          <button
            type="button"
            onClick={onOverride}
            className={`${DIALOG_OPTION} ${DIALOG_PLAIN}`}
          >
            <span className="font-medium">
              {/* "Replace" means delete-then-put; a folder here is merged into, so it
                  says so. A single file is overwritten, which is a real replace. */}
              {isFolder
                ? tr("upload_merge_into", undefined, "Merge into it")
                : tr("upload_replace", "Replace")}
            </span>
            <span className="text-xs text-[var(--color-muted)]">
              {isFolder
                ? tr(
                    "upload_merge_into_desc",
                    undefined,
                    "Files with the same name are replaced; other files already there stay.",
                  )
                : tr(
                    "upload_override_desc2",
                    "Sends everything again. Files with the same name are replaced. Other files already there stay.",
                  )}
            </span>
          </button>
          {onElsewhere && (
            <button
              type="button"
              onClick={onElsewhere}
              className={`${DIALOG_OPTION} ${DIALOG_PLAIN}`}
              data-testid="upload-dialog-another-folder"
            >
              <span className="font-medium">
                {tr("upload_dialog_another_folder", undefined, "Another folder")}
              </span>
              <span className="text-xs text-[var(--color-muted)]">
                {tr(
                  "upload_dialog_another_folder_desc",
                  undefined,
                  "Pick a different folder on the PS5 for this upload.",
                )}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={onCancel}
            className={`${DIALOG_OPTION} ${DIALOG_PLAIN}`}
          >
            <span className="font-medium">
              {tr("upload_dialog_cancel", "Cancel")}
            </span>
            <span className="text-xs text-[var(--color-muted)]">
              {tr(
                "upload_cancel_existing_desc",
                "Don't upload. Pick a different destination or source.",
              )}
            </span>
          </button>
        </div>

        <p className="mt-3 text-xs text-[var(--color-muted)]">
          {tr(
            "upload_dialog_turn_off_prompt",
            "You can turn off this prompt in Settings → Upload.",
          )}
        </p>
    </Modal>
  );
}

function TransferStatus({ onRetry }: { onRetry: () => void }) {
  const navigate = useNavigate();
  const tr = useTr();
  // The ACTIVE console's one-shot. Subscribed here, not in the screen, so the
  // 500 ms progress ticks re-render only this card.
  const host = useConnectionStore((s) => s.host);
  const phase = useTransferStore((s) => phaseForHost(s, host));
  const reattach = useTransferStore((s) => s.reattach);
  const retryFailed = useTransferStore((s) => s.retry);
  // Read settings directly — threading through Step2Options just to get
  // here would add props for something that's a rendering decision.
  const showFiles = useUploadSettingsStore((s) => s.showTransferFiles);
  // Stop in the running phase cancels the engine job, then returns the
  // UI to idle; reset alone would only stop watching it.
  const cancelTransfer = useTransferStore((s) => s.cancel);
  const resetTransfer = useTransferStore((s) => s.reset);
  // Dismiss the upload's one-shot status (idle + in-flight poll no-op).
  const clearPhase = () => resetTransfer(host);
  if (phase.kind === "idle") return null;

  if (phase.kind === "starting") {
    return (
      <div className="mb-3 flex items-center gap-2.5 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] px-5 py-4 text-sm">
        <Spinner size={14} tone="accent" />
        {tr("upload_status_preparing", "Preparing upload…")}
      </div>
    );
  }

  if (phase.kind === "running") {
    const {
      bytesSent,
      totalBytes,
      bytesPerSec,
      files,
      filesCompleted,
      skippedFiles,
      skippedBytes,
      resumedBytes,
    } = phase;
    const resuming = resumeSummary(
      skippedFiles,
      files.length,
      skippedBytes,
      totalBytes,
    );
    // A resume with no whole file in place (one big file partly sent before): say how much
    // of it was already there, once.
    const resumedHave = resuming ? null : resumedShown(resumedBytes, totalBytes);
    // Reconcile Phase 1 interstitial: the engine set Running before the
    // walk completed, so we have nothing to show yet. "Uploading 0 B"
    // would be misleading — describe what's actually happening.
    if (totalBytes === 0 && files.length === 0) {
      return (
        <div className="mb-3 flex items-center gap-2.5 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] px-5 py-4 text-sm">
          <Spinner size={14} tone="accent" />
          {tr(
            "upload_status_checking_existing",
            "Checking what's already on your PS5…",
          )}
        </div>
      );
    }
    // Pre-byte interstitial: reconcile is done (we have the to-send file
    // list and total bytes), but the first packed shard hasn't gone out yet.
    // The gap is engine-side: build the manifest JSON for N files, send
    // BEGIN_TX, then materialise the first shard (read + pack ~200 small
    // files from disk). On large folders sourced from a slow external drive
    // this can run minutes BEFORE any byte hits the wire, and showing
    // "Uploading 0 B · 0 of N files" makes it look stuck. Show an explicit
    // "Preparing N files…" so the user sees we know about the workload and
    // are working — without lying about the bytes.
    if (bytesSent === 0 && files.length > 0) {
      return (
        <div className="mb-3 flex items-center gap-2.5 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] px-5 py-4 text-sm">
          <Spinner size={14} tone="accent" />
          <span>
            {tr(
              "upload_status_preparing_files",
              { count: formatNumber(files.length) },
              "Preparing transfer of {count} files…",
            )}
          </span>
          <span className="text-xs text-[var(--color-muted)]">
            {tr(
              "upload_status_preparing_hint",
              "(building the file list and reading the first batch — large folders or slow source disks take a minute)",
            )}
          </span>
        </div>
      );
    }
    // `bytesSent` includes what a resume found already on the PS5; the speed is this run's,
    // so the time left counts only what is still to send.
    const { pct, etaSec } = progressFigures(bytesSent, totalBytes, bytesPerSec);
    // Finalize phase: every shard has been pushed onto the wire but the
    // engine is still waiting for the PS5's COMMIT_TX_ACK / drain ACKs.
    // For large file counts this round-trip waits on the PS5 fsyncing
    // tens of thousands of inodes — many minutes is normal. Without
    // distinct copy here the user sees "Uploading 100%" with a frozen
    // bytes counter and force-quits, defeating the whole transfer.
    // Gate on totalBytes > 0 so a not-yet-stat'd transfer doesn't
    // false-positive on its first tick (the earlier 0-bytes/0-files
    // interstitial above also catches this, but defense in depth).
    const isFinalizing = totalBytes > 0 && bytesSent >= totalBytes;
    return (
      <div className="mb-3 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] px-5 py-4 text-sm">
        {resuming && (
          <div className="mb-2 text-xs text-[var(--color-muted)]">
            {tr(
              "upload_status_resuming",
              {
                done: formatNumber(resuming.done),
                total: formatNumber(resuming.total),
                have: formatBytes(resuming.haveBytes),
                send: formatBytes(resuming.sendBytes),
              },
              "Resuming: {done} of {total} files already present ({have}); {send} to send.",
            )}
          </div>
        )}
        {resumedHave !== null && (
          <div className="mb-2 text-xs text-[var(--color-muted)]">
            {tr(
              "upload_resumed_have",
              { have: formatBytes(resumedHave) },
              "Resumed: {have} was already on the PS5.",
            )}
          </div>
        )}
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Spinner size={14} tone="accent" />
            <span className="font-medium">
              {isFinalizing
                ? tr("upload_status_finalizing", "Finalizing on PS5")
                : tr("upload_status_uploading", "Uploading")}
            </span>
            <span className="text-xs text-[var(--color-muted)]">
              {formatBytes(bytesSent)}
              {totalBytes > 0 && ` / ${formatBytes(totalBytes)}`}
              {totalBytes > 0 && ` · ${pct.toFixed(1)}%`}
              {files.length > 0 && (
                <>
                  {" · "}
                  {formatNumber(filesCompleted)}{" "}
                  {tr("upload_status_of", "of")} {formatNumber(files.length)}{" "}
                  {tr("upload_status_files", "files")}
                </>
              )}
              {skippedFiles > 0 && (
                <>
                  {" · "}
                  {formatNumber(skippedFiles)}{" "}
                  {tr("upload_status_skipped", "skipped")}
                </>
              )}
            </span>
          </div>
          <div className="flex items-center gap-2 text-xs text-[var(--color-muted)]">
            {!isFinalizing && (
              // Speed + ETA are meaningless once bytes hit 100% — speed
              // collapses to a stale prior reading (the smoother carries
              // the last live sample) and ETA divides "remaining: 0" by
              // a speed that may already be 0. The finalize hint below
              // replaces this readout entirely.
              <span>
                {bytesPerSec > 0 ? `${formatBytes(bytesPerSec)}/s` : "—"}
                {etaSec !== null && bytesPerSec > 0 && (
                  <>
                    {" · "}
                    {tr("upload_status_eta", "ETA")} {formatDuration(etaSec)}
                  </>
                )}
              </span>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => cancelTransfer(host)}
              title={tr(
                "upload_status_stop_tooltip_v2",
                "Stops sending. What already reached the PS5 is kept for 7 days; Resume continues from there.",
              )}
            >
              {tr("upload_status_stop", "Stop")}
            </Button>
          </div>
        </div>
        {phase.lostContact && (
          <div
            role="status"
            className="mb-3 flex flex-wrap items-center gap-3 rounded-[var(--radius-field)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-warn-soft)] px-4 py-3 text-xs"
          >
            <div className="min-w-0 flex-1 basis-[12rem]">
              <div className="font-semibold text-[var(--color-warn)]">
                {tr(
                  "upload_lost_contact_title",
                  "Lost contact — the upload may still be running",
                )}
              </div>
              <div className="mt-0.5 text-[var(--color-muted)]">
                {tr(
                  "upload_lost_contact_body",
                  "The app can't read this upload's progress right now, so it keeps checking. Don't start it again until it answers or you stop it.",
                )}
              </div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => reattach(host ?? "")}
            >
              {tr("upload_lost_contact_reattach", "Check again")}
            </Button>
          </div>
        )}
        <JobLiveNotes live={phase.live} />
        {!isFinalizing && !phase.lostContact && (
          <SlowTransferHint
            host={host}
            bytesPerSec={bytesPerSec}
            bottleneck={phase.live?.bottleneck ?? null}
          />
        )}
        {isFinalizing && (
          // Explanatory line so users with big multi-file uploads
          // understand that 100% is not the end — the PS5 still has
          // to commit the manifest, and for 80k-file folders that
          // legitimately takes minutes (a user-reported 1h+ stall was
          // mistaken for a hang and force-quit).
          //
          // P3 / v2.18.0 — when the payload streams APPLY_PROGRESS,
          // we have a live counter to surface alongside the hint.
          // Falls back to just the hint on old payloads.
          <div className="mb-2 text-xs text-[var(--color-warn)]">
            {phase.filesFinalizingTotal > 0 ? (
              <>
                {tr(
                  "upload_status_finalizing_counter",
                  {
                    done: formatNumber(phase.filesFinalized),
                    total: formatNumber(phase.filesFinalizingTotal),
                  },
                  `Finalized ${formatNumber(phase.filesFinalized)} / ${formatNumber(phase.filesFinalizingTotal)} files. `,
                )}
              </>
            ) : null}
            {tr(
              "upload_status_finalizing_hint",
              "PS5 is committing the file index. This can take a while for large file counts — don't close the app.",
            )}
          </div>
        )}
        {totalBytes > 0 && (
          <ProgressBar
            value={pct / 100}
            label={tr("upload_status_uploading", "Uploading")}
            paused={!!phase.lostContact}
          />
        )}
        {showFiles && files.length > 1 && (
          <FileListPanel files={files} completed={filesCompleted} />
        )}
      </div>
    );
  }

  if (phase.kind === "done") {
    const avg =
      phase.elapsedMs > 0 ? (phase.bytesSent * 1000) / phase.elapsedMs : 0;
    // Reconcile "nothing to do" — everything was already on the PS5.
    // A "0 B sent across 0 files" line would read like a failure.
    const allSkipped =
      phase.bytesSent === 0 && phase.filesSent === 0 && phase.skippedFiles > 0;
    return (
      <div className="mb-3 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] px-5 py-4 text-sm">
        <div className="mb-3 flex items-center gap-2 font-semibold text-[var(--color-good)]">
          <span
            aria-hidden
            className="h-2 w-2 rounded-full bg-[var(--color-good)]"
          />
          {allSkipped
            ? tr("upload_already_up_to_date", "Already up to date")
            : tr("upload_complete", "Upload complete")}
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs text-[var(--color-muted)]">
          {!allSkipped && (
            <>
              <dt>{tr("upload_done_sent", "Sent")}</dt>
              <dd className="text-[var(--color-text)]">
                {formatBytes(phase.bytesSent)}
                {phase.filesSent > 0 && (
                  <>
                    {" "}
                    {tr("upload_done_across", "across")}{" "}
                    {formatNumber(phase.filesSent)}{" "}
                    {tr("upload_done_files", "files")}
                  </>
                )}
              </dd>
            </>
          )}
          {phase.skippedFiles > 0 && (
            <>
              <dt>
                {allSkipped
                  ? tr("upload_already_present", "Already present")
                  : tr("upload_skipped", "Skipped")}
              </dt>
              <dd className="text-[var(--color-text)]">
                {formatNumber(phase.skippedFiles)}{" "}
                {tr("upload_done_skipped_files", "files (")}
                {formatBytes(phase.skippedBytes)}
                {tr("upload_done_skipped_suffix", ") already on PS5")}
              </dd>
            </>
          )}
          <dt>{tr("upload_done_time", "Time")}</dt>
          <dd className="text-[var(--color-text)]">
            {formatDuration(phase.elapsedMs / 1000)}
            {avg > 0 && (
              <span className="text-[var(--color-muted)]">
                {" "}
                {tr("upload_done_avg", "— avg")} {formatBytes(avg)}/s
              </span>
            )}
          </dd>
          <dt>{tr("upload_done_destination", "Destination")}</dt>
          <dd className="font-mono text-[var(--color-text)]">{phase.dest}</dd>
          {phase.mountedAt && (
            <>
              <dt>{tr("upload_done_mounted_at", "Mounted at")}</dt>
              <dd className="font-mono text-[var(--color-text)]">
                {phase.mountedAt}
              </dd>
            </>
          )}
        </dl>
        <div className="mt-2">
          <BottleneckLine cause={phase.live?.bottleneck ?? null} />
        </div>
        <UnsettledLine live={phase.live} />
        <DamagedLine live={phase.live} />
        <ChangedFilesLine live={phase.live} />
        <WhySlowPanel jobId={phase.jobId} />
        {phase.mountWarnings && phase.mountWarnings.length > 0 && (
          <ul className="mt-2 space-y-1 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-surface)] p-2 text-xs text-[var(--color-warn)]">
            {phase.mountWarnings.map((w) => (
              <li key={w}>⚠ {w}</li>
            ))}
          </ul>
        )}
        {phase.registerWarning && (
          <div className="mt-2 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-surface)] p-2 text-xs text-[var(--color-warn)]">
            ⚠ {phase.registerWarning}
          </div>
        )}
        {/* The #1 post-upload question is "why isn't it on my home
            screen?" — either it already IS (register-after-upload ran),
            or we point at Games → Game files to finish the job. */}
        <div className="mt-3 flex items-center gap-2 border-t border-[var(--color-border)] pt-3">
          <span className="text-xs text-[var(--color-muted)]">
            {phase.registeredAs
              ? tr(
                  "upload_done_registered",
                  { name: phase.registeredAs },
                  `On your PS5 home screen as "${phase.registeredAs}" — ready to launch.`,
                )
              : tr(
                  "upload_done_next_hint2",
                  "Next: open the game in Games and, under On the PS5's drives, add it to the home screen or mount it.",
                )}
          </span>
          <div className="ms-auto flex items-center gap-2">
            {!phase.registeredAs && (
              <Button
                variant="primary"
                size="sm"
                className="shrink-0"
                onClick={() => navigate("/games?tab=files")}
              >
                {tr("upload_done_open_drives", "Open in Games")}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              className="shrink-0"
              onClick={clearPhase}
            >
              {tr("upload_done_close", "Close")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // failed
  return (
    <div className="mb-3">
      <ErrorCard
        title={tr("upload_failed_title", "Upload failed")}
        detail={humanizeUploadError(phase.error)}
        onDismiss={clearPhase}
        action={
          <Button
            variant="primary"
            size="sm"
            // The upload that failed, not whatever the form holds now (it may
            // have moved on to another source or console since).
            onClick={() => {
              if (!retryFailed(host)) onRetry();
            }}
          >
            {tr("upload_failed_retry", "Retry")}
          </Button>
        }
      />
      <WhySlowPanel jobId={phase.jobId} />
    </div>
  );
}

/** Thin wrapper delegating to the shared humanizer — the rules live in
 *  `lib/humanizeError.ts` so Upload, Volumes, and any future screen
 *  share one ruleset. */
const humanizeUploadError = humanizePs5Error;

/** Maximum number of file rows we ever render to the DOM.
 *
 *  Below this we render the full sorted list (current → pending → done-
 *  reversed). At or above it we render a moving window around the current
 *  file. The cap exists because a single poll tick (~500 ms) was rendering
 *  one `<li>` per planned file, so a 50,000-file game folder produced 50k
 *  DOM nodes plus 3 × O(n) array.map().filter() passes every 500 ms — the
 *  main thread saturated and the UI froze until the upload finished.
 *  The scroll viewport is 192 px tall (~12 visible rows) so 200 is well
 *  past the user-visible band; rows beyond it were never scrolled to.
 *
 *  Wins both ways: small uploads keep their full scrollable history,
 *  large uploads stay responsive. The header counts (`completed / total`)
 *  carry the bigger picture either way. */
const FILE_LIST_RENDER_CAP = 200;

/** Build the visible rows for the panel.
 *
 *  Exported (via `for-test`) so the windowing logic is unit-testable
 *  without standing up React. The shape is intentionally narrow — just
 *  `{ file, idx }` per row, in render order — to keep the test crisp.
 *
 *  Three regimes:
 *    1. total ≤ cap:   full list in [current, pending..., done-rev...] order.
 *    2. total >  cap:  windowed [current, pending-slice..., done-slice-rev...]
 *                      bounded so the total row count is ≤ cap.
 *
 *  Pending and done slices stay in the same order as the unwindowed
 *  version so the user's mental model ("see what's coming → scroll for
 *  history") survives unchanged. */
export function buildFileListRows_forTest(
  files: PlannedFile[],
  completed: number,
  cap: number = FILE_LIST_RENDER_CAP,
): Array<{ idx: number; rel_path: string; size: number }> {
  const total = files.length;
  if (total === 0) return [];

  // Two regimes for `completed`:
  //   - `completed < total`: there's a "current" file at index `completed`.
  //     Pending = indices > completed, done = indices < completed.
  //   - `completed >= total`: every file is done. No current row, no
  //     pending. This is the finalize-phase state — engine reports the
  //     full file count once shards are all on the wire. Done covers
  //     the entire list.
  // A separate `hasCurrent` flag keeps both regimes readable; without it
  // the earlier impl clamped `completed` and then dropped the last index
  // (because the done-loop started at clamped-1 and the current branch
  // was gated on the raw, un-clamped value).
  const hasCurrent = completed >= 0 && completed < total;
  const currentIdx = hasCurrent
    ? completed
    : // For the all-done case the "anchor" sits past the last index so
      // the done window walks backward from total-1 naturally.
      total;
  const pendingCount = hasCurrent ? total - completed - 1 : 0;
  const doneCount = hasCurrent ? completed : total;
  const fullSize = (hasCurrent ? 1 : 0) + pendingCount + doneCount;

  if (fullSize <= cap) {
    // Small list — render every row in a single pass. Beats the old
    // 3 × array.map().filter() shape (3n allocations → ~n).
    const rows: Array<{ idx: number; rel_path: string; size: number }> = [];
    if (hasCurrent) {
      rows.push({ idx: currentIdx, ...files[currentIdx] });
    }
    for (let i = currentIdx + 1; i < total; i++) {
      rows.push({ idx: i, ...files[i] });
    }
    for (let i = currentIdx - 1; i >= 0; i--) {
      rows.push({ idx: i, ...files[i] });
    }
    return rows;
  }

  // Windowed mode. Reserve 1 slot for the current row when present,
  // then split the remainder between "next-up pending" and
  // "recently-done" so the user sees both directions of context
  // without 50k DOM nodes.
  const currentSlot = hasCurrent ? 1 : 0;
  const remaining = cap - currentSlot;
  // 2:1 lean toward pending — users care more about what's *next* than
  // what's already done. The engine's per-file completion counter is
  // coarse (see PlannedFile docs), so deep done-history is the lower-
  // value side to truncate first.
  const pendingBudget = Math.min(pendingCount, Math.ceil((remaining * 2) / 3));
  const doneBudget = Math.min(doneCount, remaining - pendingBudget);

  const rows: Array<{ idx: number; rel_path: string; size: number }> = [];
  if (hasCurrent) {
    rows.push({ idx: currentIdx, ...files[currentIdx] });
  }
  for (let i = 1; i <= pendingBudget; i++) {
    const idx = currentIdx + i;
    rows.push({ idx, ...files[idx] });
  }
  for (let i = 1; i <= doneBudget; i++) {
    const idx = currentIdx - i;
    rows.push({ idx, ...files[idx] });
  }
  return rows;
}

/**
 * Scrollable per-file status panel.
 *
 * Renders the planned file list in a 192-px (h-48) scroll container,
 * current row pinned at the top. Done files get ✓, pending get ○.
 *
 * Above ~200 files we switch to a windowed slice (see
 * `FILE_LIST_RENDER_CAP`); below, we render the full list. Both modes
 * are memoised so the sort/window work doesn't repeat on every poll
 * tick — only when the underlying file list or the completed index
 * changes.
 *
 * `completed` is the engine-reported count of files whose cumulative
 * wire bytes are below `bytes_sent`. That's a *coarse* signal: for a
 * folder with one big file, it jumps from 0 → all-but-one → N only
 * at transfer boundaries. That's honest — until core emits per-file
 * completion events, there's no finer truth available.
 */
function FileListPanel({
  files,
  completed,
}: {
  files: PlannedFile[];
  completed: number;
}) {
  const tr = useTr();
  const total = files.length;
  // Memoise the row build so a parent re-render (every 500 ms while
  // uploading) doesn't redo the sort on 50k entries. Re-runs only when
  // the file list changes (length proxy — engine doesn't mutate planned
  // entries mid-upload) or the completed index moves.
  const rows = useMemo(
    () => buildFileListRows_forTest(files, completed),
    [files, completed],
  );
  const windowed = total > FILE_LIST_RENDER_CAP;

  return (
    <div className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mt-3 p-2 text-xs">
      <div className="mb-1 flex items-center justify-between text-[var(--color-muted)]">
        <span>{tr("upload_file_list_files", "Files")}</span>
        <span>
          {formatNumber(completed)} / {formatNumber(total)}
          {windowed && (
            <>
              {" · "}
              <span
                title={tr(
                  "upload_file_list_windowed_hint",
                  undefined,
                  "Showing a window around the current file; rendering every entry of a 50k+ folder would freeze the app.",
                )}
              >
                {tr(
                  "upload_file_list_windowed",
                  { shown: rows.length },
                  `showing {shown}`,
                )}
              </span>
            </>
          )}
        </span>
      </div>
      <ul className="max-h-48 overflow-y-auto font-mono">
        {/* Rendering order:
         *   1. Current file (▶) — top, highlighted, always visible
         *      without scrolling.
         *   2. Pending files (○) — next up, in queue order so the
         *      user sees what's about to go.
         *   3. Done files (✓) — below, most-recent first so the last
         *      thing that finished is right under the pending block.
         *
         *   "Current at top, older uploaded at bottom" — matches the
         *   user's ask: glance at the panel → see what's happening
         *   right now + what's coming, scroll down for history. */}
        {rows.map(({ idx, rel_path, size }) => {
          const status =
            idx < completed
              ? "done"
              : idx === completed
                ? "current"
                : "pending";
          return (
            <li
              key={`${idx}-${rel_path}`}
              className={
                "flex items-center gap-2 px-1 py-0.5 " +
                (status === "pending"
                  ? "text-[var(--color-muted)]"
                  : status === "current"
                    ? "rounded bg-[var(--color-surface-3)] font-medium text-[var(--color-text)]"
                    : "text-[var(--color-muted)]")
              }
            >
              <span
                className={
                  "shrink-0 " +
                  (status === "done"
                    ? "text-[var(--color-good)]"
                    : status === "current"
                      ? "text-[var(--color-accent)]"
                      : "opacity-50")
                }
                aria-hidden
              >
                {status === "done" ? "✓" : status === "current" ? "▶" : "○"}
              </span>
              <span className="flex-1 truncate">{rel_path}</span>
              <span className="shrink-0 tabular-nums">{formatBytes(size)}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function WrappedHintChip({
  hint,
  onUse,
}: {
  hint: { path: string; title: string | null; title_id: string | null };
  onUse: () => void;
}) {
  const tr = useTr();
  const name = hint.title || hint.title_id || hint.path;
  return (
    <div className="mt-3 flex items-start gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface-3)] p-3 text-xs">
      <Info size={14} className="mt-0.5 shrink-0 text-[var(--color-accent)]" />
      <div className="flex-1">
        {tr(
          "upload_wrapped_hint_intro",
          "This folder isn't a game on its own, but it contains a game folder inside:",
        )}{" "}
        <span className="font-medium">{name}</span>
        {tr("upload_wrapped_hint_suffix", ". Did you mean to upload that one?")}
      </div>
      <button
        type="button"
        onClick={onUse}
        className="rounded-full shrink-0 bg-[image:var(--accent-fill)] shadow-[var(--accent-glow)] px-2.5 py-1 text-xs font-medium text-[var(--color-accent-contrast)]"
      >
        {tr("upload_wrapped_hint_use", "Use it")}
      </button>
    </div>
  );
}

function GameMetaCard({
  meta,
}: {
  meta: {
    title: string | null;
    title_id: string | null;
    content_id: string | null;
    content_version: string | null;
    icon0_path: string | null;
    total_size: number;
    file_count: number;
    meta_source: string;
  };
}) {
  const tr = useTr();
  // localFileSrc returns null outside Tauri instead of throwing on a
  // missing global (#271: this took down the whole upload flow in the
  // web UI the instant a folder was picked). The fallback below already
  // renders for a missing icon.
  const coverSrc = useMemo(
    () => localFileSrc(meta.icon0_path),
    [meta.icon0_path],
  );
  const [coverFailed, setCoverFailed] = useState(false);

  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      <div className="flex items-start gap-4">
        <div className="h-20 w-20 shrink-0 overflow-hidden rounded-[var(--radius-field)] bg-[var(--color-surface-3)]">
          {coverSrc && !coverFailed ? (
            <img
              src={coverSrc}
              alt={tr("upload_game_cover_alt", "cover")}
              // `contain`, not `cover`: PS4 cover art isn't always square
              // (matches InstalledApps' treatment of the same artwork).
              className="h-full w-full object-contain"
              onError={() => setCoverFailed(true)}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-xs text-[var(--color-muted)]">
              <Gamepad2 size={28} />
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-xs text-[var(--color-muted)]">
            {meta.title_id ?? "—"}
            {meta.content_id ? <> · {meta.content_id}</> : null}
          </div>
          <div className="truncate text-lg font-semibold">
            <GameTitleLink
              id={meta.title_id}
              title={meta.title ?? tr("upload_untitled", undefined, "(untitled)")}
            />
          </div>
          <div className="mt-0.5 text-xs text-[var(--color-muted)]">
            {meta.content_version ? `v${meta.content_version} · ` : ""}
            {formatBytes(meta.total_size)} · {formatNumber(meta.file_count)}{" "}
            {tr("upload_game_meta_files", "files")}
          </div>
          <div className="mt-1 flex items-center gap-1 text-xs text-[var(--color-muted)]">
            <Info size={12} />{" "}
            {tr("upload_game_meta_parsed_from", "parsed from")}{" "}
            <code>{meta.meta_source}</code>
          </div>
        </div>
      </div>
    </section>
  );
}

function FolderStatsCard({
  totalBytes,
  fileCount,
}: {
  totalBytes: number;
  fileCount: number;
}) {
  const tr = useTr();
  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-4 p-4 text-sm text-[var(--color-muted)]">
      {formatBytes(totalBytes)} {tr("upload_folder_stats_across", "across")}{" "}
      {formatNumber(fileCount)} {tr("upload_folder_stats_files", "files")}
    </section>
  );
}

/**
 * Pre-flight ETA banner for medium-and-large folder uploads.
 *
 * Suppressed for tiny folders (<1k files). Shows a one-line "≈ N min"
 * estimate in the 1k–10k band. Shows the full transfer + commit
 * breakdown for ≥10k file folders — that's where the post-100%
 * PS5 commit phase becomes the user-perceived dominant cost and
 * users absolutely need to know about it before they kick off a
 * 45-minute upload.
 *
 * Reads the per-host metrics store so the estimate gets sharper after
 * the first successful upload to a given PS5. First-ever upload uses
 * conservative defaults (100 MiB/s, 10 ms/file) and surfaces a
 * "(estimated)" qualifier in the banner copy so users don't read the
 * number as a promise.
 *
 * Design: `.claude/ralph-design-notes.md` §2 (gitignored).
 */
function PreflightEtaBanner({
  fileCount,
  totalBytes,
}: {
  fileCount: number;
  totalBytes: number;
}) {
  const tr = useTr();
  // Read host directly from the connection store rather than threading
  // it through props — the banner only needs it for the per-host
  // metrics lookup, and the source card it sits inside doesn't have
  // host in scope.
  const host = useConnectionStore((s) => s.host);
  const mode = useMemo(() => pickBannerMode(fileCount), [fileCount]);
  const hostMetrics = useRecentHostMetricsStore((s) =>
    host?.trim() ? s.lookup(consoleAddr(host)) : undefined,
  );
  // Staleness aging (MAX_AGE_MS, 7 days) is intentionally not applied
  // here — Date.now() in render trips the react-hooks/purity rule, and
  // the practical impact is nil: a session typically lives minutes
  // while the staleness cap is days. P3 (per-file apply progress) will
  // re-introduce a freshness check via a useEffect-based pattern once
  // commit-ms-per-file is a measurement we actively want to refresh.
  const eta = useMemo(
    () =>
      computeUploadEta({
        fileCount,
        totalBytes,
        throughputMibps: hostMetrics?.throughputMibps,
        commitMsPerFile: hostMetrics?.commitMsPerFile,
      }),
    [fileCount, totalBytes, hostMetrics],
  );

  if (mode === "hidden") return null;

  // Simplified band: medium folders just get a one-line estimate.
  if (mode === "simplified") {
    return (
      <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-4 p-3 text-xs text-[var(--color-muted)]">
        <span className="font-medium text-[var(--color-text)]">
          {tr(
            "upload_eta_simplified",
            { eta: formatEtaSeconds(eta.totalSeconds) },
            "Estimated upload time: {eta}",
          )}
        </span>
        {eta.throughputDefaulted && (
          <span className="ms-2 italic">
            (
            {tr(
              "upload_eta_default_qualifier",
              undefined,
              "estimate — first upload to this PS5",
            )}
            )
          </span>
        )}
      </section>
    );
  }

  // Detailed band: huge folders get the full breakdown so the post-
  // 100% commit phase isn't a surprise.
  return (
    <section className="mb-4 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-warn)_40%,transparent)] bg-[var(--color-warn)]/5 p-4 text-sm">
      <div className="mb-1 flex items-center gap-2 font-medium text-[var(--color-warn)]">
        <span aria-hidden>ⓘ</span>
        {tr(
          "upload_eta_banner_title",
          undefined,
          "This is a large folder upload.",
        )}
      </div>
      <div className="mb-3 text-[var(--color-muted)]">
        {formatNumber(fileCount)} {tr("upload_folder_stats_files", "files")}{" "}
        · {formatBytes(totalBytes)}
      </div>
      <div className="mb-2 text-xs uppercase tracking-wide text-[var(--color-muted)]">
        {tr("upload_eta_section_title", undefined, "Estimated time")}
        {eta.throughputDefaulted && (
          <span className="ms-2 normal-case tracking-normal italic">
            (
            {tr(
              "upload_eta_default_qualifier",
              undefined,
              "estimate — first upload to this PS5",
            )}
            )
          </span>
        )}
      </div>
      <table className="text-xs">
        <tbody>
          <tr>
            <td className="pe-3 text-[var(--color-muted)]">
              {tr("upload_eta_row_transfer", undefined, "Transfer")}
            </td>
            <td className="pe-3 tabular-nums">
              ≈ {formatEtaSeconds(eta.transferSeconds)}
            </td>
          </tr>
          <tr>
            <td className="pe-3 text-[var(--color-muted)]">
              {tr("upload_eta_row_commit", undefined, "PS5 commit")}
            </td>
            <td className="pe-3 tabular-nums">
              ≈ {formatEtaSeconds(eta.commitSeconds)}
            </td>
          </tr>
          <tr className="border-t border-[var(--color-border)]">
            <td className="pe-3 pt-1 font-medium">
              {tr("upload_eta_row_total", undefined, "Total")}
            </td>
            <td className="pe-3 pt-1 font-medium tabular-nums">
              ≈ {formatEtaSeconds(eta.totalSeconds)}
            </td>
          </tr>
        </tbody>
      </table>
      <div className="mt-3 text-xs text-[var(--color-muted)]">
        {tr(
          "upload_eta_resume_hint",
          undefined,
          "For folders this size, Resume mode (skip files already on the PS5) saves an hour or more on repeat uploads. You'll see the choice when you click Upload.",
        )}
      </div>
    </section>
  );
}

/** Preview card for a `.zip` source: what it stores vs. what lands on the
 *  PS5, the space saved, and the embedded game (if any). Reassures the user
 *  that the archive is decompressed on the host and lands extracted on the
 *  console — no extra step, no temp copy of the whole game. */
/** Source card for a `.rar`: multi-volume guidance + an (optional) password
 *  input. The inspect error string carries `rar_password_required` (encrypted,
 *  needs one) / `rar_password_wrong` / a generic open failure; we map those to
 *  friendly hints (full copy lives in lib/humanizeError.ts). Applying a
 *  password re-inspects via the store, so the file tree appears once it's
 *  right. Render with `key={source.path}` so the input resets per archive.
 *
 *  RAR is desktop-only (the unrar dep is excluded from the Android build); on
 *  Android we render a friendly "not supported" notice instead of inspecting. */
function RarSourceCard() {
  const tr = useTr();
  const password = useUploadStore((s) => s.rarPassword);
  const detecting = useUploadStore((s) => s.detecting);
  const error = useUploadStore((s) => s.detectError);
  const inspected = useUploadStore((s) => !!s.source?.zipInfo);
  const setRarPassword = useUploadStore((s) => s.setRarPassword);
  const onApply = (pw: string) => void setRarPassword(pw);
  const [draft, setDraft] = useState(password ?? "");
  const needsPw = !!error && error.includes("rar_password_required");
  const wrongPw = !!error && error.includes("rar_password_wrong");
  // A non-password failure (most often an incomplete multi-volume set, or the
  // user picked a middle part). The generic open-failure copy explains it.
  const otherErr = !!error && !needsPw && !wrongPw;

  if (isMobile()) {
    return (
      <div className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] p-4">
        <p className="mb-1 text-sm font-medium">
          {tr("upload_rar_title", "RAR archive")}
        </p>
        <p className="text-xs text-[var(--color-warn)]">
          {tr(
            "err_rar_phones",
            "RAR archives aren't supported on phones (the app uploads .zip and .7z only). Extract the .rar on a computer first, or use the desktop app.",
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] p-4">
      <p className="mb-1 text-sm font-medium">
        {tr("upload_rar_title", "RAR archive")}
      </p>
      {/* Multi-volume guidance, always shown — the #1 source of confusion. */}
      <div className="mb-3 flex items-start gap-2 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface-3)]/40 p-2 text-xs text-[var(--color-muted)]">
        <Info size={13} className="mt-0.5 shrink-0" />
        <span>
          {tr(
            "upload_rar_multipart_hint",
            "Multi-part set? Pick the FIRST part — part1.rar / part01.rar / .rar. The other volumes are found automatically as long as they're in the same folder.",
          )}
        </span>
      </div>
      <p className="mb-2 text-xs text-[var(--color-muted)]">
        {tr(
          "upload_rar_password_hint",
          "If this archive is password-protected, enter the password so it can be extracted. Leave blank if it isn't.",
        )}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="password"
          block={false}
          className="min-w-0 flex-1"
          value={draft}
          autoComplete="off"
          placeholder={tr("upload_rar_password_placeholder", "Password")}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onApply(draft);
          }}
        />
        <Button
          variant="secondary"
          size="sm"
          loading={detecting}
          onClick={() => onApply(draft)}
        >
          {tr("upload_rar_apply", "Apply")}
        </Button>
      </div>
      {needsPw && (
        <p className="mt-2 text-xs text-[var(--color-warn)]">
          {tr(
            "err_rar_password_required",
            "This RAR archive is password-protected. Enter its password below to read and upload its contents.",
          )}
        </p>
      )}
      {wrongPw && (
        <p className="mt-2 text-xs text-[var(--color-bad)]">
          {tr(
            "err_rar_password_wrong",
            "Wrong password for this RAR archive. Check it and try again.",
          )}
        </p>
      )}
      {otherErr && (
        <p className="mt-2 text-xs text-[var(--color-bad)]">
          {humanizePs5Error(error)}
        </p>
      )}
      {inspected && !error && (
        <p className="mt-2 inline-flex items-center gap-1 text-xs text-[var(--color-good)]">
          <Check size={12} />
          {tr(
            "upload_rar_ready",
            "Archive read successfully — ready to upload.",
          )}
        </p>
      )}
    </div>
  );
}

/** Finisher card for a picked `.pkg` source. Shows the parsed package +
 *  the upload→install→cleanup behavior, with the install/auto-delete toggles
 *  (shared with the Install Package screen's settings). The destination is
 *  fixed (the package library) so there's no volume/path picker. */
function PkgFinisherCard({
  pkgInfo,
  onView,
  way,
  reach,
  note,
}: {
  pkgInfo: PkgSourceInfo | null;
  /** Open the package viewer on this package (a file on this computer). */
  onView?: () => void;
  /** How Install sends it. */
  way: InstallWay;
  reach: ReachState;
  /** What the PS5 already has of it, and the room it needs. */
  note?: React.ReactNode;
}) {
  const tr = useTr();
  const autoInstall = useInstallSettingsStore((s) => s.autoInstallAfterUpload);
  const setAutoInstall = useInstallSettingsStore(
    (s) => s.setAutoInstallAfterUpload,
  );
  const autoRemove = useInstallSettingsStore((s) => s.autoRemoveAfterInstall);
  const setAutoRemove = useInstallSettingsStore(
    (s) => s.setAutoRemoveAfterInstall,
  );
  const label = pkgInfo?.title?.trim() || pkgInfo?.contentId || null;
  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm font-medium">
        <Package size={16} className="text-[var(--color-muted)]" />
        <span className="flex-1 basis-[8rem]">
          {tr("upload_pkg_card_title", "Package install")}
        </span>
        {onView && (
          <Button variant="secondary" size="sm" onClick={onView}>
            {tr("viewer_open", undefined, "View details")}
          </Button>
        )}
      </div>
      {label && (
        <div className="mb-2 truncate text-xs text-[var(--color-muted)]">
          {label}
          {pkgInfo && pkgInfo.totalBytes > 0 ? (
            <> · {formatBytes(pkgInfo.totalBytes)}</>
          ) : null}
        </div>
      )}
      {note && <div className="mb-3 grid gap-1">{note}</div>}
      {way === "stream" ? (
        <p className="mb-3 text-xs text-[var(--color-muted)]">
          {tr("pkg_way_stream", undefined, "The PS5 fetches it from this computer, so nothing is copied to it first.")}
        </p>
      ) : (
        <div className="mb-3">
          <InstallWayNote {...reach} />
        </div>
      )}
      <p className="mb-1 text-xs font-medium">
        {tr("pkg_way_upload_options", undefined, "When it is copied to the PS5 first")}
      </p>
      <Toggle
        checked={autoInstall}
        onChange={(c) => setAutoInstall(c)}
        className="text-xs text-[var(--color-text)]"
        label={tr(
          "pkglib.autoInstall",
          undefined,
          "Install automatically once the upload finishes",
        )}
      />
      <Toggle
        checked={autoRemove}
        onChange={(c) => setAutoRemove(c)}
        className="mt-2 text-xs text-[var(--color-text)]"
        label={tr(
          "pkglib.autoRemove",
          undefined,
          "Auto-delete each package from the PS5 after it installs",
        )}
      />
      <p className="mt-3 flex items-start gap-1.5 text-xs text-[var(--color-muted)]">
        <Info size={12} className="mt-0.5 shrink-0" />
        {tr(
          "upload_pkg_fw12_note",
          "On FW 12+ the PS5 screen may go black for a few seconds during install — that's normal.",
        )}
      </p>
    </section>
  );
}

function ZipArchiveCard({
  info,
  unpacks = true,
}: {
  info: ZipInspect;
  /** False when the archive is sent as it is: nothing is extracted. */
  unpacks?: boolean;
}) {
  const tr = useTr();
  // Space saved by keeping the dump zipped, as a percentage. Guard against a
  // zero/over-100% reading (already-compressed game data can make a "zip"
  // marginally larger than its contents).
  const savedPct =
    info.total_uncompressed > 0 &&
    info.compressed_size < info.total_uncompressed
      ? Math.round((1 - info.compressed_size / info.total_uncompressed) * 100)
      : 0;
  const isGame = !!(info.title || info.title_id);
  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      <div className="flex items-start gap-3">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[var(--radius-field)] bg-[var(--color-surface-3)] text-[var(--color-muted)]">
          {isGame ? <Gamepad2 size={22} /> : <FileArchive size={22} />}
        </div>
        <div className="min-w-0 flex-1">
          {isGame && (
            <>
              <div className="text-xs text-[var(--color-muted)]">
                {info.title_id ?? "—"}
                {info.content_id ? <> · {info.content_id}</> : null}
              </div>
              <div className="truncate text-lg font-semibold">
                <GameTitleLink
                  id={info.title_id}
                  title={info.title ?? tr("upload_untitled", undefined, "(untitled)")}
                />
              </div>
            </>
          )}
          <div className="mt-0.5 text-sm">
            <span className="font-medium">
              {formatBytes(info.compressed_size)}
            </span>{" "}
            {tr("upload_zip_zipped", "zipped")}
            {/* The extracted size is only shown when known. inspect_zip
                reports total_uncompressed=0 for archives whose entries use
                data descriptors (common with bsdtar/streaming zippers),
                where the seek-free size read isn't available — show
                count-only instead of a self-contradictory "→ 0 B". */}
            {info.total_uncompressed > 0 && (
              <>
                {" → "}
                <span className="font-medium">
                  {formatBytes(info.total_uncompressed)}
                </span>{" "}
                {tr("upload_zip_extracted", "extracted")}
              </>
            )}{" "}
            · {formatNumber(info.file_count)}{" "}
            {tr("upload_folder_stats_files", "files")}
          </div>
          {savedPct > 0 && (
            <div className="mt-0.5 text-xs text-[var(--color-good)]">
              {tr("upload_zip_saves", "saves")} {savedPct}%{" "}
              {tr("upload_zip_on_disk", "on disk")}
            </div>
          )}
          {unpacks && (
            <div className="mt-1 flex items-center gap-1 text-xs text-[var(--color-muted)]">
              <Info size={12} />{" "}
              {tr(
                "upload_zip_explainer",
                "Decompressed on your computer and streamed in — files land already extracted on the PS5.",
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/** Lets the user choose what happens to an archive: unpacked into a
 *  folder named after it, unpacked straight into the destination, or sent
 *  as the file it is (#645). Shows a live preview of the resulting path for
 *  each choice so the outcome is unambiguous before they upload. With
 *  nothing chosen (the archive's listing could not tell) it asks. */
function ArchiveExtractModeCard({
  mode,
  detecting = false,
  canUnpack = true,
  canSendAsIs = true,
  onChange,
  destinationVolume,
  destinationSubpath,
  sourcePath,
}: {
  mode: ArchiveMode | null;
  /** The archive is still being read: no "choose" prompt yet. */
  detecting?: boolean;
  /** False when the archive couldn't be read: it can only be sent as it is. */
  canUnpack?: boolean;
  /** False for a volume of a multi-volume rar: alone it is not the archive. */
  canSendAsIs?: boolean;
  onChange: (m: ArchiveMode) => void;
  destinationVolume: string | null;
  destinationSubpath: string;
  sourcePath: string;
}) {
  const tr = useTr();
  // The archive's own extension, so the copy reads ".rar"/".7z"/".zip" instead
  // of a hardcoded ".zip" that was wrong for the other two formats.
  const ext = archiveExtension(sourcePath) ?? tr("upload_archive_word", "archive");
  const subfolderDest = resolveUploadDest(
    destinationVolume,
    destinationSubpath,
    sourcePath,
    true,
    true,
  ).dest;
  const flatDest = resolveUploadDest(
    destinationVolume,
    destinationSubpath,
    sourcePath,
    true,
    false,
  ).dest;
  const asIsDest = resolveUploadDest(
    destinationVolume,
    destinationSubpath,
    sourcePath,
  ).dest;

  const options: {
    value: ArchiveMode;
    label: string;
    desc: string;
    preview: string;
  }[] = [
    {
      value: "subfolder",
      label: tr(
        "upload_archive_extract_subfolder_label",
        "Put everything in a new folder named after the archive",
      ),
      desc: tr(
        "upload_archive_extract_subfolder_desc",
        "Creates that folder in the destination and extracts the files inside it. Best for a plain archive of loose game files.",
      ),
      preview: `${subfolderDest}/…`,
    },
    {
      value: "flat",
      label: tr(
        "upload_archive_extract_flat_label",
        "Extract the contents straight into the destination",
      ),
      desc: tr(
        "upload_archive_extract_flat_desc",
        { ext },
        "Drops the files directly into the destination with no wrapper folder. Choose this when the {ext} already contains the game's own folder (e.g. CUSA12345/).",
      ),
      preview: `${flatDest}/…`,
    },
    {
      value: "as-is",
      label: tr(
        "upload_archive_send_as_is_label",
        undefined,
        "Send the archive as it is (don't unpack)",
      ),
      desc: tr(
        "upload_archive_send_as_is_desc",
        { ext },
        "Copies the {ext} file itself to the PS5. Choose this for a jailbreak update, payloads or anything else that expects the archive.",
      ),
      preview: asIsDest,
    },
  ];

  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      <div className="mb-3 flex items-center gap-2 text-sm font-medium">
        <FileArchive size={16} className="text-[var(--color-muted)]" />
        {tr(
          "upload_archive_extract_heading",
          { ext },
          "What should happen to this {ext}?",
        )}
      </div>
      {!mode && !detecting && (
        <div
          className="mb-3 flex items-start gap-1.5 text-xs text-[var(--color-warn)]"
          data-testid="archive-choose"
        >
          <AlertTriangle size={14} className="mt-px shrink-0" />
          {tr(
            "upload_archive_choose",
            undefined,
            "Couldn't tell what this archive holds. Choose whether to unpack it on the PS5 or send it as it is.",
          )}
        </div>
      )}
      <div className="flex flex-col gap-2">
        {options.map((opt) => {
          const selected = mode === opt.value;
          const disabled =
            (!canUnpack && opt.value !== "as-is") || (!canSendAsIs && opt.value === "as-is");
          return (
            <button
              key={opt.value}
              type="button"
              disabled={disabled}
              data-testid={`archive-mode-${opt.value}`}
              onClick={() => onChange(opt.value)}
              className={
                "flex items-start gap-3 rounded-[var(--radius-card)] border p-3.5 text-start transition-colors disabled:cursor-not-allowed disabled:opacity-50 " +
                (selected
                  ? "border-[color-mix(in_srgb,var(--color-accent)_45%,transparent)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] ring-1 ring-[color-mix(in_srgb,var(--color-accent)_30%,transparent)]"
                  : "border-[var(--color-border)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-raised)]")
              }
            >
              <span
                className={
                  "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border " +
                  (selected
                    ? "border-[color-mix(in_srgb,var(--color-accent)_40%,transparent)]"
                    : "border-[var(--color-border)]")
                }
              >
                {selected && (
                  <span className="h-2 w-2 rounded-full bg-[var(--color-accent)]" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-[var(--color-text)]">
                  {opt.label}
                </span>
                <span className="mt-0.5 block text-xs text-[var(--color-muted)]">
                  {opt.desc}
                </span>
                <span className="mt-1 block truncate font-mono text-xs text-[var(--color-muted)]">
                  {tr("upload_zip_extract_lands_at", "Lands at:")}{" "}
                  <span className="text-[var(--color-text)]">
                    {opt.preview}
                  </span>
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** Wrapper that pulls `host` from the connection store and adapts the
 *  Upload screen's exclude shape to FolderDiffPanel's API. Renders
 *  null when the inputs aren't sufficient (no host, no destination,
 *  not a folder upload) — keeps Step2Options' main render clean. */
function FolderDiffSlot({
  source,
  destinationVolume,
  destinationSubpath,
  excludes,
}: {
  source: PickedSource;
  destinationVolume: string;
  destinationSubpath: string;
  excludes: { pattern: string; enabled: boolean }[];
}) {
  const host = useConnectionStore((s) => s.host);
  if (source.kind !== "folder" && source.kind !== "game-folder") return null;
  if (!host?.trim()) return null;
  // The diff walks the source on local disk; a folder on a saved server uploads in full.
  if (isRemotePath(source.path)) return null;
  const leaf =
    source.path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
  const dest =
    `${destinationVolume}` +
    (destinationSubpath ? `/${destinationSubpath}` : "") +
    `/${leaf}`;
  const enabledPatterns = excludes
    .filter((e) => e.enabled)
    .map((e) => e.pattern);
  return (
    <FolderDiffPanel
      srcDir={source.path}
      destRoot={dest}
      transferAddr={consoleAddr(host.trim())}
      excludes={enabledPatterns}
    />
  );
}

/** The upload speed limit, the same stored value and wording as the
 *  control in Settings → Uploads. 0 = no limit. The engine holds every lane
 *  of a job to it together. */
export function BandwidthCard() {
  const tr = useTr();
  const cap = useUploadSettingsStore((s) => s.bandwidthCapMbps);
  const setCap = useUploadSettingsStore((s) => s.setBandwidthCapMbps);
  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      <div className="flex items-center gap-2">
        <label htmlFor="upload-bw-cap" className="text-sm font-medium">
          {tr("bandwidth_cap_label", undefined, "Upload speed limit")}
        </label>
        <Input
          id="upload-bw-cap"
          type="number"
          block={false}
          className="w-20"
          min={0}
          step={0.5}
          // Empty for no limit, as in Settings: with "0" here React put a 0 back into a box
          // being typed in (a "." alone reads as empty), so ".5" over a limit became "05": 5.
          value={cap || ""}
          inputMode="decimal"
          onChange={(e) => {
            const n = parseFloat(e.target.value);
            setCap(isFinite(n) && n > 0 ? n : 0);
          }}
          placeholder="0"
        />
        <span className="text-xs text-[var(--color-muted)]">
          {tr("upload_unit_mbs", "MiB/s")}
        </span>
        {cap > 0 && (
          <button
            type="button"
            onClick={() => setCap(0)}
            className="text-xs text-[var(--color-muted)] underline-offset-2 hover:underline"
          >
            {tr("bandwidth_cap_clear", undefined, "remove limit")}
          </button>
        )}
      </div>
      <p className="mt-1 text-xs text-[var(--color-muted)]">
        {cap > 0
          ? tr(
              "bandwidth_cap_on_hint_v2",
              { n: cap },
              `All uploads together are held to about ${cap} MiB/s, from the next upload started. Set to 0 to remove the limit.`,
            )
          : tr(
              "bandwidth_cap_off_hint_v3",
              undefined,
              "No limit. Set one if uploads saturate your Wi-Fi/LAN and make other devices lag. It applies to every upload, from Upload & Install, the queue and Files, from the next one started.",
            )}
      </p>
    </section>
  );
}

function MountAfterUploadCard({
  checked,
  onChange,
  readOnly,
  onChangeReadOnly,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  readOnly: boolean;
  onChangeReadOnly: (on: boolean) => void;
}) {
  const tr = useTr();
  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      <Toggle
        checked={checked}
        onChange={(c) => onChange(c)}
        label={
          <div>
            <div className="font-medium">
              {tr("upload_mount_after_title", "Mount after upload")}
            </div>
            <div className="mt-0.5 text-xs text-[var(--color-muted)]">
              {tr(
                "upload_mount_after_desc2",
                "Mounts the image once it is on the PS5, so its files can be used. Its row in the queue then offers to add the game to the home screen.",
              )}
            </div>
          </div>
        }
      />

      {/* Sub-toggle: read-only mode. Visible (greyed when mount-after-upload
          is off) so users can see the option exists. Default on — keeps the
          PS5 from silently writing save-data back into the image and
          corrupting it on next mount. */}
      <Toggle
        className={`mt-3 ms-6 ${checked ? "" : "opacity-50"}`}
        checked={readOnly}
        disabled={!checked}
        onChange={(c) => onChangeReadOnly(c)}
        label={
          <div>
            <div className="font-medium">
              {tr("upload_mount_readonly_title", "Mount read-only")}
            </div>
            <div className="mt-0.5 text-xs text-[var(--color-muted)]">
              {tr(
                "upload_mount_readonly_desc",
                "Recommended. Prevents the PS5 from writing save data into the image (which would silently corrupt the file on disk and break re-mount). Turn it off when you intend to edit the image — replacing files, adding DLC, or applying a backport patch — and remember those edits are permanent.",
              )}
            </div>
          </div>
        }
      />
    </section>
  );
}

/** Path-suffix presets corresponding to established on-disk conventions
 *  under any writable storage root. Subpaths match what third-party
 *  managers already look for, so uploads appear where users expect —
 *  but hint copy stays neutral and describes the destination in plain
 *  "what goes here" terms rather than naming specific managers. */
const DESTINATION_PRESETS: {
  label: string;
  subpath: string;
  hintKey: string;
  hintFallback: string;
}[] = [
  // homebrew is first because it's the community-standard scan path
  // — most PS5 game scanners read from <volume>/homebrew, so files
  // landed here are auto-discoverable.
  {
    label: "homebrew",
    subpath: "homebrew",
    hintKey: "upload_preset_homebrew_hint",
    hintFallback: "Homebrew apps & games (recommended)",
  },
  // etaHEN's app loader scans <volume>/etaHEN/games — common for users who
  // jailbreak via etaHEN/Backpork and launch from there. Requested by users.
  {
    label: "etaHEN/games",
    subpath: "etaHEN/games",
    hintKey: "upload_preset_etahen_hint",
    hintFallback: "etaHEN game folder (etaHEN app loader scans here)",
  },
  {
    label: "exfat",
    subpath: "exfat",
    hintKey: "upload_preset_exfat_hint",
    hintFallback:
      "A folder for disk images. It does not turn a game folder into an image.",
  },
  {
    label: "ps5upload",
    subpath: "ps5upload",
    hintKey: "upload_preset_ps5upload_hint",
    hintFallback: "Tool-specific generic folder",
  },
];

function DestinationCard({
  volume,
  subpath,
  onChange,
  resolvedDest,
  availableVolumes,
  gameFolder = false,
  missing = null,
  size = null,
}: {
  volume: string;
  subpath: string;
  onChange: (v: string | null, s?: string) => void;
  /** The fully-resolved on-PS5 path (`<volume>/<subpath>/<source-name>`)
   *  as surfaced to the user so they see exactly where the source will
   *  land — catches preset + typo mistakes before the upload starts. */
  resolvedDest: string;
  /** Live list of writable volumes from FS_LIST_VOLUMES. Drives the
   *  dropdown so users see every mount point the PS5 actually exposes
   *  (e.g. `/mnt/ext1`, multiple USB drives, ps5upload-mounted images)
   *  rather than a hardcoded short list. Empty when host isn't set or
   *  the payload isn't reachable yet. */
  availableVolumes: Volume[];
  /** A local game folder, which "Or send it as one game image" above can
   *  turn into an image; sending it to the exfat folder does not. */
  gameFolder?: boolean;
  /** The drive chosen before, when it is not there now and `volume` stands in for it. */
  missing?: string | null;
  /** Bytes the source takes on the PS5, when known: says whether it fits. */
  size?: number | null;
}) {
  const tr = useTr();
  const activePreset = DESTINATION_PRESETS.find((p) => p.subpath === subpath);
  const [ownFolders, setOwnFolders] = useState(readUploadFolders);
  const folder = cleanFolder(subpath);
  const canSave = canSaveFolder(subpath, ownFolders, DESTINATION_PRESETS.map((p) => p.subpath));
  // Trust the payload when it answers: it already filters to writable
  // non-placeholder volumes (see the upstream filter where
  // availableVolumes is set). Hardcoded roots are only a placeholder
  // for the brief window before the probe completes — surfacing them
  // afterwards re-introduces phantom mount points like /mnt/ext0 when
  // nothing is plugged into that slot, which contradicts the Volumes
  // screen and lets the user pick a destination the upload will fail
  // on.
  const FALLBACK_VOLUMES = ["/data", "/mnt/ext0", "/mnt/usb0"];
  const listed = availableVolumes.length > 0 ? availableVolumes.map((v) => v.path) : FALLBACK_VOLUMES;
  // The drive in use is always one of the options (a console can list /user for internal storage).
  const dropdownPaths = [...new Set([...listed, volume])].sort();
  // Build a {path → likely-to-fit bytes} map so we can show "/mnt/ext1 (room for
  // about 450 GiB)" inline. Only when we actually got the live list back.
  //
  // Deliberately what is LIKELY TO FIT, not raw free_bytes. On internal storage
  // the PS5 holds back more as data is written, so free_bytes overstates what an
  // upload can use: a FW 12.00 report showed /data advertising 143 GB free while
  // only ~63 GB was writable, and the 118 GiB upload it green-lit died at 53%
  // after 17 minutes. It is an estimate ("about"): the PS5's own Storage screen
  // can show less still (#944), and nothing here knows that figure.
  const usableBytesByPath = new Map<string, number>();
  for (const v of availableVolumes) {
    // What is likely to fit, which on internal storage is less than what is allocatable.
    usableBytesByPath.set(v.path, volumeLikelyFitsBytes(v));
  }
  const formatUsable = (bytes: number) =>
    tr("upload_dest_room", { size: formatBytes(bytes) }, "room for about {size}");

  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      <div className="mb-3 flex items-center gap-2 text-sm font-semibold">
        <HardDrive size={14} />
        {tr("upload_dest_card_title", "Destination")}
      </div>

      <div className="mb-3 flex items-center gap-2 text-sm">
        <Select
          block={false}
          value={volume}
          aria-label={tr("upload_dest_drive_label", undefined, "Drive")}
          onChange={(e) => onChange(e.target.value)}
          options={[]}
        >
          {dropdownPaths.map((p) => {
            const usable = usableBytesByPath.get(p);
            return (
              <option key={p} value={p}>
                {usable !== undefined ? `${p} (${formatUsable(usable)})` : p}
              </option>
            );
          })}
        </Select>
        <span className="text-[var(--color-muted)]">/</span>
        <Input
          block={false}
          className="flex-1"
          value={subpath}
          aria-label={tr("upload_dest_subpath_label", undefined, "Folder on the drive")}
          onChange={(e) => onChange(volume, e.target.value)}
        />
      </div>

      {missing && (
        <p className="mb-2 text-xs text-[var(--color-warn)]" data-testid="upload-dest-missing">
          {tr(
            "upload_dest_missing",
            { drive: missing, volume },
            "{drive} isn't there right now, so this goes to {volume}.",
          )}
        </p>
      )}
      <FitLine size={size} volume={volume} volumes={availableVolumes} onPick={(v) => onChange(v)} />

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs text-[var(--color-muted)]">
          {tr("upload_dest_presets", "Presets:")}
        </span>
        {DESTINATION_PRESETS.map((p) => {
          const active = subpath === p.subpath;
          return (
            <button
              key={p.subpath}
              type="button"
              onClick={() => onChange(volume, p.subpath)}
              title={tr(p.hintKey, p.hintFallback)}
              aria-pressed={active}
              className="chip px-3 py-1 text-xs"
            >
              {p.label}
            </button>
          );
        })}
        {/* The person's own folders (#986), each with its Remove. */}
        {ownFolders.map((f) => (
          <span key={f} className="inline-flex max-w-full items-center" data-testid="upload-own-folder">
            <button
              type="button"
              onClick={() => onChange(volume, f)}
              title={f}
              aria-pressed={folder === f}
              className="chip min-w-0 truncate px-3 py-1 text-xs"
            >
              {f}
            </button>
            <button
              type="button"
              onClick={() => setOwnFolders(removeUploadFolder(f))}
              title={tr("upload_dest_folder_remove", { folder: f }, "Remove {folder} from your folders")}
              aria-label={tr("upload_dest_folder_remove", { folder: f }, "Remove {folder} from your folders")}
              className="chip shrink-0 px-2 py-1 text-xs"
            >
              <X size={12} />
            </button>
          </span>
        ))}
        {canSave && (
          <button
            type="button"
            onClick={() => setOwnFolders(saveUploadFolder(subpath))}
            className="chip inline-flex items-center gap-1 px-3 py-1 text-xs"
            data-testid="upload-save-folder"
          >
            <Plus size={12} />
            {tr("upload_dest_folder_save", undefined, "Save this folder")}
          </button>
        )}
      </div>
      {/* The hint as text, not only a tooltip: a phone has no hover. */}
      {activePreset && (
        <p className="mt-1.5 text-xs text-[var(--color-muted)]">
          {tr(activePreset.hintKey, activePreset.hintFallback)}
        </p>
      )}
      {gameFolder && isImageFolder(subpath) && (
        <p className="mt-2 rounded-[var(--radius-card)] bg-[var(--color-warn-soft)] px-3 py-2 text-xs text-[var(--color-text)]">
          {tr(
            "upload_dest_image_folder_note",
            undefined,
            'This game folder will arrive in the exfat folder as a folder. To send it as an .exfat image, use "Or send it as one game image" above.',
          )}
        </p>
      )}

      <div className="rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface)] mt-3 p-2.5">
        <div className="text-xs uppercase tracking-wide text-[var(--color-muted)]">
          {tr("upload_dest_final_path", "Final path on PS5")}
        </div>
        <div className="mt-0.5 break-all font-mono text-xs text-[var(--color-text)]">
          {resolvedDest}
        </div>
      </div>
      <p className="mt-2 text-xs text-[var(--color-muted)]">
        {tr(
          "upload_dest_will_create",
          "If the destination folder doesn't exist yet on the PS5, it will be created when you start the upload.",
        )}
      </p>
    </section>
  );
}

/** Whether the source fits on the chosen drive, and a switch to one with room when it does not.
 *  Says, never blocks: what an earlier try left there isn't counted, and the size is an estimate. */
function FitLine({
  size,
  volume,
  volumes,
  onPick,
}: {
  size: number | null;
  volume: string;
  volumes: Volume[];
  onPick: (volume: string) => void;
}) {
  const tr = useTr();
  const fit = fitOnDrive(size, volume, volumes);
  if (!fit) return null;
  return (
    <div
      data-testid="upload-fit"
      className={`mb-2 flex flex-wrap items-center gap-2 text-xs ${
        fit.verdict === "ok" ? "text-[var(--color-muted)]" : "text-[var(--color-warn)]"
      }`}
    >
      <span>
        {fit.verdict === "ok"
          ? tr("upload_fit_ok", { size: formatBytes(size ?? 0) }, "{size}: fits on this drive.")
          : fit.verdict === "warn"
            ? tr("fs_move_tight", undefined, "It may not fit: the PS5 holds back more space as it writes.")
            : tr("upload_fit_short", { short: formatBytes(fit.shortBy) }, "{short} too big for this drive.")}
      </span>
      {fit.better && (
        <Button size="sm" variant="secondary" onClick={() => onPick(fit.better!)} data-testid="upload-fit-switch">
          {tr("upload_fit_switch", { drive: fit.better }, "Use {drive}, which has room")}
        </Button>
      )}
    </div>
  );
}

function ExcludesCard({
  mode,
  excludes,
  onSetMode,
  onToggle,
  onAdd,
  onRemove,
}: {
  mode: ExcludeMode;
  excludes: { pattern: string; enabled: boolean }[];
  onSetMode: (m: ExcludeMode) => void;
  onToggle: (p: string) => void;
  onAdd: (p: string) => void;
  onRemove: (p: string) => void;
}) {
  const tr = useTr();
  const [draft, setDraft] = useState("");
  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      <h2 className="mb-3 text-sm font-semibold">
        {tr("upload_files_to_upload", "Files to upload")}
      </h2>

      <div className="mb-3 grid gap-2 sm:grid-cols-2">
        <ModeRadio
          label={tr("upload_include_all_files", "Include all files")}
          hint={tr("upload_mode_all_hint", "Default. Nothing is filtered.")}
          checked={mode === "all"}
          onCheck={() => onSetMode("all")}
        />
        <ModeRadio
          label={tr("upload_apply_exclude_rules", "Apply exclude rules")}
          hint={tr(
            "upload_mode_rules_hint",
            "Skip junk files and anything you add below.",
          )}
          checked={mode === "rules"}
          onCheck={() => onSetMode("rules")}
        />
      </div>

      {mode === "rules" && (
        <div>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {excludes.map((rule) => (
              <div
                key={rule.pattern}
                className="flex items-center gap-2 text-sm"
              >
                <Toggle
                  className="min-w-0 flex-1"
                  checked={rule.enabled}
                  onChange={() => onToggle(rule.pattern)}
                  label={
                    <code className="block rounded bg-[var(--color-surface-3)] px-1.5 py-0.5 text-xs">
                      {rule.pattern}
                    </code>
                  }
                />
                <button
                  type="button"
                  onClick={() => onRemove(rule.pattern)}
                  className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]"
                  title={tr("upload_exclude_remove", { pattern: rule.pattern }, "Remove {pattern}")}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
          <form
            className="mt-3 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (draft.trim()) {
                onAdd(draft);
                setDraft("");
              }
            }}
          >
            <Input
              block={false}
              className="flex-1"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={tr(
                "upload_add_pattern_placeholder",
                "Add pattern (e.g. *.log)",
              )}
            />
            <button
              type="submit"
              disabled={!draft.trim()}
              className="rounded-full border shadow-[var(--edge-highlight),var(--shadow-1)] hover:bg-[var(--color-float)] border-[var(--glass-edge)] bg-[var(--color-surface-raised)] flex items-center gap-1 px-3 py-1.5 text-xs disabled:opacity-50"
            >
              <Plus size={12} />
              {tr("upload_exclude_add", "Add")}
            </button>
          </form>
        </div>
      )}
    </section>
  );
}

function ModeRadio({
  label,
  hint,
  checked,
  onCheck,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onCheck: () => void;
}) {
  return (
    <label
      className={clsx(
        "cursor-pointer rounded-[var(--radius-field)] border px-3.5 py-2.5 text-sm transition-colors",
        checked
          ? "border-[color-mix(in_srgb,var(--color-accent)_40%,transparent)] bg-[var(--color-surface-3)]"
          : "border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-muted)]",
      )}
    >
      <div className="flex items-center gap-2">
        <input
          type="radio"
          checked={checked}
          onChange={onCheck}
          className="accent-[var(--color-accent)]"
        />
        <span className="font-medium">{label}</span>
      </div>
      <div className="mt-0.5 ps-6 text-xs text-[var(--color-muted)]">
        {hint}
      </div>
    </label>
  );
}

// Suppress an "unused" warning for the SourceKind re-export in the file —
// we only re-import the type for clarity above.
export type { SourceKind };

/**
 * Warning card shown at the top of Upload when the PS5 payload isn't
 * currently reachable. Appears for `payloadStatus !== "up"` — covers
 * both "never connected" (user navigated straight to Upload) and
 * "payload was up but dropped" (network toggle, crash).
 *
 * A button sends the user back to Connection to resolve. This is
 * softer than an outright "Upload disabled" block — the upload flow
 * still lets you set up a drop and tweak excludes; it just tells you
 * the actual transfer won't work until the PS5 is listening.
 */
function PayloadReadinessBanner() {
  const tr = useTr();
  const status = useConnectionStore((s) => s.payloadStatus);
  const power = useConnectionStore((s) => s.power);
  const helperTooOld = useConnectionStore((s) => s.helperTooOld);
  const host = useConnectionStore((s) => s.host);
  const redeployWhy = useRedeployWhy(host);
  const wake = useConsoleWake(host);
  const navigate = useNavigate();
  if (status === "up") return null;
  // Asleep is not a fault: say so calmly, and that queued uploads wait for the wake.
  if (status === "down" && power === "rest") {
    return (
      <div
        role="status"
        data-testid="upload-rest-mode"
        className="mb-4 flex items-start gap-3 rounded-[var(--radius-card)] border border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-accent-soft)] px-4 py-3 text-sm"
      >
        <Moon
          size={16}
          className="mt-0.5 shrink-0 text-[var(--color-accent-bright)]"
          aria-hidden
        />
        <div className="min-w-0">
          <div className="font-semibold">
            {tr("gate_rest_title", undefined, "Your PS5 is in rest mode")}
          </div>
          <div className="mt-0.5 text-[var(--color-muted)]">
            {tr(
              "upload_rest_detail2",
              undefined,
              "Uploads and installs wait for it to wake and carry on by themselves once the helper is back.",
            )}
          </div>
          {wake.error && <div className="mt-1 text-xs text-[var(--color-bad)]">{wake.error}</div>}
        </div>
        {wake.canWake && (
          <Button
            variant="secondary"
            size="sm"
            className="ms-auto shrink-0"
            loading={wake.busy}
            onClick={() => void wake.wake()}
            data-testid="upload-rest-wake"
          >
            {wake.canSignIn
              ? tr("power_action_wake_signin", undefined, "Wake & sign in")
              : tr("power_action_wake", undefined, "Wake")}
          </Button>
        )}
      </div>
    );
  }
  // "Helper" (not "payload") — the ps5upload ELF is called the Helper
  // everywhere on Connection/Dashboard; "payload" here meant the same
  // thing but collided with the separate Payloads catalog. And these were
  // raw English in an otherwise fully-translated screen.
  // A helper runs, but one too old for this app (#877): say so, not "isn't reachable".
  const tooOld = showsHelperTooOld({ payloadStatus: status, helperTooOld });
  const oldText = tooOld ? helperTooOldText(tr) : null;
  // What the last check said, not always "isn't reachable" (12.6.15): a console that does not
  // answer at all is off or elsewhere, and the reconnect loop's own reason (just started, a
  // helper it cannot use, its loader closed, a limit) says what happens next.
  const notAnswering = status === "down" && power === "unreachable";
  const whyText = status === "down" ? redeployWhyText(tr, redeployWhy) : null;
  const title = oldText
    ? oldText.title
    : notAnswering
      ? tr("gate_not_answering_title", undefined, "Your PS5 isn't answering")
      : status === "down"
        ? tr("upload_helper_down", undefined, "PS5 helper isn't reachable")
        : tr("upload_helper_unknown", undefined, "PS5 helper status unknown");
  const detail = oldText
    ? oldText.detail
    : whyText
      ? whyText
      : notAnswering
        ? tr(
            "upload_console_not_answering",
            undefined,
            "It is off, on another network, or in rest mode with its network features off. Uploads wait until it answers.",
          )
        : status === "down"
          ? tr(
              "upload_helper_down_detail_v2",
              undefined,
              "Uploads will fail until the helper is running. Send it from here, or open Connection to check the console's address.",
            )
          : tr(
              "upload_helper_unknown_detail",
              undefined,
              "We haven't confirmed your PS5 is running the helper yet. Set your IP and send the helper on the Connection screen first.",
            );
  return (
    <div className="mb-4">
      <WarningCard
        title={title}
        detail={detail}
        action={
          <div className="flex flex-wrap items-start gap-2">
            <SendHelperButton size="sm" />
            <Button
              variant="secondary"
              size="sm"
              onClick={() => navigate("/connection")}
            >
              {tr("upload_go_to_connection", "Go to Connection")}
            </Button>
          </div>
        }
      />
    </div>
  );
}

/** A picked game's title, linked to its game page when it carries a title ID. */
function GameTitleLink({ id, title }: { id: string | null; title: string }) {
  if (!id || !hasTitleId(id)) return <>{title}</>;
  return (
    <Link to={gamePath(id)} className="hover:underline">
      {title}
    </Link>
  );
}
