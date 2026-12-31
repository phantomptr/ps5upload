import { useWorkGame } from "../../components/useWorkGame";
import { COVER_THUMB_PX, CollectionCover } from "../Collection/CollectionCover";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  CheckCircle2,
  XCircle,
  CircleDashed,
  ChevronRight,
  Play,
  Square,
  Trash2,
  ScanSearch,
  Hammer,
  RotateCcw,
  ListOrdered,
  X,
  Ban,
  Info,
  UploadCloud,
  Moon,
  HardDrive,
  Pause,
  Send,
  AlertTriangle,
  FolderInput,
} from "lucide-react";

import {
  Button,
  ErrorCard,
  ProgressBar,
  Spinner,
  Toggle,
} from "../../components";
import { queueItemViewPath } from "../../lib/queueView";
import { installSlotHolder, leaseDeviceName, leasesTouching } from "../../lib/consoleLeases";
import { useConsoleLeases, useLeaseSelf } from "../../state/consoleSync";
import { InstallLocationNote } from "./InstallLocationNote";
import {
  installSpaceLine,
  queueInstallNeeds,
  queueItemBytes,
  queueRemainingBytes,
} from "../../lib/queueSize";
import {
  installDriveName,
  installDrives,
  type InstallDrive,
} from "../../lib/installSpace";
import {
  busyServers,
  queueArtSourcePath,
  shouldReadSourceArt,
  useSourceArt,
  type SourceArt,
} from "../../lib/queueArt";
import { useOnScreen } from "../../lib/useOnScreen";
import { DRAG_ROW_ATTR, useRowDrag } from "./useRowDrag";
import { usePackageViewer } from "../../state/packageViewer";
import { GameIcon } from "../../components/GameIcon";
import { PlatformBadge } from "../../components/PlatformBadge";
import { humanizeJobErrorReason, listVolumes } from "../../api/ps5";
import { humanizePs5Error, humanizeCaught } from "../../lib/humanizeError";
import { leftoverDest } from "../../lib/uploadLeftovers";
import { hostOf, transferAddr } from "../../lib/addr";
import {
  platformForTitleId,
  findTitleId,
} from "../../lib/titleDetails";
import { useTitleInfo } from "../../lib/useTitleInfo";
import { formatBytes } from "../../lib/format";
import { MAX_AUTO_RECOVER_ATTEMPTS } from "../../lib/uploadRecovery";
import { useTr } from "../../state/lang";
import { queueStages } from "./queueStages";
import { StageRail } from "./StageRail";
// Direct import to avoid the barrel's circular-dep warning at build.
import { useConfirm } from "../../components/ConfirmDialog";
import { useConsoleLabel } from "../../state/roster";
import {
  installOrderPriority,
  moveGroupOf,
  canPauseItem,
  isInstallWork,
  failedBaseFor,
  finishedGame,
  heldByBase,
  unreachableStreamIds,
  keptPackagePath,
  useUploadQueueStore,
  type QueueItem,
  type QueueItemStatus,
  HANDED_TO_SMP,
} from "../../state/uploadQueue";
import { isRemotePath, parseConsoleFilePath } from "../../lib/remotePath";
import { recoveryResendsHelper } from "../../lib/uploadRecovery";
import { useTransferStore } from "../../state/transfer";
import { useConnectionStore } from "../../state/connection";
import { useToastStore } from "../../state/toasts";
import { gamePath } from "../../lib/gamePage";
import { useGameLaunch } from "../../lib/useGameLaunch";
import { useUploadSettingsStore } from "../../state/uploadSettings";
import {
  BottleneckLine,
  JobLiveNotes,
  RouteLine,
  ChangedFilesLine, DamagedLine, UnsettledLine,
} from "./Bottleneck";
import { WhySlowPanel } from "./WhySlow";
import { RarPasswordPrompt } from "./RarPasswordPrompt";
import { rarPasswordProblem } from "../../lib/rarPassword";
import { partialUploadPath } from "../../lib/partialUpload";
import { offersConflictActions } from "../../lib/destinationConflict";
import { mayGoElsewhere, roomNeededFor, type RoomNeeded } from "../../lib/rowSpace";
import { krakenKeptPaths } from "../../lib/krakenGuard";
import { spacePlanLink } from "../../lib/spacePlan";
import { UploadElsewhereDialog } from "./UploadElsewhereDialog";
import { isStreamUnreachableError } from "../../lib/networkFix";
import { streamInstallFailHelp } from "../../lib/streamInstallHint";
import { convertFirstState, type WorkshopHandOver } from "../../lib/convertFirst";
import { progressFigures, resumedShown } from "../../lib/resumedProgress";
import { useInRouterContext, useLocation, useNavigate } from "react-router";
import { NetworkFixActions } from "../InstallPackage/NetworkFixActions";
import { archiveChoosable } from "../../lib/archiveChoice";
import { ArchiveChooseCard, ArchiveChoiceText } from "./ArchiveChooseCard";
import { formatNumber, formatDuration } from "../../lib/formatDate";
import { stopRunningInstall } from "../../state/taskControls";

/** One console's slice of the queue, in first-seen order. */
interface ConsoleGroup {
  host: string;
  items: QueueItem[];
}

/** Partition the flat queue into per-console groups, preserving the order
 *  each console first appears so the layout is stable as items run/finish. */
function groupByConsole(items: QueueItem[]): ConsoleGroup[] {
  const groups: ConsoleGroup[] = [];
  const idx = new Map<string, number>();
  for (const it of items) {
    const h = hostOf(it.addr);
    let gi = idx.get(h);
    if (gi === undefined) {
      gi = groups.length;
      idx.set(h, gi);
      groups.push({ host: h, items: [] });
    }
    groups[gi].items.push(it);
  }
  return groups;
}

/** Inline queue panel rendered below the single-shot upload UI on the
 *  Upload screen. Visible only when the queue has items OR while the
 *  user is hydrating from disk so a perpetual blank slot doesn't waste
 *  space on first launch.
 *
 *  The queue is GROUPED BY CONSOLE: each PS5 with queued work gets its
 *  own collapsible section with its own Start/Stop, and the consoles
 *  upload in parallel. The top-level Start all / Stop all drives every
 *  console at once. This is what lets a queue holding games for 3
 *  different consoles actually upload to all 3 — and reorder one
 *  console's list while another console is mid-upload. */
/** The queue items to show: every console's, or just `host`'s. */
export function queueItemsForHost(
  items: QueueItem[],
  host: string | undefined,
): QueueItem[] {
  if (!host) return items;
  const h = hostOf(host);
  return items.filter((i) => hostOf(i.addr) === h);
}

/** Each pending item's 1-based place in its console's run order: the order the
 *  queue actually runs them in (rows sent now in click order, then base → update → DLC, then
 *  add order). A paused row has no place: it does not run until resumed. */
export function pendingPositions(items: QueueItem[]): Map<string, number> {
  const pending = items
    .map((it, index) => ({ it, index }))
    .filter(({ it }) => it.status === "pending" && !it.paused)
    .sort(
      (a, b) =>
        (a.it.sendNowAt ?? Infinity) - (b.it.sendNowAt ?? Infinity) ||
        installOrderPriority(a.it) - installOrderPriority(b.it) ||
        a.index - b.index,
    );
  return new Map(pending.map(({ it }, i) => [it.id, i + 1]));
}

/** A console's rows in the order that answers "what's happening?": the one
 *  running now, then the waiting ones in the order they will run, then the
 *  finished ones — failures first (they want a decision), newest first. The
 *  underlying list keeps its own order; this is display only. Empty
 *  sections are left out. */
export function queueSections(
  items: QueueItem[],
): { key: "now" | "next" | "finished"; items: QueueItem[] }[] {
  const positions = pendingPositions(items);
  const now = items.filter((it) => it.status === "running");
  // Paused rows (no place in the run order) after the ones that will run.
  const next = items
    .filter((it) => it.status === "pending")
    .sort(
      (a, b) =>
        (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity),
    );
  const finished = items
    .filter((it) => it.status === "done" || it.status === "failed")
    .sort(
      (a, b) =>
        (a.status === "failed" ? 0 : 1) - (b.status === "failed" ? 0 : 1) ||
        (b.completedAt ?? 0) - (a.completedAt ?? 0),
    );
  const out: { key: "now" | "next" | "finished"; items: QueueItem[] }[] = [];
  if (now.length) out.push({ key: "now", items: now });
  if (next.length) out.push({ key: "next", items: next });
  if (finished.length) out.push({ key: "finished", items: finished });
  return out;
}

/** The console queue. On Upload it shows every console; Install Package
 *  passes `host` to show just the console being installed to. */
