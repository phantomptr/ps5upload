// Card ③ Build & install: the one set of choices (what to make, what happens after) that both
// Convert and the queue use, with the start buttons; then the stage list while a run goes, then
// the result with the actions that fit it. Every action targets the package the pipeline names.

import { useEffect, useState, type ComponentProps } from "react";

import { CheckCircle2, Circle, ListPlus, Loader2, Pause, Play, XCircle } from "lucide-react";

import { Button, Card, Checkbox, ProgressBar, Toggle } from "../../components";
import type { ConvertThen } from "../../state/convertQueue";
import type { MakeKind } from "../../state/convertPrefs";
import { makesFolder, makesImage, pausedSoFar, stagePausedSoFar } from "../../state/fpkgConversion";
import type { InstallMethod, Pipeline, PipelineStage } from "../../state/fpkgConversion";
import { useTr } from "../../state/lang";
import { formatBytes } from "../../lib/format";
import type { Task } from "../../state/tasks";
import { ImageDestination } from "./ImageDestination";
import { ServerDestination } from "./ServerDestination";
import { displayPath, isRemotePath, parseRemotePath } from "../../lib/remotePath";
import { useConnectionsStore } from "../../state/connections";
import type { ImageFormat } from "../../api/fpkg";
import { overallProgress, stageRows, type StageRow } from "./stages";
import type { Lz4Choice } from "./ImageOptions";
import { GentleToggle } from "./GentleToggle";
import { mountablePackage } from "./mountRun";

export { lz4Active, type Lz4Choice } from "./ImageOptions";

/** The app's one size formatter (IEC), kept under this name for the Convert cards. */
export const prettyBytes = formatBytes;

export function prettyDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Bytes per second over `ms`, or 0 when too little time has passed to say. */
export function rateOf(bytes: number, ms: number): number {
  return ms >= 1000 ? (bytes * 1000) / ms : 0;
}

/** The delete button's label: the first press arms it, the second confirms. */
export function deleteLabel(armed: boolean): string {
  return armed ? "Confirm delete" : "Delete package";
}

const LABEL: Record<PipelineStage, [string, string]> = {
  copy: ["fpkg.stage.copy", "Copy from server"],
  extract: ["fpkg.stage.extract", "Unpack archive"],
  check: ["fpkg.stage.check", "Check source"],
  pack: ["fpkg.stage.pack", "Pack assets"],
  plan: ["fpkg.stage.plan", "Plan package"],
  compress: ["fpkg.stage.compress", "Compress"],
  write: ["fpkg.stage.write", "Write package"],
  verify: ["fpkg.stage.verify", "Verify"],
  move: ["fpkg.stage.move", "Move to output"],
  park: ["fpkg.stage.park", "Set the dump aside"],
  send: ["fpkg.stage.send", "Send to PS5"],
  install: ["fpkg.stage.install", "Install on PS5"],
};

/** An LZ4 image build (its pack stage ran) that came out no smaller than the source: the
 *  game's data was already compressed. Said, rather than leaving "101% of" unexplained. */
export function lz4SavedNothing(
  p: { mode: string; packageBytes: number; stageMs: Partial<Record<string, number>> },
  sourceBytes: number | undefined,
): boolean {
  return (
    p.mode === "image" &&
    p.stageMs.pack !== undefined &&
    !!sourceBytes &&
    p.packageBytes >= sourceBytes * 0.99
  );
}

/** An image or folder build that packed the game's files (LZ4 or zstd): its pack stage ran. */
export function usedPacks(p: { mode: string; stageMs: Partial<Record<string, number>> }): boolean {
  return (p.mode === "image" || p.mode === "folder") && p.stageMs.pack !== undefined;
}

