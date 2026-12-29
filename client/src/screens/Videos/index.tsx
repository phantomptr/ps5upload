import { consoleAddr } from "../../lib/addr";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Video as VideoIcon,
  RefreshCw,
  Download,
  CheckSquare,
  Square,
  Eye,
  Share2,
  Trash2,
} from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  jobCancel,
  jobStatus,
  videosList,
  startTransferDownload,
  saveArchiveMakeTemp,
  saveArchiveCleanupTemp,
  type ScreenshotEntry,
} from "../../api/ps5";
import { useConnectionStore } from "../../state/connection";
import { mgmtAddr } from "../../lib/addr";
import { useStaleHostGuard } from "../../lib/staleHostGuard";
import {
  Button,
  EmptyState,
  ErrorCard,
  Modal,
  Spinner,
  ConnectionGate,
} from "../../components";
import { CaptureThumb, useThumbCache } from "../Captures/CaptureThumb";
import { CaptureSortSelect } from "../Captures/CaptureSortSelect";
import { sortCaptures, type CaptureSort } from "../Captures/sortCaptures";
import { CaptureToolbar } from "../Captures/CaptureToolbar";
import { useCaptureDelete } from "../Captures/useCaptureDelete";
import { humanizePs5Error } from "../../lib/humanizeError";
import { formatDate } from "../../lib/formatDate";
import { useTr } from "../../state/lang";
import { pickPath } from "../../lib/pickPath";
import { formatBytes } from "../../lib/format";
import { basename } from "../../lib/uploadDest";
import {
  canShareCaptures,
  captureUrl,
  shareClip,
  sheetSpot,
  viewsThroughEngine,
  type SheetSpot,
} from "../../lib/captureView";
import { isMobile } from "../../lib/platform";
import { isTauriEnv } from "../../lib/tauriEnv";
import { isWebm } from "../../api/videoMp4";
import { useVideoMp4 } from "../../state/videoMp4";
import { Mp4Switch, useMp4Status } from "./Mp4Switch";
import { labelEngineJob } from "../../lib/bgWork";
import {
  dismissWatchedJob,
  stopWatchedJob,
  useWatchedJobStore,
  watchJob,
  watchedJob,
  type WatchedJob,
  type WatchedJobDeps,
} from "../../state/watchedJobs";
import {
  CaptureDownloadProgress,
  captureDownloadKey,
  capturePreviewKey,
  captureShareKey,
} from "../Captures/CaptureDownloadProgress";