export const QueuePanel = memo(function QueuePanel({
  host,
}: { host?: string } = {}) {
  const tr = useTr();
  const allItems = useUploadQueueStore((s) => s.items);
  const items = useMemo(
    () => queueItemsForHost(allItems, host),
    [allItems, host],
  );
  // Bytes the queue still has to upload, across every console shown here.
  // Counts down live while a transfer runs, alongside the count chips. Installs
  // have their own line (InstallSpace), against the install drive's free space.
  const totalBytes = useMemo(
    () => queueRemainingBytes(uploadsOnly(items)),
    [items],
  );
  // Saved servers a running transfer reads from: rows on them hold their art read.
  const busyKey = useMemo(
    () => [...busyServers(allItems)].sort().join("\n"),
    [allItems],
  );
  const busy = useMemo(
    () => new Set(busyKey ? busyKey.split("\n") : []),
    [busyKey],
  );
  const running = useUploadQueueStore((s) => s.running);
  const runningHosts = useUploadQueueStore((s) => s.runningHosts);
  const limitedHosts = useUploadQueueStore((s) => s.limitedHosts);
  const queueAutoStart = useUploadSettingsStore((s) => s.queueAutoStart);
  const setQueueAutoStart = useUploadSettingsStore((s) => s.setQueueAutoStart);
  const loaded = useUploadQueueStore((s) => s.loaded);
  const persistenceError = useUploadQueueStore((s) => s.persistenceError);
  const isLeader = useUploadQueueStore((s) => s.isLeader);
  const hydrate = useUploadQueueStore((s) => s.hydrate);
  const start = useUploadQueueStore((s) => s.start);
  const stop = useUploadQueueStore((s) => s.stop);
  const startHost = useUploadQueueStore((s) => s.startHost);
  const stopHost = useUploadQueueStore((s) => s.stopHost);
  const clear = useUploadQueueStore((s) => s.clear);
  const remove = useUploadQueueStore((s) => s.remove);
  const cancelItem = useUploadQueueStore((s) => s.cancelItem);
  const retryInstall = useUploadQueueStore((s) => s.retryInstall);
  const retryInstallViaUpload = useUploadQueueStore(
    (s) => s.retryInstallViaUpload,
  );
  const moveUp = useUploadQueueStore((s) => s.moveUp);
  const moveDown = useUploadQueueStore((s) => s.moveDown);
  const moveTo = useUploadQueueStore((s) => s.moveTo);
  const retryFailed = useUploadQueueStore((s) => s.retryFailed);
  const { confirm, dialog: clearDialog } = useConfirm();
  // The PS5 can't fetch from this computer: every install that found that out can go the other way.
  const hosts = [...new Set(items.map((it) => hostOf(it.addr)))];
  const unreachable = hosts.flatMap((h) => unreachableStreamIds(items, h));
  const [sendingUnreachable, setSendingUnreachable] = useState(false);
  const sayIfRefused = (r: { ok: boolean; message?: string }) => {
    if (!r.ok && r.message) useToastStore.getState().push({ tone: "warn", message: r.message });
  };
  const sendUnreachable = async () => {
    setSendingUnreachable(true);
    try {
      for (const h of hosts) sayIfRefused(await useUploadQueueStore.getState().sendUnreachableByUpload(h));
    } finally {
      setSendingUnreachable(false);
    }
  };
  // (2.11.0) Mutual-exclusion with the Upload-screen one-shot
  // transfer. The PS5 payload's transfer port is single-client,
  // so a queue Start while a one-shot is in flight would block at
  // the socket and the UI would show two "running" things. Gate
  // the Start buttons on transferInFlight; the Upload screen's
  // Upload button does the symmetric disable on `queueRunning`.
  // "Start all" stays conservatively gated on "any one-shot in flight" —
  // it would start EVERY console's drain loop, including the one whose
  // transfer port the one-shot currently owns. The per-console Start
  // buttons below gate on their OWN console's phase only (ConsoleGroup),
  // so console B's queue can start while console A runs a one-shot.
  const transferInFlight = useTransferStore((s) =>
    Object.values(s.phasesByHost).some(
      (p) => p.kind === "starting" || p.kind === "running",
    ),
  );

  // Hydrate once on mount. The store exposes a `loaded` flag so we
  // don't re-hydrate on screen re-mount; subsequent visits read from
  // the in-memory state set by the first hydrate.
  useEffect(() => {
    if (!loaded) void hydrate();
  }, [loaded, hydrate]);

  if (items.length === 0 && !persistenceError) return null;

  const pendingCount = items.filter((i) => i.status === "pending").length;
  const failedCount = items.filter((i) => i.status === "failed").length;
  const doneCount = items.filter((i) => i.status === "done").length;

  const groups = groupByConsole(items);
  // Single-console queues don't need a per-console sub-header — the
  // top-level Start already targets that one console. Only fan out the
  // grouped chrome once there's more than one console in play.
  const multiConsole = groups.length > 1;

  // With `host` the panel shows one console: its header acts on that console
  // alone (another console's queue must not be started, stopped or cleared
  // from here). Without it, the Upload screen's "all consoles" actions.
  const scopeHost = host?.trim() ? hostOf(host) : null;
  const runningHere = scopeHost ? !!runningHosts[scopeHost] : running;
  // A run that takes only some rows (one row's own Start, a retry): the rest wait, so
  // Start queue stays on offer beside Stop and turns it into a full run.
  const limitedHere = scopeHost
    ? !!limitedHosts[scopeHost]
    : Object.keys(runningHosts).some((h) => limitedHosts[h]);
  // Unscoped, Start also widens a console's limited run: start() only starts consoles
  // that are not running, so a one-row run elsewhere would otherwise stay one row.
  // Start also ends a pause of the whole console (Ask's "pause").
  const pressStart = (h: string) => {
    useUploadQueueStore.getState().resumeHost(h);
    return startHost(h);
  };
  const startHere = () =>
    scopeHost
      ? pressStart(scopeHost)
      : Promise.all([
          start(),
          ...Object.keys(runningHosts)
            .filter((h) => limitedHosts[h])
            .map((h) => startHost(h)),
        ]);
  const stopHere = () => (scopeHost ? stopHost(scopeHost) : stop());
  const retryFailedHere = () => retryFailed(scopeHost ?? undefined);
  const clearHere = async () => {
    const ok = await confirm({
      title: tr("queue_clear_confirm_title", undefined, "Clear the queue?"),
      message: tr(
        "queue_clear_confirm_body",
        { count: items.length },
        `${items.length} items will be removed, finished ones included. A running upload is stopped; a running install keeps going.`,
      ),
      confirmLabel: tr("queue_clear", undefined, "Clear all"),
      destructive: true,
    });
    if (ok) clear(scopeHost ?? undefined);
  };

  return (
    <section className="rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] shadow-[var(--edge-highlight),var(--shadow-1)] mb-3 p-4">
      {clearDialog}
      {!isLeader && (
        <div
          role="status"
          className="mb-4 rounded-[var(--radius-field)] border border-[var(--color-border)] bg-[var(--color-surface-3)] px-3.5 py-2 text-xs text-[var(--color-muted)]"
        >
          {tr(
            "queue_other_tab_notice",
            undefined,
            "This queue is running in another tab of this browser. This tab only shows it; use the other tab to start, stop or change it.",
          )}
        </div>
      )}
      {persistenceError && (
        <div className="mb-4">
          <ErrorCard
            title={tr("save_failed", undefined, "Save failed")}
            detail={persistenceError}
          />
        </div>
      )}
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          <ListOrdered size={14} className="shrink-0" />
          <span className="whitespace-nowrap">
            {tr("queue_title", undefined, "Queue")}
          </span>
          {multiConsole && (
            <span className="rounded bg-[var(--color-surface-3)] px-1.5 py-0.5 text-xs font-medium text-[var(--color-muted)]">
              {tr(
                "queue_console_total",
                { count: groups.length },
                `${groups.length} consoles`,
              )}
            </span>
          )}
          <QueueSummary
            running={items.length - pendingCount - failedCount - doneCount}
            pending={pendingCount}
            done={doneCount}
            failed={failedCount}
          />
          {totalBytes > 0 && (
            <span className="rounded-full bg-[var(--color-surface-3)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--color-muted)]">
              {tr(
                "queue_size_chip",
                { size: formatBytes(totalBytes) },
                `${formatBytes(totalBytes)} to upload`,
              )}
            </span>
          )}
          {!multiConsole && groups[0] && (
            <InstallSpace host={groups[0].host} items={groups[0].items} />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            title={tr(
              "queue_auto_start_tooltip",
              undefined,
              "On: Install, Upload now and Send start this console's whole queue, in order. Off: they only add to the queue, and nothing runs until you press Start queue.",
            )}
          >
            <Toggle
              checked={queueAutoStart}
              onChange={setQueueAutoStart}
              label={tr(
                "queue_auto_start",
                undefined,
                "Start the queue when you add something",
              )}
            />
          </span>

          {unreachable.length > 1 && (
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<UploadCloud size={12} />}
              loading={sendingUnreachable}
              onClick={() => void sendUnreachable()}
              data-testid="queue-unreachable-by-upload"
            >
              {tr(
                "queue_unreachable_by_upload",
                { count: unreachable.length },
                "Send all {count} by upload instead",
              )}
            </Button>
          )}
          {failedCount > 0 && (
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<RotateCcw size={12} />}
              onClick={retryFailedHere}
            >
              {tr("queue_retry_failed_v2", undefined, "Retry failed uploads")}
            </Button>
          )}

          {runningHere && limitedHere && pendingCount > 0 && (
            <Button
              variant="primary"
              size="sm"
              leftIcon={<Play size={12} />}
              onClick={() => void startHere()}
              title={tr(
                "queue_start_rest_tooltip",
                undefined,
                "Only the items you started are running. This runs everything waiting too, in queue order.",
              )}
            >
              {multiConsole
                ? tr("queue_start_all", undefined, "Start all")
                : tr("queue_start_v2", undefined, "Start queue")}
            </Button>
          )}
          {runningHere ? (
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Square size={12} />}
              onClick={stopHere}
              title={tr(
                "queue_stop_tooltip",
                undefined,
                "Stops sending. What already reached the PS5 is kept for 7 days, and Start continues from there.",
              )}
            >
              {multiConsole
                ? tr("queue_stop_all", undefined, "Stop all")
                : tr("queue_stop_v2", undefined, "Stop queue")}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              leftIcon={<Play size={12} />}
              onClick={() => void startHere()}
              disabled={pendingCount === 0 || transferInFlight}
              title={
                transferInFlight
                  ? tr(
                      "queue_disabled_oneshot_in_flight",
                      undefined,
                      "A one-shot upload is in flight — wait for it to finish before starting the queue.",
                    )
                  : undefined
              }
            >
              {multiConsole
                ? tr("queue_start_all", undefined, "Start all")
                : tr("queue_start_v2", undefined, "Start queue")}
            </Button>
          )}

          <Button
            variant="ghost"
            size="sm"
            leftIcon={<Trash2 size={12} />}
            onClick={() => void clearHere()}
            disabled={runningHere}
            title={tr(
              "queue_clear_tooltip",
              undefined,
              "Remove every item from the queue (including completed ones)",
            )}
          >
            {tr("queue_clear", undefined, "Clear all")}
          </Button>
        </div>
      </header>

      <div className="grid gap-4">
        {groups.map((g) => (
          <ConsoleGroup
            key={g.host}
            host={g.host}
            items={g.items}
            hostRunning={!!runningHosts[g.host]}
            hostLimited={!!limitedHosts[g.host]}
            showHeader={multiConsole}
            onStartHost={() => void pressStart(g.host)}
            onStopHost={() => stopHost(g.host)}
            onMoveUp={moveUp}
            onMoveDown={moveDown}
            onMoveTo={moveTo}
            onRemove={remove}
            onCancel={cancelItem}
            onRetry={(id) => void retryInstall(id)}
            onRetryViaUpload={(id) => void retryInstallViaUpload(id).then(sayIfRefused)}
            busy={busy}
          />
        ))}
      </div>
    </section>
  );
});

/** The queue's counts as small chips — only the states that have any, so
 *  "2 total · 0 done · 1 pending · 0 failed" becomes "1 in progress · 1
 *  waiting". */
