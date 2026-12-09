import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { HardDrive, FileArchive, Unplug, RefreshCw, PackageCheck, PieChart, Pencil } from "lucide-react";
import { filesViewLink } from "../FileSystem/filesViews";

import { useConnectionStore } from "../../state/connection";
import {
  fetchHwStorage,
  fsUnmount,
  volumeLikelyFitsBytes,
  type Volume,
} from "../../api/ps5";
import {
  PageHeader,
  EmptyState,
  ErrorCard,
  Button,
  ConnectionGate,
  Badge,
  ProgressBar,
  Input,
} from "../../components";
// Direct import to avoid the barrel's circular-dep warning at build.
import { useConfirm } from "../../components/ConfirmDialog";
import { humanizePs5Error } from "../../lib/humanizeError";
import { useTr } from "../../state/lang";
import { formatBytes } from "../../lib/format";
import { hostOf, transferAddr } from "../../lib/addr";
import { useStaleHostGuard } from "../../lib/staleHostGuard";
import { isInternalVolume, usePkgStorageStore } from "../../lib/pkgStorage";
import { saveFsLastPath } from "../../lib/fsLastPath";
import { canEjectUsb, useUsbEject } from "../../lib/useUsbEject";
import { refreshVolumesAfterChange, useConsoleVolumes } from "../../state/volumes";
import { KeptByApp } from "./KeptByApp";
import { canNameDrive, DRIVE_NAME_MAX, needsDriveMarker, setDriveName } from "../../lib/driveNames";

/** Path prefix for volumes our FS_MOUNT creates. Showing an Unmount
 *  button only for these keeps us from accidentally offering to
 *  unmount /data or /mnt/ext0 — the payload rejects that anyway,
 *  but hiding the button avoids a confusing error. Must match
 *  FS_MOUNT_BASE in payload/src/runtime.c. */
const PS5UPLOAD_MOUNT_PREFIX = "/mnt/ps5upload/";

// Volume cards use formatBytes (IEC GiB/TiB) like every other size in the
// app, so a drive's free space reads the same here as on Files and Upload.

