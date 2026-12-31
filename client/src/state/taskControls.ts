import { saveBackupRunsApi } from "../api/saveBackup";
import { cancelStaging } from "../lib/browserStaging";
import { archiveLinksApi } from "../api/archiveLinks";
import { changeArchiveLists } from "./archiveLinks";
import { cancelConsoleTaskRow } from "./consoleTasks";
import { useFpkgConversion } from "./fpkgConversion";
import { useFsBulkOpStore } from "./fsBulkOp";
import { retryInstallReverify } from "./pkgLibrary";
import { saveBackupChanged } from "./saveBackupRuns";
import { useTransferStore } from "./transfer";
import { isInstallWork, useUploadQueueStore } from "./uploadQueue";
import { askInstall } from "./installAsk";
import { isTerminal, type Task } from "./tasks";
import { invoke } from "../lib/invokeLogged";
import { trStatic } from "../lib/trStatic";
import { useToastStore } from "./toasts";
import { offersConflictActions } from "../lib/destinationConflict";
import { cancelKindOf, consoleCanCancelInstall, consoleCancelInstall } from "../api/installCancel";
import { hostOf } from "../lib/addr";

type StopAsk = (ask: { title: string; message: string; confirmLabel: string; destructive: boolean }) => Promise<boolean>;

/**
 * Stop for a running install (Activity, the task list and the queue row ask the same question).
 * The PS5 may have taken the install already: stopping the app's job then leaves its download.
 * When the console's helper can cancel it (#1017), Stop cancels it on the PS5 too, which deletes
 * what it installed so far, and the question says that. `stop` stops the app's job. False when
 * the user said no.
 */
export async function stopRunningInstall(
  item: { addr: string; contentId?: string | null; category?: string | null },
  ask: StopAsk,
  stop: () => void,
): Promise<boolean> {
  const kind = cancelKindOf(item.category);
  const host = item.contentId && kind ? hostOf(item.addr) : "";
  if (item.contentId && kind && (await consoleCanCancelInstall(host))) {
    const ok = await ask({
      title: trStatic("queue_stop_install_title", "Stop this install?"),
      message: trStatic(
        "queue_stop_install_console_body",
        "The PS5 stops the install and deletes what it installed so far.",
      ),
      confirmLabel: trStatic("queue_stop_install_console_ok", "Stop and delete"),
      destructive: true,
    });
    if (!ok) return false;
    const r = await consoleCancelInstall(host, item.contentId, kind);
    // no_task: the PS5 has no download for it (not taken yet, or done): the app's stop is all.
    if (!r.ok && r.reason !== "no_task") {
      useToastStore.getState().push({
        tone: "warn",
        message: trStatic(
          "queue_stop_install_console_failed",
          "The PS5 didn't stop its install, so it may go on. You can still cancel it from the PS5's Downloads list.",
        ),
      });
    }
    stop();
    return true;
  }
  const ok = await ask({
    title: trStatic("queue_stop_install_title", "Stop this install?"),
    message: trStatic(
      "queue_stop_install_body",
      "ps5upload stops sending the package and removes it from the queue. If the PS5 still lists the download, delete it in the PS5's Downloads.",
    ),
    confirmLabel: trStatic("queue_stop_install_ok", "Stop install"),
    destructive: true,
  });
  if (!ok) return false;
  stop();
  return true;
}

export type TaskCommand = "cancel" | "retry";

export interface TaskCapabilities {
  canCancel: boolean;
  canRetry: boolean;
  canPause: false;
  canResume: false;
}

