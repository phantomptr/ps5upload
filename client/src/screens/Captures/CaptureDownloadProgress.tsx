import { Square } from "lucide-react";

import { jobCancel } from "../../api/ps5";
import { ProgressBar } from "../../components/ProgressBar";
import { hostOf } from "../../lib/addr";
import { formatBytes } from "../../lib/format";
import { formatDuration } from "../../lib/formatDate";
import { useTr } from "../../state/lang";
import { useTaskStore, type Task } from "../../state/tasks";
import {
  stopWatchedJob,
  useWatchedJobStore,
  watchedJob,
  type WatchedJob,
} from "../../state/watchedJobs";

type Tr = ReturnType<typeof useTr>;

/** A time left worth showing, as the activity strip judges it: positive, finite, under 30 days. */
function shownEta(eta: number | undefined | null): eta is number {
  return eta != null && eta > 0 && Number.isFinite(eta) && eta < 30 * 86_400;
}

/** The watched-job key of a clip or screenshot download from `host` (#1062). One per file, so
 *  the row finds its download again after the screen was left and opened again. */
export function captureDownloadKey(host: string, path: string): string {
  return `capture-dl:${hostOf(host)}:${path}`;
}

/** The key of the copy a clip preview downloads first. */
export function capturePreviewKey(host: string, path: string): string {
  return `capture-preview:${hostOf(host)}:${path}`;
}

/** The key of the copy a clip is shared from. */
export function captureShareKey(host: string, path: string): string {
  return `capture-share:${hostOf(host)}:${path}`;
}

/** What a running download says about itself: how much of how much, the share, the speed and the
 *  time left. Only figures the engine and the task actually have: no size yet means no share and
 *  no time left, and no speed until bytes have moved (#1062). `pct` is null while the size is
 *  unknown. */
export function captureDownloadFigures(
  job: Pick<WatchedJob, "sent" | "total">,
  task: Pick<Task, "rate" | "eta"> | null | undefined,
  tr: Tr,
): { pct: number | null; figures: string[] } {
  const { sent, total } = job;
  const out: string[] = [];
  const pct = total > 0 ? Math.min(100, (sent / total) * 100) : null;
  if (total > 0) {
    const cur = formatBytes(sent);
    const all = formatBytes(total);
    out.push(tr("activity_bytes_of", { cur, total: all }, `${cur} of ${all}`));
    out.push(`${Math.floor(pct ?? 0)}%`);
  } else if (sent > 0) {
    out.push(formatBytes(sent));
  } else {
    out.push(tr("queue_phase_preparing", undefined, "Getting ready…"));
  }
  if (task?.rate?.stalled) {
    out.push(tr("task_stalled", undefined, "Stalled"));
  } else if (task?.rate && task.rate.bytesPerSec >= 1) {
    out.push(`${formatBytes(task.rate.bytesPerSec)}/s`);
  }
  const eta = task?.eta;
  if (total > 0 && shownEta(eta)) {
    const time = formatDuration(eta);
    out.push(tr("activity_left", { time }, `${time} left`));
  }
  return { pct, figures: out };
}

/** A download's bar and figures under its row, with Stop, while it runs. Nothing otherwise. */
export function CaptureDownloadProgress({
  jobKey,
  name,
  stoppable = true,
}: {
  jobKey: string;
  name: string;
  stoppable?: boolean;
}) {
  const tr = useTr();
  const job = useWatchedJobStore((s) => watchedJob(s, jobKey));
  const taskId = job?.taskId ?? null;
  const task = useTaskStore((s) => (taskId ? s.tasks.find((t) => t.id === taskId) : undefined));
  if (!job || job.phase !== "running") return null;
  const { pct, figures } = captureDownloadFigures(job, task, tr);
  return (
    <div className="mt-1.5 flex min-w-0 items-center gap-2" data-testid="capture-download-progress">
      <div className="min-w-0 flex-1">
        <ProgressBar
          size="sm"
          value={pct != null ? pct / 100 : null}
          label={tr("bg_downloading", { name }, `Downloading ${name}`)}
        />
        <div
          className="mt-1 truncate tabular-nums text-[var(--color-muted)]"
          data-testid="capture-download-figures"
        >
          {figures.join(" · ")}
        </div>
      </div>
      {stoppable && (
        <button
          type="button"
          onClick={() => stopWatchedJob(jobKey, { jobCancel })}
          disabled={job.stopRequested}
          className="icon-orb-button !h-8 !w-8 shrink-0 text-[var(--color-muted)] hover:text-[var(--color-text)] disabled:opacity-50"
          aria-label={tr("stop", undefined, "Stop")}
          title={tr("stop", undefined, "Stop")}
        >
          <Square size={11} />
        </button>
      )}
    </div>
  );
}