export default function VolumesScreen() {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const guard = useStaleHostGuard();
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const navigate = useNavigate();
  // The drives come from the slot every screen shares (state/volumes): what this screen shows
  // as free is what Files and Upload show (#944). Read on open, on coming back into view,
  // on Refresh, and when a job on the console ends.
  const drives = useConsoleVolumes(host, payloadStatus === "up");
  // A reading that could not be renewed is not shown as the drives' state: the error is.
  const volumes = drives.error ? null : drives.volumes;
  const loading = drives.loading;
  // What the console keeps back of its internal storage for its own use (a fact the console
  // reports; nothing is derived from it). Null = not reported.
  const [consoleKept, setConsoleKept] = useState<number | null>(null);
  // An unmount or an eject that failed. A failed read of the drives is the slot's own error.
  const [actionError, setActionError] = useState<string | null>(null);
  // Through the shared humanizer, so a transient `fs_list_volumes_getmntinfo_failed` reads
  // as something to retry and not as a raw internal string.
  const error = actionError ?? (drives.error ? humanizePs5Error(drives.error) : null);
  const setError = setActionError;
  const [unmountingPath, setUnmountingPath] = useState<string | null>(null);
  // This console's default drive for install packages (null = internal).
  const packageDrive = usePkgStorageStore((s) => (host ? s.defaults[hostOf(host)] ?? null : null));
  const setPackageDrive = usePkgStorageStore((s) => s.setDefault);
  // Native window.confirm() is a no-op in Tauri's webview; use the
  // in-tree modal instead (see ConfirmDialog.tsx).
  const { confirm: confirmDialog, dialog: confirmDialogNode } = useConfirm();

  const refresh = useCallback(async () => {
    if (!host?.trim()) return;
    setActionError(null);
    await refreshVolumesAfterChange(host);
  }, [host]);

  // Measured with each reading of the drives, so the line under the bar is as old as the bar.
  // Best effort: a helper without the storage summary just shows no "kept" line.
  const drivesReadAt = drives.loadedAtMs;
  useEffect(() => {
    if (!host?.trim() || drivesReadAt === null || payloadStatus !== "up") return;
    const probe = guard.capture();
    let live = true;
    fetchHwStorage(transferAddr(probe.host))
      .then((hw) => {
        if (live && !probe.isStale()) setConsoleKept(hw.user_reserved_bytes > 0 ? hw.user_reserved_bytes : null);
      })
      .catch(() => {
        if (live && !probe.isStale()) setConsoleKept(null);
      });
    return () => {
      live = false;
    };
  }, [host, drivesReadAt, guard, payloadStatus]);

  const { eject: handleEject, ejectingPath, dialog: ejectDialogNode } = useUsbEject({
    onEjected: () => refresh(),
    onError: setError,
  });

  const handleUnmount = async (mountPoint: string) => {
    if (!host?.trim()) return;
    // Capture the target console BEFORE the confirm dialog, which the user
    // can sit on for any length of time. Without this, switching the active
    // PS5 while the dialog is open would fire the unmount against the live
    // `host` and surprise the user; the guard makes us act on the captured
    // console and bail entirely if they switched away.
    const probe = guard.capture();
    const ok = await confirmDialog({
      title: tr(
        "volumes_unmount_confirm_title",
        { path: mountPoint },
        `Unmount ${mountPoint}?`,
      ),
      message: tr(
        "volumes_unmount_confirm_body",
        undefined,
        "Anything reading files from this mount will break until you remount the image.",
      ),
      confirmLabel: tr("unmount", undefined, "Unmount"),
      destructive: true,
    });
    if (!ok) return;
    if (probe.isStale()) return;
    setUnmountingPath(mountPoint);
    setError(null);
    try {
      await fsUnmount(transferAddr(probe.host), mountPoint);
      if (probe.isStale()) return;
      await refresh();
    } catch (e) {
      if (probe.isStale()) return;
      const raw = e instanceof Error ? e.message : String(e);
      // Humanize like refresh() — a raw `fs_unmount_busy` code isn't
      // actionable to the user.
      setError(humanizePs5Error(raw) || raw);
    } finally {
      setUnmountingPath(null);
    }
  };

  const { storageDrives, mountedImages } = useMemo(() => {
    const storage: Volume[] = [];
    const mounted: Volume[] = [];
    for (const v of volumes ?? []) {
      // Pre-2.2.36 we split by `/mnt/ps5upload/` prefix, which broke
      // categorization for user-chosen mount points (added 2.2.25).
      // The truthful signal that a volume is one of our image
      // mounts is `source_image` — the payload sets it for every
      // image we attach via fs_mount, regardless of where it lands
      // on the filesystem. Falling back to the legacy prefix keeps
      // older payload firmwares (which may not echo source_image)
      // categorising correctly.
      const isOurMount =
        Boolean(v.source_image) || v.path.startsWith(PS5UPLOAD_MOUNT_PREFIX);
      if (isOurMount) {
        mounted.push(v);
      } else {
        storage.push(v);
      }
    }
    return { storageDrives: storage, mountedImages: mounted };
  }, [volumes]);

  // The drives ps5upload may have written its own folders to: writable ones, and internal
  // storage once however many mount points it shows under.
  const keptDrives = useMemo(() => {
    const out: string[] = [];
    let internalSeen = false;
    for (const v of storageDrives) {
      if (!v.writable || v.is_placeholder) continue;
      if (isInternalVolume(v.path)) {
        if (internalSeen) continue;
        internalSeen = true;
      }
      out.push(v.path);
    }
    return out;
  }, [storageDrives]);

  return (
    <div className="app-page">
      {confirmDialogNode}
      {ejectDialogNode}
      <PageHeader
        icon={HardDrive}
        title={tr("volumes", undefined, "Volumes")}
        loading={loading}
        description={tr(
          "volumes_description",
          undefined,
          "Storage drives and any disk images currently mounted on your PS5.",
        )}
        right={
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RefreshCw size={12} />}
            onClick={refresh}
            disabled={loading || !host?.trim()}
            loading={loading}
          >
            {tr("refresh", undefined, "Refresh")}
          </Button>
        }
      />

      {/* Gate the body on a reachable payload, like every other Browse
          screen — otherwise a disconnected user was stranded on a "waiting…"
          message with no way to act. The gate offers a Set-up-connection CTA. */}
      <ConnectionGate require="payload">
        {error && (
          <div className="mb-4">
            <ErrorCard
              title={tr(
                "volumes_read_error",
                undefined,
                "Couldn't read volumes",
              )}
              detail={error}
              action={
                <Button variant="secondary" size="sm" onClick={() => void refresh()}>
                  {tr("volumes_retry", undefined, "Retry")}
                </Button>
              }
            />
          </div>
        )}

        {volumes && volumes.length === 0 && (
          <EmptyState
            icon={HardDrive}
            size="hero"
            title={tr("volumes_empty_title", undefined, "No volumes visible")}
            message={tr(
              "volumes_empty_message",
              undefined,
              "The payload didn't return any writable drives. Make sure it's loaded and your PS5 has storage attached.",
            )}
          />
        )}

        {/* Mounted images section — deliberately at the top since this
          is the more actionable / transient set of volumes. Users
          typically open Volumes to unmount something or confirm a
          mount succeeded, not to inspect permanent drives. */}
        {mountedImages.length > 0 && (
          <section className="mb-6">
            <header className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
              <FileArchive size={13} />
              {tr(
                "volumes_mounted_disk_images",
                undefined,
                "Mounted disk images",
              )}
              <span className="text-xs text-[var(--color-muted)]">
                · {mountedImages.length}
              </span>
            </header>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {mountedImages.map((v) => (
                <MountedImageCard
                  key={v.path}
                  volume={v}
                  onUnmount={() => handleUnmount(v.path)}
                  unmounting={unmountingPath === v.path}
                  anyUnmountInFlight={unmountingPath !== null}
                />
              ))}
            </div>
          </section>
        )}

        {/* Storage drives — the persistent set: internal SSD, M.2,
          USB. Unmountable only if it's one of ours, which shouldn't
          happen in this section — kept read-only. */}
        {storageDrives.length > 0 && (
          <section>
            <header className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
              <HardDrive size={13} />
              {tr("volumes_storage_drives", undefined, "Storage drives")}
              <span className="text-xs text-[var(--color-muted)]">
                · {storageDrives.length}
              </span>
            </header>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {storageDrives.map((v) => (
                <StorageCard
                  key={`${v.path}\u0000${v.drive_id ?? ""}`}
                  volume={v}
                  packageDrive={packageDrive}
                  consoleKeptBytes={isInternalVolume(v.path) ? consoleKept : null}
                  onUseForPackages={() =>
                    host && setPackageDrive(host, isInternalVolume(v.path) ? null : v.path)
                  }
                  onEject={canEjectUsb(v.path) ? () => void handleEject(v.path) : undefined}
                  ejecting={ejectingPath === v.path}
                  onFreeUp={
                    v.is_placeholder ? undefined : () => navigate(filesViewLink("space", { path: v.path }))
                  }
                  onRename={
                    canNameDrive(v)
                      ? async (name) => {
                          if (!host?.trim()) return;
                          const probe = guard.capture();
                          await setDriveName(transferAddr(probe.host), v.drive_id ?? "", name, v.path);
                          if (!probe.isStale()) await refresh();
                        }
                      : undefined
                  }
                />
              ))}
            </div>
            <p className="mt-3 text-xs text-[var(--color-muted)]">
              {tr(
                "volumes_pkg_copies_hint",
                undefined,
                "What this choice does: “Upload & install” first copies the .pkg file onto the PS5, then installs from that copy. This only sets which drive holds those copies. It does not change where games are installed (the PS5 decides that in its own Storage settings), and “Stream & install” keeps no copy at all. If the chosen drive isn't connected, copies go to internal storage.",
              )}
            </p>
          </section>
        )}

        {host && keptDrives.length > 0 && (
          <KeptByApp
            host={host}
            drives={keptDrives}
            refreshKey={drivesReadAt ?? 0}
            confirm={confirmDialog}
            onOpenPath={(path) => {
              // `?path=`: Files reads its saved folder only when it mounts (see EditSessionBanner).
              saveFsLastPath(host, path);
              navigate(`/files?path=${encodeURIComponent(path)}`);
            }}
            onChanged={() => void refresh()}
            onOpenCleanup={() => navigate("/cleanup")}
          />
        )}
      </ConnectionGate>
    </div>
  );
}