/** Derive controls from the live owning store, not the facade status alone. */
export function taskCapabilities(task: Task): TaskCapabilities {
  const none: TaskCapabilities = {
    canCancel: false,
    canRetry: false,
    canPause: false,
    canResume: false,
  };
  const control = task.control;
  if (!control) return none;

  if (control.owner === "transfer") {
    const phase = useTransferStore.getState().phasesByHost[control.host];
    return { ...none, canCancel: phase?.kind === "running" || phase?.kind === "starting" };
  }
  if (control.owner === "fs-bulk") {
    const op = useFsBulkOpStore.getState().byHost[control.host];
    return { ...none, canCancel: op?.op != null && !op.cancelRequested };
  }
  if (control.owner === "link-download") {
    return { ...none, canCancel: task.status === "running" || task.status === "queued" };
  }
  if (
    control.owner === "remote-fetch" ||
    control.owner === "archive-download" ||
    control.owner === "browser-staging" ||
    control.owner === "save-backup-run"
  ) {
    return { ...none, canCancel: task.status === "running" };
  }
  if (control.owner === "console-task") {
    return { ...none, canCancel: task.status === "running" && control.cancellable };
  }
  if (control.owner === "fpkg-convert") {
    // Only the run that owns this row: an old Convert row must never stop a newer conversion.
    const p = useFpkgConversion.getState().pipeline;
    return {
      ...none,
      canCancel:
        !isTerminal(task.status) && p.phase === "running" && p.taskId === task.id && p.jobId != null,
    };
  }
  if (control.owner === "pkg-install") {
    // An install Sony accepted but we could not confirm. Nothing to cancel —
    // the install is the console's — but the user can ask us to look again
    // (the Recheck action), which is what "retry" means for this owner.
    return { ...none, canRetry: task.status === "awaiting" };
  }

  const item = useUploadQueueStore.getState().items.find(
    (candidate) => candidate.id === control.itemId,
  );
  if (!item) return none;
  if (isInstallWork(item)) {
    // An install's row (the task its install registered): Cancel stops it through the queue,
    // as the queue row's Stop does. Retry stays on the queue row, which says what it repeats.
    return {
      ...none,
      canCancel: (item.status === "running" && !item.stopping) || item.status === "pending",
    };
  }
  return {
    ...none,
    canCancel: item.status === "running" || item.status === "pending",
    // A taken destination fails the same way again: its queue row asks Replace or elsewhere.
    canRetry: item.status === "failed" && !offersConflictActions(item),
  };
}

/** Says that a job is still running because the request to stop it failed. */
function cancelFailed(e: unknown): false {
  const msg = e instanceof Error ? e.message : String(e);
  useToastStore.getState().push({
    tone: "warn",
    message: trStatic("engine_job_cancel_failed", "Couldn't stop it: {msg}. It is still running; try again.", { msg }),
  });
  return false;
}

/** Execute a command against the feature that owns the work. Task status is
 * intentionally not touched here; taskWiring observes the owner's resulting
 * state and updates the facade after the command takes effect. */
export async function commandTask(task: Task, command: TaskCommand): Promise<boolean> {
  const control = task.control;
  if (!control) return false;

  if (command === "cancel") {
    if (control.owner === "transfer") {
      useTransferStore.getState().cancel(control.host);
      return true;
    }
    if (control.owner === "fs-bulk") {
      useFsBulkOpStore.getState().requestCancel(control.host);
      return true;
    }
    if (control.owner === "pkg-install") return false;
    if (control.owner === "fpkg-convert") {
      if (!taskCapabilities(task).canCancel) return false;
      await useFpkgConversion.getState().cancel();
      return true;
    }
    if (control.owner === "link-download") {
      await invoke("pkg_remote_download_cancel", { id: control.downloadId });
      return true;
    }
    if (control.owner === "archive-download") {
      try {
        await changeArchiveLists(() => archiveLinksApi.cancel(control.listId));
        return true;
      } catch (e) {
        return cancelFailed(e);
      }
    }
    if (control.owner === "browser-staging") return cancelStaging(control.stagingId);
    if (control.owner === "remote-fetch") {
      // The fetch stops at its next chunk; materializeRemote then settles the task as cancelled.
      await invoke("job_cancel", { jobId: control.jobId });
      return true;
    }
    if (control.owner === "console-task") {
      try {
        await cancelConsoleTaskRow(control.host, control.taskId);
        return true;
      } catch (e) {
        return cancelFailed(e);
      }
    }
    if (control.owner === "save-backup-run") {
      try {
        // It stops after the step it is on; the next look finishes the row.
        await saveBackupRunsApi.cancel(control.which);
        return true;
      } catch (e) {
        return cancelFailed(e);
      } finally {
        saveBackupChanged();
      }
    }
    const item = useUploadQueueStore.getState().items.find((it) => it.id === control.itemId);
    if (item && isInstallWork(item) && item.status === "running") {
      return stopRunningInstall(item, askInstall, () => useUploadQueueStore.getState().cancelItem(control.itemId));
    }
    useUploadQueueStore.getState().cancelItem(control.itemId);
    return true;
  }

  if (control.owner === "pkg-install") {
    return retryInstallReverify(task);
  }
  if (control.owner !== "upload-queue") return false;
  const retried = useUploadQueueStore.getState().retryItem(control.itemId);
  if (retried) {
    await useUploadQueueStore.getState().startHost(control.host, { onlyIds: [control.itemId] });
  }
  return retried;
}
