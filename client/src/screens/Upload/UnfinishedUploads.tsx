import { useState } from "react";
import { ChevronDown, ChevronRight, FolderOpen, History, RefreshCw, Trash2 } from "lucide-react";

import { Button, ErrorCard, ProgressBar, Spinner } from "../../components";
import { useConfirm } from "../../components/ConfirmDialog";
import {
  DiscardRefused,
  discardUnfinished,
  listUnfinished,
  type UnfinishedList,
  type UnfinishedUpload,
} from "../../api/unfinished";
import { caughtText } from "../../lib/humanizeError";
import { formatAgo } from "../../lib/formatDate";
import { formatBytes } from "../../lib/format";
import { hostOf } from "../../lib/addr";
import { pickPath } from "../../lib/pickPath";
import { useTr } from "../../state/lang";
import { useUploadQueueStore } from "../../state/uploadQueue";
import { useUploadStore } from "../../state/upload";
import { useUploadSettingsStore } from "../../state/uploadSettings";

/** The last folder name of a console path. */
function lastName(p: string): string {
  return p.replace(/\/+$/, "").split("/").pop() || p;
}

/** The unfinished uploads the queue does not already hold (a queued row resumes on its own). */
export function notInQueue(jobs: UnfinishedUpload[], queuedTxIds: ReadonlySet<string>): UnfinishedUpload[] {
  return jobs.filter((j) => !queuedTxIds.has(j.txId.toLowerCase()));
}

/**
 * "Unfinished uploads on this PS5" (#1120): uploads this computer started on the console that
 * stopped part-way and are no longer in the queue. Closed until the user opens it, and only then
 * is the PS5 asked: nothing here runs during an upload. Resume from picks a folder (the same files,
 * wherever they are now) and adds a queue row that takes the upload up; Discard deletes it.
 */