/** Mounted disk image — accent border, prominent Unmount button,
 *  surfaces the backing .exfat/.ffpkg path so the user can always
 *  tell which file is feeding this mount. */
function MountedImageCard({
  volume: v,
  onUnmount,
  unmounting,
  anyUnmountInFlight,
}: {
  volume: Volume;
  onUnmount: () => void;
  unmounting: boolean;
  anyUnmountInFlight: boolean;
}) {
  const tr = useTr();
  const pct =
    v.total_bytes > 0
      ? Math.max(0, Math.min(100, 100 - (v.free_bytes / v.total_bytes) * 100))
      : 0;
  // Display name: legacy `/mnt/ps5upload/<leaf>` mounts strip the
  // prefix so the card shows just `<leaf>`. Custom-path mounts (e.g.
  // /data/homebrew/Mafia/) don't have that prefix — show the
  // basename of the mount point instead, falling back to the full
  // path if there's no basename to extract.
  const name = (() => {
    if (v.path.startsWith(PS5UPLOAD_MOUNT_PREFIX)) {
      return v.path.slice(PS5UPLOAD_MOUNT_PREFIX.length) || v.path;
    }
    const trimmed = v.path.replace(/\/+$/, "");
    const slash = trimmed.lastIndexOf("/");
    return slash >= 0 ? trimmed.slice(slash + 1) || trimmed : trimmed;
  })();
  return (
    <article className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--edge-highlight),var(--shadow-1)]">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{name}</div>
          <div className="mt-0.5 truncate font-mono text-xs text-[var(--color-muted)]">
            {v.path}
          </div>
          {v.source_image && (
            <div
              className="mt-2 truncate font-mono text-xs text-[var(--color-muted)]"
              title={v.source_image}
            >
              ← {v.source_image}
            </div>
          )}
        </div>
        {/* A read-write image mount is a live, editable game file. Badge it
            so nobody forgets which mode they picked minutes ago. */}
        {v.writable && (
          <Badge tone="warn" variant="soft" size="md">
            {tr("volumes_mounted_rw", undefined, "read-write")}
          </Badge>
        )}
        <Badge tone="accent" variant="soft" size="md">
          {tr("volumes_mounted", undefined, "mounted")}
        </Badge>
      </div>

      {v.total_bytes > 0 && (
        <div>
          <div className="mb-1 flex items-baseline justify-between text-xs text-[var(--color-muted)]">
            <span>
              {formatBytes(v.free_bytes)}{" "}
              {tr("volumes_free_of_mounted", undefined, "free of")}{" "}
              {formatBytes(v.total_bytes)}
            </span>
            <span className="tabular-nums">
              {pct.toFixed(0)}
              {tr("volumes_pct_used_mounted", undefined, "% used")}
            </span>
          </div>
          <ProgressBar size="sm" value={pct / 100} label={v.path} />
        </div>
      )}

      <div className="flex items-center justify-between gap-2 text-xs text-[var(--color-muted)]">
        <span>
          {v.fs_type} · {v.writable ? "rw" : "ro"}
        </span>
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<Unplug size={12} />}
          onClick={onUnmount}
          disabled={anyUnmountInFlight}
          loading={unmounting}
        >
          {tr("volumes_unmount", undefined, "Unmount")}
        </Button>
      </div>
    </article>
  );
}

