/**
 * The console's queue on Home (#982): what runs now (with its speed, elapsed time and time left),
 * then what waits, in order, then what ended and how. Cancel or Remove per item, Move to top for
 * what waits, Clear finished, Pause / Resume. Hidden while the queue is empty.
 */
import { useState } from "react";
import { ArrowUpToLine, CircleX, Copy, FileArchive, PackagePlus, Pause, Play, Trash2 } from "lucide-react";
import { formatBytes } from "../../lib/format";
import { ApiError } from "../api";
import { filesErrorText } from "../files/Files";
import { installCauseText } from "../files/pkg";
import { deviceNameText } from "../../lib/consoleLeases";
import { t } from "../strings";
import { RateLine } from "../ui/rate";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import {
  cancelOnConsole,
  cancelQueued,
  clearFinished,
  installTaken,
  linePosition,
  moveToTop,
  setPaused,
  stopsOnConsole,
  unfinished,
  useQueue,
  type Queue,
  type QueueItem,
} from "./queue";

/**
 * Stop for an install the console has taken (#1017): asks first, since the console deletes what it
 * installed so far, then has the console cancel it. A refusal stays in the dialog (the install goes
 * on). Shown only when the helper can (stopsOnConsole).
 */
export function ConsoleStopButton({ id, className, navDefault }: { id: number; className?: string; navDefault?: string }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    if (busy) return;
    setAsking(false);
    setError(null);
  };
  const confirm = () => {
    setBusy(true);
    setError(null);
    void cancelOnConsole(id)
      .then(() => setAsking(false))
      .catch((e: unknown) => setError(queueActionError(e) ?? t("cw_queue_console_stop_failed")))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <button
        type="button"
        className={className ?? "cw-focusable cw-button"}
        data-nav-default={navDefault}
        data-action="queue-console-stop"
        onClick={() => setAsking(true)}
      >
        <CircleX aria-hidden />
        <span>{t("cw_lib_stop")}</span>
      </button>
      {asking ? (
        <ConfirmDialog
          title={t("cw_queue_console_stop_title")}
          body={t("cw_queue_console_stop_body")}
          confirmLabel={t("cw_queue_console_stop_confirm")}
          danger
          busy={busy}
          error={error}
          onConfirm={confirm}
          onCancel={close}
        />
      ) : null}
    </>
  );
}

/** Why it waits, in words. The same game twice (title_busy) is refused, never waited on: failText says it. */
export function waitText(wait: string): string {
  // "pkg_install_busy_by: <device>": another device (an app) is installing; its name after ": " (#1073).
  const by = /^pkg_install_busy_by:\s*(.+)$/.exec(wait);
  if (by) return t("cw_queue_wait_device", { device: deviceNameText(by[1].trim().slice(0, 64), t) });
  if (wait === "convert_busy") return t("cw_queue_wait_convert");
  if (wait === "pkg_install_daemon_busy") return t("cw_queue_wait_app");
  return t("cw_queue_wait_install");
}

/** How a failed item failed, in words: an install's cause in the install's own words (#1073), a copy's as Files says it. */
export function failText(error: string, kind: QueueItem["kind"] = "copy"): string {
  if (error === "interrupted") return t("cw_queue_err_interrupted");
  if (kind === "install") {
    const by = /^pkg_install_busy_by:\s*(.+)$/.exec(error);
    if (by) return installCauseText("pkg_install_busy_by", by[1]) ?? error;
    if (error === "pkg_install_stream_failed") return t("cw_queue_err_stream_failed");
    if (error === "share_busy_installing") return t("cw_cleanup_err_install_running");
    const own = installCauseText(error);
    if (own) return own;
  }
  return filesErrorText(new ApiError(500, error)) ?? error;
}

/** What a running item does: a copy, an extract, a package copied in, an install straight from the
 *  share or from a USB/extended drive (#1073), or an install. */
