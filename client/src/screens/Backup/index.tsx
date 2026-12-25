import { useCallback, useEffect, useRef, useState } from "react";
import {
  Archive,
  RefreshCw,
  RotateCcw,
  Trash2,
  Plus,
  AlertTriangle,
  Clock,
  HardDrive,
} from "lucide-react";
import { Navigate } from "react-router";
import {
  Badge,
  Button,
  ErrorCard,
  EmptyState,
  Card,
  Spinner,
  Input,
} from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import { useTr } from "../../state/lang";
import { useConnectionStore } from "../../state/connection";
import { transferAddr } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import {
  backupSnapshot,
  backupList,
  backupRestore,
  backupDelete,
  type BackupEntry,
} from "../../api/ps5";
import { trackTask } from "../../state/trackTask";
import { humanizePs5Error } from "../../lib/humanizeError";
import { isIncompleteSnapshot, SNAPSHOT_MAX_DEPTH, SNAPSHOTS_KEPT_PER_NAME } from "./snapshotLimits";
import { formatDate } from "../../lib/formatDate";
import { filesViewLink } from "../FileSystem/filesViews";

/** Console snapshots live in Files now (`SnapshotsPanel`); the old route lands there. */
export default function BackupScreen() {
  return <Navigate to={filesViewLink("snapshots")} replace />;
}

function formatTimestamp(ts: number): string {
  return formatDate(ts * 1000);
}

/** Things people actually want to keep a copy of.
 *
 *  Deliberately conservative: user data the helper or homebrew owns, plus
 *  the home-screen tile metadata that goes wrong often enough to be worth
 *  saving. System paths are not offered — a snapshot is only as safe as
 *  the restore, and restoring over live system state is not something to
 *  suggest with a one-click button. */
const BACKUP_PRESETS: {
  path: string;
  label: string;
  labelKey: string;
}[] = [
  { path: "/data/homebrew", label: "Homebrew apps", labelKey: "backup_preset_homebrew" },
  { path: "/user/appmeta", label: "Game tiles & icons", labelKey: "backup_preset_appmeta" },
  { path: "/data/ps5upload/cheats", label: "Cheats", labelKey: "backup_preset_cheats" },
  { path: "/data/ps5upload/patches", label: "Patches", labelKey: "backup_preset_patches" },
];

/** A name that reads like something, derived from the path and today's date.
 *
 *  The old field just said "Tag (alphanumeric, dash, underscore)" and left
 *  it blank, so the rules were stated but the answer was not. */
function defaultTagFor(p: string): string {
  const leaf =
    p
      .split("/")
      .filter(Boolean)
      .pop()
      ?.replace(/[^A-Za-z0-9_-]/g, "-") ?? "snapshot";
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `${leaf}-${stamp}`.slice(0, 32);
}

/** What Files asked to snapshot ("Snapshot this folder", a row, a selection). A new `n`
 *  fills the form again. */
export interface SnapshotPrefill {
  n: number;
  paths: string[];
}

/**
 * Console snapshots: copy files and folders into a snapshot kept on the PS5 itself, and
 * put them back later. Shown in Files; `prefill` fills "What to copy" with the folder or
 * items it was opened for (several items make one snapshot each).
 */
