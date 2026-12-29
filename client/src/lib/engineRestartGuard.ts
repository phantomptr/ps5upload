// A restart of the engine ends whatever it is running. In #1002 it ended a seven-hour
// conversion in its last step, with no question asked: the "engine unreachable" panel was up
// over an engine that was answering, and its Restart button did what it says. So before any
// restart the engine is asked (through the shell) what it is running, and the person is told.

import type { ConfirmOptions } from "../components/ConfirmDialog";
import type { Task } from "../state/tasks";
import { useTaskStore } from "../state/tasks";
import { engineRunningWork, type EngineRunningWork, type EngineWorkItem } from "./engineDiagnosis";

type Tr = (key: string, vars?: Record<string, string | number>, fallback?: string) => string;

/** What one running job is, in the words the question uses. */
export type RunningWorkKind = "conversion" | "upload" | "download" | "install" | "backup" | "job";

/** The kind of a running engine job. The app's own task for it knows best (the engine calls a
 *  conversion just a "job"); without one, what the engine calls it. */
export function runningWorkKind(item: EngineWorkItem, tasks: readonly Task[]): RunningWorkKind {
  const task = tasks.find((t) => t.engineJobId === item.id);
  if (task?.kind === "fpkg-convert") return "conversion";
  if (task?.kind === "download" || item.kind === "download") return "download";
  if (task?.kind.startsWith("upload-") || item.kind === "upload") return "upload";
  if (task?.kind.startsWith("pkg-") || item.kind === "install") return "install";
  if (item.kind === "save-backup") return "backup";
  return "job";
}

/** The sentence that names what a restart would end; null when the engine runs nothing. */
export function restartWarning(tr: Tr, active: readonly EngineWorkItem[], tasks: readonly Task[]): string | null {
  if (active.length === 0) return null;
  if (active.length > 1) {
    return tr(
      "engine_restart_busy_many",
      { n: active.length },
      "{n} jobs are running. Restarting the engine ends them.",
    );
  }
  switch (runningWorkKind(active[0], tasks)) {
    case "conversion":
      return tr("engine_restart_busy_conversion", undefined, "A conversion is running. Restarting the engine ends it.");
    case "upload":
      return tr("engine_restart_busy_upload", undefined, "An upload is running. Restarting the engine stops it.");
    case "download":
      return tr("engine_restart_busy_download", undefined, "A download is running. Restarting the engine stops it.");
    case "install":
      return tr("engine_restart_busy_install", undefined, "An install is running. Restarting the engine ends it.");
    case "backup":
      return tr(
        "engine_restart_busy_backup",
        undefined,
        "A save backup is running. Restarting the engine stops it; you can continue it in Save Data.",
      );
    case "job":
      return tr("engine_restart_busy_job", undefined, "A job is running. Restarting the engine ends it.");
  }
}

/** The question to ask before a restart that would end running work; null when there is none. */
export function restartQuestion(tr: Tr, work: EngineRunningWork, tasks: readonly Task[]): ConfirmOptions | null {
  const message = restartWarning(tr, work.active, tasks);
  if (!message) return null;
  return {
    title: tr("engine_restart_busy_title", undefined, "Restart while work is running?"),
    message,
    confirmLabel: tr("engine_restart_busy_go", undefined, "Restart anyway"),
    destructive: true,
  };
}

/**
 * Asks the engine what it is running and, when that is anything, asks the person. Resolves to
 * whether to go on with the restart, and what the engine said. An engine that does not answer
 * has nothing to ask about: that is the engine a restart is for.
 */
export async function clearToRestartEngine(
  confirm: (opts: ConfirmOptions) => Promise<boolean>,
  tr: Tr,
  readWork: () => Promise<EngineRunningWork> = engineRunningWork,
): Promise<{ go: boolean; work: EngineRunningWork }> {
  const work = await readWork();
  const question = restartQuestion(tr, work, useTaskStore.getState().tasks);
  if (!question) return { go: true, work };
  return { go: await confirm(question), work };
}