export function doingText(i: QueueItem): string {
  if (i.kind === "copy") return t("cw_queue_copying");
  if (i.kind === "extract") return t("cw_queue_extracting");
  if (i.step === 2 || i.via === "stream") return t("cw_queue_streaming");
  if (i.step === 0 && i.src.startsWith("smb://")) return t("cw_queue_staging");
  if (/^\/mnt\/(usb|ext)\d+\//.test(i.src)) return t("cw_queue_streaming_drive");
  return t("cw_queue_installing");
}

/** The item's state line: "Copying · 45% · 1.2 GiB of 2.6 GiB", "#2 in line", "Failed: …". */
export function itemLine(q: Queue, i: QueueItem): string {
  if (i.state === "running") {
    if (i.cancel) return t("cw_files_batch_cancelling");
    const doing = doingText(i);
    if (!(i.bytes_total > 0)) return doing;
    const pct = Math.min(100, Math.floor((i.bytes_done / i.bytes_total) * 100));
    return `${doing} · ${t("cw_home_percent", { n: pct })} · ${t("cw_home_progress_bytes", { done: formatBytes(i.bytes_done), total: formatBytes(i.bytes_total) })}`;
  }
  if (i.state === "pending") return i.wait ? waitText(i.wait) : t("cw_queue_position", { n: linePosition(q, i.id) });
  if (i.state === "done") return t("cw_home_state_done");
  if (i.state === "cancelled") return t("cw_queue_cancelled");
  return t("cw_queue_failed", { why: failText(i.error, i.kind) });
}

function QueueRow({ q, i, onError }: { q: Queue; i: QueueItem; onError: (e: unknown) => void }) {
  const Icon = i.kind === "copy" ? Copy : i.kind === "extract" ? FileArchive : PackagePlus;
  const running = i.state === "running";
  const pos = i.state === "pending" ? linePosition(q, i.id) : 0;
  const pct = running && i.bytes_total > 0 ? Math.min(100, Math.floor((i.bytes_done / i.bytes_total) * 100)) : null;
  const act = acting(onError);
  return (
    <li className={`cw-task is-${running ? "running" : i.state === "pending" ? "running" : i.state === "done" ? "done" : "failed"}`} data-queue-item={i.id}>
      <div className="cw-focusable cw-task-main" tabIndex={0}>
        <Icon className="cw-task-icon" aria-hidden />
        <div className="cw-task-text">
          <div className="cw-task-title">
            <span>
              {t(i.kind === "copy" ? "cw_home_kind_copy" : i.kind === "extract" ? "cw_queue_kind_extract" : "cw_lib_install")}
              {i.name ? <span className="cw-dim"> · <span dir="auto">{i.name}</span></span> : null}
            </span>
          </div>
          {running ? (
            <div className="cw-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
              <div className={`cw-bar-fill${pct == null ? " is-unknown" : ""}`} style={{ width: `${pct ?? 100}%` }} />
            </div>
          ) : null}
          <div className="cw-task-sub">{itemLine(q, i)}</div>
          {running && !i.cancel ? (
            <div className="cw-task-sub">
              <RateLine id={i.job ? `q:${i.job}` : `q:${i.id}`} done={i.bytes_done} total={i.bytes_total} elapsedS={i.elapsed_s} />
            </div>
          ) : null}
          {i.state === "done" && i.note ? (
            <div className="cw-task-sub cw-field-error" data-queue-note="">
              {t("cw_pkg_name_kept", { reason: i.note })}
            </div>
          ) : null}
          {installTaken(i) && !i.cancel && !q.consoleStop ? (
            <div className="cw-task-sub cw-dim" data-queue-unstoppable="">
              {t("cw_queue_install_unstoppable")}
            </div>
          ) : null}
        </div>
      </div>
      {pos > 1 ? (
        <button type="button" className="cw-focusable cw-button" data-action="queue-top" onClick={act(() => moveToTop(i.id))}>
          <ArrowUpToLine aria-hidden />
          <span>{t("cw_queue_top")}</span>
        </button>
      ) : null}
      {unfinished(i) && !i.cancel && !installTaken(i) ? (
        <button type="button" className="cw-focusable cw-button" data-action="queue-cancel" onClick={act(() => cancelQueued(i.id))}>
          {running ? <CircleX aria-hidden /> : <Trash2 aria-hidden />}
          <span>{t(running ? "cw_home_cancel_task" : "cw_queue_remove")}</span>
        </button>
      ) : null}
      {stopsOnConsole(q, i) ? <ConsoleStopButton id={i.id} /> : null}
    </li>
  );
}

/** Rows shown at once, and how many of what ended stay above what runs: 512 rows are too much for the
 *  PS5's browser. */
export const ROWS = 100;
const ENDED_ABOVE = 20;

/** The rows to show: all when they are few, else those around the one that runs (or is next). */
export function shownRows(items: readonly QueueItem[]): { rows: readonly QueueItem[]; before: number; after: number } {
  if (items.length <= ROWS) return { rows: items, before: 0, after: 0 };
  const at = items.findIndex(unfinished);
  const from = Math.min(Math.max(0, (at < 0 ? items.length : at) - ENDED_ABOVE), items.length - ROWS);
  return { rows: items.slice(from, from + ROWS), before: from, after: items.length - from - ROWS };
}

/** The queue's section (pure: the state comes in, for tests). */
export function QueueView({ q, onError }: { q: Queue; onError: (e: unknown) => void }) {
  if (!q.items.length && !q.paused) return null;
  const ended = q.items.some((i) => !unfinished(i));
  const waiting = q.items.some(unfinished);
  const act = acting(onError);
  const { rows, before, after } = shownRows(q.items);
  return (
    <section className="cw-home-section" data-queue="">
      <h2 className="cw-h2">{t("cw_queue_title")}</h2>
      {q.paused ? (
        <p className="cw-msg" role="status">
          {t(q.reason === "interrupted_install" ? "cw_queue_paused_interrupted" : "cw_queue_paused")}
        </p>
      ) : null}
      {before > 0 ? <p className="cw-dim" data-queue-before="">{t("cw_cleanup_and_more", { count: before })}</p> : null}
      <ul className="cw-tasks">
        {rows.map((i) => (
          <QueueRow key={i.id} q={q} i={i} onError={onError} />
        ))}
      </ul>
      {after > 0 ? <p className="cw-dim" data-queue-after="">{t("cw_cleanup_and_more", { count: after })}</p> : null}
      <div className="cw-dialog-buttons">
        {q.paused ? (
          <button type="button" className="cw-focusable cw-button" data-action="queue-resume" onClick={act(() => setPaused(false))}>
            <Play aria-hidden />
            <span>{t("cw_queue_resume")}</span>
          </button>
        ) : waiting ? (
          <button type="button" className="cw-focusable cw-button" data-action="queue-pause" onClick={act(() => setPaused(true))}>
            <Pause aria-hidden />
            <span>{t("cw_queue_pause")}</span>
          </button>
        ) : null}
        {ended ? (
          <button type="button" className="cw-focusable cw-button" data-action="queue-clear" onClick={act(clearFinished)}>
            <Trash2 aria-hidden />
            <span>{t("cw_queue_clear")}</span>
          </button>
        ) : null}
      </div>
    </section>
  );
}

/** A button's action: the line of the action before it goes first (null), then its own error. */
const acting = (onError: (e: unknown) => void) => (fn: () => Promise<void>) => () => {
  onError(null);
  void fn().catch(onError);
};

/**
 * What a failed queue action says, or null for nothing. The item ended or started between the
 * press and the helper's answer (Remove pressed twice, Move to top on one that just began): the
 * list already shows that, and it is not a failure. The line used to stay under the queue for
 * as long as Home was open, over later actions that worked.
 */
export function queueActionError(e: unknown): string | null {
  if (e == null) return null;
  if (e instanceof ApiError && (e.code === "ended" || e.code === "not_pending" || e.code === "unknown_item")) return null;
  // Stop pressed just as the console's installer took the install (#1017): it goes on.
  if (e instanceof ApiError && e.code === "install_unstoppable") return t("cw_queue_install_unstoppable");
  // The console refused to cancel a taken install (#1017): it goes on.
  if (e instanceof ApiError && e.code === "console_cancel_failed") return t("cw_queue_console_stop_failed");
  return filesErrorText(e);
}

/** Home's queue section, live. */
export function QueueSection() {
  const { queue } = useQueue();
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <QueueView q={queue} onError={(e) => setError(queueActionError(e))} />
      {error ? (
        <p className="cw-field-error" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}
