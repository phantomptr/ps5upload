// The rows Convert's progress card shows for a pipeline, and one overall fraction for them.
// Pure: the card renders whatever this returns.

import type { Pipeline, PipelineMode, PipelineStage } from "../../state/fpkgConversion";
import type { Task } from "../../state/tasks";
import { isRemotePath } from "../../lib/remotePath";
import { isArchiveSource, isInPlaceArchive } from "../../state/fpkgConversion";

export type RowState = "pending" | "active" | "done" | "failed";

export interface StageRow {
  stage: PipelineStage;
  state: RowState;
  /** How long a finished stage took. */
  ms?: number;
  /** The active stage's own progress, when it reports bytes. */
  done?: number;
  total?: number;
}

const BUILD: readonly PipelineStage[] = ["check", "plan", "compress", "write", "verify"];
/** An image whose files are packed into AMPR LZ4 asset packs first. */
const PACKED_BUILD: readonly PipelineStage[] = ["check", "pack", "plan", "compress", "write", "verify"];
/** A plain folder from an image or package: written, then read back. */
const FOLDER: readonly PipelineStage[] = ["write", "verify"];
/** A folder whose files go into zstd packs first. */
const PACKED_FOLDER: readonly PipelineStage[] = ["pack", "write", "verify"];
const INSTALL: readonly PipelineStage[] = ["send", "install"];
/** A console dump is set aside, then its package installs (see lib/dumpSwap.ts). */
const SWAP: readonly PipelineStage[] = ["park", "install"];

/** Share of the whole run each stage stands for (compressing dominates a build). */
const WEIGHT: Record<PipelineStage, number> = {
  copy: 25,
  extract: 20,
  check: 2,
  pack: 40,
  plan: 2,
  compress: 55,
  write: 20,
  verify: 6,
  move: 12,
  park: 3,
  send: 10,
  install: 5,
};

function stagesFor(
  mode: PipelineMode,
  source: string,
  packs: boolean,
  unpacked: boolean,
): readonly PipelineStage[] {
  // The engine reads the image or package in place, wherever it is.
  if (mode === "folder") {
    const write = packs ? PACKED_FOLDER : FOLDER;
    if (!isInPlaceArchive(source)) return write;
    // From a .zip, .7z or .rar: copied here first when it is on a server, then looked into, and
    // unpacked only when it holds a game image. Without these rows the card showed no stage
    // at all (and 0%) for the whole copy, and a failure there marked no row.
    return [
      ...(isRemotePath(source) ? (["copy"] as const) : []),
      ...(unpacked ? (["extract"] as const) : []),
      "check",
      ...write,
    ];
  }
  const copy: PipelineStage[] = [];
  // A build reads a server folder or image in place; a server archive, or an image being
  // compressed (which reads local disk), is copied first.
  if (mode !== "install" && isRemotePath(source) && isArchiveSource(source)) {
    copy.push("copy");
  }
  if (mode !== "install" && isArchiveSource(source)) copy.push("extract");
  switch (mode) {
    case "convert-install":
      return [...copy, ...BUILD, ...(source.startsWith("ps5://") ? SWAP : INSTALL)];
    case "install":
      return source.startsWith("ps5://") ? SWAP : INSTALL;
    default:
      return [...copy, ...(packs ? PACKED_BUILD : BUILD)];
  }
}

/** Inserts "move" after "verify" when the run reported a move. */
function withMove(stages: readonly PipelineStage[], moved: boolean): readonly PipelineStage[] {
  const at = stages.indexOf("verify");
  if (!moved || at < 0) return stages;
  return [...stages.slice(0, at + 1), "move", ...stages.slice(at + 1)];
}

/** Sending while the console is still pulling the package; installing once it has it all. */
function installStage(task: Task | null): PipelineStage {
  const p = task?.progress;
  return p && p.total > 0 && p.current >= p.total ? "install" : "send";
}

export function stageRows(p: Pipeline, installTask: Task | null): StageRow[] {
  if (p.phase === "idle") return [];
  // Only a packed image or folder build packs; it shows the row once it has entered that stage.
  const packs = ("stage" in p && p.stage === "pack") || p.stageMs.pack !== undefined;
  // A folder from an archive unpacks it only when it must; the row shows once it has.
  const unpacked = ("stage" in p && p.stage === "extract") || p.stageMs.extract !== undefined;
  const moved = ("stage" in p && p.stage === "move") || p.stageMs.move !== undefined;
  const stages = withMove(stagesFor(p.mode, p.source, packs, unpacked), moved);
  const withMs = (stage: PipelineStage, state: RowState): StageRow =>
    p.stageMs[stage] !== undefined ? { stage, state, ms: p.stageMs[stage] } : { stage, state };
  if (p.phase === "done") return stages.map((s) => withMs(s, "done"));
  if (p.phase === "failed") {
    const at = stages.indexOf(p.stage);
    return stages.map((s, i) => withMs(s, i < at ? "done" : i === at ? "failed" : "pending"));
  }
  // A stream install is followed through its task; an upload install moves the pipeline's own
  // stage (there is no stream task).
  const current = INSTALL.includes(p.stage) && installTask ? installStage(installTask) : p.stage;
  const at = stages.indexOf(current);
  return stages.map((s, i) => {
    if (i < at) return withMs(s, "done");
    if (i > at) return { stage: s, state: "pending" };
    if (s === "send" && installTask?.progress) {
      return { stage: s, state: "active", done: installTask.progress.current, total: installTask.progress.total };
    }
    if (p.stageTotal > 0) {
      return { stage: s, state: "active", done: p.stageDone, total: p.stageTotal };
    }
    return { stage: s, state: "active" };
  });
}

/** 0..1 across the rows, each stage weighted by its share of the work. */
export function overallProgress(rows: StageRow[]): number {
  const total = rows.reduce((sum, r) => sum + WEIGHT[r.stage], 0);
  if (total === 0) return 0;
  const done = rows.reduce((sum, r) => {
    if (r.state === "done") return sum + WEIGHT[r.stage];
    if (r.state === "active" && r.total) return sum + WEIGHT[r.stage] * Math.min(1, (r.done ?? 0) / r.total);
    return sum;
  }, 0);
  return done / total;
}