export function UnfinishedUploads({ host }: { host?: string }) {
  const tr = useTr();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [list, setList] = useState<UnfinishedList | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ txId: string; text: string } | null>(null);
  const items = useUploadQueueStore((s) => s.items);
  const queueAdd = useUploadQueueStore((s) => s.add);
  const startAdded = useUploadQueueStore((s) => s.startAdded);
  const reconcileMode = useUploadSettingsStore((s) => s.reconcileMode);
  const { confirm, dialog } = useConfirm();

  const scope = host?.trim() ? hostOf(host) : null;
  if (!scope) return null;

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setList(await listUnfinished(scope));
    } catch (e) {
      setError(caughtText(e));
    } finally {
      setLoading(false);
    }
  };

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) void load();
  };

  const queued = new Set(
    items.filter((it) => hostOf(it.addr) === scope).map((it) => it.txIdHex.toLowerCase()),
  );
  const jobs = list ? notInQueue(list.jobs, queued) : [];

  const resumeFrom = async (job: UnfinishedUpload) => {
    setRowError(null);
    const folder = await pickPath({
      mode: "folder",
      title: tr("unfinished_pick_title", undefined, "Pick the folder that has these files"),
    });
    if (!folder) return;
    const { excludeMode, excludes } = useUploadStore.getState();
    const id = queueAdd({
      sourceKind: "folder",
      sourcePath: folder,
      displayName: lastName(job.dest),
      resolvedDest: job.dest,
      addr: scope,
      strategy: "resume",
      reconcileMode,
      excludes: excludeMode === "rules" ? excludes.filter((r) => r.enabled).map((r) => r.pattern) : [],
      mountAfterUpload: false,
      mountReadOnly: false,
      registerAfterUpload: false,
      estimatedBytes: job.bytesTotal,
      txIdHex: job.txId,
      recover: true,
    });
    // Another tab of this browser runs the queue: nothing was added, so the row stays.
    if (!id) {
      setRowError({
        txId: job.txId,
        text: tr("queue_other_tab", undefined, "The queue is running in another tab of this browser. Use that tab to change it."),
      });
      return;
    }
    startAdded(scope, [id]);
    setList((l) => (l ? { ...l, jobs: l.jobs.filter((j) => j.txId !== job.txId) } : l));
  };

  const discard = async (job: UnfinishedUpload) => {
    setRowError(null);
    const ok = await confirm({
      title: tr("unfinished_discard_title", undefined, "Discard this upload?"),
      message: tr(
        "unfinished_discard_body",
        { size: formatBytes(job.bytesDone), path: job.dest },
        `What is already on the PS5 for ${job.dest} (${formatBytes(job.bytesDone)}) is deleted. This cannot be undone.`,
      ),
      confirmLabel: tr("unfinished_discard", undefined, "Discard"),
      destructive: true,
    });
    if (!ok) return;
    setBusy(job.txId);
    try {
      await discardUnfinished(scope, job.txId);
      setList((l) => (l ? { ...l, jobs: l.jobs.filter((j) => j.txId !== job.txId) } : l));
    } catch (e) {
      const text =
        e instanceof DiscardRefused && e.reason === "running"
          ? tr("unfinished_discard_running", undefined, "It is being sent right now. Stop it first.")
          : e instanceof DiscardRefused && e.reason === "not_found"
            ? tr("unfinished_gone", undefined, "The PS5 no longer has this upload.")
            : tr("unfinished_discard_failed", { error: caughtText(e) }, `Could not discard it: ${caughtText(e)}`);
      setRowError({ txId: job.txId, text });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      {dialog}
      <header className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="flex items-center gap-2 text-sm font-semibold"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <History size={14} className="shrink-0" />
          {tr("unfinished_title", undefined, "Unfinished uploads on this PS5")}
        </button>
        {open && (
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<RefreshCw size={12} />}
            onClick={() => void load()}
            disabled={loading}
          >
            {tr("unfinished_refresh", undefined, "Refresh")}
          </Button>
        )}
      </header>
      {open && (
        <div className="mt-3 grid gap-3 text-sm">
          <p className="text-xs text-[var(--color-muted)]">
            {tr(
              "unfinished_intro",
              undefined,
              "Uploads from this computer that stopped part-way and are no longer in the queue. The PS5 keeps them for 7 days. Resume from a folder with the same files, even if it is somewhere else now: every file is checked first, and only what matches is kept.",
            )}
          </p>
          {loading && (
            <div className="flex items-center gap-2 text-xs text-[var(--color-muted)]">
              <Spinner size={12} />
              {tr("unfinished_loading", undefined, "Looking on the PS5…")}
            </div>
          )}
          {!loading && error && (
            <ErrorCard
              title={tr("unfinished_read_failed", undefined, "Could not read the PS5")}
              detail={error}
            />
          )}
          {!loading && !error && list && !list.supported && (
            <p className="text-xs text-[var(--color-muted)]">
              {tr(
                "unfinished_unsupported",
                undefined,
                "The helper on this PS5 is too old for this. Send the latest helper, then try again.",
              )}
            </p>
          )}
          {!loading && !error && list?.supported && jobs.length === 0 && (
            <p className="text-xs text-[var(--color-muted)]">
              {tr("unfinished_empty", undefined, "Nothing unfinished on this PS5.")}
            </p>
          )}
          {!loading &&
            !error &&
            jobs.map((job) => (
              <div
                key={job.txId}
                className="rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface-3)] p-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-medium">{lastName(job.dest)}</div>
                    <div className="truncate text-xs text-[var(--color-muted)]" title={job.dest}>
                      {job.dest}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={<FolderOpen size={12} />}
                      onClick={() => void resumeFrom(job)}
                      disabled={job.running || job.singleFile || busy === job.txId}
                      title={
                        job.running
                          ? tr("unfinished_running", undefined, "Being sent right now")
                          : job.singleFile
                            ? tr(
                                "unfinished_single_file",
                                undefined,
                                "A single file: send it again from the Upload screen.",
                              )
                            : tr(
                                "unfinished_resume_tooltip",
                                undefined,
                                "Pick the folder with the same files. Every file is checked first; what matches stays on the PS5 and the rest is sent again.",
                              )
                      }
                    >
                      {tr("unfinished_resume_from", undefined, "Resume from…")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      leftIcon={<Trash2 size={12} />}
                      onClick={() => void discard(job)}
                      disabled={job.running || busy === job.txId}
                    >
                      {tr("unfinished_discard", undefined, "Discard")}
                    </Button>
                  </div>
                </div>
                <div className="mt-2">
                  <ProgressBar size="sm" value={job.bytesTotal > 0 ? job.bytesDone / job.bytesTotal : 0} label={job.dest} />
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-[var(--color-muted)] tabular-nums">
                  <span>
                    {tr(
                      "unfinished_progress",
                      {
                        done: formatBytes(job.bytesDone),
                        total: formatBytes(job.bytesTotal),
                        files: job.filesDone,
                        filesTotal: job.filesTotal,
                      },
                      `${formatBytes(job.bytesDone)} of ${formatBytes(job.bytesTotal)} on the PS5 (${job.filesDone} of ${job.filesTotal} files)`,
                    )}
                  </span>
                  {job.lastWriteMs > 0 && (
                    <span>
                      {tr(
                        "unfinished_last_write",
                        { ago: formatAgo(job.lastWriteMs) },
                        `Last written ${formatAgo(job.lastWriteMs)}`,
                      )}
                    </span>
                  )}
                  {job.running && (
                    <span>{tr("unfinished_running", undefined, "Being sent right now")}</span>
                  )}
                </div>
                {rowError?.txId === job.txId && (
                  <p role="alert" className="mt-2 text-xs text-[var(--color-bad)]">
                    {rowError.text}
                  </p>
                )}
              </div>
            ))}
        </div>
      )}
    </section>
  );
}