export function SnapshotsPanel({ prefill }: { prefill?: SnapshotPrefill | null }) {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const addr = host ? transferAddr(host) : "";
  const { confirm, dialog: confirmDialog } = useConfirm();

  const [entries, setEntries] = useState<BackupEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [tag, setTag] = useState(() => (prefill?.paths.length === 1 ? defaultTagFor(prefill.paths[0]) : ""));
  /* Once the user names a snapshot themselves, stop rewriting it. */
  const [tagTouched, setTagTouched] = useState(false);
  const [path, setPath] = useState(() => prefill?.paths[0] ?? "");
  // Several items picked in Files: one snapshot each, named after each item.
  const [batch, setBatch] = useState<string[]>(() => (prefill && prefill.paths.length > 1 ? prefill.paths : []));
  const [busy, setBusy] = useState(false);
  // What the last action did. `warn`: it was only partly done (a restore that left files out),
  // so it is not shown as a success.
  const [actionMsg, setActionMsg] = useState<{ text: string; warn?: boolean } | null>(null);

  const reqIdRef = useRef(0);

  useEffect(() => {
    const id = reqIdRef.current;
    return () => {
      reqIdRef.current = id + 1;
    };
  }, []);

  /** `keepError`: after an action whose own error stays on the screen. */
  const refresh = useCallback(async (o: { keepError?: boolean } = {}) => {
    if (!addr) return;
    if (payloadStatus !== "up") return;
    const myId = ++reqIdRef.current;
    setLoading(true);
    if (!o.keepError) setError(null);
    try {
      const list = await backupList(addr);
      if (myId !== reqIdRef.current) return;
      // An answer with no list (a helper that could not read its snapshots) is an empty list.
      setEntries(list.snapshots ?? []);
    } catch (e) {
      if (myId !== reqIdRef.current) return;
      setError(humanizePs5Error(String(e)));
    } finally {
      if (myId === reqIdRef.current) setLoading(false);
    }
  }, [addr, payloadStatus]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // A new request from Files refills the form (a snapshot being made keeps going).
  const prefillRef = useRef(prefill?.n);
  useEffect(() => {
    if (!prefill || prefillRef.current === prefill.n) return;
    prefillRef.current = prefill.n;
    setTagTouched(false);
    setActionMsg(null);
    if (prefill.paths.length > 1) {
      setBatch(prefill.paths);
      setPath("");
      setTag("");
    } else {
      setBatch([]);
      setPath(prefill.paths[0] ?? "");
      setTag(prefill.paths[0] ? defaultTagFor(prefill.paths[0]) : "");
    }
  }, [prefill]);

  const handleBatch = useCallback(async () => {
    if (!addr || batch.length === 0) return;
    setBusy(true);
    setActionMsg(null);
    setError(null);
    let files = 0;
    let bytes = 0;
    let done = 0;
    // The ones already made drop off the list, so a retry makes only the rest.
    let left = batch;
    try {
      for (const p of batch) {
        const t = defaultTagFor(p);
        try {
          const result = await trackTask(
            { kind: "backup-snapshot", origin: "backup", label: tr("backup_task_snapshot", { tag: t }, "Backup {tag}"), consoleId: addr },
            () => backupSnapshot(t, p, addr),
          );
          files += result.files;
          bytes += result.bytes;
          done += 1;
          left = left.filter((x) => x !== p);
        } catch (e) {
          // One folder that can't be copied whole doesn't hold up the others.
          if (!isIncompleteSnapshot(e)) throw e;
          setError(`${t}: ${humanizePs5Error(String(e))}`);
        }
      }
    } catch (e) {
      setError(humanizePs5Error(String(e)));
    } finally {
      setBatch(left);
      if (done > 0)
        setActionMsg({
          text: tr(
            "fs_snapshot_batch_ok",
            { count: done, files, bytes: formatBytes(bytes) },
            `Made ${done} snapshots: ${files} files (${formatBytes(bytes)})`,
          ),
        });
      setBusy(false);
      void refresh({ keepError: true });
    }
  }, [addr, batch, tr, refresh]);

  const handleSnapshot = useCallback(async () => {
    if (!addr || !tag.trim() || !path.trim()) return;
    setBusy(true);
    setActionMsg(null);
    setError(null);
    try {
      const result = await trackTask(
        { kind: "backup-snapshot", origin: "backup", label: tr("backup_task_snapshot", { tag: tag.trim() }, "Backup {tag}"), consoleId: addr },
        () => backupSnapshot(tag.trim(), path.trim(), addr),
      );
      setActionMsg({
        text: tr(
          "backup_snapshot_ok",
          { files: result.files, bytes: formatBytes(result.bytes) },
          `Snapshotted ${result.files} files (${formatBytes(result.bytes)})`,
        ),
      });
      setTag("");
      setPath("");
      refresh();
    } catch (e) {
      // An incomplete one is kept on the PS5 and belongs in the list.
      if (isIncompleteSnapshot(e)) void refresh({ keepError: true });
      setError(humanizePs5Error(String(e)));
    } finally {
      setBusy(false);
    }
  }, [addr, tag, path, tr, refresh]);

  const handleRestore = useCallback(
    async (entry: BackupEntry) => {
      if (!addr) return;
      const ok = await confirm({
        title: tr("backup_restore_confirm_title", undefined, "Restore snapshot?"),
        message: tr(
          "backup_restore_confirm_msg",
          { tag: entry.tag, ts: formatTimestamp(entry.timestamp) },
          `Restore ${entry.tag} @ ${formatTimestamp(entry.timestamp)}? This will overwrite current files.`,
        ),
        confirmLabel: tr("backup_restore", undefined, "Restore"),
        destructive: true,
      });
      if (!ok) return;
      setBusy(true);
      setActionMsg(null);
      setError(null);
      try {
        const result = await trackTask(
          { kind: "backup-restore", origin: "backup", label: tr("backup_task_restore", { tag: entry.tag }, "Restore {tag}"), consoleId: addr },
          () => backupRestore(entry.tag, entry.timestamp, addr),
        );
        const missed = (result.skipped ?? 0) + (result.failed ?? 0);
        const partial = !!result.partial && missed > 0;
        setActionMsg({
          text: partial
            ? tr(
                "backup_restore_partial",
                { count: result.restored, missed },
                `Restored ${result.restored} files; ${missed} could not be restored`,
              )
            : tr(
                "backup_restore_ok",
                { count: result.restored },
                `Restored ${result.restored} files`,
              ),
          warn: partial,
        });
      } catch (e) {
        setError(humanizePs5Error(String(e)));
      } finally {
        setBusy(false);
      }
    },
    [addr, confirm, tr],
  );

  const handleDelete = useCallback(
    async (entry: BackupEntry) => {
      if (!addr) return;
      const ok = await confirm({
        title: tr("backup_delete_confirm_title", undefined, "Delete snapshot?"),
        message: tr(
          "backup_delete_confirm_msg",
          { tag: entry.tag, ts: formatTimestamp(entry.timestamp) },
          `Delete ${entry.tag} @ ${formatTimestamp(entry.timestamp)}? This cannot be undone.`,
        ),
        confirmLabel: tr("backup_delete", undefined, "Delete"),
        destructive: true,
      });
      if (!ok) return;
      setBusy(true);
      setActionMsg(null);
      setError(null);
      try {
        await backupDelete(entry.tag, entry.timestamp, addr);
        setActionMsg({ text: tr("backup_delete_ok", undefined, "Snapshot deleted") });
        refresh();
      } catch (e) {
        setError(humanizePs5Error(String(e)));
      } finally {
        setBusy(false);
      }
    },
    [addr, confirm, tr, refresh],
  );

  return (
    <div className="min-w-0 space-y-4">
      {error && <div className="mb-4"><ErrorCard title={error} onRetry={() => void refresh()} onDismiss={() => setError(null)} /></div>}

      {actionMsg && (
        <div
          role="status"
          data-testid="backup-action-msg"
          data-tone={actionMsg.warn ? "warn" : "good"}
          className={
            "rounded-[var(--radius-card)] border px-4 py-3 text-sm " +
            (actionMsg.warn
              ? "border-[var(--color-warn)]/40 bg-[var(--color-warn-soft)] text-[var(--color-warn)]"
              : "border-[var(--color-good)]/30 bg-[var(--color-good)]/10 text-[var(--color-good)]")
          }
        >
          {actionMsg.text}
        </div>
      )}

      <Card className="space-y-4">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          <Plus size={16} />
          {tr("backup_new_snapshot", undefined, "New snapshot")}
        </h3>

        {/* Say what this is for. The screen used to open with two empty
            boxes labelled "Tag" and "PS5 path", which assumes the reader
            already knows both what to copy and what to call it. */}
        <p className="text-sm text-[var(--color-muted)]">
          {tr(
            "backup_explain_v2",
            undefined,
            "Copies files to a snapshot on the console's own storage so you can put them back later. Pick something common below, or type your own path.",
          )}
        </p>

        {/* Common targets, so the first action is a click and not a
            guess. Choosing one fills in a sensible tag too. */}
        <div className="flex flex-wrap gap-2">
          {BACKUP_PRESETS.map((preset) => (
            <button
              key={preset.path}
              type="button"
              onClick={() => {
                setPath(preset.path);
                setTag(defaultTagFor(preset.path));
              }}
              title={preset.path}
              aria-pressed={path === preset.path}
              className="chip min-h-8 px-3.5 text-xs max-md:min-h-11"
            >
              {tr(preset.labelKey, undefined, preset.label)}
            </button>
          ))}
        </div>

        {batch.length > 0 ? (
          <div className="space-y-3" data-testid="snapshot-batch">
            <p className="text-sm">
              {tr(
                "fs_snapshot_batch",
                { count: batch.length },
                `${batch.length} items, one snapshot each, named after the item and today's date:`,
              )}
            </p>
            <ul className="max-h-40 space-y-0.5 overflow-y-auto font-mono text-xs text-[var(--color-muted)]">
              {batch.map((p) => (
                <li key={p} className="truncate" title={p}>
                  {p}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void handleBatch()} disabled={busy} size="sm">
                {busy ? <Spinner size={16} tone="inherit" /> : <Archive size={16} />}
                {tr("fs_snapshot_batch_create", { count: batch.length }, `Create ${batch.length} snapshots`)}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setBatch([])} disabled={busy}>
                {tr("cancel", undefined, "Cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <Input
              label={tr("backup_path_label", undefined, "What to copy")}
              type="text"
              value={path}
              onChange={(e) => {
                setPath(e.target.value);
                /* Keep the tag in step while it is still auto-derived, so
                   the common case needs no thought — but never clobber a
                   name the user typed themselves. */
                if (!tagTouched) setTag(defaultTagFor(e.target.value));
              }}
              placeholder="/data/homebrew"
              className="font-mono"
            />
            <Input
              label={tr("backup_tag_label", undefined, "Name for this snapshot")}
              type="text"
              value={tag}
              onChange={(e) => {
                setTagTouched(true);
                setTag(e.target.value);
              }}
              maxLength={32}
              placeholder={tr("backup_tag_placeholder", undefined, "homebrew-2026-08-20")}
            />
            <Button
              onClick={handleSnapshot}
              disabled={busy || !tag.trim() || !path.trim()}
              size="sm"
            >
              {busy ? (
                <Spinner size={16} tone="inherit" />
              ) : (
                <Archive size={16} />
              )}
              {tr("backup_create", undefined, "Create snapshot")}
            </Button>
          </div>
        )}
      </Card>

      <Card className="space-y-3">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          <Clock size={16} />
          {tr("backup_snapshots", undefined, "Snapshots")}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void refresh()}
            disabled={loading || busy}
            className="ms-auto"
            aria-label={tr("refresh", undefined, "Refresh")}
            title={tr("refresh", undefined, "Refresh")}
          >
            {loading ? <Spinner size={16} tone="inherit" /> : <RefreshCw size={16} />}
          </Button>
        </h3>

        {entries.length === 0 && !loading ? (
          <EmptyState
            icon={Archive}
            title={tr("backup_empty", undefined, "No snapshots yet")}
            message={tr(
              "backup_empty_hint",
              undefined,
              "Create a snapshot above to get started",
            )}
          />
        ) : (
          <div className="space-y-2">
            {entries.map((entry) => (
              <div
                key={`${entry.tag}-${entry.timestamp}`}
                className="flex items-center justify-between rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="badge badge-sm">
                      {entry.tag}
                    </span>
                    <span className="text-xs text-[var(--color-muted)]">
                      {formatTimestamp(entry.timestamp)}
                    </span>
                    {entry.partial && <Badge tone="warn">{tr("dump_incomplete", undefined, "Incomplete")}</Badge>}
                  </div>
                  <div className="mt-1 flex items-center gap-3 text-xs text-[var(--color-muted)]">
                    <span className="flex items-center gap-1">
                      <HardDrive size={12} />
                      {entry.files} {tr("backup_files_unit", undefined, "files")}
                    </span>
                    <span>{formatBytes(entry.bytes)}</span>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleRestore(entry)}
                    disabled={busy}
                    title={tr("backup_restore", undefined, "Restore")}
                    aria-label={tr("backup_restore", undefined, "Restore")}
                    data-testid="backup-restore"
                  >
                    <RotateCcw size={14} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleDelete(entry)}
                    disabled={busy}
                    title={tr("backup_delete", undefined, "Delete")}
                    aria-label={tr("backup_delete", undefined, "Delete")}
                    className="text-[var(--color-bad)] hover:text-[var(--color-bad)]"
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {busy && (
        <div className="flex items-center justify-center gap-2 py-4 text-sm text-[var(--color-muted)]">
          <Spinner size={16} />
          {tr("backup_working", undefined, "Working...")}
        </div>
      )}

      <div className="flex items-start gap-2 rounded-[var(--radius-card)] border border-[var(--color-warn)]/20 bg-[var(--color-warn)]/5 px-4 py-3 text-xs text-[var(--color-warn)]">
        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
        <div className="space-y-1">
          <p>
            {tr(
              "backup_warning",
              undefined,
              "Snapshots are stored on the PS5 at /data/ps5upload/backups/. Restore overwrites existing files at their original paths.",
            )}
          </p>
          {/* What payload/src/backup.c actually does, so nobody finds out on restore. */}
          <ul className="list-disc space-y-0.5 ps-4" data-testid="backup-limits">
            <li>
              {tr(
                "backup_limit_keep",
                { n: SNAPSHOTS_KEPT_PER_NAME },
                `Only the newest ${SNAPSHOTS_KEPT_PER_NAME} snapshots of each name are kept; making another deletes the oldest.`,
              )}
            </li>
            <li>
              {tr(
                "backup_limit_depth",
                { n: SNAPSHOT_MAX_DEPTH },
                `Folders more than ${SNAPSHOT_MAX_DEPTH} levels below the one you pick are skipped.`,
              )}
            </li>
            <li>
              {tr(
                "backup_limit_flatten",
                undefined,
                "Files are stored under their path with every / turned into _, so two different paths can end up with the same name (a/b_c and a_b/c) and only one of them is kept.",
              )}
            </li>
          </ul>
        </div>
      </div>
      {confirmDialog}
    </div>
  );
}