export interface RunCardProps {
  pipeline: Pipeline;
  /** The stream-install task, while one runs. */
  installTask: Task | null;
  /** Kraken Mount runs on the console (and ShadowMount+ does not). */
  kraken?: boolean;
  /** Put the kept package where Kraken Mount mounts it, instead of installing it. */
  onMount?: () => void;
  /** That placement: running, and how it ended. */
  mountRun?: { busy: boolean; result: { ok: boolean; message: string } | null };
  host: string;
  /** A console is connected and ready for an install. */
  canInstall: boolean;
  /** A checked source is ready to convert (false while none is chosen). */
  canConvert?: boolean;
  /** The source is an .exfat / .ffpkg image (it can also become a .ffpfsc). */
  isImage: boolean;
  deleteArmed: boolean;
  /** The game's title, for the result line. */
  title?: string | null;
  /** The game's size, for the package's share of it. */
  sourceBytes?: number;
  /** What to make and what happens after: the one choice Convert and the queue both use. */
  choice: OutputChoiceProps;
  /** Convert the current game as chosen. */
  onRun: () => void;
  /** The source is a game folder on this computer, so it can become an image here. */
  canImage?: boolean;
  /** The source is a game image or a package, so it can become a plain folder. */
  canFolder?: boolean;
  /** The source is a folder already: there is nothing to unpack. */
  isFolderSource?: boolean;
  /** One line saying what the run makes, of which game, where (from ① to ③). */
  summary?: string;
  /** The languages this run leaves out (#1221), by name; nothing shown when absent. */
  leftOutLanguages?: string;
  /** Add the current game to the queue, with the same choice. */
  onQueue?: () => void;
  canQueue?: boolean;
  onCompress: () => void;
  onCancel: () => void;
  /** Cancel this game and hold the ones waiting behind it: offered while a queue runs. */
  onCancelAndStop?: () => void;
  /** Hold the running job where it is (#631); absent where it cannot pause. */
  onPause?: () => void;
  onResume?: () => void;
  /** Install the kept package: streamed from this computer, or uploaded to the PS5 first. */
  onInstall: (method: InstallMethod) => void;
  onLaunch: () => void;
  /** Absent when no file manager can open the output (browser build, or an engine on
   *  another machine). */
  onShowFolder?: () => void;
  onDelete: () => void;
  onAnother: () => void;
  /** The source is a dump on the console: installing swaps it out (Convert & replace). */
  replaces?: boolean;
  /** Open the built package in the viewer. */
  onViewPackage?: () => void;
  /** After a swap: delete the set-aside dump, or keep it. */
  onFinishReplace?: (choice: "delete" | "keep") => void;
  /** A finished image: put it in the Upload queue (`deleteAfter`: remove it here once sent). */
  onUploadImage?: (deleteAfter: boolean) => void;
  /** A finished image already in the Upload queue: open Upload to see it. */
  onOpenUpload?: () => void;
  /** The console a Convert & install run installs on, by name (recorded when it started). */
  targetLabel?: string | null;
}

function RowIcon({ state, paused }: { state: StageRow["state"]; paused?: boolean }) {
  if (state === "active" && paused)
    return <Pause size={16} className="text-[var(--color-muted)]" aria-hidden />;
  switch (state) {
    case "done":
      return <CheckCircle2 size={16} className="text-[var(--color-good)]" aria-hidden />;
    case "active":
      return <Loader2 size={16} className="animate-spin text-[var(--color-accent)]" aria-hidden />;
    case "failed":
      return <XCircle size={16} className="text-[var(--color-bad)]" aria-hidden />;
    default:
      return <Circle size={16} className="text-[var(--color-muted)]" aria-hidden />;
  }
}

/** The current time, ticking once a second while `live` (speeds and times left move). */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [live]);
  return now;
}

type Tr = ReturnType<typeof useTr>;

/** The idle card's main button: what it says and whether it can be pressed. Shared with the
 *  Workshop's bottom bar, which offers the same button while ④ is scrolled out of view. */
export function idleRun(
  props: Pick<RunCardProps, "choice" | "canConvert" | "canFolder" | "canImage" | "replaces">,
  tr: Tr,
): { label: string; canRun: boolean } {
  const c = props.choice;
  const image = c.make === "image";
  const folder = c.make === "folder";
  const sends = c.then !== "keep";
  // Save to: PS5 that this image can't do (or with no console) runs nothing; nor does Save to:
  // a server with no folder chosen, or for an image that can't go there.
  const ps5Blocked = image && c.saveTo === "ps5" && !savesToPs5(c);
  const serverBlocked = (image || folder) && c.saveTo === "server" && !savesToServer(c);
  const canRun =
    props.canConvert !== false &&
    !ps5Blocked &&
    !serverBlocked &&
    (folder ? !!props.canFolder : !image || !!props.canImage);
  const label = folder
    ? tr("fpkg.folder.make", undefined, "Make game folder")
    : image
      ? c.imageCompress
        ? tr("fpkg.image.make_compressed", undefined, "Make compressed image")
        : tr("fpkg.image.make", undefined, "Make game image")
      : !sends
        ? tr("fpkg.convertOnly", undefined, "Convert only")
        : props.replaces
          ? tr("fpkg.convertReplace", undefined, "Convert & replace")
          : tr("fpkg.convertInstall", undefined, "Convert & install");
  return { label, canRun };
}