function QueueSummary({
  running,
  pending,
  done,
  failed,
}: {
  running: number;
  pending: number;
  done: number;
  failed: number;
}) {
  const tr = useTr();
  const chips: { key: string; text: string; tone: string }[] = [];
  if (running > 0)
    chips.push({
      key: "running",
      text: tr(
        "queue_summary_running",
        { n: running },
        `${running} in progress`,
      ),
      tone: "bg-[var(--color-accent)]/15 text-[var(--color-accent)]",
    });
  if (pending > 0)
    chips.push({
      key: "pending",
      text: tr("queue_summary_waiting", { n: pending }, `${pending} waiting`),
      tone: "bg-[var(--color-surface-3)] text-[var(--color-muted)]",
    });
  if (failed > 0)
    chips.push({
      key: "failed",
      text: tr("queue_summary_failed", { n: failed }, `${failed} failed`),
      tone: "bg-[var(--color-bad)]/15 text-[var(--color-bad)]",
    });
  if (done > 0)
    chips.push({
      key: "done",
      text: tr("queue_summary_done", { n: done }, `${done} done`),
      tone: "bg-[var(--color-good)]/15 text-[var(--color-good)]",
    });
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {chips.map((c) => (
        <span
          key={c.key}
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${c.tone}`}
        >
          {c.text}
        </span>
      ))}
    </span>
  );
}

/** One console's section: a header naming the PS5 with its own Start/Stop
 *  + counts, then that console's queued rows. Collapsible so a queue with
 *  several consoles stays scannable. */
function ConsoleGroup({
  host,
  items,
  hostRunning,
  hostLimited,
  showHeader,
  onStartHost,
  onStopHost,
  onMoveUp,
  onMoveDown,
  onMoveTo,
  onRemove,
  onCancel,
  onRetry,
  onRetryViaUpload,
  busy,
}: {
  host: string;
  items: QueueItem[];
  busy: ReadonlySet<string>;
  hostRunning: boolean;
  /** This console's run takes only some rows; Start queue widens it. */
  hostLimited: boolean;
  showHeader: boolean;
  onStartHost: () => void;
  onStopHost: () => void;
  onMoveUp: (id: string) => void;
  onMoveDown: (id: string) => void;
  onMoveTo: (id: string, targetId: string) => void;
  onRemove: (id: string) => void;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onRetryViaUpload: (id: string) => void;
}) {
  const tr = useTr();
  const label = useConsoleLabel(host);
  const [collapsed, setCollapsed] = useState(false);
  // Gate THIS console's Start on THIS console's one-shot only. The transfer
  // port is single-client per PS5 — a one-shot on console A is irrelevant
  // to console B's queue, and gating on "any console" (the pre-2.31.0
  // behavior) wrongly blocked parallel multi-console operation.
  const transferInFlight = useTransferStore((s) => {
    const p = s.phasesByHost[host];
    return p?.kind === "starting" || p?.kind === "running";
  });

  // One pass instead of four .filter().length sweeps — this header
  // re-renders at progress-tick rate while uploads run, so the cost
  // (and the four throwaway arrays) repeats several times a second.
  const { runningN, pending, done, failed } = useMemo(() => {
    let runningN = 0;
    let pending = 0;
    let done = 0;
    let failed = 0;
    for (const i of items) {
      if (i.status === "running") runningN++;
      else if (i.status === "pending") pending++;
      else if (i.status === "done") done++;
      else if (i.status === "failed") failed++;
    }
    return { runningN, pending, done, failed };
  }, [items]);

  const positions = useMemo(() => pendingPositions(items), [items]);
  const sections = useMemo(() => queueSections(items), [items]);
  // This console's remaining queue size, shown as a chip in the group
  // header next to the counts. Counts down live while an upload runs.
  const groupBytes = useMemo(
    () => queueRemainingBytes(uploadsOnly(items)),
    [items],
  );
  // A waiting row can move only past a neighbour in the same install tier —
  // the tier (base → update → DLC) decides the order before the list does.
  const movable = useMemo(() => {
    const next = sections.find((sec) => sec.key === "next")?.items ?? [];
    const m = new Map<string, { up: boolean; down: boolean }>();
    next.forEach((it, i) => {
      const tier = installOrderPriority(it);
      m.set(it.id, {
        up: i > 0 && installOrderPriority(next[i - 1]) === tier,
        down: i < next.length - 1 && installOrderPriority(next[i + 1]) === tier,
      });
    });
    return m;
  }, [sections]);
  /** An update or DLC waiting for a game that did not install: the game's name. */
  const heldFor = (item: QueueItem) => failedBaseFor(items, item)?.displayName;
  // Drag to reorder: the same rule as the arrows — a waiting row takes the place of another
  // waiting row of the same install tier on this console (moveGroupOf in the store).
  const nextIds = useMemo(
    () =>
      (sections.find((sec) => sec.key === "next")?.items ?? []).map(
        (it) => it.id,
      ),
    [sections],
  );
  const byId = useMemo(() => new Map(items.map((it) => [it.id, it])), [items]);
  const rowDrag = useRowDrag({
    order: nextIds,
    canDrop: (id, target) => {
      const a = byId.get(id);
      const b = byId.get(target);
      return !!a && !!b && moveGroupOf(a) === moveGroupOf(b);
    },
    onDrop: onMoveTo,
  });
  // One object for every row and every render, reading the latest handlers: a row that did not
  // change keeps its memo (QueueRowEntry). rowDrag's handlers read what they need when they fire.
  const latest = useRef({ onMoveUp, onMoveDown, onRemove, onCancel, onRetry, onRetryViaUpload, rowDrag });
  useEffect(() => {
    latest.current = { onMoveUp, onMoveDown, onRemove, onCancel, onRetry, onRetryViaUpload, rowDrag };
  });
  const rowActions = useMemo<QueueRowActions>(
    () => ({
      moveUp: (id) => latest.current.onMoveUp(id),
      moveDown: (id) => latest.current.onMoveDown(id),
      remove: (id) => latest.current.onRemove(id),
      cancel: (id) => latest.current.onCancel(id),
      retry: (id) => latest.current.onRetry(id),
      retryViaUpload: (id) => latest.current.onRetryViaUpload(id),
      dragHandle: (id) => latest.current.rowDrag.handleProps(id),
    }),
    [],
  );
  // Headings only earn their space once the list mixes states; a queue that
  // is all waiting (or all finished) reads fine without one.
  const labelled = sections.length > 1;
  const rows = (
    <div className="grid gap-3">
      {sections.map((section) => (
        <div key={section.key}>
          {labelled && (
            <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-muted)]">
              <span>
                {section.key === "now"
                  ? tr("queue_section_now", undefined, "Now")
                  : section.key === "next"
                    ? tr("queue_section_next", undefined, "Up next")
                    : tr("queue_section_finished", undefined, "Finished")}
              </span>
              <span className="rounded-full bg-[var(--color-surface-3)] px-1.5 font-mono text-[10px] tabular-nums">
                {section.items.length}
              </span>
            </div>
          )}
          <ul className="grid gap-1.5">
            {section.items.map((item) => (
              <QueueRowEntry
                key={item.id}
                item={item}
                position={positions.get(item.id)}
                canMoveUp={movable.get(item.id)?.up ?? false}
                canMoveDown={movable.get(item.id)?.down ?? false}
                dragging={rowDrag.dragId === item.id}
                dropSide={rowDrag.sideOf(item.id)}
                busy={busy}
                actions={rowActions}
                heldFor={section.key === "next" ? heldFor(item) : undefined}
              />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );

  // Single-console queue: render the rows bare (the top-level header
  // already names the only console in play).
  if (!showHeader) return rows;

  return (
    <div
      className={`overflow-hidden rounded-[var(--radius-field)] border ${
        hostRunning
          ? "border-[color-mix(in_srgb,var(--color-accent)_40%,transparent)]"
          : "border-[var(--color-border)]"
      } bg-[var(--color-surface)]`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="flex min-w-0 items-center gap-2 rounded-full px-1 py-0.5 text-start transition-colors hover:bg-[var(--color-surface-3)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
          title={
            collapsed
              ? tr("queue_group_expand", undefined, "Show this console's queue")
              : tr(
                  "queue_group_collapse",
                  undefined,
                  "Hide this console's queue",
                )
          }
        >
          <ChevronRight
            size={14}
            className={`shrink-0 text-[var(--color-muted)] transition-transform ${
              collapsed ? "rtl:rotate-180" : "rotate-90"
            }`}
          />
          <span aria-hidden>🖥</span>
          <span className="truncate text-sm font-semibold">{label}</span>
          <span className="shrink-0 font-mono text-xs text-[var(--color-muted)]">
            {host}
          </span>
        </button>

        <div className="flex items-center gap-3">
          <span className="text-xs text-[var(--color-muted)]">
            {tr(
              "queue_group_summary",
              { running: runningN, pending, done, failed },
              `${runningN} uploading · ${pending} queued · ${done} done${
                failed ? ` · ${failed} failed` : ""
              }`,
            )}
          </span>
          {groupBytes > 0 && (
            <span className="rounded-full bg-[var(--color-surface-3)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--color-muted)]">
              {tr(
                "queue_size_chip",
                { size: formatBytes(groupBytes) },
                `${formatBytes(groupBytes)} to upload`,
              )}
            </span>
          )}
          <InstallSpace host={host} items={items} />
          {hostRunning && hostLimited && pending > 0 && (
            <Button
              variant="primary"
              size="sm"
              leftIcon={<Play size={12} />}
              onClick={onStartHost}
              title={tr(
                "queue_start_rest_tooltip",
                undefined,
                "Only the items you started are running. This runs everything waiting too, in queue order.",
              )}
            >
              {tr("queue_start_v2", undefined, "Start queue")}
            </Button>
          )}
          {hostRunning ? (
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Square size={12} />}
              onClick={onStopHost}
              title={tr(
                "queue_stop_tooltip",
                undefined,
                "Stops sending. What already reached the PS5 is kept for 7 days, and Start continues from there.",
              )}
            >
              {tr("queue_stop_v2", undefined, "Stop queue")}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              leftIcon={<Play size={12} />}
              onClick={onStartHost}
              disabled={pending === 0 || transferInFlight}
              title={
                transferInFlight
                  ? tr(
                      "queue_disabled_oneshot_in_flight",
                      undefined,
                      "A one-shot upload is in flight — wait for it to finish before starting the queue.",
                    )
                  : pending === 0
                    ? tr(
                        "queue_group_nothing_pending",
                        undefined,
                        "Nothing queued for this console",
                      )
                    : undefined
              }
            >
              {tr("queue_start_v2", undefined, "Start queue")}
            </Button>
          )}
        </div>
      </div>

      {!collapsed && <div className="px-3 pb-3">{rows}</div>}
    </div>
  );
}

/** What a finished upload left to say: warnings from its mount, register or install, and where
 *  a game stands: on the home screen, or what to do next. Exported for tests. */
export function FinishedRowNotes({
  item,
}: {
  item: Pick<QueueItem, "sourceKind" | "registeredAs" | "mountWarnings" | "mountedAt">;
}) {
  const tr = useTr();
  const warnings = item.mountWarnings ?? [];
  const isGame = item.sourceKind === "folder" || item.sourceKind === "image";
  return (
    <>
      {warnings.length > 0 && (
        <ul
          data-testid="queue-row-warnings"
          className="mt-2 space-y-1 text-xs text-[var(--color-warn)]"
        >
          {warnings.map((w) => (
            <li key={w} className="flex items-start gap-1.5">
              <AlertTriangle size={12} aria-hidden className="mt-px shrink-0" />
              <span className="min-w-0 break-words">{w}</span>
            </li>
          ))}
        </ul>
      )}
      {item.registeredAs ? (
        <div className="mt-1 text-xs text-[var(--color-muted)]">
          {tr(
            "upload_done_registered",
            { name: item.registeredAs },
            `On your PS5 home screen as "${item.registeredAs}" — ready to launch.`,
          )}
        </div>
      ) : (
        isGame &&
        !item.mountedAt && (
          <div className="mt-1 text-xs text-[var(--color-muted)]">
            {tr(
              "upload_done_next_hint2",
              undefined,
              "Next: open the game in Games and, under On the PS5's drives, add it to the home screen or mount it.",
            )}
          </div>
        )
      )}
    </>
  );
}

/** Where a finished game leads: Play and its page once it is on the home screen, or the button that
 *  puts it there. */
function FinishedRowActions({ item }: { item: QueueItem }) {
  const inRouter = useInRouterContext();
  const connected = useConnectionStore((s) => s.host);
  const game = finishedGame(item);
  // Play acts on the connected console; another console's row is only listed here.
  const here = hostOf(connected) === hostOf(item.addr);
  if (!game && !item.homeScreenPath) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="queue-finished-actions">
      {item.homeScreenPath && <AddToHomeButton id={item.id} />}
      {game?.play && here && <PlayFinishedButton game={game} />}
      {game && inRouter && <OpenGameButton titleId={game.titleId} />}
    </div>
  );
}

function PlayFinishedButton({ game }: { game: NonNullable<ReturnType<typeof finishedGame>> }) {
  const tr = useTr();
  const { launch, launchingId, dialogs } = useGameLaunch();
  return (
    <>
      {dialogs}
      <Button
        variant="primary"
        size="sm"
        leftIcon={<Play size={12} />}
        loading={launchingId !== null}
        onClick={() => void launch({ titleId: game.titleId, titleName: game.name, source: game.source })}
        data-testid="queue-play"
      >
        {tr("game_play_here", undefined, "Play")}
      </Button>
    </>
  );
}

function OpenGameButton({ titleId }: { titleId: string }) {
  const tr = useTr();
  const navigate = useNavigate();
  return (
    <Button variant="secondary" size="sm" onClick={() => navigate(gamePath(titleId))} data-testid="queue-open-game">
      {tr("game_open_page", undefined, "Open game page")}
    </Button>
  );
}

function AddToHomeButton({ id }: { id: string }) {
  const tr = useTr();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const add = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await useUploadQueueStore.getState().addToHomeScreen(id);
    } catch (e) {
      setFailed(humanizeCaught(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button variant="primary" size="sm" loading={busy} onClick={() => void add()} data-testid="queue-add-home">
        {tr("library_register", undefined, "Add to home screen")}
      </Button>
      {failed && <span className="basis-full text-xs text-[var(--color-bad)]">{failed}</span>}
    </>
  );
}

/** The package copy still on the PS5 after its install: its size, and one press to delete it. Not
 *  offered for a package Kraken Mount uses: that file is the game (#894). */
function KeptPackageNote({ id, host, path, size }: { id: string; host: string; path: string; size: number }) {
  const tr = useTr();
  const [kept, setKept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void krakenKeptPaths(host, [{ path, isDir: false }]).then((used) => live && setKept(used.length > 0));
    return () => {
      live = false;
    };
  }, [host, path]);
  if (kept) return null;
  const remove = async () => {
    setBusy(true);
    setFailed(null);
    try {
      if (!(await useUploadQueueStore.getState().deleteKeptPackage(id))) setKept(true);
    } catch (e) {
      setFailed(humanizeCaught(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]" data-testid="queue-kept-package">
      <span className="min-w-0 flex-1 basis-[12rem]">
        {tr(
          "queue_kept_package",
          { size: formatBytes(size) },
          "The package copy is still on the PS5 ({size}). The installed game doesn't need it.",
        )}
      </span>
      <Button variant="secondary" size="sm" leftIcon={<Trash2 size={12} />} loading={busy} onClick={() => void remove()}>
        {tr("queue_kept_package_delete", undefined, "Delete the copy")}
      </Button>
      {failed && <span className="basis-full text-[var(--color-bad)]">{failed}</span>}
    </div>
  );
}

/** What a row can ask of the queue, by id: one stable object for all of them. */
interface QueueRowActions {
  moveUp: (id: string) => void;
  moveDown: (id: string) => void;
  remove: (id: string) => void;
  cancel: (id: string) => void;
  retry: (id: string) => void;
  retryViaUpload: (id: string) => void;
  dragHandle: (id: string) => ReturnType<ReturnType<typeof useRowDrag>["handleProps"]>;
}

/**
 * A row that re-renders only when something about it changed. One running item patches the queue
 * twice a second; without this, a batch of 200 rendered all 200 (each with its art, its dialogs and
 * a dozen buttons) on every tick, for the whole run, on the screen people watch during it.
 */
const QueueRowEntry = memo(function QueueRowEntry({
  item,
  position,
  canMoveUp,
  canMoveDown,
  dragging,
  dropSide,
  busy,
  actions,
  heldFor,
}: {
  item: QueueItem;
  position?: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
  dragging: boolean;
  dropSide: "before" | "after" | null;
  busy: ReadonlySet<string>;
  actions: QueueRowActions;
  heldFor?: string;
}) {
  const id = item.id;
  return (
    <QueueRow
      item={item}
      position={position}
      canMoveUp={canMoveUp}
      canMoveDown={canMoveDown}
      onMoveUp={() => actions.moveUp(id)}
      onMoveDown={() => actions.moveDown(id)}
      dragHandle={canMoveUp || canMoveDown ? actions.dragHandle(id) : undefined}
      dragging={dragging}
      dropSide={dropSide}
      onRemove={() => actions.remove(id)}
      onCancel={() => actions.cancel(id)}
      onRetry={() => actions.retry(id)}
      onRetryViaUpload={() => actions.retryViaUpload(id)}
      busy={busy}
      heldFor={heldFor}
    />
  );
});

/** Cancelling or removing this row deletes data from the PS5: what it has sent of an upload that
 *  hasn't finished (state/uploadQueue cancelItem and remove, lib/uploadLeftovers). A row that
 *  never sent anything, a finished one and an install own nothing there. */
export function rowLosesSentData(item: QueueItem): boolean {
  return item.bytesSent > 0 && leftoverDest(item) !== null;
}

export function QueueRow({
  item,
  position,
  canMoveUp = true,
  canMoveDown = true,
  onMoveUp,
  onMoveDown,
  dragHandle,
  dragging = false,
  dropSide = null,
  onRemove,
  onCancel,
  onRetry,
  onRetryViaUpload,
  busy = NO_BUSY_SERVERS,
  heldFor,
}: {
  item: QueueItem;
  /** 1-based place in this console's run order, for a waiting item. */
  position?: number;
  /** Whether a waiting row has a neighbour in the run order to swap with. */
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  /** Pointer handlers for the drag handle; absent = the row cannot be dragged. */
  dragHandle?: ReturnType<ReturnType<typeof useRowDrag>["handleProps"]>;
  /** This row is the one being dragged. */
  dragging?: boolean;
  /** Another row is held over this one: where it would land. */
  dropSide?: "before" | "after" | null;
  onRemove: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onRetryViaUpload: () => void;
  /** Saved servers a running transfer reads from (see busyServers). */
  busy?: ReadonlySet<string>;
  /** The game this update or DLC waits for, because it did not install (`failedBaseFor`). */
  heldFor?: string;
}) {
  const tr = useTr();
  const { confirm, dialog: confirmNode } = useConfirm();
  const isPendingRow = item.status === "pending";
  // The source's own art and identity, read lazily: only while the row waits and is on screen.
  const artPath = queueArtSourcePath(item);
  const isRunningRow = item.status === "running";
  const [rowRef, onScreen] = useOnScreen<HTMLLIElement>(
    (isPendingRow || isRunningRow) && !!artPath,
  );
  const art = useSourceArt(
    artPath,
    shouldReadSourceArt(artPath, {
      pending: isPendingRow,
      running: isRunningRow,
      visible: onScreen,
      busy,
    }),
  );
  const noteSourceSize = useUploadQueueStore((s) => s.noteSourceSize);
  const artSize = art?.size ?? 0;
  useEffect(() => {
    if (isPendingRow && artSize > 0 && !(item.estimatedBytes ?? 0)) {
      noteSourceSize(item.id, artSize);
    }
  }, [isPendingRow, artSize, item.estimatedBytes, item.id, noteSourceSize]);
  const isInstall = item.sourceKind === "install";
  const streamHelp = streamInstallFailHelp(item);
  // A game, folder or image not sent yet (waiting, or failed) can go to the Workshop first.
  const inRouter = useInRouterContext();
  const convertState =
    inRouter && (item.status === "pending" || item.status === "failed")
      ? convertFirstState([
          { path: item.sourcePath, isDir: item.sourceKind !== "image", kind: item.sourceKind },
        ])
      : null;
  const viewPath = queueItemViewPath(item);
  // A running install can be stopped (here, or after cancelling it on the PS5, which the app
  // cannot see): the PS5 just stops getting the package.
  // When the console's helper can (#1017), Stop also cancels it on the PS5 (stopRunningInstall).
  const stopInstall = async () => {
    await stopRunningInstall(item, confirm, onCancel);
  };
  /** Cancel (the running row) or Remove (any other): asked about first when it deletes what the
   *  PS5 already has of this upload. */
  const leave = async (how: "cancel" | "remove") => {
    if (rowLosesSentData(item)) {
      const ok = await confirm({
        title:
          how === "cancel"
            ? tr("queue_cancel_sent_title", undefined, "Cancel this upload?")
            : tr("queue_remove_sent_title", undefined, "Remove this upload?"),
        message: tr(
          "queue_sent_deleted_body",
          { size: formatBytes(item.bytesSent) },
          "The {size} already sent is deleted from the PS5.",
        ),
        confirmLabel:
          how === "cancel"
            ? tr("queue_cancel_sent_ok", undefined, "Cancel upload")
            : tr("queue_remove", undefined, "Remove from queue"),
        cancelLabel: tr("queue_keep_upload", undefined, "Keep it"),
        destructive: true,
      });
      if (!ok) return;
    }
    if (how === "cancel") onCancel();
    else onRemove();
  };
  // Game identity for the row — so you can tell what's what at a glance.
  // pkg: title id parsed out of the ContentID drives the cover (appmeta/CDN)
  // and the PS4/PS5 badge. game-folder: the folder's own sce_sys/icon0.png.
  // Other kinds (plain file, archive, image) have no game art, so no thumb.
  const icon = queueRowIcon(item, art);
  const titleId = icon.titleId;
  const titleInfo = useTitleInfo(titleId);
  const platform = platformForTitleId(titleId);
  // The Collection's own cover, for a row that carries no picture itself (a folder, an image).
  const byName = useWorkGame({ label: item.displayName, detail: item.sourcePath });
  const workGame = icon.sourceSrc || titleId ? null : byName;
  const hasGameArt =
    item.sourceKind === "pkg" ||
    item.sourceKind === "game-folder" ||
    isInstall ||
    !!icon.sourceSrc ||
    !!titleId;
  const rowName = queueRowName(item, titleInfo?.title, art?.title, artPath);
  // `bytesSent` includes what a resumed upload found already on the PS5, so the bar, the
  // percent and the bytes left start where the last run stopped; the speed is this run's.
  const { pct, etaSec } = progressFigures(item.bytesSent, item.totalBytes, item.bytesPerSec);
  const resumedHave = resumedShown(item.resumedBytes, item.totalBytes);
  const isActive = item.status === "running";
  const isPending = item.status === "pending";
  // Between auto-recovery attempts: the prior attempt failed for a
  // recoverable reason and the runner is waiting out a backoff / re-deploying
  // the payload before resuming. Status is still "running" so the row reads as
  // in-flight, but we swap the (now-zeroed) progress bar for a recovery banner.
  const isRecovering = isActive && !!item.recovering;
  // Finalize phase: all shards on the wire, engine waiting on PS5
  // commit. Drives a different chip + suppresses the stale ETA — see
  // the speed/eta render below. Gate on totalBytes > 0 so a row whose
  // stat is still pending (totalBytes === 0 on the first tick) doesn't
  // false-positive as finalized.
  const phase = rowPhase(item);
  const isFinalizing = phase === "finalizing";
  // An install item, or a staged .pkg whose upload finished and is now
  // installing: both show the install's own progress block, so everything
  // about the running install — phase, bytes, speed, time left, what it is
  // waiting on — lives in this row rather than in a banner elsewhere.
  const showInstallProgress =
    isActive && !isRecovering && (isInstall || phase === "installing");
  // `etaSec` (above) is null without a real total and a real rate; otherwise the readout
  // would print "ETA Infinity" or "ETA 0s" right at the start of a transfer where the
  // smoother hasn't seen two samples yet.
  const kind = packageKindLabel(item.category, tr);
  const finished = item.status === "done" || item.status === "failed";

  return (
    <li
      ref={rowRef}
      data-testid="queue-row"
      {...{ [DRAG_ROW_ATTR]: item.id }}
      className={`relative rounded-[var(--radius-card)] border text-sm shadow-[var(--edge-highlight),var(--shadow-1)] transition-colors ${
        isActive ? "px-4 py-3.5" : "px-4 py-3"
      } ${dragging ? "opacity-50" : ""} ${
        item.status === "failed"
          ? "border-[color-mix(in_srgb,var(--color-bad)_35%,transparent)] bg-[var(--color-surface-raised)]"
          : isActive
            ? "border-[color-mix(in_srgb,var(--color-accent)_35%,transparent)] bg-[var(--color-surface-raised)]"
            : "border-[var(--glass-edge)] bg-[var(--color-surface-raised)]"
      }`}
    >
      {confirmNode}
      {dropSide && (
        <span
          aria-hidden
          data-testid="queue-drop-line"
          className={`pointer-events-none absolute inset-x-2 h-0.5 rounded-full bg-[var(--color-accent)] ${
            dropSide === "before" ? "-top-1" : "-bottom-1"
          }`}
        />
      )}
      <div className="flex flex-wrap items-center gap-3">
        {dragHandle && (
          // Mouse, pen and touch; keyboard users have the up/down buttons on the right.
          <span
            {...dragHandle}
            aria-hidden
            data-testid="queue-drag-handle"
            title={tr("queue_drag", undefined, "Drag to reorder")}
            className="-ms-2 -me-1 flex shrink-0 cursor-grab touch-none items-center self-stretch px-0.5 text-[var(--color-muted)] hover:text-[var(--color-text)] active:cursor-grabbing"
          >
            <GripVertical size={14} />
          </span>
        )}
        {isPending && item.paused ? (
          <span
            data-testid="queue-paused-icon"
            className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center text-[var(--color-muted)]"
            title={tr("queue_paused", undefined, "Paused")}
          >
            <Pause size={14} aria-hidden />
          </span>
        ) : isPending && position != null ? (
          <span
            className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--color-surface-3)] px-1 text-[10px] font-semibold tabular-nums text-[var(--color-muted)]"
            title={tr(
              "queue_install_waiting",
              { n: position },
              `Queued (#${position})`,
            )}
          >
            <span aria-hidden>{position}</span>
            <span className="sr-only">
              {tr(
                "queue_install_waiting",
                { n: position },
                `Queued (#${position})`,
              )}
            </span>
          </span>
        ) : (
          <StatusIcon status={item.status} />
        )}
        {workGame ? (
          <span
            className={`overflow-hidden rounded-lg ${isActive ? "h-11 w-11 shrink-0" : "hidden h-8 w-8 shrink-0 sm:block"}`}
            aria-hidden
            data-testid="queue-art"
          >
            <CollectionCover game={workGame} size={COVER_THUMB_PX} />
          </span>
        ) : hasGameArt && (
          // A phone gives the title the room a small cover would take; the
          // running row keeps its cover — it is the one being watched.
          <div className={isActive ? "shrink-0" : "hidden shrink-0 sm:block"}>
            <GameIcon
              host={hostOf(item.addr)}
              size={isActive ? 44 : 32}
              titleId={titleId}
              gamePath={icon.gamePath}
              sourceSrc={icon.sourceSrc}
              fallbackSrc={titleInfo?.coverImageUrl ?? null}
            />
          </div>
        )}
        <div className="min-w-0 flex-1 basis-[12rem]">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            {/* Two lines at most, broken anywhere: a raw content id has no
                spaces, and a one-line ellipsis left "H…" on a phone. */}
            <span className="line-clamp-2 min-w-0 font-medium [overflow-wrap:anywhere]">
              {rowName}
            </span>
            {platform && <PlatformBadge platform={platform} />}
            {kind && (
              <span className="shrink-0 rounded bg-[var(--color-surface-3)] px-1.5 py-px text-[10px] font-medium uppercase tracking-wide text-[var(--color-muted)]">
                {kind}
              </span>
            )}
            {isPending && item.paused && (
              <span
                data-testid="queue-paused"
                className="shrink-0 rounded bg-[var(--color-warn)]/15 px-1.5 py-px text-[10px] font-medium uppercase tracking-wide text-[var(--color-warn)]"
              >
                {tr("queue_paused", undefined, "Paused")}
              </span>
            )}
            {isPending && <LeaseNote item={item} />}
          </div>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-[var(--color-muted)]">
            {isInstall ? (
              <span>{installSourceLabel(item, tr)}</span>
            ) : (
              <>
                {item.sourceKind === "ps5" && item.fromConsole && (
                  <FromConsole addr={item.fromConsole} path={item.sourcePath} />
                )}
                <span className="truncate font-mono">
                  → {item.resolvedDest}
                </span>
              </>
            )}
            {isPending && (
              <span>
                ·{" "}
                {queueItemBytes(item) > 0
                  ? formatBytes(queueItemBytes(item))
                  : tr("queue_size_unknown", "Size not known yet")}
              </span>
            )}
            {!isInstall && !finished && (
              <span>
                ·{" "}
                {tr(
                  `queue_strategy_${item.strategy}`,
                  undefined,
                  item.strategy === "resume" ? "Resume" : "Overwrite",
                )}
              </span>
            )}
            {item.excludes.length > 0 && (
              <span>
                ·{" "}
                {tr(
                  "queue_excludes",
                  { count: item.excludes.length },
                  `${item.excludes.length} exclude${
                    item.excludes.length === 1 ? "" : "s"
                  }`,
                )}
              </span>
            )}
            {item.mountAfterUpload && !item.mountedAt && (
              <span>
                · {tr("queue_will_mount", undefined, "mount after upload")}
              </span>
            )}
            {item.mountedAt && (
              <span className="font-mono text-[var(--color-accent)]">
                ·{" "}
                {item.mountedAt === HANDED_TO_SMP
                  ? tr("queue_handed_to_smp", undefined, "handed to ShadowMount+")
                  : tr(
                      "queue_mounted_at",
                      { mount: item.mountedAt },
                      "mounted at {mount}",
                    )}
              </span>
            )}
            {item.sourceKind === "pkg" &&
              item.installAfterUpload !== false &&
              !item.installPhase && (
                <span>
                  ·{" "}
                  {tr("queue_will_install", undefined, "install after upload")}
                </span>
              )}
            {(item.installPhase === "done" ||
              item.installPhase === "warn" ||
              item.installPhase === "unverified") && (
              <span
                className={
                  item.installPhase === "warn" ||
                  item.installPhase === "unverified"
                    ? "text-[var(--color-warn)]"
                    : "text-[var(--color-good)]"
                }
              >
                ·{" "}
                {item.installPhase === "unverified"
                  ? tr(
                      "queue_install_unverified",
                      undefined,
                      "install accepted; verify on PS5 (package kept)",
                    )
                  : item.installPhase === "warn"
                    ? tr(
                        "queue_installed_warn",
                        undefined,
                        "installed (may not launch)",
                      )
                    : tr("queue_installed", undefined, "installed")}
                {item.installProgress && item.installProgress.total > 0
                  ? ` · ${formatBytes(item.installProgress.total)}`
                  : ""}
              </span>
            )}
          </div>
          {item.sourceKind === "ps5" && <RouteLine live={item.live} />}
        </div>

        {/* The live percentage sits at the row's right edge, where the eye
            lands when scanning a list of installs. */}
        {showInstallProgress && item.installProgress && (
          <span className="hidden shrink-0 text-lg font-semibold sm:inline tabular-nums text-[var(--color-accent)]">
            {installPctOf(item)}%
          </span>
        )}

        <div className="flex shrink-0 items-center gap-0.5">
          {isPending && (
            <>
              <button
                type="button"
                onClick={onMoveUp}
                disabled={!canMoveUp}
                title={tr("queue_move_up", undefined, "Move up")}
                aria-label={tr("queue_move_up", undefined, "Move up")}
                className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] disabled:opacity-30"
              >
                <ArrowUp size={14} />
              </button>
              <button
                type="button"
                onClick={onMoveDown}
                disabled={!canMoveDown}
                title={tr("queue_move_down", undefined, "Move down")}
                aria-label={tr("queue_move_down", undefined, "Move down")}
                className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] disabled:opacity-30"
              >
                <ArrowDown size={14} />
              </button>
              {!item.paused && (
                <button
                  type="button"
                  data-testid="queue-send-now"
                  onClick={() => useUploadQueueStore.getState().sendNow(item.id)}
                  title={tr("queue_send_now_tip", undefined, "Send now: pauses the current upload and carries it on after this one")}
                  aria-label={tr("queue_send_now", undefined, "Send now")}
                  className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-accent)]"
                >
                  <Send size={14} />
                </button>
              )}
            </>
          )}
          {convertState && <ConvertFirstButton state={convertState} />}
          {viewPath && (
            <button
              type="button"
              onClick={() => usePackageViewer.getState().open(viewPath)}
              title={tr("viewer_open", undefined, "View details")}
              aria-label={tr("viewer_open", undefined, "View details")}
              className={`rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] ${
                isActive ? "" : "hidden sm:block"
              }`}
            >
              <ScanSearch size={14} />
            </button>
          )}
          {isActive && isInstallWork(item) ? (
            item.stopping ? (
              <span className="px-1 text-xs text-[var(--color-muted)]">
                {tr("queue_stopping", undefined, "Stopping…")}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void stopInstall()}
                title={tr("queue_stop_install", undefined, "Stop this install")}
                aria-label={tr(
                  "queue_stop_install",
                  undefined,
                  "Stop this install",
                )}
                className="rounded-full p-1.5 text-[var(--color-bad)] hover:bg-[var(--color-bad)] hover:text-[var(--color-accent-contrast)]"
              >
                <Ban size={14} />
              </button>
            )
          ) : isActive ? (
            // The actively-uploading row: move/remove are locked (mutating the
            // array under the runner is unsafe). Pause stops it keeping what the console
            // has and lets the next row go; Cancel aborts THIS upload and deletes what it
            // sent from the PS5 (asked about first), and lets the console's other pending
            // jobs keep going — unlike Stop, which halts the whole console.
            <>
              {/* Once the upload has finished (installing, mounting) there is nothing to pause. */}
              {canPauseItem(item) && (
                <button
                  type="button"
                  data-testid="queue-pause"
                  onClick={() => useUploadQueueStore.getState().pauseItem(item.id)}
                  title={tr("queue_pause_tip", undefined, "Pause: keeps what is sent and lets the next item go")}
                  aria-label={tr("queue_pause", undefined, "Pause")}
                  className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text)]"
                >
                  <Pause size={14} />
                </button>
              )}
              <button
                type="button"
                data-testid="queue-cancel"
                onClick={() => void leave("cancel")}
                title={tr(
                  "queue_cancel_item",
                  undefined,
                  "Cancel this upload (keeps the rest of the queue going)",
                )}
                aria-label={tr(
                  "queue_cancel_item",
                  undefined,
                  "Cancel this upload (keeps the rest of the queue going)",
                )}
                className="rounded-full p-1.5 text-[var(--color-bad)] hover:bg-[var(--color-bad)] hover:text-[var(--color-accent-contrast)]"
              >
                <Ban size={14} />
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="queue-remove"
              onClick={() => void leave("remove")}
              title={tr("queue_remove", undefined, "Remove from queue")}
              aria-label={tr("queue_remove", undefined, "Remove from queue")}
              className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-bad)] hover:text-[var(--color-accent-contrast)]"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {isRecovering && (
        <div className="mt-2 flex items-center gap-2 rounded-[var(--radius-field)] bg-[var(--color-warn)]/10 px-2 py-1.5 text-xs text-[var(--color-warn)]">
          <Spinner size={12} className="shrink-0" />
          <span>
            {recoveryResendsHelper(item.errorReason)
              ? tr(
              "queue_recovering",
              {
                attempt: item.recoverAttempt ?? 1,
                max: MAX_AUTO_RECOVER_ATTEMPTS,
              },
              `Connection lost — re-deploying payload & resuming (${
                item.recoverAttempt ?? 1
              }/${MAX_AUTO_RECOVER_ATTEMPTS})…`,
            )
              : tr(
                  "queue_recovering_retry",
                  {
                    attempt: item.recoverAttempt ?? 1,
                    max: MAX_AUTO_RECOVER_ATTEMPTS,
                  },
                  "Trying again ({attempt}/{max})…",
                )}
          </span>
        </div>
      )}

      {isActive && !isRecovering && !isInstall && item.verifying && (
        <div className="mt-2 text-xs text-[var(--color-muted)]" data-testid="queue-verifying">
          {tr(
            "queue_verifying_pct",
            { pct: Math.floor((100 * item.verifying.done) / item.verifying.total) },
            "Comparing with what is on the PS5: {pct}%",
          )}
        </div>
      )}

      {isActive && !isRecovering && !isInstall && item.stalledForMs != null && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-[var(--radius-field)] bg-[var(--color-warn)]/10 px-2 py-1.5 text-xs text-[var(--color-warn)]">
          <span className="min-w-0 flex-1 basis-[12rem]">
            {tr(
              "queue_stalled",
              { time: formatDuration(item.stalledForMs / 1000) },
              "Nothing has moved for {time}. Restarting the transfer picks up from what the PS5 already has.",
            )}
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => useUploadQueueStore.getState().restartItem(item.id)}
          >
            {tr("queue_restart_transfer", undefined, "Restart transfer")}
          </Button>
        </div>
      )}

      {isPending && item.waitingForWake && (
        <div
          data-testid="queue-waiting-for-wake"
          className="mt-2 flex items-center gap-2 rounded-[var(--radius-field)] bg-[var(--color-accent-soft)] px-2 py-1.5 text-xs text-[var(--color-text)]"
        >
          <Moon
            size={12}
            className="shrink-0 text-[var(--color-accent-bright)]"
            aria-hidden
          />
          <span className="min-w-0 flex-1">
            <span className="font-medium">
              {tr(
                "queue_waiting_for_wake",
                undefined,
                "Waiting for the PS5 to wake",
              )}
            </span>
            {" · "}
            {tr(
              "queue_waiting_for_wake_body2",
              undefined,
              "The PS5 is in rest mode. This carries on by itself once the helper is back.",
            )}
          </span>
        </div>
      )}

      {isPending && heldFor && (
        <div
          data-testid="queue-held-for-game"
          className="mt-2 flex flex-wrap items-center gap-2 rounded-[var(--radius-field)] bg-[var(--color-warn)]/10 px-2 py-1.5 text-xs text-[var(--color-warn)]"
        >
          <span className="min-w-0 flex-1 basis-[12rem]">
            {tr("queue_held_for_game", { name: heldFor }, "Waiting: {name} didn't install, and this needs it.")}
          </span>
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<RotateCcw size={12} />}
            onClick={() => useUploadQueueStore.getState().retryBaseOf(item.id)}
          >
            {tr("queue_held_retry_game", undefined, "Retry the game")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => useUploadQueueStore.getState().installWithoutBase(item.id)}
          >
            {tr("pkglib.baseMissing.installAnyway", undefined, "Install anyway")}
          </Button>
        </div>
      )}

      {isPending && item.waitingForEngineQueue && (
        <div
          data-testid="queue-waiting-for-engine-queue"
          className="mt-2 text-xs text-[var(--color-muted)]"
        >
          {tr(
            "queue_waiting_for_engine_queue",
            undefined,
            "Waiting: a script or agent is using this PS5 through the engine's queue. This carries on by itself after.",
          )}
        </div>
      )}

      {isPending && item.paused && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
          <span className="min-w-0 flex-1 basis-[12rem]">
            {item.paused === "sendNow"
              ? tr(
                  "queue_paused_for_send_now",
                  undefined,
                  "Paused for a Send now. It carries on by itself after.",
                )
              : tr(
                  "queue_paused_body",
                  undefined,
                  "Paused. Resume carries on from what the PS5 already has.",
                )}
          </span>
          <Button
            size="sm"
            variant="secondary"
            data-testid="queue-resume-paused"
            onClick={() => useUploadQueueStore.getState().resumeItem(item.id)}
          >
            {tr("queue_resume", undefined, "Resume")}
          </Button>
        </div>
      )}

      {isPending && item.interrupted && !item.waitingForWake && !item.paused && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
          <span className="min-w-0 flex-1 basis-[12rem]">
            {tr(
              "queue_interrupted",
              undefined,
              "Stopped part-way. Resuming continues from what the PS5 already has.",
            )}
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              void useUploadQueueStore
                .getState()
                .startHost(hostOf(item.addr), { onlyIds: [item.id] })
            }
          >
            {tr("queue_resume", undefined, "Resume")}
          </Button>
        </div>
      )}

      {isPending && item.checkingJob && (
        <div className="mt-2 text-xs text-[var(--color-muted)]" data-testid="queue-checking-job">
          {tr(
            "queue_checking_job",
            undefined,
            "Checking whether this upload is still running…",
          )}
        </div>
      )}

      <StageRail stages={queueStages(item)} installPct={item.installPct} />
      {showInstallProgress && <InstallProgressBlock item={item} />}

      {isActive && !showInstallProgress && !isRecovering && (
        <div className="mt-2">
          {resumedHave !== null && (
            <div className="mb-1 text-xs text-[var(--color-muted)]" data-testid="queue-resumed">
              {tr(
                "upload_resumed_have",
                { have: formatBytes(resumedHave) },
                "Resumed: {have} was already on the PS5.",
              )}
            </div>
          )}
          <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-[var(--color-muted)]">
            <span>
              {formatBytes(item.bytesSent)} / {formatBytes(item.totalBytes)}
              {/* Speed + ETA are honest signals only while bytes are
                  still moving. Once the row pegs at 100%, the engine
                  is waiting on the PS5's commit (drain ACKs + COMMIT
                  ACK across potentially tens-of-thousands of inodes)
                  and the saved bytesPerSec is a stale figure that no
                  longer reflects reality — same pattern as the
                  single-shot Upload banner. Replace with a
                  Finalizing… chip instead. */}
              {!isFinalizing && item.bytesPerSec > 0 && (
                <>
                  {" · "}
                  <span className="tabular-nums">
                    {formatBytes(item.bytesPerSec)}/s
                  </span>
                  {etaSec !== null && (
                    <>
                      {" · "}
                      <span className="tabular-nums">
                        {tr(
                          "queue_eta",
                          { eta: formatDuration(etaSec) },
                          "ETA {eta}",
                        )}
                      </span>
                    </>
                  )}
                </>
              )}
              {isFinalizing && (
                <>
                  {" · "}
                  <span
                    className="rounded-full bg-[var(--color-warn)]/15 px-1.5 py-0.5 text-xs font-medium text-[var(--color-warn)]"
                    title={tr(
                      "queue_phase_finalizing_hint",
                      undefined,
                      "All bytes are on the PS5; it's committing the file index. Large file counts (10k+) routinely take many minutes here — don't close the app.",
                    )}
                  >
                    {item.filesFinalizingTotal > 0
                      ? tr(
                          "queue_phase_finalizing_with_counter",
                          {
                            done: formatNumber(item.filesFinalized),
                            total: formatNumber(item.filesFinalizingTotal),
                          },
                          `Finalizing on PS5 — ${formatNumber(item.filesFinalized)} / ${formatNumber(item.filesFinalizingTotal)}`,
                        )
                      : tr(
                          "queue_phase_finalizing",
                          undefined,
                          "Finalizing on PS5",
                        )}
                  </span>
                </>
              )}
            </span>
            <span className="tabular-nums">{pct.toFixed(0)}%</span>
          </div>
          <ProgressBar
            value={pct / 100}
            label={tr("queue_title", undefined, "Queue")}
          />
          <div className="mt-1">
            <JobLiveNotes live={item.live} />
          </div>
          {isFinalizing && (
            // Always-visible explainer under the bar. The pill itself
            // ("Finalizing on PS5") is short enough to fit on the
            // progress line, but the actionable "don't close the app"
            // sentence is what actually prevents the force-quit that
            // started this whole bug. Tooltip-hidden hints don't get
            // read on a Tauri desktop app — promote it.
            <div className="mt-1 text-xs text-[var(--color-warn)]">
              {tr(
                "queue_phase_finalizing_hint",
                undefined,
                "All bytes are on the PS5; it's committing the file index. Large file counts (10k+) routinely take many minutes here — don't close the app.",
              )}
            </div>
          )}
        </div>
      )}

      {item.status === "done" && !isInstall && (
        <DoneStats bytesSent={item.bytesSent} bytesPerSec={item.bytesPerSec} />
      )}
      {item.status === "done" && !isInstall && item.live?.bottleneck && (
        <BottleneckLine cause={item.live.bottleneck} />
      )}
      {item.status === "done" && !isInstall && (
        <>
          <UnsettledLine live={item.live} />
          <DamagedLine live={item.live} />
          <ChangedFilesLine live={item.live} />
        </>
      )}
      {(item.status === "done" || item.status === "failed") && !isInstall && (
        <WhySlowPanel jobId={item.jobId} />
      )}

      {item.status === "done" && item.installNote && (
        <div className="mt-1 text-xs text-[var(--color-muted)]">
          {item.installNote}
        </div>
      )}
      {item.status === "done" && !isInstall && <FinishedRowNotes item={item} />}
      {item.status === "done" && <FinishedRowActions item={item} />}
      {keptPackagePath(item) && (
        <KeptPackageNote
          id={item.id}
          host={hostOf(item.addr)}
          path={keptPackagePath(item)!}
          size={item.installProgress?.total || item.totalBytes || item.bytesSent}
        />
      )}

      {item.status === "failed" && item.error && (
        <FailedRowErrorCard
          rawError={item.error}
          reason={item.errorReason}
          detail={item.errorDetail}
          // The destination is taken: Retry would fail the same way, so Replace / somewhere else.
          conflict={
            offersConflictActions(item)
              ? { id: item.id, addr: item.addr, dest: item.resolvedDest }
              : undefined
          }
          // No room: Retry alone fails the same way until something is freed or it goes elsewhere.
          room={roomNeededFor(item) ?? undefined}
          elsewhere={
            mayGoElsewhere(item) ? { id: item.id, addr: item.addr, dest: item.resolvedDest } : undefined
          }
          name={rowName}
          // An install has its own retry choices below; an upload re-runs from here.
          onRetry={
            isInstall
              ? undefined
              : () => {
                  const queue = useUploadQueueStore.getState();
                  // A game's update and DLC held for it go after it.
                  const held = heldByBase(queue.items, item.id);
                  if (queue.retryItem(item.id))
                    void queue.startHost(hostOf(item.addr), { onlyIds: [item.id, ...held] });
                }
          }
        />
      )}
      {/* "Choose files" on an archive that waits to be unpacked (#969). */}
      {archiveChoosable(item) && (
        <ArchiveChooseCard
          compact
          archivePath={item.sourcePath}
          password={item.rarPassword ?? null}
          chosen={item.archiveOnly ?? null}
          chosenBytes={item.archiveOnly ? (item.estimatedBytes ?? null) : null}
          onChoose={(c) =>
            useUploadQueueStore.getState().chooseArchiveEntries(item.id, c.paths, c.bytes)
          }
        />
      )}
      {item.sourceKind === "archive" && item.status !== "pending" && item.archiveOnly && (
        <p className="mt-1 text-xs text-[var(--color-muted)]" data-testid="archive-choose-done">
          <ArchiveChoiceText count={item.archiveOnly.length} />
        </p>
      )}
      {partialUploadPath(item) && (
        <PartialFileNote id={item.id} path={partialUploadPath(item)!} />
      )}
      {item.status === "failed" && (item.streamUnreachable || isStreamUnreachableError(item.error)) && (
        <NetworkFixActions diag={null} />
      )}

      {item.status === "failed" &&
        !isInstall &&
        rarPasswordProblem(item.errorReason, item.error) && (
          <RarPasswordPrompt
            problem={rarPasswordProblem(item.errorReason, item.error)!}
            onSubmit={(pw, remember) =>
              useUploadQueueStore.getState().retryWithPassword(item.id, pw, remember)
            }
          />
        )}

      {streamHelp.hint && (
        <p
          className="mt-2 text-xs leading-relaxed text-[var(--color-muted)]"
          data-testid="stream-fail-hint"
        >
          {streamHelp.firewall
            ? tr(
                "queue_stream_fail_hint",
                undefined,
                "Stream & install has the PS5 fetch the package from this computer. If it keeps failing, allow ps5upload through this computer's firewall on the local network so the PS5 can reach it, or use Retry via upload, which copies the package to the PS5 first and then installs it.",
              )
            : tr(
                "queue_stream_fail_hint_other",
                undefined,
                "If it keeps failing, use Retry via upload: it copies the package to the PS5 first and then installs it.",
              )}
        </p>
      )}
      {item.status === "failed" && isInstall && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RotateCcw size={12} />}
            onClick={onRetry}
          >
            {tr("task_retry", undefined, "Retry")}
          </Button>
          {(item.fallbackToUpload || streamHelp.retryViaUpload) && (
            <Button
              variant={item.fallbackToUpload ? "primary" : "secondary"}
              size="sm"
              leftIcon={<UploadCloud size={12} />}
              onClick={onRetryViaUpload}
            >
              {tr("queue_retry_via_upload", undefined, "Retry via upload")}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/** "Convert first" on a queue row: opens the Workshop with this game, folder or image. */
/** A waiting item whose console destination another device holds right now (the helper's lease
 *  table): who, so the wait has a reason. Nothing from a helper without leases. */
function LeaseNote({ item }: { item: QueueItem }) {
  const tr = useTr();
  const host = hostOf(item.addr);
  const leases = useConsoleLeases(host);
  const self = useLeaseSelf(host);
  if (!leases.length) return null;
  const words = (k: string, v: Record<string, string | number>) => tr(k, v);
  let text: string | null = null;
  if (item.sourceKind === "install") {
    const holder = installSlotHolder(leases, self);
    if (holder) {
      text = tr(
        "queue_waiting_for_device",
        { who: leaseDeviceName(holder, words) },
        "Waiting for {who} to finish installing on this console",
      );
    }
  } else if (item.resolvedDest) {
    const holder = leasesTouching(leases, item.resolvedDest, self)[0];
    if (holder) text = tr("cw_lease_in_use_by", { device: leaseDeviceName(holder, words) }, "In use by {device}");
  }
  if (!text) return null;
  return (
    <span
      data-testid="queue-lease-note"
      className="min-w-0 rounded bg-[var(--color-warn)]/15 px-1.5 py-px text-[10px] font-medium text-[var(--color-warn)] [overflow-wrap:anywhere]"
    >
      {text}
    </span>
  );
}

function ConvertFirstButton({ state }: { state: WorkshopHandOver }) {
  const tr = useTr();
  const navigate = useNavigate();
  const label = tr("upload_convert_first", undefined, "Convert first");
  return (
    <button
      type="button"
      onClick={() => navigate("/workshop", { state })}
      title={label}
      aria-label={label}
      data-testid="queue-convert-first"
      className="rounded-full p-1.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-3)]"
    >
      <Hammer size={14} />
    </button>
  );
}

/** A running install's percentage, clamped: 100 is reserved for "done". */
function installPctOf(item: QueueItem): number {
  return typeof item.installPct === "number"
    ? Math.max(0, Math.min(99, item.installPct))
    : 0;
}

/** Base game / Update / DLC, from the PARAM.SFO category. */
function packageKindLabel(
  category: string | null | undefined,
  tr: ReturnType<typeof useTr>,
): string | null {
  if (category === "gp") return tr("queue_kind_update", undefined, "Update");
  if (category === "ac") return tr("queue_kind_dlc", undefined, "DLC");
  return null;
}

/** The running install's phase, progress and numbers, all in one place:
 *
 *    Installing on the PS5
 *    ████████░░░░░░░░░░░░░░░░░░░░░░░
 *    13.86 GB of 101.91 GB          120 MB/s · 12 min left
 *    ⓘ Verifying the exact installed package on the PS5…
 *
 *  Before the first numbers arrive the bar sweeps and the label says it is
 *  getting ready, so a slow start never reads as a frozen 0%. */
/** Seconds since a running install's byte count last moved, ticking once a second. */
function useQuietSeconds(current: number | null, active: boolean): number {
  const [since, setSince] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => setSince(Date.now()), [current]);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  return active ? Math.max(0, Math.floor((now - since) / 1000)) : 0;
}

/** After this long without a byte asked for, say so: a download cancelled on the PS5 looks
 *  exactly like this to the app, which cannot see the console's download list. */
const QUIET_HINT_SECS = 60;

export function InstallProgressBlock({ item }: { item: QueueItem }) {
  const tr = useTr();
  const p = item.installProgress ?? null;
  const pulling =
    item.status === "running" && !!p && p.total > 0 && p.current < p.total;
  const quiet = useQuietSeconds(p?.current ?? null, pulling);
  const phaseLabel = !p
    ? tr("queue_phase_preparing", undefined, "Getting ready…")
    : p.phase === "stage"
      ? tr("queue_phase_stage", undefined, "Copying to internal storage")
      : p.phase === "transfer"
        ? tr("queue_phase_transfer", undefined, "Sending to the PS5")
        : tr("queue_phase_install", undefined, "Installing on the PS5");
  const remaining = p ? Math.max(0, p.total - p.current) : 0;
  const eta =
    p && p.bytesPerSec > 0 && remaining > 0
      ? formatDuration(remaining / p.bytesPerSec)
      : null;
  const rate =
    p && p.originBytesPerSec && p.originBytesPerSec > 0
      ? tr(
          "queue_link_rates",
          {
            down: formatBytes(p.originBytesPerSec),
            up: formatBytes(p.bytesPerSec),
          },
          `downloading ${formatBytes(p.originBytesPerSec)}/s · sending ${formatBytes(p.bytesPerSec)}/s`,
        )
      : p && p.bytesPerSec > 0
        ? `${formatBytes(p.bytesPerSec)}/s`
        : null;
  return (
    <div className="mt-3">
      <div className="mb-1.5 flex items-baseline justify-between gap-3 text-xs font-medium text-[var(--color-text)]">
        <span>{phaseLabel}</span>
        {/* On a phone the percentage moves here from the row's right edge,
            which it would take from the title. */}
        {p && (
          <span className="tabular-nums text-[var(--color-accent)] sm:hidden">
            {installPctOf(item)}%
          </span>
        )}
      </div>
      <ProgressBar
        value={p ? installPctOf(item) / 100 : null}
        label={phaseLabel}
      />
      {p && (
        <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs tabular-nums text-[var(--color-muted)]">
          <span>
            {tr(
              "queue_bytes_of",
              { done: formatBytes(p.current), total: formatBytes(p.total) },
              `${formatBytes(p.current)} of ${formatBytes(p.total)}`,
            )}
          </span>
          {(rate || eta) && (
            <span>
              {rate}
              {rate && eta ? " · " : ""}
              {eta && tr("queue_time_left", { eta }, `${eta} left`)}
            </span>
          )}
        </div>
      )}
      {item.installNote && (
        <div className="mt-2 flex items-start gap-1.5 text-xs text-[var(--color-muted)]">
          <Info size={12} className="mt-px shrink-0" />
          <span className="min-w-0 break-words">{item.installNote}</span>
        </div>
      )}
      {pulling && quiet >= QUIET_HINT_SECS && !item.stopping && (
        <div className="mt-2 flex items-start gap-1.5 text-xs text-[var(--color-warn)]">
          <Info size={12} className="mt-px shrink-0" />
          <span className="min-w-0 break-words">
            {tr(
              "queue_install_quiet",
              { min: Math.floor(quiet / 60) },
              "The PS5 hasn't asked for data for {min} min. Cancelled it on the PS5? Stop it here (⊘).",
            )}
          </span>
        </div>
      )}
    </div>
  );
}

/** Layered error card: humanized hint first (if we recognize the
 *  payload's `error_reason`), then the payload's `detail` string,
 *  then a collapsed `<details>` carrying the raw error chain for
 *  power-user debugging. Falls back to plain raw-error rendering when
 *  no structured fields are present (engine-internal failures, older
 *  payloads). */
/** What a live queue row is doing once its bytes are all sent: committing
 *  the upload ("finalizing") or — for a pkg — installing it. Without the
 *  install phase the row kept showing the upload's "committing the file
 *  index… don't close the app" for the whole install. */
export function rowPhase(item: {
  status: string;
  totalBytes: number;
  bytesSent: number;
  installPhase?: string | null;
}): "installing" | "finalizing" | null {
  if (item.status !== "running") return null;
  if (item.installPhase === "installing") return "installing";
  if (item.totalBytes > 0 && item.bytesSent >= item.totalBytes)
    return "finalizing";
  return null;
}

/** A queue row's display name. For a pkg, the resolved/online title wins,
 *  then the finisher's installed title, then the file name. The finisher can
 *  store a raw content id as `installedTitle`, so preferring it made a row
 *  flip from "Star Wars…" to "UP1082-…" the moment its install finished. */
export function queueRowName(
  item: {
    sourceKind: string;
    installedTitle?: string | null;
    displayName: string;
  },
  onlineTitle: string | undefined,
  /** The title read from the source itself (lib/queueArt). */
  sourceTitle?: string | null,
  /** The source that title came from: it replaces a name that is only that file's name. */
  sourcePath?: string | null,
): string {
  if (item.sourceKind === "pkg") {
    return (
      onlineTitle || item.installedTitle || sourceTitle || item.displayName
    );
  }
  // A caller's own name ("Game · Update 1.02", the user's name for a link) stays.
  if (sourceTitle && sourcePath && item.displayName === baseName(sourcePath)) {
    return sourceTitle;
  }
  return item.displayName;
}

function baseName(p: string): string {
  return (
    p
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? p
  );
}

const NO_BUSY_SERVERS: ReadonlySet<string> = new Set();

/** The queue's upload rows: installs are sized against the install drive instead. */
function uploadsOnly(items: QueueItem[]): QueueItem[] {
  return items.filter((it) => it.sourceKind !== "install");
}

/** Where a queue row's icon comes from, in the order GameIcon tries them: the icon read from
 *  the source, the console's icon for its title (installed), then the online cover (by title
 *  id). A console game folder only once the upload has put it there: a path on this computer
 *  never goes to the console's icon route. */
export function queueRowIcon(
  item: Pick<QueueItem, "sourceKind" | "contentId" | "status" | "resolvedDest">,
  art: SourceArt | null,
): {
  titleId: string | null;
  gamePath: string | null;
  sourceSrc: string | null;
} {
  const titleId =
    findTitleId(item.contentId) ||
    findTitleId(art?.contentId) ||
    art?.titleId ||
    null;
  const gamePath =
    item.sourceKind === "game-folder" &&
    item.status === "done" &&
    item.resolvedDest
      ? item.resolvedDest
      : null;
  return { titleId, gamePath, sourceSrc: art?.icon ?? null };
}

/** "X to install · Internal storage (Y free), M.2 drive (Z free)" for one console's installs: the
 *  free space of every drive a game can install to, by name, because the PS5 installs to the one
 *  set in its own Settings › Storage › Installation location and the helper can't read that
 *  (#1042). An amber note names the drives the sized installs don't fit on, and a note says the
 *  drive is the PS5's own setting, with how to change it (#1065). Informational only:
 *  each install still checks for itself, and nothing here blocks or adds a guessed reserve. */
function InstallSpace({ host, items }: { host: string; items: QueueItem[] }) {
  const tr = useTr();
  const needs = useMemo(() => queueInstallNeeds(items), [items]);
  // Read the drives again when the queue changes or a row finishes, not on every progress tick.
  const refreshKey = useMemo(
    () => items.map((it) => `${it.id}:${it.status}`).join(","),
    [items],
  );
  const drives = useInstallDrives(host, refreshKey, needs.count > 0);
  const line = installSpaceLine(needs, drives);
  if (!line) return null;
  const freeOn = (d: InstallDrive) =>
    tr(
      "pkg.space_drive_free",
      { drive: installDriveName(d.kind), free: formatBytes(d.freeBytes) },
      `${installDriveName(d.kind)} (${formatBytes(d.freeBytes)} free)`,
    );
  const parts: string[] = [];
  if (line.need > 0) {
    parts.push(
      tr(
        "queue_space_need",
        { size: formatBytes(line.need) },
        `${formatBytes(line.need)} to install`,
      ),
    );
  }
  if (line.drives.length > 0) parts.push(line.drives.map(freeOn).join(", "));
  if (line.unknown > 0) {
    parts.push(
      tr(
        "queue_space_unknown",
        { n: line.unknown },
        `Items without a size: ${line.unknown}`,
      ),
    );
  }
  const shortNames = line.short.map((d) => installDriveName(d.kind)).join(", ");
  return (
    <span
      className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium tabular-nums text-[var(--color-muted)]"
      title={tr(
        "queue_space_hint_drives",
        undefined,
        "Free space on each drive your PS5 can install games to. The PS5 uses the one set in Settings › Storage › Installation location. An estimate to help you plan: each install still checks the space on the PS5 itself.",
      )}
    >
      {parts.length > 0 && (
        <span className="flex items-center gap-1 rounded-full bg-[var(--color-surface-3)] px-2 py-0.5">
          <HardDrive size={11} className="shrink-0" aria-hidden />
          {parts.join(" · ")}
        </span>
      )}
      {line.shortBy != null ? (
        <span className="rounded-full bg-[var(--color-warn)]/15 px-2 py-0.5 text-[var(--color-warn)]">
          {tr(
            "queue_space_short",
            { size: formatBytes(line.shortBy) },
            `May not fit — about ${formatBytes(line.shortBy)} more needed`,
          )}
        </span>
      ) : line.short.length > 0 ? (
        <span className="rounded-full bg-[var(--color-warn)]/15 px-2 py-0.5 text-[var(--color-warn)]">
          {tr(
            "queue_space_short_on",
            { drives: shortNames },
            `Won't fit if the PS5 installs to: ${shortNames}`,
          )}
        </span>
      ) : null}
      {/* Which drive: the PS5's own setting, with how to change it (#1065). */}
      <InstallLocationNote />
    </span>
  );
}

/** The drives a game can install to on `host`, with their free space, read when `refreshKey`
 *  changes. Null while unknown, when the drives can't be read, or when there is nothing to
 *  install: no read, no claim. */
function useInstallDrives(
  host: string,
  refreshKey: string,
  enabled: boolean,
): InstallDrive[] | null {
  const [drives, setDrives] = useState<InstallDrive[] | null>(null);
  useEffect(() => {
    if (!enabled || !host) {
      setDrives(null);
      return;
    }
    let live = true;
    listVolumes(transferAddr(host)).then(
      (vols) => {
        if (!live) return;
        const found = installDrives(vols);
        setDrives(found.length > 0 ? found : null);
      },
      () => live && setDrives(null),
    );
    return () => {
      live = false;
    };
  }, [host, refreshKey, enabled]);
  return drives;
}

/** Size + average speed on a finished queue row. `speed` is the bare size:
 *  every locale's `queue_avg_speed` template supplies the "/s" itself. */
export function DoneStats({
  bytesSent,
  bytesPerSec,
}: {
  bytesSent: number;
  bytesPerSec: number;
}) {
  const tr = useTr();
  if (!(bytesPerSec > 0)) return null;
  return (
    <div className="mt-2 text-xs text-[var(--color-muted)]">
      {formatBytes(bytesSent)}
      {" · "}
      <span className="tabular-nums">
        {tr(
          "queue_avg_speed",
          { speed: formatBytes(bytesPerSec) },
          "{speed}/s avg",
        )}
      </span>
    </div>
  );
}

/** Replace / Upload somewhere else, on a row whose destination is taken. */
export function DestinationConflictActions({
  id,
  addr,
  dest,
}: {
  id: string;
  addr: string;
  dest: string;
}) {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const replace = async () => {
    const ok = await confirm({
      title: tr("queue_conflict_replace_title", undefined, "Replace it on the PS5?"),
      message: tr(
        "queue_conflict_replace_body",
        { path: dest },
        "Replace {path} on the PS5? The copy there is deleted.",
      ),
      confirmLabel: tr("queue_conflict_replace", undefined, "Replace"),
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    setFailed(null);
    try {
      await useUploadQueueStore.getState().replaceDestination(id);
    } catch (e) {
      setFailed(
        tr(
          "queue_conflict_replace_failed",
          { error: humanizeCaught(e) },
          "Couldn't delete the copy on the PS5: {error}",
        ),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5" data-testid="queue-conflict-actions">
      {dialog}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="danger"
          size="sm"
          loading={busy}
          onClick={() => void replace()}
          data-testid="queue-conflict-replace"
        >
          {tr("queue_conflict_replace", undefined, "Replace")}
        </Button>
        <UploadElsewhereButton
          id={id}
          addr={addr}
          dest={dest}
          disabled={busy}
          label={tr("queue_conflict_elsewhere", undefined, "Upload somewhere else")}
        />
      </div>
      {failed && <p className="text-xs text-[var(--color-bad)]">{failed}</p>}
    </div>
  );
}

/** Opens Clean up's planner with this row's size and drive filled in, and a way back here. */
function MakeRoomButton({ room, name }: { room: RoomNeeded; name: string }) {
  const tr = useTr();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <Button
      variant="primary"
      size="sm"
      onClick={() => navigate(spacePlanLink({ ...room, retry: { kind: "back", to: pathname, label: name } }))}
      data-testid="queue-make-room"
    >
      {tr("cleanup_plan_open", undefined, "Make room")}
    </Button>
  );
}

/** Picks another folder on the PS5 for a failed upload, and sends it there. */
function UploadElsewhereButton({
  id,
  addr,
  dest,
  label,
  disabled,
}: {
  id: string;
  addr: string;
  dest: string;
  label: string;
  disabled?: boolean;
}) {
  const tr = useTr();
  const [picking, setPicking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        leftIcon={<FolderInput size={12} />}
        disabled={disabled}
        onClick={() => setPicking(true)}
        data-testid="queue-conflict-elsewhere"
      >
        {label}
      </Button>
      {failed && <p className="text-xs text-[var(--color-bad)]">{failed}</p>}
      {picking && (
        <UploadElsewhereDialog
          open
          addr={addr}
          dest={dest}
          onCancel={() => setPicking(false)}
          onPick={(folder) => {
            setPicking(false);
            // false: the row is no longer the failed one (already re-run or gone).
            if (!useUploadQueueStore.getState().uploadElsewhere(id, folder)) {
              setFailed(
                tr(
                  "queue_conflict_elsewhere_stale",
                  undefined,
                  "This item already started again; check it in the queue.",
                ),
              );
            }
          }}
        />
      )}
    </>
  );
}

function FailedRowErrorCard({
  rawError,
  reason,
  detail,
  onRetry,
  conflict,
  room,
  elsewhere,
  name,
}: {
  rawError: string;
  reason: string | null;
  detail: string | null;
  onRetry?: () => void;
  conflict?: { id: string; addr: string; dest: string };
  /** It failed for lack of room: offers Make room. */
  room?: RoomNeeded;
  /** An upload that can go to another folder instead. */
  elsewhere?: { id: string; addr: string; dest: string };
  /** The row's name, for the way back from the planner. */
  name: string;
}) {
  const tr = useTr();
  const inRouter = useInRouterContext();
  const retry = onRetry && (
    <Button
      variant="secondary"
      size="sm"
      leftIcon={<RotateCcw size={12} />}
      onClick={onRetry}
    >
      {tr("queue_retry_item", undefined, "Retry")}
    </Button>
  );
  // Names Replace / Upload somewhere else only where those buttons are shown.
  const humanized = humanizeJobErrorReason(reason ?? undefined, { conflictActions: !!conflict });
  // Without a reason code the raw error is still said for a person first.
  const plain = humanized ? null : humanizePs5Error(rawError);
  return (
    <div className="mt-2">
      <ErrorCard
        title={
          humanized ?? tr("queue_upload_failed", undefined, "Didn't finish")
        }
        action={
          conflict ? (
            <DestinationConflictActions {...conflict} />
          ) : room ? (
            <>
              {inRouter && <MakeRoomButton room={room} name={name} />}
              {elsewhere && (
                <UploadElsewhereButton
                  {...elsewhere}
                  label={tr("queue_space_elsewhere", undefined, "Use another drive")}
                />
              )}
              {retry}
            </>
          ) : (
            retry
          )
        }
        detail={
          humanized ? (
            <>
              {reason && (
                <div
                  className="mt-0.5 font-mono text-[10px] text-[var(--color-muted)]"
                  data-testid="error-reason-code"
                >
                  {reason}
                </div>
              )}
              {detail && (
                <div className="mt-1 text-xs text-[var(--color-muted)]">
                  {detail}
                </div>
              )}
              <details className="mt-1 cursor-pointer">
                <summary className="text-xs text-[var(--color-muted)] hover:text-[var(--color-text)]">
                  {tr("queue_raw_error", "raw error")}
                </summary>
                <code className="mt-1 block whitespace-pre-wrap break-all font-mono text-xs text-[var(--color-muted)]">
                  {rawError}
                  {reason && `\n[reason: ${reason}]`}
                </code>
              </details>
            </>
          ) : plain && plain !== rawError ? (
            <>
              <div className="text-xs">{plain}</div>
              <details className="mt-1 cursor-pointer">
                <summary className="text-xs text-[var(--color-muted)] hover:text-[var(--color-text)]">
                  {tr("queue_raw_error", "raw error")}
                </summary>
                <code className="mt-1 block whitespace-pre-wrap break-all font-mono text-xs text-[var(--color-muted)]">
                  {rawError}
                </code>
              </details>
            </>
          ) : (
            <span className="block whitespace-pre-wrap break-words text-xs">
              {rawError}
            </span>
          )
        }
      />
    </div>
  );
}

/** A single-file upload that filled the drive keeps what it sent as `<file>.ava-part`, so
 *  Retry continues it; that file holds the space, so it is named here with a way to delete it. */
function PartialFileNote({ id, path }: { id: string; path: string }) {
  const tr = useTr();
  const { confirm, dialog } = useConfirm();
  const [state, setState] = useState<"idle" | "busy" | "gone">("idle");
  const [failed, setFailed] = useState<string | null>(null);
  if (state === "gone") {
    return (
      <p className="mt-2 text-xs text-[var(--color-good)]">
        {tr(
          "queue_partial_deleted",
          undefined,
          "Partial file deleted. Retry starts the upload over.",
        )}
      </p>
    );
  }
  const remove = async () => {
    const ok = await confirm({
      title: tr(
        "queue_partial_delete_title",
        undefined,
        "Delete the partial file?",
      ),
      message: tr(
        "queue_partial_delete_body",
        { path },
        "{path} will be deleted from the PS5. The upload then starts over from the beginning.",
      ),
      confirmLabel: tr(
        "queue_partial_delete",
        undefined,
        "Delete partial file",
      ),
      destructive: true,
    });
    if (!ok) return;
    setState("busy");
    setFailed(null);
    try {
      await useUploadQueueStore.getState().discardPartial(id);
      setState("gone");
    } catch (e) {
      setState("idle");
      setFailed(humanizeCaught(e));
    }
  };
  return (
    <div
      className="mt-2 text-xs text-[var(--color-muted)]"
      data-testid="queue-partial-file"
    >
      {dialog}
      <p>
        {tr(
          "queue_partial_kept",
          { path },
          "What was sent is kept on the PS5 as {path}, so Retry continues where it stopped. It takes up space: delete it if you won't retry.",
        )}
      </p>
      <Button
        className="mt-1.5"
        variant="secondary"
        size="sm"
        leftIcon={<Trash2 size={12} />}
        loading={state === "busy"}
        onClick={() => void remove()}
      >
        {tr("queue_partial_delete", undefined, "Delete partial file")}
      </Button>
      {failed && <p className="mt-1 text-[var(--color-bad)]">{failed}</p>}
    </div>
  );
}

/** Where a copy from another console comes from: "From Pro /data/homebrew/X". */
function FromConsole({ addr, path }: { addr: string; path: string }) {
  const tr = useTr();
  const name = useConsoleLabel(addr);
  return (
    <span className="min-w-0 truncate" data-testid="queue-from-console">
      {tr("queue_from_console", { name }, "From {name}")}{" "}
      <span className="font-mono">{path}</span>
    </span>
  );
}

function StatusIcon({ status }: { status: QueueItemStatus }) {
  switch (status) {
    case "pending":
      return (
        <CircleDashed
          size={18}
          className="mt-0.5 shrink-0 text-[var(--color-muted)]"
        />
      );
    case "running":
      return <Spinner size={18} tone="accent" className="mt-0.5 shrink-0" />;
    case "done":
      return (
        <CheckCircle2
          size={18}
          className="mt-0.5 shrink-0 text-[var(--color-good)]"
        />
      );
    case "failed":
      return (
        <XCircle
          size={18}
          className="mt-0.5 shrink-0 text-[var(--color-bad)]"
        />
      );
  }
}

/** Where an install item's package comes from, in words. */
function installSourceLabel(
  item: QueueItem,
  tr: ReturnType<typeof useTr>,
): string {
  const req = item.install;
  if (req?.via === "stream" && isRemotePath(req.source)) {
    return tr(
      "queue_install_from_server",
      undefined,
      "Stream install from a saved server",
    );
  }
  if (req?.via === "stream" && parseConsoleFilePath(req.source)) {
    return tr("queue_install_from_other_ps5", undefined, "Stream install from another PS5");
  }
  if (req?.via === "stream") {
    return tr(
      "queue_install_from_pc",
      undefined,
      "Stream install from this computer",
    );
  }
  if (req?.via === "link" || item.sourcePath.startsWith("url:")) {
    return tr("queue_install_from_link", undefined, "Install from a link");
  }
  return tr("queue_install_on_ps5", undefined, "Install from the PS5");
}