const watchDeps: WatchedJobDeps = {
  jobStatus,
  jobCancel,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Downloads one clip from `host` into `dest` as a watched job, so it shows in Activity with its
 *  bytes, speed and time left from any screen, and on its row here (#1062). Resolves with how it
 *  ended; null when that clip was already downloading. */
async function downloadClip(
  host: string,
  path: string,
  dest: string,
  key: string,
): Promise<WatchedJob | null> {
  const name = basename(path);
  const ended: { job: WatchedJob | null } = { job: null };
  await watchJob(
    {
      key,
      kind: "download",
      origin: "captures",
      label: name,
      host,
      detail: dest,
      fallbackDest: dest,
    },
    async () => {
      const jobId = await startTransferDownload(path, dest, consoleAddr(host), "file");
      labelEngineJob(jobId, "download", name);
      return jobId;
    },
    watchDeps,
    { onEnd: (job) => (ended.job = job) },
  );
  if (ended.job) dismissWatchedJob(key);
  return ended.job;
}

/** Join a dir + name the same way the screenshot flow does (mirrors
 *  lib/screenshotConvert.joinDir, kept local so Videos has no dependency on
 *  the JXR-conversion module it doesn't otherwise need). */
function joinDir(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/**
 * Video clips screen — mirrors Screenshots but simpler: PS5 gameplay clips
 * (`.webm`/`.mp4` under `/user/av_contents/video`) are already playable
 * formats, so they download as they are; "Save as MP4" has the engine convert
 * each `.webm` after its download (#1260). List with checkbox
 * selection, per-row + bulk download to the host, and an inline `<video>`
 * preview: the desktop app plays a downloaded copy via convertFileSrc, phones
 * and browsers play it from the engine (lib/captureView). The phone apps also
 * hand a clip to the system's share sheet.
 *
 * NB: the on-console video path/extension the payload walks is the
 * documented Sony layout but hasn't been confirmed against a live console
 * in-house — if this screen is empty with clips present, the payload's
 * walk_videos() root/extension filter is what to adjust (see runtime.c).
 */
export default function VideosScreen({ tabs }: { tabs?: ReactNode } = {}) {
  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const tr = useTr();
  const guard = useStaleHostGuard();
  // Thumbnails stage a local temp dir and load it with convertFileSrc: the desktop app only,
  // as on Screenshots.
  const canThumb = !isMobile() && isTauriEnv();
  const thumbCache = useThumbCache();

  const [items, setItems] = useState<ScreenshotEntry[] | null>(null);
  const [sort, setSort] = useState<CaptureSort>("newest");
  const sortedItems = useMemo(() => sortCaptures(items ?? [], sort), [items, sort]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  /** Which clip of how many a bulk download is on (1-based), while it runs. */
  const [bulkAt, setBulkAt] = useState<{ n: number; total: number } | null>(null);
  const {
    deleting,
    deleteSelected,
    dialog: deleteDialog,
  } = useCaptureDelete({
    host,
    kind: "videos",
    selected,
    setSelected,
    setItems,
    setError,
  });
  // Downloads run as watched jobs (#1062): a row is busy while its clip is downloading, also
  // after leaving this screen and coming back.
  const watched = useWatchedJobStore((s) => s.byKey);
  const [mp4, readMp4] = useMp4Status();
  const wantMp4 = useVideoMp4((s) => s.want) && !!mp4?.available;
  const converting = useVideoMp4((s) => s.byKey);
  const convert = useVideoMp4((s) => s.convert);
  const isConverting = (path: string) => !!host && captureDownloadKey(host.trim(), path) in converting;
  const isDownloading = (path: string) =>
    isConverting(path) ||
    (!!host && watchedJob({ byKey: watched }, captureDownloadKey(host.trim(), path))?.phase === "running");

  const allSelected = useMemo(
    () => !!items && items.length > 0 && selected.size === items.length,
    [items, selected],
  );

  function toggleOne(path: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function toggleAll() {
    if (!items) return;
    if (allSelected) setSelected(new Set());
    else setSelected(new Set(items.map((i) => i.path)));
  }

  const refresh = useCallback(async () => {
    if (!host?.trim() || payloadStatus !== "up") return;
    // Host-stale guard: videosList can take a moment; if the user switches
    // PS5 mid-list, OLD's clips must not appear under NEW's name.
    const probe = guard.capture();
    setLoading(true);
    setError(null);
    try {
      const r = await videosList(mgmtAddr(probe.host));
      if (probe.isStale()) return;
      setItems(r.items);
    } catch (e) {
      if (probe.isStale()) return;
      setError(humanizePs5Error(e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  }, [host, payloadStatus, guard]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Clear rendered list + selection the instant the active console changes,
  // before the new console's videosList resolves — same reasoning as
  // Screenshots (stops A's rows/selection leaking into B). Only when the console really
  // changed: the effect also runs again each time the tab (or this console) is shown again.
  const listedHost = useRef(host);
  useEffect(() => {
    if (listedHost.current === host) return;
    listedHost.current = host;
    setItems(null);
    setSelected(new Set());
    setError(null);
  }, [host]);

  /** A downloaded clip as MP4, when asked for. False (with the error shown) when it could not be:
   *  the .webm is then still there. */
  async function saveAsMp4(h: string, path: string, dest: string): Promise<boolean> {
    if (!wantMp4 || !isWebm(path)) return true;
    try {
      await convert(captureDownloadKey(h, path), joinDir(dest, basename(path)));
      return true;
    } catch (e) {
      console.warn("[videos] mp4 failed:", path, e);
      setError(
        tr(
          "videos_mp4_failed",
          { name: basename(path) },
          `${basename(path)} was downloaded but could not be converted to MP4. The .webm is kept.`,
        ),
      );
      return false;
    }
  }

  async function downloadOne(item: ScreenshotEntry) {
    if (!host?.trim()) return;
    const dest = await pickPath({
      purpose: "videos",
      mode: "folder",
      title: tr("videos_dest_pick", undefined, "Pick a folder to download into"),
    });
    if (!dest || typeof dest !== "string") return;
    const h = host.trim();
    const job = await downloadClip(h, item.path, dest, captureDownloadKey(h, item.path));
    if (job?.phase === "failed") setError(humanizePs5Error(job.error ?? ""));
    else if (job?.phase === "done") await saveAsMp4(h, item.path, dest);
  }

  async function downloadSelected() {
    if (!host?.trim() || selected.size === 0) return;
    const dest = await pickPath({
      purpose: "videos",
      mode: "folder",
      title: tr(
        "videos_bulk_dest",
        { n: selected.size },
        `Pick a folder for ${selected.size} clips`,
      ),
    });
    if (!dest || typeof dest !== "string") return;
    setBulkBusy(true);
    setError(null);
    try {
      // Per-item: one failed clip (transient drop) must not abort the batch.
      // Keep only the failed paths selected so a re-run retries just those.
      const failed: string[] = [];
      let okCount = 0;
      const h = host.trim();
      const paths = [...selected];
      for (const [i, path] of paths.entries()) {
        setBulkAt({ n: i + 1, total: paths.length });
        const job = await downloadClip(h, path, dest, captureDownloadKey(h, path));
        if (job?.phase === "done") {
          okCount++;
          await saveAsMp4(h, path, dest);
        } else if (job && job.phase !== "stopped") {
          failed.push(path);
          console.warn("[videos] download failed:", path, job.error);
        }
      }
      setSelected(new Set(failed));
      if (failed.length > 0) {
        setError(
          tr(
            "videos_bulk_partial",
            { ok: okCount, failed: failed.length },
            `Downloaded ${okCount}; ${failed.length} failed — failed ones stay selected to retry.`,
          ),
        );
      }
    } finally {
      setBulkBusy(false);
      setBulkAt(null);
    }
  }

  // ─── Inline preview ─────────────────────────────────────────────────
  const [preview, setPreview] = useState<{
    item: ScreenshotEntry;
    url: string | null;
    tempDir: string | null;
    loading: boolean;
    error: string | null;
  } | null>(null);

  async function openPreview(item: ScreenshotEntry) {
    if (!host?.trim()) return;
    const h = host.trim();
    if (viewsThroughEngine()) {
      setPreview({ item, url: captureUrl(h, item.path), tempDir: null, loading: false, error: null });
      return;
    }
    const key = capturePreviewKey(h, item.path);
    setPreview((prev) => {
      if (prev?.tempDir) void saveArchiveCleanupTemp(prev.tempDir).catch(() => {});
      return { item, url: null, tempDir: null, loading: true, error: null };
    });
    // Opened again while its copy is still downloading: that run fills the preview in.
    if (watchedJob(useWatchedJobStore.getState(), key)?.phase === "running") return;
    let tempDir: string | null = null;
    try {
      tempDir = await saveArchiveMakeTemp("clip-preview");
      // The preview downloads the whole clip first: watched, so its bytes, speed and time left
      // show in the preview and in Activity (#1062).
      const job = await downloadClip(h, item.path, tempDir, key);
      if (job?.phase !== "done") {
        throw new Error(job?.error ?? tr("videos_preview_stopped", undefined, "The preview download stopped."));
      }
      const url = convertFileSrc(joinDir(tempDir, basename(item.path)));
      const created = tempDir;
      setPreview((p) => {
        if (p && p.item.path === item.path) {
          return { ...p, url, tempDir: created, loading: false };
        }
        void saveArchiveCleanupTemp(created).catch(() => {});
        return p;
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (tempDir) await saveArchiveCleanupTemp(tempDir).catch(() => {});
      setPreview((p) =>
        p && p.item.path === item.path
          ? { ...p, loading: false, error: msg, tempDir: null }
          : p,
      );
    }
  }

  function closePreview() {
    // A clip still downloading for the preview is of no use once it is closed.
    if (preview && host?.trim() && preview.loading) {
      stopWatchedJob(capturePreviewKey(host.trim(), preview.item.path), { jobCancel });
    }
    setPreview((p) => {
      if (p?.tempDir) void saveArchiveCleanupTemp(p.tempDir).catch(() => {});
      return null;
    });
  }

  // Leaving the page closes an open preview, as Close does: its file goes, so the clip could not be
  // played on the way back. One still downloading stays, and is there when it is done.
  const previewRef = useRef(preview);
  useEffect(() => {
    previewRef.current = preview;
  }, [preview]);
  useEffect(
    () => () => {
      const p = previewRef.current;
      if (!p || p.loading) return;
      previewRef.current = null;
      if (p.tempDir) void saveArchiveCleanupTemp(p.tempDir).catch(() => {});
      setPreview(null);
    },
    [],
  );

  /** Hands a clip to the phone's share sheet. Its copy downloads first, into the app's cache, with
   *  its progress and Stop on the row. */
  async function shareOne(item: ScreenshotEntry, at: SheetSpot) {
    if (!host?.trim()) return;
    const h = host.trim();
    setError(null);
    try {
      await shareClip(at, async (dir) => {
        const job = await downloadClip(h, item.path, dir, captureShareKey(h, item.path));
        if (job?.phase === "failed") throw new Error(job.error ?? "");
        return job?.phase === "done" ? joinDir(dir, basename(item.path)) : null;
      });
    } catch (e) {
      setError(humanizePs5Error(e instanceof Error ? e.message : String(e)));
    }
  }
  const isSharing = (path: string) =>
    !!host && watchedJob({ byKey: watched }, captureShareKey(host.trim(), path))?.phase === "running";

  return (
    <div className="app-page">
      {/* The Captures screen puts its Screenshots / Video clips switch here. */}
      {tabs}
      <CaptureToolbar
        count={items?.length}
        loading={loading}
        description={
          isTauriEnv()
            ? tr(
                "videos_description_v4",
                undefined,
                "Video clips saved on the PS5 (its Capture Gallery). Download them to this device. Select some to delete them.",
              )
            : tr(
                "videos_description_browser_v3",
                undefined,
                "Video clips saved on the PS5 (its Capture Gallery). Download them to a folder on the computer running ps5upload. Select some to delete them.",
              )
        }
        right={
          <>
            <CaptureSortSelect value={sort} onChange={setSort} />
            {selected.size > 0 && (
              <Button
                variant="primary"
                size="sm"
                leftIcon={
                  bulkBusy ? (
                    <Spinner size={12} tone="inherit" />
                  ) : (
                    <Download size={12} />
                  )
                }
                onClick={downloadSelected}
                disabled={bulkBusy}
              >
                {bulkAt
                  ? tr(
                      "videos_bulk_progress",
                      { n: bulkAt.n, total: bulkAt.total },
                      `Downloading ${bulkAt.n} of ${bulkAt.total}`,
                    )
                  : tr("videos_bulk_download", { n: selected.size }, `Download ${selected.size}`)}
              </Button>
            )}
            {selected.size > 0 && (
              <Button
                variant="danger"
                size="sm"
                loading={deleting}
                leftIcon={<Trash2 size={12} />}
                onClick={() => void deleteSelected()}
                disabled={deleting || bulkBusy}
              >
                {tr("captures_bulk_delete", { n: selected.size }, `Delete ${selected.size}`)}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<RefreshCw size={12} />}
              onClick={refresh}
              disabled={loading || !host?.trim() || payloadStatus !== "up"}
            >
              {tr("refresh", undefined, "Refresh")}
            </Button>
          </>
        }
      />

      <ConnectionGate require="payload">
        {error && (
          <div className="mb-4">
            <ErrorCard
              title={tr("videos_error", undefined, "Couldn't list video clips")}
              detail={error}
              onDismiss={() => setError(null)}
              action={
                <Button
                  size="sm"
                  leftIcon={<RefreshCw size={12} />}
                  onClick={() => void refresh()}
                  disabled={loading}
                >
                  {tr("retry", undefined, "Retry")}
                </Button>
              }
            />
          </div>
        )}

        {items && items.length === 0 && (
          <EmptyState
            icon={VideoIcon}
            message={tr(
              "videos_empty",
              undefined,
              "No clips found — record a gameplay video on the PS5 first.",
            )}
          />
        )}

        {items && items.length > 0 && <Mp4Switch status={mp4} onRead={readMp4} />}

        <div>
          {items && items.length > 0 && (
            <button
              type="button"
              onClick={toggleAll}
              className="mb-2 inline-flex items-center gap-1.5 text-xs text-[var(--color-muted)] hover:text-[var(--color-text)]"
            >
              {allSelected ? <CheckSquare size={11} /> : <Square size={11} />}
              {allSelected
                ? tr("videos_deselect_all", undefined, "Deselect all")
                : tr("videos_select_all", undefined, "Select all")}
            </button>
          )}
          <ul className="space-y-2">
            {sortedItems.map((item) => {
              const isSelected = selected.has(item.path);
              const rowBusy = isDownloading(item.path);
              return (
                <li
                  key={item.path}
                  className={`flex flex-wrap items-center justify-end gap-x-3 gap-y-2 rounded-[var(--radius-card)] border px-3 py-2.5 text-xs shadow-[var(--edge-highlight)] transition-colors ${
                    isSelected
                      ? "border-[var(--color-accent)] bg-[var(--color-accent-soft)]"
                      : "border-[var(--glass-edge)] bg-[var(--color-surface-raised)]"
                  }`}
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isSelected}
                    onClick={() => toggleOne(item.path)}
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]"
                    aria-label={tr("videos_select", undefined, "Toggle select")}
                  >
                    {isSelected ? <CheckSquare size={14} /> : <Square size={14} />}
                  </button>
                  <CaptureThumb
                    item={item}
                    host={host ?? ""}
                    enabled={canThumb}
                    cache={thumbCache}
                    icon={VideoIcon}
                  />
                  <div className="min-w-0 flex-1 basis-[10rem]">
                    <button
                      type="button"
                      className="block w-full min-w-0 text-start"
                      onClick={() => void openPreview(item)}
                      title={tr("videos_preview", undefined, "Preview")}
                    >
                      <span className="block truncate font-medium text-[var(--color-text)]">
                        {basename(item.path)}
                      </span>
                      <span className="block truncate text-[var(--color-muted)]">
                        {formatBytes(item.size)}
                        {item.mtime ? ` · ${formatDate(item.mtime * 1000)}` : ""}
                      </span>
                    </button>
                    {host?.trim() &&
                      [captureDownloadKey, captureShareKey]
                        .map((key) => key(host.trim(), item.path))
                        .map((key) => <CaptureDownloadProgress key={key} jobKey={key} name={basename(item.path)} />)}
                    {isConverting(item.path) && host && (
                      <div className="text-[var(--color-muted)]" role="status">
                        {converting[captureDownloadKey(host.trim(), item.path)] == null
                          ? tr("videos_mp4_busy_start", undefined, "Converting to MP4…")
                          : tr(
                              "videos_mp4_busy",
                              { pct: Math.floor(converting[captureDownloadKey(host.trim(), item.path)] ?? 0) },
                              `Converting to MP4… ${Math.floor(converting[captureDownloadKey(host.trim(), item.path)] ?? 0)}%`,
                            )}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void openPreview(item)}
                    className="icon-orb-button !h-9 !w-9 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                    aria-label={tr("videos_preview", undefined, "Preview")}
                    title={tr("videos_preview", undefined, "Preview")}
                    data-testid="clip-preview"
                  >
                    <Eye size={14} />
                  </button>
                  {canShareCaptures() && (
                    <button
                      type="button"
                      onClick={(e) => void shareOne(item, sheetSpot(e.currentTarget))}
                      disabled={isSharing(item.path)}
                      className="icon-orb-button !h-9 !w-9 text-[var(--color-muted)] hover:text-[var(--color-text)] disabled:opacity-50"
                      aria-label={tr("share_button", undefined, "Share")}
                      title={tr("share_button", undefined, "Share")}
                      data-testid="clip-share"
                    >
                      {isSharing(item.path) ? <Spinner size={14} tone="inherit" /> : <Share2 size={13} />}
                    </button>
                  )}
                  {/* The browser build downloads too, into a folder on the engine's machine. */}
                  <button
                    type="button"
                    onClick={() => void downloadOne(item)}
                    disabled={rowBusy}
                    className="icon-orb-button !h-9 !w-9 text-[var(--color-muted)] hover:text-[var(--color-text)] disabled:opacity-50"
                    aria-label={tr("videos_download", undefined, "Download")}
                    title={tr("videos_download", undefined, "Download")}
                  >
                    {rowBusy ? (
                      <Spinner size={14} tone="inherit" />
                    ) : (
                      <Download size={13} />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        {preview && (
          <Modal
            open
            onClose={closePreview}
            title={<span className="truncate font-mono text-sm">{basename(preview.item.path)}</span>}
            size="xl"
            bodyClassName="p-4"
          >
            <div className="flex min-h-[240px] items-center justify-center overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-surface-3)]">
              {preview.loading && (
                <div className="w-full max-w-md p-10 text-sm text-[var(--color-muted)]">
                  <div className="flex items-center gap-2">
                    <Spinner size={16} />
                    {tr("videos_preview_loading", undefined, "Downloading clip…")}
                  </div>
                  {host?.trim() && (
                    <CaptureDownloadProgress
                      jobKey={capturePreviewKey(host.trim(), preview.item.path)}
                      name={basename(preview.item.path)}
                      stoppable={false}
                    />
                  )}
                </div>
              )}
              {preview.error && (
                <div className="max-w-sm p-8 text-center text-sm text-[var(--color-bad)]">
                  {preview.error}
                </div>
              )}
              {preview.url && !preview.loading && !preview.error && (
                <video
                  src={preview.url}
                  controls
                  autoPlay
                  playsInline
                  // Named as the app's own request: the engine refuses one from another site that
                  // does not say where it is from, as a phone app's page would otherwise look.
                  crossOrigin={viewsThroughEngine() ? "anonymous" : undefined}
                  onError={(e) => {
                    console.warn("[videos] preview failed:", e.currentTarget.error?.message);
                    const msg = tr(
                      "videos_preview_unplayable",
                      undefined,
                      "This clip can't be played here. Download it to watch it in another app.",
                    );
                    setPreview((p) => p && { ...p, error: msg });
                  }}
                  className="max-h-[70vh] max-w-full"
                />
              )}
            </div>
          </Modal>
        )}
        {deleteDialog}
      </ConnectionGate>
    </div>
  );
}
