import { usePoll, useTransferBusy } from "../../lib/usePoll";
import { humanizePs5Error, humanizeCaught } from "../../lib/humanizeError";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cpu, RefreshCw, RotateCw, Skull, TriangleAlert } from "lucide-react";
import { Link } from "react-router";
import { gamePath, hasTitleId } from "../../lib/gamePage";

import { useConnectionStore } from "../../state/connection";
import { mgmtAddr, transferAddr } from "../../lib/addr";
import { useDocumentVisible } from "../../lib/visibility";
import {
  Button,
  EmptyState,
  ErrorCard,
  Modal,
  Badge,
  Select,
  SkeletonRows,
  Toggle,
  ConnectionGate,
} from "../../components";
import { GameIcon } from "../../components/GameIcon";
import { PlatformBadge } from "../../components/PlatformBadge";
import { platformForTitleId } from "../../lib/titleDetails";
import { useTr } from "../../state/lang";
import {
  appLaunch,
  processList,
  type ProcessInfo,
} from "../../api/ps5";
import { log } from "../../state/logs";
// Direct import to avoid the barrel's circular-dep warning at build.
import { useConfirm } from "../../components/ConfirmDialog";
import { killChecked, killPrompt } from "./killPrompt";
import { useOnChange } from "../../lib/useOnChange";

/**
 * Process manager — a live task-manager for the connected PS5, the "Processes" tab of
 * Payloads (Running tab).
 *
 * Lists every running process (pid, memory, threads) with a `kind`
 * classification computed payload-side. The default view shows only user
 * processes (games + .elf payloads); a toggle reveals system processes,
 * and killing anything classified "system" requires an extra confirm —
 * killing SceShellUI/SceShellCore freezes the console.
 *
 * "Restart" (apps only) = kill the app then relaunch it by title id via the
 * existing app-launch path, so there's one launch code path.
 */

// 3s, not 2s: a process list rarely changes faster than the eye cares about,
// and this poll shares the single-client PS5 mgmt port with status polling +
// uploads/installs. Combined with the visibility gate + in-flight guard below,
// it keeps idle mgmt traffic modest.
const REFRESH_MS = 3000;
/** Delay between kill and relaunch on a Restart, so the OS has settled the
 *  old process before the launcher fires. */
const RESTART_RELAUNCH_DELAY_MS = 1200;

type SortKey = "memory" | "pid" | "name" | "threads";