/** Permanent storage drive. No unmount action — these are
 *  internal/USB drives the user shouldn't be unmounting from here. The one
 *  install packages are uploaded to is marked, and any other writable drive
 *  can be made that drive. */
export function StorageCard({
  volume: v,
  packageDrive,
  consoleKeptBytes = null,
  onUseForPackages,
  onEject,
  ejecting = false,
  onFreeUp,
  onRename,
}: {
  volume: Volume;
  /** What the console holds back on this drive now (internal storage only): free blocks its
   *  filesystem does not offer a writer. Already left out of `free_bytes`. */
  consoleKeptBytes?: number | null;
  /** This console's chosen package drive; null = internal storage. */
  packageDrive: string | null;
  onUseForPackages: () => void;
  /** Present for a USB drive (`/mnt/usbN`): unmount it so it can be unplugged. */
  onEject?: () => void;
  ejecting?: boolean;
  /** Opens "What takes space?" for this drive (Files), the way to free it up. */
  onFreeUp?: () => void;
  /** Names the drive (empty: no name). Absent when the drive can't be told apart from others
   *  (an older helper, a drive that could not be read): it is shown by its path only. */
  onRename?: (name: string) => Promise<void>;
}) {
  const tr = useTr();
  const [naming, setNaming] = useState<string | null>(null);
  const [nameSaving, setNameSaving] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const saveName = async () => {
    if (!onRename || naming === null) return;
    setNameSaving(true);
    setNameError(null);
    try {
      await onRename(naming.trim());
      setNaming(null);
    } catch (e) {
      setNameError(e instanceof Error ? e.message : String(e));
    } finally {
      setNameSaving(false);
    }
  };
  const isPackageDrive = isInternalVolume(v.path)
    ? isInternalVolume(packageDrive)
    : packageDrive === v.path.replace(/\/+$/, "");
  // What is likely to fit: on internal storage less than free, since the PS5 holds back
  // more as data is written. The line under the bar says it.
  const uploadSafeBytes =
    v.allocatable_bytes === undefined ? undefined : volumeLikelyFitsBytes(v);
  const pct =
    v.total_bytes > 0
      ? Math.max(0, Math.min(100, 100 - (v.free_bytes / v.total_bytes) * 100))
      : 0;
  return (
    <article className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--edge-highlight),var(--shadow-1)]">
      {/* Wraps: "Package copies are stored here" is wider than what is left
          beside the path, and used to run out past the card's edge while
          squeezing the line under the path onto two rows. */}
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-[9rem] flex-1">
          {/* The user's name for the drive (#1161), found by the drive's own id, with the path it
              is mounted at now. */}
          {v.drive_name && (
            <div className="truncate text-sm font-semibold" data-testid="volumes-drive-name">
              {v.drive_name}
            </div>
          )}
          {/* Hovering the path shows how the helper identified the drive (or why it couldn't). */}
          <div
            className={`truncate font-mono ${v.drive_name ? "text-xs" : "text-sm"}`}
            title={v.drive_id_why || undefined}
          >
            {v.path}
          </div>
          <div className="mt-0.5 text-xs text-[var(--color-muted)]">
            {v.mount_from ? `${v.mount_from} · ` : ""}
            {v.fs_type}
            {" · "}
            {v.writable ? "rw" : "ro"}
          </div>
        </div>
        {!v.writable && (
          <Badge tone="neutral" variant="soft" size="md">
            {tr("volumes_read_only", undefined, "read-only")}
          </Badge>
        )}
        {v.writable && isPackageDrive && (
          <Badge tone="accent" variant="soft" size="md" className="max-w-full">
            <PackageCheck size={12} className="me-1 inline" aria-hidden />
            {tr("volumes_pkg_copies_here", undefined, "Package copies are stored here")}
          </Badge>
        )}
      </div>

      {v.total_bytes > 0 && (
        <div>
          <div className="mb-1 flex items-baseline justify-between text-xs text-[var(--color-muted)]">
            <span>
              {formatBytes(v.free_bytes)}{" "}
              {tr("volumes_free_of_storage", undefined, "free of")}{" "}
              {formatBytes(v.total_bytes)}
            </span>
            <span className="tabular-nums">
              {pct.toFixed(0)}
              {tr("volumes_pct_used_storage", undefined, "% used")}
            </span>
          </div>
          {/* Three figures on internal storage, each said for what it is (#944): what the PS5
              holds back now (already left out of "free": never taken off again), what is
              likely to fit, and why the PS5's own screen shows other numbers (GB, and its
              reserve counted as used: #1014). */}
          {consoleKeptBytes !== null && consoleKeptBytes > 0 && (
            <div className="mb-2 text-xs text-[var(--color-muted)]" data-testid="volumes-held-back">
              {tr(
                "volumes_held_back",
                { kept: formatBytes(consoleKeptBytes) },
                "{kept} is held back by the PS5 for itself. It is not free space, and it grows as data is written.",
              )}
            </div>
          )}
          {uploadSafeBytes !== undefined &&
            uploadSafeBytes < v.free_bytes && (
              <div className="mb-2 text-xs text-[var(--color-muted)]" data-testid="volumes-likely-fits">
                {tr(
                  "volumes_likely_fits",
                  { safe: formatBytes(uploadSafeBytes) },
                  "About {safe} of new data is likely to fit here.",
                )}
              </div>
            )}
          {isInternalVolume(v.path) && (
            // #1014: why this never matches the PS5's Storage screen: the units, and its reserve.
            <div className="mb-2 text-xs text-[var(--color-muted)]" data-testid="volumes-ps5-shows-less">
              {tr(
                "volumes_ps5_counts_gb",
                undefined,
                "The PS5's Storage screen counts in GB (1,000,000,000 bytes) and this app in GiB (1,073,741,824 bytes), so the same space reads about 7% bigger there. The PS5 also counts the space it keeps for itself as used, so its free space is usually smaller. When the two differ, go by the smaller one.",
              )}
            </div>
          )}
          <ProgressBar
            size="sm"
            value={pct / 100}
            tone={pct >= 95 ? "bad" : pct >= 80 ? "warn" : "accent"}
            label={v.path}
          />
        </div>
      )}
      {naming !== null && (
        <form
          className="flex flex-wrap items-end gap-2"
          data-testid="volumes-name-form"
          onSubmit={(e) => {
            e.preventDefault();
            void saveName();
          }}
        >
          <div className="min-w-[10rem] flex-1">
            <Input
              label={tr("volumes_drive_name_label", undefined, "Name for this drive")}
              value={naming}
              maxLength={DRIVE_NAME_MAX}
              autoFocus
              placeholder={tr("volumes_drive_name_placeholder", undefined, "e.g. Games SSD")}
              onChange={(e) => setNaming(e.target.value)}
              error={nameError ?? undefined}
              hint={
                needsDriveMarker(v)
                  ? tr(
                      "volumes_drive_name_marker_hint",
                      undefined,
                      "This drive has no serial the PS5 can read, so naming it saves a small hidden file, .ps5upload-drive-id, at the top of the drive. The name stays with the drive as long as that file is there.",
                    )
                  : tr(
                      "volumes_drive_name_hint",
                      undefined,
                      "The name stays with this drive even when it is mounted at another path. Leave it empty to remove the name.",
                    )
              }
            />
          </div>
          <Button type="submit" variant="primary" size="sm" loading={nameSaving} disabled={nameSaving}>
            {tr("save", undefined, "Save")}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setNaming(null)} disabled={nameSaving}>
            {tr("cancel", undefined, "Cancel")}
          </Button>
        </form>
      )}
      {((v.writable && !v.is_placeholder && !isPackageDrive) || onEject || onFreeUp || onRename || /^\/mnt\/ext\d+$/.test(v.path)) && (
        <div className="flex flex-wrap gap-2">
          {onFreeUp && (
            <Button
              // A drive that is filling up gets the way to free it as its first action.
              variant={pct >= 80 ? "primary" : "secondary"}
              size="sm"
              leftIcon={<PieChart size={12} />}
              onClick={onFreeUp}
            >
              {tr("volumes_free_up", undefined, "Free up space")}
            </Button>
          )}
          {onRename && naming === null && (
            <Button
              variant="ghost"
              size="sm"
              leftIcon={<Pencil size={12} />}
              onClick={() => {
                setNameError(null);
                setNaming(v.drive_name ?? "");
              }}
            >
              {v.drive_name
                ? tr("volumes_rename_drive", undefined, "Rename drive")
                : tr("volumes_name_drive", undefined, "Name this drive")}
            </Button>
          )}
          {v.writable && !v.is_placeholder && !isPackageDrive && (
            <Button variant="secondary" size="sm" onClick={onUseForPackages}>
              {tr("volumes_store_pkg_copies", undefined, "Store package copies here")}
            </Button>
          )}
          {/^\/mnt\/ext\d+$/.test(v.path) && (
            <p className="basis-full text-xs text-[var(--color-muted)]" data-testid="volumes-ext-remove">
              {tr(
                "volumes_ext_remove_hint",
                undefined,
                "To take this drive out safely, use Storage in the PS5's own Settings.",
              )}
            </p>
          )}
          {onEject && (
            <Button
              variant="ghost"
              size="sm"
              leftIcon={<Unplug size={12} />}
              onClick={onEject}
              loading={ejecting}
              disabled={ejecting}
              title={tr(
                "volumes_eject_tooltip",
                undefined,
                "Unmount the USB drive so it can be unplugged safely.",
              )}
            >
              {tr("volumes_eject", undefined, "Eject")}
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