export function RunCard(props: RunCardProps) {
  const tr = useTr();
  const { pipeline: p, installTask } = props;
  const now = useNow(p.phase === "running");
  const rows = stageRows(p, installTask);
  // An image build plans, writes and verifies an image, not a package.
  const image = p.phase !== "idle" && makesImage(p.mode);
  const folder = p.phase !== "idle" && makesFolder(p.mode);
  const label = (s: PipelineStage) =>
    folder && s === "write"
      ? tr("fpkg.stage.write_folder", undefined, "Write folder")
      : folder && s === "verify"
        ? tr("fpkg.stage.verify_folder", undefined, "Read the folder back")
        : image && s === "plan"
      ? tr("fpkg.stage.plan_image", undefined, "Plan image")
      : image && s === "write"
        ? tr("fpkg.stage.write_image", undefined, "Write image")
        : image && s === "verify"
          ? tr("fpkg.stage.verify_image", undefined, "Read the image back")
          : tr(LABEL[s][0], undefined, LABEL[s][1]);

  /** " · 96 MiB/s · 21 min left" for the active row: the install task's figures while sending,
   *  else measured from the stage's own bytes since it began. */
  const speedAndEta = (r: StageRow): string => {
    const remaining = (r.total ?? 0) - (r.done ?? 0);
    let rate = 0;
    let eta = 0;
    if (r.stage === "send" && installTask) {
      rate = installTask.rate?.bytesPerSec ?? 0;
      eta = (installTask.eta ?? 0) * 1000;
    } else if (p.phase === "running") {
      if (p.paused) return "";
      // Paused time is not slow progress: it is left out of the speed.
      rate = rateOf(r.done ?? 0, now - p.stageStartedMs - stagePausedSoFar(p, now));
      eta = rate > 0 ? (remaining / rate) * 1000 : 0;
    }
    return (
      (rate > 0 ? ` · ${prettyBytes(rate)}/s` : "") +
      (eta > 0 ? ` · ${tr("fpkg.timeLeft", { time: prettyDuration(eta) }, "{time} left")}` : "")
    );
  };

  const title = (
    <>
      <div className="text-sm font-medium">
        {tr("fpkg.card.run_v2", undefined, "④ Build & install")}
      </div>
      {props.leftOutLanguages && (
        <div className="text-xs text-[var(--color-warn)]" data-testid="run-left-out-languages">
          {tr("fpkg.langs.picked", { names: props.leftOutLanguages }, "Leaving out: {names}")}
        </div>
      )}
    </>
  );

  if (p.phase === "idle") {
    const c = props.choice;
    const image = c.make === "image";
    const folder = c.make === "folder";
    const sends = c.then !== "keep";
    const { label: runLabel, canRun } = idleRun(props, tr);
    return (
      <Card padded={false} className="p-3.5 sm:p-4">
        <div className="flex flex-col gap-2.5">
          {title}
          {props.summary && (
            <div className="text-xs text-[var(--color-muted)]" data-testid="run-summary">
              {props.summary}
            </div>
          )}
          <OutputChoice {...c} />
          <div className="flex flex-wrap gap-2 border-t border-[var(--color-border)] pt-3">
            <Button variant="primary" onClick={props.onRun} disabled={!canRun}>
              {runLabel}
            </Button>
            {props.onQueue && (
              <Button leftIcon={<ListPlus size={14} />} onClick={props.onQueue} disabled={!props.canQueue}>
                {tr("cq_add_current", undefined, "Add this game to the queue")}
              </Button>
            )}
            {props.isImage && (
              <Button variant="ghost" onClick={props.onCompress}>
                {tr("fpkg.compress", undefined, "Compress to .ffpfsc")}
              </Button>
            )}
          </div>
          <GentleToggle compact />
          {image && !props.canImage && props.canConvert !== false && (
            <div className="text-xs text-[var(--color-muted)]">
              {tr(
                "fpkg.image.folderOnly_v4",
                undefined,
                "Only a game folder, game image or archive (.zip, .7z, .rar) with a game in it can become a game image; an archive is unpacked into the output folder first.",
              )}
            </div>
          )}
          {folder && props.isFolderSource && (
            <div className="text-xs text-[var(--color-muted)]" data-testid="folder-already">
              {tr("fpkg.folder.already", undefined, "This is already a folder")}
            </div>
          )}
          {folder && !props.isFolderSource && !props.canFolder && props.canConvert !== false && (
            <div className="text-xs text-[var(--color-muted)]">
              {tr(
                "fpkg.folder.sourceOnly",
                undefined,
                "Only a game image or a package made with the debug key can become a folder; unpack an archive first.",
              )}
            </div>
          )}
          {props.replaces && props.canInstall && !image && sends && (
            <div className="text-xs text-[var(--color-muted)]">
              {tr(
                "fpkg.replaceHint",
                undefined,
                "The dump on the PS5 is set aside while its package installs, and put back if the install fails. Saves are kept.",
              )}
            </div>
          )}
          {!props.canInstall && !folder && (
            <div className="text-xs text-[var(--color-muted)]">
              {tr("fpkg.needConsole", undefined, "Connect to a PS5 to install.")}
            </div>
          )}
        </div>
      </Card>
    );
  }

  const stageList = (
    <ol className="flex flex-col gap-1.5 text-sm">
      {rows.map((r) => (
        <li key={r.stage} className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <RowIcon state={r.state} paused={p.phase === "running" && !!p.paused} />
            <span className={r.state === "active" ? "font-medium" : ""}>{label(r.stage)}</span>
            {r.ms !== undefined && r.state !== "active" && (
              <span className="text-xs text-[var(--color-muted)]">{prettyDuration(r.ms)}</span>
            )}
            {r.state === "active" && r.total ? (
              <span className="text-xs text-[var(--color-muted)]">
                {prettyBytes(r.done ?? 0)} / {prettyBytes(r.total)}
                {speedAndEta(r)}
              </span>
            ) : null}
          </div>
          {r.state === "active" && (
            <div className="ps-6">
              <ProgressBar
                value={r.total ? (r.done ?? 0) / r.total : null}
                label={label(r.stage)}
              />
            </div>
          )}
        </li>
      ))}
    </ol>
  );

  /** The two ways to install the kept package, with what sets them apart. */
  const installChoice = (primary: boolean) => (
    <div className="flex flex-col gap-2">
      {props.onMount && (
        <div className="flex flex-col gap-1" data-testid="kraken-mount-choice">
          <div className="flex flex-wrap gap-2">
            <Button
              variant={primary ? "primary" : undefined}
              onClick={props.onMount}
              disabled={!props.canInstall || !!props.mountRun?.busy}
              loading={!!props.mountRun?.busy}
            >
              {tr("fpkg.kraken.mount", undefined, "Put on the PS5 to mount")}
            </Button>
          </div>
          <div className="text-xs text-[var(--color-muted)]">
            {tr(
              "fpkg.kraken.mount_help",
              undefined,
              "Kraken Mount is running on this PS5: the package is copied into the homebrew folder of the package drive and mounted from there, not installed.",
            )}
          </div>
          {props.mountRun?.result && (
            <div
              className={`text-xs ${props.mountRun.result.ok ? "text-[var(--color-good)]" : "text-[var(--color-bad)]"}`}
              data-testid="kraken-mount-result"
            >
              {props.mountRun.result.message}
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant={primary && !props.onMount ? "primary" : undefined}
          onClick={() => props.onInstall("stream")}
          disabled={!props.canInstall}
        >
          {tr("pkglib.streamInstall", undefined, "Stream & install")}
        </Button>
        <Button onClick={() => props.onInstall("upload")} disabled={!props.canInstall}>
          {tr("fpkg.uploadInstall", undefined, "Upload & install")}
        </Button>
      </div>
      <div className="text-xs text-[var(--color-muted)]">
        {tr(
          "fpkg.installRoutes",
          undefined,
          "Stream install sends the package straight from this computer. Upload & install copies it to the PS5 first — use it when a stream install can't reach this computer.",
        )}
      </div>
    </div>
  );

  if (p.phase === "running") {
    const building = !["send", "install"].includes(p.stage);
    // The engine's own Workshop work pauses; a copy from a server is a download, not one.
    const canPause =
      building && p.stage !== "copy" && p.stage !== "park" && !!p.jobId && !!props.onPause && !!props.onResume;
    return (
      <Card padded={false} className="p-3.5 sm:p-4">
        <div className="flex flex-col gap-3">
          {title}
          {p.mode === "convert-install" && props.targetLabel && (
            <div className="self-start rounded-full border border-[var(--color-border-strong)] px-3 py-1 text-xs text-[var(--color-muted)]">
              {tr("fpkg.willInstallOn", { console: props.targetLabel }, "Will install on {console}")}
            </div>
          )}
          {stageList}
          <ProgressBar
            value={overallProgress(rows)}
            label={tr("fpkg.overall", undefined, "Overall")}
          />
          <div className="flex items-center justify-between text-xs text-[var(--color-muted)]">
            <span data-testid="run-overall">
              {Math.round(overallProgress(rows) * 100)}%
              {p.paused
                ? ` · ${tr("fpkg.paused_queue_waits", undefined, "Paused — the queue waits")}`
                : (() => {
                    const f = overallProgress(rows);
                    // Paused time is left out, so a pause does not stretch the time left.
                    const elapsed = now - p.startedMs - pausedSoFar(p, now);
                    return f > 0.02 && elapsed > 5000
                      ? ` · ${tr("fpkg.timeLeft", { time: prettyDuration((elapsed / f) * (1 - f)) }, "{time} left")}`
                      : "";
                  })()}
            </span>
            {building && p.jobId && (
              <div className="flex flex-wrap gap-2">
                {canPause &&
                  (p.paused ? (
                    <Button leftIcon={<Play size={14} />} onClick={props.onResume}>
                      {tr("fpkg.resume", undefined, "Resume")}
                    </Button>
                  ) : (
                    <Button leftIcon={<Pause size={14} />} onClick={props.onPause}>
                      {tr("fpkg.pause", undefined, "Pause")}
                    </Button>
                  ))}
                <Button variant="danger" onClick={props.onCancel}>
                  {tr("fpkg.cancel", undefined, "Cancel")}
                </Button>
                {props.onCancelAndStop && (
                  <Button variant="danger" onClick={props.onCancelAndStop} data-testid="run-cancel-stop">
                    {tr("fpkg.cancel_stop_queue", undefined, "Cancel and stop the queue")}
                  </Button>
                )}
              </div>
            )}
          </div>
          {building && <GentleToggle />}
        </div>
      </Card>
    );
  }

  if (p.phase === "failed") {
    return (
      <Card padded={false} className="p-3.5 sm:p-4">
        <div className="flex flex-col gap-3">
          {title}
          {stageList}
          {p.cancelled ? (
            <div className="text-sm text-[var(--color-muted)]" data-testid="run-cancelled">
              {tr("fpkg.cancelled", undefined, "Cancelled. Nothing was finished.")}
            </div>
          ) : (
            <div className="text-sm text-[var(--color-bad)]">
              {label(p.stage)}: {p.message}
            </div>
          )}
          {/* The archive was deleted on the way and nothing was made: where its game is. Said
              for a stopped run too, which has lost the archive all the same. */}
          {p.archiveGone && (
            <div
              className="rounded border border-[var(--color-warn)] px-3 py-2 text-sm text-[var(--color-warn)]"
              data-testid="run-archive-gone"
            >
              {p.archiveGone.partly
                ? tr(
                    "fpkg.free.gone_partly",
                    { path: p.archiveGone.kept },
                    "The archive is partly deleted and can't be used again. Everything unpacked before it stopped is kept in {path}.",
                  )
                : tr(
                    "fpkg.free.gone_whole",
                    { path: p.archiveGone.kept },
                    "The archive was deleted when it was unpacked. The unpacked game is kept in {path}: choose that folder under ① to make it again.",
                  )}
            </div>
          )}
          {p.packagePath && (
            <div className="text-sm text-[var(--color-muted)]">
              {tr("fpkg.kept", { path: p.packagePath }, "The package was built and kept: {path}")}
            </div>
          )}
          {/* The run ended after its package was written in full (#1002): nothing is lost, and
              the card above this one offers its check. */}
          {p.unchecked && (
            <div className="text-sm text-[var(--color-good)]" data-testid="run-unchecked">
              {tr(
                "fpkg.unchecked.kept",
                { path: p.unchecked.path },
                "The package itself was written in full and is kept: {path}. Check it with the button above. Nothing has to be converted again.",
              )}
            </div>
          )}
          {/* Install and mount take a kept .pkg only, never what a failed image build left. */}
          {mountablePackage(p.packagePath) && installChoice(true)}
          <div className="flex flex-wrap gap-2">
            <Button onClick={props.onAnother}>
              {tr("fpkg.another", undefined, "＋ Convert another game")}
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  const installed = p.mode === "convert-install" || p.mode === "install";
  return (
    <Card padded={false} className="p-3.5 sm:p-4">
      <div className="flex flex-col gap-3">
        {title}
        {stageList}
        <div
          className={`text-sm font-medium ${
            p.unverifiedNote ? "text-[var(--color-warn)]" : "text-[var(--color-good)]"
          }`}
        >
          {p.unverifiedNote
            ? p.unverifiedNote
            : installed
            ? props.title
              ? tr("fpkg.installedTitle", { title: props.title }, "Installed on PS5 — {title}")
              : tr("fpkg.installedOn", { host: p.host ?? "" }, "Installed on the PS5 ({host})")
            : p.mode === "image" && isRemotePath(p.packagePath)
              ? tr(
                  "fpkg.image.done_server",
                  undefined,
                  "Game image written straight to the server and read back there.",
                )
              : folder && isRemotePath(p.packagePath)
              ? tr(
                  "fpkg.folder.done_server",
                  undefined,
                  "Game folder written straight to the server and read back there.",
                )
              : p.mode === "image" && p.onConsole
              ? tr(
                  "fpkg.image.done_ps5",
                  undefined,
                  "Game image written straight to the PS5 and read back there. ShadowMount+ will mount it.",
                )
              : p.mode === "image" && p.packagePath.endsWith(".ffpfsc")
              ? tr("fpkg.compressed", undefined, "Compressed image written and verified")
              : p.mode === "image"
                ? tr(
                    "fpkg.image.done",
                    undefined,
                    "Game image written and read back. Copy it to a PS5 drive (Upload) and ShadowMount+ will mount it.",
                  )
                : folder
                  ? tr("fpkg.folder.done", undefined, "Game folder written and read back.")
                  : tr("fpkg.done", undefined, "Package written")}
        </div>
        {/* The run was asked to move its source to the Trash: it went, or it stayed and why. */}
        {p.sourceNote && (
          <div
            className={`text-xs ${p.sourceNote.removed ? "text-[var(--color-muted)]" : "text-[var(--color-warn)]"}`}
            data-testid="source-note"
          >
            {p.sourceNote.removed
              ? tr("fpkg.delete_source.done", { path: p.source }, "The source was moved to the Trash: {path}")
              : tr(
                  "fpkg.delete_source.kept",
                  { reason: p.sourceNote.note },
                  "The source was not moved to the Trash, and is still where it was ({reason}).",
                )}
          </div>
        )}
        <div className="text-sm text-[var(--color-muted)]">
          {p.packageBytes > 0 && <span>{prettyBytes(p.packageBytes)}</span>}
          {p.packageBytes > 0 && props.sourceBytes && !folder ? (
            <span>
              {" "}
              {tr(
                "fpkg.ratio",
                {
                  pct: Math.round((p.packageBytes / props.sourceBytes) * 100),
                  size: prettyBytes(props.sourceBytes),
                },
                "({pct}% of {size})",
              )}
            </span>
          ) : null}
          {p.convertMs > 0 && (
            <span>
              {" · "}
              {tr("fpkg.convertedIn", { time: prettyDuration(p.convertMs) }, "converted in {time}")}
            </span>
          )}
          {p.installMs > 0 && (
            <span>
              {" · "}
              {tr("fpkg.installedIn", { time: prettyDuration(p.installMs) }, "installed in {time}")}
            </span>
          )}
        </div>
        {usedPacks(p) && (
          <div className="text-sm text-[var(--color-warn)]" data-testid="packs-mount-note">
            {folder && props.kraken
              ? tr(
                  "fpkg.folder.done_packs_kraken",
                  undefined,
                  "Kraken Mount, running on this PS5, mounts this folder from a scan folder (such as a drive's homebrew folder). PS5Upload's own mount can't read its asset packs.",
                )
              : folder
              ? tr(
                  "fpkg.folder.done_packs",
                  undefined,
                  "Mount this folder with ShadowMount+: PS5Upload's own mount can't read its asset packs.",
                )
              : tr(
                  "fpkg.image.done_packs",
                  undefined,
                  "Mount this image with ShadowMount+: PS5Upload's own mount can't read its asset packs.",
                )}
          </div>
        )}
        {lz4SavedNothing(p, props.sourceBytes) && (
          <div className="text-sm text-[var(--color-warn)]">
            {tr(
              "fpkg.lz4_saved_nothing",
              undefined,
              "LZ4 found nothing to compress: this game's files are already compressed by its developer, so the image stays the size of the game. It works as usual.",
            )}
          </div>
        )}
        <div className="break-all text-sm text-[var(--color-text)]">
          {p.deleted ? tr("fpkg.deleted", undefined, "Package deleted") : <ResultPath path={p.packagePath} />}
        </div>
        {p.swap && (
          <div className="flex flex-col gap-2 rounded-[var(--radius-card)] border border-[var(--glass-edge)] p-3 text-sm">
            <span>
              {tr(
                "fpkg.swapDone",
                { path: p.swap.parked },
                "The old dump is set aside at {path}. Launch the game to check it runs, then delete the dump or keep it.",
              )}
            </span>
            <div className="flex flex-wrap gap-2">
              <Button variant="danger" size="sm" onClick={() => props.onFinishReplace?.("delete")}>
                {tr("fpkg.deleteDump", undefined, "Delete the old dump")}
              </Button>
              <Button size="sm" onClick={() => props.onFinishReplace?.("keep")}>
                {tr("fpkg.keepDump", undefined, "Keep it parked")}
              </Button>
            </div>
          </div>
        )}
        {!p.deleted && !makesImage(p.mode) && !folder && installChoice(!installed)}
        {!p.deleted && makesImage(p.mode) && !p.onConsole && !isRemotePath(p.packagePath) && (
          <ImageUpload
            queued={!!p.uploadQueued}
            dest={props.choice.dest}
            canUpload={props.canInstall && !!props.onUploadImage}
            onUpload={(deleteAfter) => props.onUploadImage?.(deleteAfter)}
            onOpen={props.onOpenUpload}
          />
        )}
        <div className="flex flex-wrap gap-2">
          {installed && !p.deleted && p.host && (
            <Button variant="primary" onClick={props.onLaunch}>
              {tr("fpkg.launch", undefined, "Launch on PS5")}
            </Button>
          )}
          {!p.deleted && !p.onConsole && !isRemotePath(p.packagePath) && props.onShowFolder && (
            <Button onClick={props.onShowFolder}>{tr("fpkg.showFolder", undefined, "Show in folder")}</Button>
          )}
          {!p.deleted && !makesImage(p.mode) && !folder && props.onViewPackage && (
            <Button onClick={props.onViewPackage}>{tr("viewer_open", undefined, "View details")}</Button>
          )}
          {!p.deleted && !makesImage(p.mode) && !folder && (
            <Button variant="danger" onClick={props.onDelete}>
              {props.deleteArmed
                ? tr("fpkg.confirmDelete", undefined, deleteLabel(true))
                : tr("fpkg.deletePackage", undefined, deleteLabel(false))}
            </Button>
          )}
          <Button onClick={props.onAnother}>
            {tr("fpkg.another", undefined, "＋ Convert another game")}
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** Where the result is; one on a server by the server's name. */
function ResultPath({ path }: { path: string }) {
  const nameOf = useConnectionsStore((s) => s.nameOf);
  return <>{isRemotePath(path) ? displayPath(path, nameOf) : path}</>;
}

/** A finished image: send it to the PS5 through the Upload queue. */
function ImageUpload({
  queued,
  dest,
  canUpload,
  onUpload,
  onOpen,
}: {
  queued: boolean;
  dest?: OutputChoiceProps["dest"];
  canUpload: boolean;
  onUpload: (deleteAfter: boolean) => void;
  onOpen?: () => void;
}) {
  const tr = useTr();
  const [deleteAfter, setDeleteAfter] = useState(false);
  if (queued) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-[var(--color-good)]">
          {tr(
            "fpkg.imageQueued",
            undefined,
            "In the queue: it goes to the PS5 next, into the folder ShadowMount+ watches.",
          )}
        </span>
        {onOpen && (
          <Button size="sm" onClick={onOpen}>
            {tr("fpkg.openUpload_v2", undefined, "Open Upload & Install")}
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {canUpload && dest && <ImageDestination {...dest} />}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!canUpload} onClick={() => onUpload(deleteAfter)}>
          {tr("fpkg.uploadImage", undefined, "Upload to PS5")}
        </Button>
        <Checkbox
          checked={deleteAfter}
          onChange={setDeleteAfter}
          label={tr(
            "fpkg.uploadImageDelete",
            undefined,
            "Delete it from this computer once it is on the PS5",
          )}
        />
      </div>
      {!canUpload && (
        <span className="text-xs text-[var(--color-muted)]">
          {tr("fpkg.uploadNeedsPs5", undefined, "Connect to a PS5 to upload it.")}
        </span>
      )}
    </div>
  );
}

/** What Convert makes and what happens after: one set of choices, used by Convert and by
 *  the queue alike. What to make is chosen under ② and the image's own options under ③;
 *  this card asks what happens after, and runs. */
export interface OutputChoiceProps {
  make: MakeKind;
  onMake: (make: MakeKind) => void;
  /** The image picked (format, compressed into a .ffpfsc). */
  imageFormat: ImageFormat;
  imageCompress: boolean;
  onImageChoice: (format: ImageFormat, compress: boolean) => void;
  /** After converting, as it can be done now (see `thenFor`). */
  then: ConvertThen;
  onThen: (then: ConvertThen) => void;
  deleteAfter: boolean;
  onDeleteAfter: (on: boolean) => void;
  /** A console answers: installing or uploading is possible. */
  canInstall: boolean;
  /** For a libSceAmpr game: the AMPR LZ4 asset-pack option of an .exfat image. */
  lz4?: Lz4Choice;
  /** Where an image goes on the PS5, when one can be uploaded. */
  dest?: ComponentProps<typeof ImageDestination>;
  /** Where an image is saved: this computer, or straight to the PS5 (`dest`) with nothing
   *  stored here. Offered when `onSaveTo` is given. */
  saveTo?: SaveTo;
  onSaveTo?: (to: SaveTo) => void;
  /** Why this image can't go straight to the PS5, or null. */
  ps5Refusal?: string | null;
  /** Save to: a server: the folder chosen there (a `remote://` path, "" for none). */
  serverFolder?: string;
  onServerFolder?: (folder: string) => void;
  /** Why this image can't go straight to a server, or null. */
  serverRefusal?: string | null;
}

/** Where Convert saves an image or a game folder. */
export type SaveTo = "computer" | "ps5" | "server";

/** The image goes straight to the PS5: chosen, possible for this image, and a console answers. */
export function savesToPs5(c: Pick<OutputChoiceProps, "make" | "saveTo" | "ps5Refusal" | "canInstall">): boolean {
  return c.make === "image" && c.saveTo === "ps5" && !c.ps5Refusal && c.canInstall;
}

/** The image or game folder goes straight to a server: chosen, possible for this image, and a
 *  folder on a server picked. */
export function savesToServer(
  c: Pick<OutputChoiceProps, "make" | "saveTo" | "serverRefusal" | "serverFolder">,
): boolean {
  if (c.saveTo !== "server" || !c.serverFolder || !parseRemotePath(c.serverFolder)) return false;
  if (c.make === "folder") return true;
  return c.make === "image" && !c.serverRefusal;
}

export function OutputChoice(c: OutputChoiceProps) {
  const tr = useTr();
  const image = c.make === "image";
  const folder = c.make === "folder";
  const toPs5 = image && c.saveTo === "ps5";
  const toServer = (image || folder) && c.saveTo === "server" && !!c.onServerFolder;
  return (
    <div className="flex flex-col gap-3" data-testid="output-choice">
      {(image || (folder && c.onServerFolder)) && c.onSaveTo && (
        <div className="flex flex-col gap-1 text-sm">
          <label className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="min-w-28 text-[var(--color-muted)]">{tr("fpkg.save_to", undefined, "Save to")}</span>
            <select
              value={c.saveTo ?? "computer"}
              onChange={(e) => c.onSaveTo?.(e.target.value as SaveTo)}
              className="select w-auto!"
              data-testid="convert-save-to"
            >
              <option value="computer">{tr("fpkg.save_to_computer", undefined, "This computer")}</option>
              {image && (
                <option value="ps5" disabled={!c.canInstall}>
                  {tr("fpkg.save_to_ps5", undefined, "The PS5, straight (nothing stored here)")}
                </option>
              )}
              {c.onServerFolder && (
                <option value="server">
                  {tr("fpkg.save_to_server", undefined, "A server, straight (nothing stored here)")}
                </option>
              )}
            </select>
          </label>
          {toPs5 && c.ps5Refusal && (
            <span className="text-xs text-[var(--color-warn)]" data-testid="convert-save-to-refused">
              {c.ps5Refusal}
            </span>
          )}
          {toPs5 && !c.ps5Refusal && (
            <span className="text-xs text-[var(--color-muted)]">
              {tr(
                "fpkg.save_to_ps5_note",
                undefined,
                "Sent to the PS5 as it is written, then read back there. If the connection drops, it goes on where it stopped.",
              )}
            </span>
          )}
          {toServer && image && c.serverRefusal && (
            <span className="text-xs text-[var(--color-warn)]" data-testid="convert-save-to-server-refused">
              {c.serverRefusal}
            </span>
          )}
          {toServer && !(image && c.serverRefusal) && (
            <span className="text-xs text-[var(--color-muted)]">
              {tr(
                "fpkg.save_to_server_note",
                undefined,
                "Written to the server as it is made, then read back there before it gets its name. Nothing is stored on this computer.",
              )}
            </span>
          )}
          {((toPs5 && !c.ps5Refusal) || (toServer && image && !c.serverRefusal)) && c.imageCompress && (
            <span className="text-xs text-[var(--color-muted)]" data-testid="convert-save-to-ffpfsc-note">
              {tr(
                "fpkg.save_to_ffpfsc_twice_note",
                undefined,
                "A .ffpfsc sent straight there is compressed twice: once to work out its size, then again as it is sent. It takes about twice as long to make as one saved to this computer.",
              )}
            </span>
          )}
        </div>
      )}
      {toServer ? (
        <ServerDestination folder={c.serverFolder ?? ""} onChange={(f) => c.onServerFolder?.(f)} />
      ) : toPs5 ? (
        c.dest && <ImageDestination {...c.dest} />
      ) : (
      <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
        <label className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="min-w-28 text-[var(--color-muted)]">{tr("cq_after", undefined, "After converting")}</span>
          <select
            value={c.then}
            onChange={(e) => c.onThen(e.target.value as ConvertThen)}
            className="select w-auto!"
            data-testid="convert-then"
          >
            {c.make === "folder" ? (
              <option value="keep">{tr("cq_then_keep_folder", undefined, "Keep the folder")}</option>
            ) : image ? (
              <>
                <option value="keep">{tr("cq_then_keep_image", undefined, "Keep the image")}</option>
                <option value="upload" disabled={!c.canInstall}>
                  {tr("cq_then_upload_image", undefined, "Upload it to the PS5")}
                </option>
              </>
            ) : (
              <>
                <option value="keep">{tr("cq_then_keep", undefined, "Keep the package")}</option>
                <option value="stream" disabled={!c.canInstall}>
                  {tr("cq_then_stream", undefined, "Stream & install")}
                </option>
                <option value="upload" disabled={!c.canInstall}>
                  {tr("cq_then_upload", undefined, "Upload & install")}
                </option>
              </>
            )}
          </select>
        </label>
        {c.then !== "keep" && (
          <Toggle
            checked={c.deleteAfter}
            onChange={c.onDeleteAfter}
            label={
              image
                ? tr("cq_delete_after_image", undefined, "Delete the image once it is on the PS5")
                : tr("cq_delete_after", undefined, "Delete the package once installed")
            }
          />
        )}
      </div>
      {image && c.then === "upload" && c.dest && <ImageDestination {...c.dest} />}
      </>
      )}
    </div>
  );
}