export function ProcessesPanel({ onCount }: { onCount?: (n: number | undefined) => void }) {
  const tr = useTr();
  const host = useConnectionStore((s) => s.host);
  const payloadStatus = useConnectionStore((s) => s.payloadStatus);
  const addr = mgmtAddr(host);
  const online = payloadStatus === "up";
  // Pause polling when the window is hidden/minimized — no point hammering the
  // mgmt port for a view nobody is looking at (matches AppShell's pollers).
  const windowVisible = useDocumentVisible();

  const [procs, setProcs] = useState<ProcessInfo[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [showSystem, setShowSystem] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [sortKey, setSortKey] = useState<SortKey>("memory");
  const [busyPid, setBusyPid] = useState<number | null>(null);
  // A process the user asked to kill that's classified "system" — held here
  // to drive the are-you-sure modal before the kill actually fires.
  const [confirmKill, setConfirmKill] = useState<ProcessInfo | null>(null);

  // Guard against a slow refresh landing after the user navigated away or a
  // newer refresh already resolved (last-write-wins by generation).
  const genRef = useRef(0);
  // At most one process-list probe in flight at a time: on a busy mgmt port a
  // round-trip can exceed the poll interval, and without this the 3s timer
  // would stack probes on the single-client socket. Holds the address being
  // read, so a probe still out to the previous console doesn't block the
  // new one's first load.
  const inFlightRef = useRef<string | null>(null);
  // Last fetch-error string we logged, so a persistent failure logs once (on
  // the transition) rather than every poll — keeps the bug bundle clean.
  const lastLoggedErrRef = useRef<string | null>(null);
  const refresh = useCallback(async () => {
    if (!online || inFlightRef.current === addr) return;
    inFlightRef.current = addr;
    const gen = ++genRef.current;
    try {
      const res = await processList(addr);
      if (gen !== genRef.current) return;
      setProcs(res.processes);
      setTruncated(res.truncated);
      setError(null);
      setLoadedOnce(true);
      lastLoggedErrRef.current = null;
    } catch (e) {
      if (gen !== genRef.current) return;
      const msg = humanizeCaught(e);
      setError(msg);
      setLoadedOnce(true);
      // Log once per distinct error (not every 3s) so a dropped helper leaves
      // a trace in bug reports without spamming the log.
      if (lastLoggedErrRef.current !== msg) {
        lastLoggedErrRef.current = msg;
        log.warn("process", `process list fetch failed: ${msg}`);
      }
    } finally {
      if (inFlightRef.current === addr) inFlightRef.current = null;
    }
  }, [addr, online]);

  // Another console's list is not this one's: clear it on a switch, and drop
  // any reply still out for the old one. Coming back to the page keeps the list: while an
  // upload runs nothing is read, and it stayed blank until the upload was done.
  useOnChange(addr, () => {
    genRef.current++;
    setProcs([]);
    setTruncated(false);
    setError(null);
    setLoadedOnce(false);
  });

  // Initial load + auto-refresh poll. Gated on window visibility (don't poll a
  // hidden window) and the auto-refresh toggle. Pausing keeps the last
  // snapshot; the manual button still works regardless. With auto-refresh off
  // it still loads once on mount, on a console switch and when shown again.
  // The shared poller also stands aside while a transfer runs to this console.
  usePoll(refresh, autoRefresh ? REFRESH_MS : null, { host: addr, enabled: online && windowVisible });
  // ...which means a screen opened mid-transfer has no first load to show.
  const transferring = useTransferBusy(addr);

  const doKill = useCallback(
    async (p: ProcessInfo) => {
      setBusyPid(p.pid);
      try {
        await killChecked(addr, p.pid);
        log.info("process", `killed ${p.comm || p.name} (pid ${p.pid})`);
        await refresh();
      } catch (e) {
        const msg = humanizeCaught(e);
        setError(msg);
        // Log the failure too — success is logged above, so without this a bug
        // report would show "killed X" but never "kill X failed".
        log.warn(
          "process",
          `kill pid ${p.pid} (${p.comm || p.name}) failed: ${msg}`,
        );
      } finally {
        setBusyPid(null);
      }
    },
    [addr, refresh],
  );

  // Every kill asks first. System and app (game) kills use the modal below —
  // system because it can crash the console, app because killing a running
  // game loses unsaved progress. A payload kill is restartable but takes away
  // what it provides (kstuff, etaHEN), so it gets a plain confirm.
  const { confirm: confirmDialog, dialog: confirmDialogNode } = useConfirm();
  const requestKill = useCallback(
    async (p: ProcessInfo) => {
      // The helper's own process can't be killed (the payload guards it); the
      // button is disabled, but guard here too so nothing slips through.
      const prompt = killPrompt(p);
      if (!prompt) return;
      if (prompt !== "payload") {
        setConfirmKill(p);
        return;
      }
      const name = p.comm || p.name;
      const ok = await confirmDialog({
        title: tr("processes_kill_payload_title", { name }, `Stop payload "${name}"?`),
        message: tr(
          "processes_kill_payload_body",
          { name },
          `This kills the payload "${name}" (kstuff, etaHEN and the like). Whatever it provides stops until you send it again, and games that need it may stop starting.`,
        ),
        confirmLabel: tr("processes_kill", undefined, "Kill"),
        destructive: true,
      });
      if (ok) void doKill(p);
    },
    [doKill, confirmDialog, tr],
  );

  const doRestart = useCallback(
    async (p: ProcessInfo) => {
      if (!p.title_id) return;
      // It closes the game first, so it asks as Kill does.
      const ok = await confirmDialog({
        title: tr("processes_kill_app_title", { name: p.comm || p.name }, 'Close "{name}"?'),
        message: tr(
          "installed_stop_confirm_body",
          undefined,
          "This closes the running game on the PS5. Any unsaved progress will be lost — the same as quitting from the console.",
        ),
        confirmLabel: tr("processes_restart", undefined, "Restart"),
        destructive: true,
      });
      if (!ok) return;
      setBusyPid(p.pid);
      try {
        await killChecked(addr, p.pid);
        log.info(
          "process",
          `restart: killed ${p.comm || p.name} (pid ${p.pid}), relaunching ${p.title_id}`,
        );
        // Relaunch by title id after a short settle. Hold busyPid across the
        // whole kill→settle→relaunch so the row can't be re-actioned mid-flight. Leaving the page
        // meanwhile changes nothing: the game is closed already, so it is started again.
        await new Promise((r) =>
          window.setTimeout(r, RESTART_RELAUNCH_DELAY_MS),
        );
        try {
          await appLaunch(transferAddr(host), p.title_id);
        } catch (e) {
          const msg = humanizeCaught(e);
          log.warn("process", `relaunch ${p.title_id} failed: ${msg}`);
          setError(humanizePs5Error(msg));
        }
        await refresh();
      } catch (e) {
        const msg = humanizeCaught(e);
        setError(msg);
        log.warn(
          "process",
          `restart pid ${p.pid} (${p.title_id}) failed at kill: ${msg}`,
        );
      } finally {
        setBusyPid(null);
      }
    },
    [addr, host, refresh, confirmDialog, tr],
  );

  const visible = useMemo(() => {
    const filtered = showSystem
      ? procs
      : procs.filter((p) => p.kind !== "system");
    const sorted = [...filtered].sort((a, b) => {
      switch (sortKey) {
        case "pid":
          return a.pid - b.pid;
        case "name":
          return (a.comm || a.name).localeCompare(b.comm || b.name);
        case "threads":
          return b.threads - a.threads;
        case "memory":
        default:
          return b.memory_mib - a.memory_mib;
      }
    });
    return sorted;
  }, [procs, showSystem, sortKey]);

  const systemCount = procs.filter((p) => p.kind === "system").length;
  useEffect(() => {
    onCount?.(procs.length || undefined);
  }, [procs.length, onCount]);

  return (
    <>
      <ConnectionGate require="payload">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <Toggle
            checked={showSystem}
            onChange={setShowSystem}
            label={
              <>
                {tr("processes_show_system", undefined, "Show system processes")}
                {systemCount > 0 && (
                  <span className="text-[var(--color-muted)]"> ({systemCount})</span>
                )}
              </>
            }
          />
          <Toggle
            checked={autoRefresh}
            onChange={setAutoRefresh}
            label={tr("processes_auto_refresh", undefined, "Auto-refresh")}
          />
          <div className="ms-auto flex items-center gap-2">
            <Select
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as SortKey)}
              block={false}
              className="text-xs"
              options={[
                { value: "memory", label: tr("processes_sort_memory", undefined, "Sort: Memory") },
                { value: "threads", label: tr("processes_sort_threads", undefined, "Sort: Threads") },
                { value: "pid", label: tr("processes_sort_pid", undefined, "Sort: PID") },
                { value: "name", label: tr("processes_sort_name", undefined, "Sort: Name") },
              ]}
            />
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<RefreshCw size={12} />}
              onClick={() => void refresh()}
            >
              {tr("refresh", undefined, "Refresh")}
            </Button>
          </div>
        </div>

        {error && (
          <ErrorCard
            title={tr("processes_error", undefined, "Process action failed")}
            detail={error}
            onDismiss={() => setError(null)}
          />
        )}

        {truncated && (
          <div className="mb-3 flex items-center gap-2 rounded-[var(--radius-card)] bg-[var(--color-warn-soft)] px-4 py-2.5 text-xs text-[var(--color-warn)]">
            <TriangleAlert size={14} />
            {tr(
              "processes_truncated",
              undefined,
              "The process list was cut short — too many processes to show all.",
            )}
          </div>
        )}

        {!loadedOnce && !error ? (
          // Nothing read yet. During a transfer the poll is standing aside, so
          // say so (the page used to be blank under the toolbar); otherwise the
          // first read is on its way.
          transferring ? (
            <EmptyState
              icon={Cpu}
              title={tr(
                "processes_paused_title",
                undefined,
                "Waiting for the transfer to finish",
              )}
              message={tr(
                "processes_paused_body",
                undefined,
                "The process list is not read while data is moving to or from this PS5, so the transfer keeps its speed. Refresh reads it now.",
              )}
            />
          ) : (
            <SkeletonRows rows={6} />
          )
        ) : loadedOnce && visible.length === 0 && !error ? (
          <EmptyState
            icon={Cpu}
            title={tr("processes_empty_title", undefined, "No processes")}
            message={
              showSystem
                ? tr("processes_empty_all", undefined, "Nothing is running.")
                : tr(
                    "processes_empty_user",
                    undefined,
                    "No games or payloads are running. Toggle “Show system processes” to see everything.",
                  )
            }
          />
        ) : (
          <ul className="grid gap-2.5">
            {visible.map((p) => (
              <ProcessRow
                key={p.pid}
                proc={p}
                host={host}
                busy={busyPid === p.pid}
                onKill={requestKill}
                onRestart={doRestart}
              />
            ))}
          </ul>
        )}

        {confirmDialogNode}
        {confirmKill && (
          <Modal
            open
            onClose={() => setConfirmKill(null)}
            role="alertdialog"
            size="md"
            title={
              confirmKill.kind === "app"
                ? tr(
                    "processes_kill_app_title",
                    { name: confirmKill.comm || confirmKill.name },
                    'Close "{name}"?',
                  )
                : tr(
                    "processes_kill_system_title",
                    { name: confirmKill.comm || confirmKill.name },
                    'Kill system process "{name}"?',
                  )
            }
            footer={
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmKill(null)}
                >
                  {tr("cancel", undefined, "Cancel")}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  leftIcon={<Skull size={12} />}
                  onClick={() => {
                    const p = confirmKill;
                    setConfirmKill(null);
                    void doKill(p);
                  }}
                >
                  {tr("processes_kill", undefined, "Kill")}
                </Button>
              </>
            }
            bodyClassName=""
          >
            <p className="p-5 text-xs text-[var(--color-muted)]">
              {confirmKill.kind === "app"
                ? tr(
                    "processes_kill_app_body",
                    { name: confirmKill.comm || confirmKill.name },
                    'This force-closes the running game "{name}". Any unsaved progress will be lost. Use Restart instead to relaunch it.',
                  )
                : tr(
                    "processes_kill_system_body",
                    { name: confirmKill.comm || confirmKill.name },
                    'This is a PS5 system process. Killing "{name}" may freeze or crash the console, forcing a reboot. Only continue if you know what you are doing.',
                  )}
            </p>
          </Modal>
        )}
      </ConnectionGate>
    </>
  );
}

/** Memoized so the 3s poll's fresh array doesn't re-render every row — only
 *  rows whose meaningful data (memory/threads/kind/title/busy) actually
 *  changed. Callbacks are stable (useCallback in the parent) and take the
 *  proc, so identity holds across polls. */
const ProcessRow = memo(
  ProcessRowImpl,
  (a, b) =>
    a.busy === b.busy &&
    a.host === b.host &&
    a.onKill === b.onKill &&
    a.onRestart === b.onRestart &&
    a.proc.pid === b.proc.pid &&
    a.proc.kind === b.proc.kind &&
    a.proc.is_self === b.proc.is_self &&
    a.proc.title_id === b.proc.title_id &&
    a.proc.threads === b.proc.threads &&
    a.proc.memory_mib === b.proc.memory_mib &&
    (a.proc.comm || a.proc.name) === (b.proc.comm || b.proc.name),
);

function ProcessRowImpl({
  proc,
  host,
  busy,
  onKill,
  onRestart,
}: {
  proc: ProcessInfo;
  host: string;
  busy: boolean;
  onKill: (p: ProcessInfo) => void;
  onRestart: (p: ProcessInfo) => void;
}) {
  const tr = useTr();
  const platform = platformForTitleId(proc.title_id);
  const isApp = proc.kind === "app";
  const isSelf = !!proc.is_self;
  const label = proc.comm || proc.name;

  return (
    // flex-wrap + a floored identity block: at large OS text size or a narrow
    // width the Restart/Kill buttons drop to their own line instead of crushing
    // the process name to zero. The icon + identity stay together on line 1.
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[var(--radius-card)] border border-[var(--glass-edge)] bg-[var(--color-surface-raised)] px-3 py-2.5 text-sm shadow-[var(--edge-highlight),var(--shadow-1)] sm:px-4">
      {isApp ? (
        // A game's icon in the small cover frame used across the Games screens.
        <span className="shrink-0 rounded-2xl border border-[var(--glass-edge)] bg-[var(--color-pill)] p-1 shadow-[var(--shadow-1)]">
          <GameIcon host={host} size={38} titleId={proc.title_id || null} rounded="rounded-xl" />
        </span>
      ) : (
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[var(--color-surface-3)]">
          <Cpu size={17} className="text-[var(--color-muted)]" />
        </div>
      )}
      <div className="min-w-[min(100%,11rem)] flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium">{label}</span>
          <KindBadge kind={proc.kind} />
          {platform && <PlatformBadge platform={platform} />}
          {isSelf && (
            <Badge tone="accent" variant="outline">
              {tr("processes_this_tool", undefined, "this tool")}
            </Badge>
          )}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-[var(--color-muted)] tabular-nums">
          <span>{tr("processes_pid", { pid: proc.pid }, "pid {pid}")}</span>
          <span>
            {tr("processes_mb", { mb: proc.memory_mib.toFixed(1) }, "{mb} MB")}
          </span>
          <span>
            {tr("processes_threads", { n: proc.threads }, "{n} threads")}
          </span>
          {proc.title_id &&
            (hasTitleId(proc.title_id.toUpperCase()) ? (
              <Link to={gamePath(proc.title_id.toUpperCase())} className="hover:underline">
                {proc.title_id}
              </Link>
            ) : (
              <span>{proc.title_id}</span>
            ))}
        </div>
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-1.5">
        {isApp && proc.title_id && (
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RotateCw size={12} />}
            onClick={() => onRestart(proc)}
            disabled={busy}
            title={tr("processes_restart_tooltip", undefined, "Kill and relaunch")}
          >
            {tr("processes_restart", undefined, "Restart")}
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<Skull size={12} />}
          onClick={() => onKill(proc)}
          disabled={busy || isSelf}
          title={
            isSelf
              ? tr(
                  "processes_kill_self_tooltip",
                  undefined,
                  "This is the PS5Upload helper — killing it would disconnect the tool.",
                )
              : tr("processes_kill_tooltip", undefined, "Send SIGKILL")
          }
        >
          {tr("processes_kill", undefined, "Kill")}
        </Button>
      </div>
    </li>
  );
}

function KindBadge({ kind }: { kind: ProcessInfo["kind"] }) {
  const tr = useTr();
  const map: Record<ProcessInfo["kind"], { label: string; cls: string }> = {
    app: {
      label: tr("processes_kind_app", undefined, "Game"),
      cls: "border-[var(--color-ps5)] text-[var(--color-ps5)]",
    },
    payload: {
      label: tr("processes_kind_payload", undefined, "Payload"),
      cls: "border-[var(--color-accent)] text-[var(--color-accent)]",
    },
    system: {
      label: tr("processes_kind_system", undefined, "System"),
      cls: "border-[var(--color-muted)] text-[var(--color-muted)]",
    },
  };
  const m = map[kind] ?? map.system;
  return (
    <span
      className={`shrink-0 rounded-full border px-1.5 py-px text-xs font-medium ${m.cls}`}
    >
      {m.label}
    </span>
  );
}
